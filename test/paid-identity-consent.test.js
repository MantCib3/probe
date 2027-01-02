'use strict';

// Brief G: identity, consent and suppression hardening.
const previousNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const test = require('node:test');
test.after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../lib/billing/store');
const { PREPAID_CONSENT_VERSION, PREPAID_CONSENT_TEXT, CONSENT_VERSION, CONSENT_TEXT,
  loadPrepaidConfig,
  PREPAID_TERMS_REVISION, PREPAID_TERMS_SHA256 } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash, recoveryHash } =
  require('../lib/routes/billing');
const { urlSuppressionCandidates } = require('../lib/suppression');
const { handleFreeCapture } = require('../lib/routes/free-capture');
const { serveRequestPath, setSecurityHeaders } = require('../lib/static');

const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};
const prepaid = { enabled: true, identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES,
  consentVersion: PREPAID_CONSENT_VERSION,
  consentText: PREPAID_CONSENT_TEXT,
  creditsPerPack: 100,
  packPriceCents: 500, capCents: 1200, capMode: 'balance',
  newGuestMaxPacks24h: 2, origin: 'https://staging.example.test' };
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fsp.readdir(directory)).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  for (const file of migrations) await db.exec(await fsp.readFile(path.join(directory, file), 'utf8'));
  const client = {
    release() {},
    async query(sql, values) {
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length
        : result.affectedRows ?? result.rows.length };
    },
  };
  let queue = Promise.resolve();
  const pool = { query: client.query, async connect() {
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    const prior = queue;
    queue = prior.then(() => mine);
    await prior;
    return { query: client.query, release: () => release() };
  } };
  const store = new Store(pool);
  const stripe = { checkout: { sessions: { async retrieve() {
    throw new Error('test must configure a saved checkout before reuse');
  } } } };
  const mails = [];
  const mailState = { delayMs: 0, fail: false, failures: [] };
  const sendMail = async message => {
    if (mailState.delayMs) await new Promise(r => setTimeout(r, mailState.delayMs));
    if (mailState.fail) throw new Error('fixture mail failure');
    mails.push(message);
    return { id: 'mail_fixture' };
  };
  async function serve(config) {
    const handler = createBillingHandler({ config, store, stripe, env: {}, notifyOperator: async () => {},
      verifyToken: async token => token === 'fixture', sendMail,
      onMailFailure: label => mailState.failures.push(label) });
    const server = http.createServer((req, res) => {
      void handler(new URL(req.url, 'http://localhost').pathname, req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return server.address().port;
  }
  const port = await serve({ staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid });
  const request = (pathname, { method = 'POST', body, token, port: usePort = port } = {}) =>
    new Promise((resolve, reject) => {
      const headers = { origin: prepaid.origin };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) { headers.cookie = `${COOKIE}=${token}`; headers['x-probe-csrf'] = csrfFor(token); }
      const req = http.request({ host: '127.0.0.1', port: usePort, path: `/api/paid/${pathname}`,
        method, headers }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
          body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    }).then(async result => { await tick(); await tick(); return result; });
  async function guest() {
    const token = Buffer.from(randomUUID()).toString('base64url').padEnd(43, 'x').slice(0, 43);
    const recoveryCode = Buffer.from(randomUUID()).toString('base64url').padEnd(43, 'y').slice(0, 43);
    const id = await store.createGuest(hash(token), hash(csrfFor(token)), recoveryHash(recoveryCode));
    return { id, token, recoveryCode };
  }
  const resetRates = () => db.query('DELETE FROM probe_billing.email_recovery_rate_limits');
  return { db, store, stripe, mails, mailState, request, guest, serve, resetRates };
}
const tokenFromMail = mail => mail.text.match(/#token=([A-Za-z0-9_-]{43})/)[1];
async function attach(f, guest, email) {
  const res = await f.request('recovery-email', { body: { email, consent: true }, token: guest.token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}
async function attachAndVerify(f, guest, email) {
  await attach(f, guest, email);
  const mail = f.mails.filter(m => m.to === email.toLowerCase() && /Confirm/.test(m.subject)).at(-1);
  assert.ok(mail, `verify mail for ${email}`);
  const res = await f.request('recovery-email/redeem',
    { body: { token: tokenFromMail(mail), cfToken: 'fixture' }, token: guest.token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}
const statusOf = (f, guest) => f.request('status', { method: 'GET', token: guest.token });

test('Brief G identity: enumeration shape, async mail, squat reclaim/expiry, replacement, quotas', async t => {
  const f = await fixture(t);

  // Enumeration: conflict vs success identical in response and status.
  const owner = await f.guest();
  await attachAndVerify(f, owner, 'Victim@Example.COM');
  assert.equal(f.mails.at(-1).to, 'victim@example.com'); // lowercased whole address
  const attacker = await f.guest();
  const conflict = await attach(f, attacker, 'victim@example.com');
  const fresh = await f.guest();
  const success = await attach(f, fresh, 'fresh@example.com');
  assert.deepEqual(conflict.body, success.body);
  const [attackerStatus, freshStatus] = [await statusOf(f, attacker), await statusOf(f, fresh)];
  assert.equal(attackerStatus.body.recoveryEmail, null);
  assert.equal(freshStatus.body.recoveryEmail, null);
  assert.equal(attackerStatus.body.recoveryEmailPending, true);
  assert.equal(freshStatus.body.recoveryEmailPending, true);
  assert.ok(!f.mails.some(m => m.to === 'victim@example.com' && /Confirm/.test(m.subject) &&
    m !== f.mails.find(x => x.to === 'victim@example.com')));

  // Async mail: response does not wait for the mailer.
  f.mailState.delayMs = 300;
  const slowGuest = await f.guest();
  const started = Date.now();
  await attach(f, slowGuest, 'slow@example.com');
  assert.ok(Date.now() - started < 250, 'attach waited for mail');
  assert.ok(!f.mails.some(m => m.to === 'slow@example.com'));
  await new Promise(r => setTimeout(r, 400));
  assert.ok(f.mails.some(m => m.to === 'slow@example.com'));
  f.mailState.delayMs = 0;

  // Mail failure is surfaced to the operator hook, not the caller.
  f.mailState.fail = true;
  const failGuest = await f.guest();
  const failed = await attach(f, failGuest, 'fail@example.com');
  assert.deepEqual(failed.body, { ok: true, verificationRequired: true });
  await tick(); await tick();
  assert.ok(f.mailState.failures.includes('verify'));
  f.mailState.fail = false;

  // Squat: unverified pending never blocks the inbox owner.
  await f.resetRates();
  const squatter = await f.guest();
  await attach(f, squatter, 'target@example.com');
  const squatterToken = tokenFromMail(f.mails.filter(m => m.to === 'target@example.com').at(-1));
  const victim = await f.guest();
  await attachAndVerify(f, victim, 'target@example.com');
  const squatterRedeem = await f.request('recovery-email/redeem',
    { body: { token: squatterToken, cfToken: 'fixture' }, token: squatter.token });
  assert.equal(squatterRedeem.status, 401);
  assert.equal((await statusOf(f, squatter)).body.recoveryEmailPending, false);

  // Expiry: pending older than 72h is gone and pruned.
  const expiring = await f.guest();
  await attach(f, expiring, 'expire@example.com');
  await f.db.query(`UPDATE probe_billing.guest_recovery_email_pending
    SET expires_at=now()-interval '1 hour' WHERE guest_id=$1`, [expiring.id]);
  assert.equal((await statusOf(f, expiring)).body.recoveryEmailPending, false);
  const pruned = await f.store.emailRecovery.pruneRetention();
  assert.ok(pruned.pending >= 1);

  // Replacement: old verified valid until new verified; prior
  // recovery links survive a later request; success notice sent.
  await f.resetRates();
  const replacer = await f.guest();
  await attachAndVerify(f, replacer, 'old@example.com');
  await attach(f, replacer, 'new@example.com');
  let status = await statusOf(f, replacer);
  assert.deepEqual(status.body.recoveryEmail, { maskedEmail: 'o•••@example.com', verified: true });
  assert.equal(status.body.recoveryEmailPending, true);
  assert.ok(!f.mails.some(m => m.to === 'old@example.com' && /changed/.test(m.subject)));
  const mailsBefore = f.mails.length;
  await f.request('recovery-email/request', { body: { email: 'new@example.com', cfToken: 'fixture' } });
  assert.equal(f.mails.length, mailsBefore, 'unverified replacement must not recover');
  await f.request('recovery-email/request', { body: { email: 'old@example.com', cfToken: 'fixture' } });
  const firstLink = tokenFromMail(f.mails.at(-1));
  await f.request('recovery-email/request', { body: { email: 'old@example.com', cfToken: 'fixture' } });
  const redeemed = await f.request('recovery-email/redeem',
    { body: { token: firstLink, cfToken: 'fixture' } });
  assert.equal(redeemed.status, 200, 'earlier link must survive a later request');
  assert.ok(f.mails.some(m => m.to === 'old@example.com' && /restored/.test(m.subject)),
    'recovery success notice');
  const newSession = redeemed.headers['set-cookie'][0].match(/__Host-probe_paid=([A-Za-z0-9_-]{43})/)[1];
  const verifyMail = f.mails.filter(m => m.to === 'new@example.com' && /Confirm/.test(m.subject)).at(-1);
  const verified = await f.request('recovery-email/redeem',
    { body: { token: tokenFromMail(verifyMail), cfToken: 'fixture' }, token: newSession });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.ok(f.mails.some(m => m.to === 'old@example.com' && /changed/.test(m.subject)),
    'change notice after verification');
  await f.resetRates();
  const beforeOld = f.mails.length;
  await f.request('recovery-email/request', { body: { email: 'old@example.com', cfToken: 'fixture' } });
  assert.equal(f.mails.length, beforeOld, 'old address no longer recovers');

  // Separate quotas: attach exhaustion does not block requests and
  // request exhaustion does not block attach.
  await f.resetRates();
  for (let i = 0; i < 3; i++) await attach(f, await f.guest(), 'quota@example.com');
  const quotaGuest = await f.guest();
  const quotaMails = f.mails.length;
  await attach(f, quotaGuest, 'quota@example.com');
  assert.equal(f.mails.length, quotaMails, 'attach quota spent');
  assert.equal((await statusOf(f, quotaGuest)).body.recoveryEmailPending, true,
    'rate-limited attach still generic pending');
  await f.request('recovery-email/request', { body: { email: 'new@example.com', cfToken: 'fixture' } });
  assert.equal(f.mails.length, quotaMails + 1, 'request quota is separate');
  await f.resetRates();
  for (let i = 0; i < 3; i++) {
    await f.request('recovery-email/request', { body: { email: 'new@example.com', cfToken: 'fixture' } });
  }
  const requestMails = f.mails.length;
  await f.request('recovery-email/request', { body: { email: 'new@example.com', cfToken: 'fixture' } });
  assert.equal(f.mails.length, requestMails, 'request quota spent');
  await attach(f, await f.guest(), 'still-works@example.com');
  assert.equal(f.mails.length, requestMails + 1, 'attach quota is separate');

  // Removal works while prepaid is disabled.
  const disabledPort = await f.serve({ staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid: { enabled: false } });
  const removed = await f.request('recovery-email/remove',
    { body: { removeRecoveryEmail: true }, token: owner.token, port: disabledPort });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await f.store.recoveryEmailStatus(owner.id)).recoveryEmail, null);
});

test('Brief G recovery code: old valid until new confirmed saved', async t => {
  const f = await fixture(t);
  const guest = await f.guest();
  let status = await statusOf(f, guest);
  assert.equal(status.body.recoveryCodeConfigured, false);
  assert.equal(status.body.recoveryCodePending, true);
  const pendingRestore = await f.request('restore-session',
    { body: { restore: true, recoveryCode: guest.recoveryCode, cfToken: 'fixture' } });
  assert.equal(pendingRestore.status, 401);
  const sessionConfirm = await f.request('recovery-code/confirm',
    { body: { confirmRecoveryCode: true }, token: guest.token });
  assert.equal(sessionConfirm.status, 200, JSON.stringify(sessionConfirm.body));
  status = await statusOf(f, guest);
  assert.equal(status.body.recoveryCodeConfigured, true);
  assert.equal(status.body.recoveryCodePending, false);
  // A guest with no code at all still has nothing to confirm.
  const codelessToken = 'c'.repeat(43);
  const codeless = await f.store.createGuest(hash(codelessToken), hash(csrfFor(codelessToken)));
  await assert.rejects(f.store.confirmRecoveryCode(codeless, hash(codelessToken)),
    /no_pending_recovery_code/);
  const staged = await f.request('recovery-code',
    { body: { replaceRecoveryCode: true }, token: guest.token });
  assert.equal(staged.status, 200);
  assert.equal(staged.body.pendingConfirmation, true);
  const newCode = staged.body.recoveryCode;
  const earlyNew = await f.request('restore-session',
    { body: { restore: true, recoveryCode: newCode, cfToken: 'fixture' } });
  assert.equal(earlyNew.status, 401, 'pending code must not restore yet');
  // 409 shape: existing session blocks restore, code not consumed.
  const blocked = await f.request('restore-session',
    { body: { restore: true, recoveryCode: guest.recoveryCode, cfToken: 'fixture' }, token: guest.token });
  assert.equal(blocked.status, 409);
  const oldRestore = await f.request('restore-session',
    { body: { restore: true, recoveryCode: guest.recoveryCode, cfToken: 'fixture' } });
  assert.equal(oldRestore.status, 200, 'old code valid until confirmation');
  const session = oldRestore.headers['set-cookie'][0].match(/__Host-probe_paid=([A-Za-z0-9_-]{43})/)[1];
  const confirmed = await f.request('recovery-code/confirm',
    { body: { confirmRecoveryCode: true }, token: session });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const staleOld = await f.request('restore-session',
    { body: { restore: true, recoveryCode: guest.recoveryCode, cfToken: 'fixture' } });
  assert.equal(staleOld.status, 401, 'old code dies on confirmation');
  const newRestore = await f.request('restore-session',
    { body: { restore: true, recoveryCode: newCode, cfToken: 'fixture' } });
  assert.equal(newRestore.status, 200);
  // Confirm is retryable after a lost response: confirming again
  // with nothing pending is a no-op, not a 409 dead end.
  const newSession = newRestore.headers['set-cookie'][0]
    .match(/__Host-probe_paid=([A-Za-z0-9_-]{43})/)[1];
  const reconfirmed = await f.request('recovery-code/confirm',
    { body: { confirmRecoveryCode: true }, token: newSession });
  assert.equal(reconfirmed.status, 200, JSON.stringify(reconfirmed.body));
});

test('new prepaid sessions require a confirmed recovery code; existing codes are grandfathered', async t => {
  const f = await fixture(t);
  let purchases = 0;
  let reservations = 0;
  f.store.preparePackPurchase = async guestId => {
    purchases++;
    const purchase = { id: randomUUID(), guest_id: guestId, state: 'ready',
      checkout_id: 'cs_fixture', checkout_url: 'https://checkout.stripe.com/fixture', credits: 100, selected_country: 'AU' };
    f.stripe.checkout.sessions.retrieve = async id => ({ id, livemode: false, mode: 'payment',
      status: 'open', url: purchase.checkout_url, billing_address_collection: 'required',
      metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '100' } });
    return purchase;
  };
  f.store.reserveCredit = async () => { reservations++; };
  const created = await f.request('session', { body: { cfToken: 'fixture' } });
  assert.equal(created.status, 201);
  const token = created.headers['set-cookie'][0].match(/__Host-probe_paid=([A-Za-z0-9_-]{43})/)[1];
  const guest = { token };
  const status = await statusOf(f, guest);
  assert.equal(status.body.recoveryCodeConfigured, false);
  assert.equal(status.body.recoveryCodePending, true);
  const packBody = { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
    termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' };
  const captureBody = { action: 'metadata', requestKey: randomUUID(), url: 'https://example.com/alice' };
  for (const [endpoint, body] of [['pack', packBody], ['capture', captureBody]]) {
    const result = await f.request(endpoint, { body, token });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, 'recovery_code_required');
  }
  assert.equal(purchases, 0);
  assert.equal(reservations, 0);
  assert.equal((await f.request('restore-session',
    { body: { restore: true, recoveryCode: created.body.recoveryCode, cfToken: 'fixture' } })).status, 401);
  assert.equal((await f.request('recovery-code/confirm',
    { body: { confirmRecoveryCode: true }, token })).status, 200);
  assert.equal((await statusOf(f, guest)).body.recoveryCodeConfigured, true);
  assert.equal((await f.request('pack', { body: packBody, token })).status, 200);
  assert.equal((await f.request('capture', { body: {}, token })).body.error, 'invalid_capture_request');
  assert.equal(purchases, 1);
  const restored = await f.request('restore-session',
    { body: { restore: true, recoveryCode: created.body.recoveryCode, cfToken: 'fixture' } });
  assert.equal(restored.status, 200);

  const old = await f.guest();
  await f.db.query(`UPDATE probe_billing.guests SET recovery_code_hash=pending_recovery_code_hash,
    recovery_code_created_at=pending_recovery_code_created_at,
    pending_recovery_code_hash=NULL,pending_recovery_code_created_at=NULL WHERE id=$1`, [old.id]);
  assert.equal((await f.request('pack', { body: packBody, token: old.token })).status, 200);
  assert.equal((await f.request('capture', { body: {}, token: old.token })).body.error, 'invalid_capture_request');
  assert.equal(purchases, 2);
});

test('Brief G consent pin: rate card must match v3 (100 credits, balance cap)', t => {
  const directory = path.join(__dirname, '..', 'billing-private', `fixture-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cardPath = path.join(directory, 'rates.json');
  const sites = require('../sites.json').filter(site => site.sourceId === 'quora');
  const sources = sites.map(site => ({ sourceId: site.sourceId, mode: 'http',
    hosts: [new URL(site.url.replaceAll('{}', 'probe')).hostname] }));
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_PREPAID_ENABLED: '1', STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', DATABASE_URL: 'postgres://fixture',
    ZYTE_API_KEY: 'fixture',
    RESEND_API_KEY: 'fixture', RESEND_FROM: 'probe@example.test',
    RESEND_TO: 'operator@example.test', PAID_PREPAID_MIGRATIONS_VERIFIED: '1',
    PAID_ORIGIN: 'https://probe-staging.onrender.com', TURNSTILE_SECRET: 'fixture',
    TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com', PAID_RATE_CONFIG_PATH: cardPath };
  for (const [card, enabled] of [
    [{ prepaidCreditsPerPack: 50, prepaidCapMode: 'balance', prepaidNewGuestMaxPacks24h: 2 }, false],
    [{ prepaidCreditsPerPack: 100, prepaidCapMode: 'lifetime', prepaidNewGuestMaxPacks24h: 2 }, false],
    [{ prepaidCreditsPerPack: 100, prepaidCapMode: 'period', prepaidNewGuestMaxPacks24h: 2 }, false],
    [{ prepaidCreditsPerPack: 100, prepaidCapMode: 'balance', prepaidNewGuestMaxPacks24h: 2 }, true],
  ]) {
    fs.writeFileSync(cardPath, JSON.stringify({ ...card, sources }));
    const config = loadPrepaidConfig(env, true, sites);
    assert.equal(config.enabled, enabled, JSON.stringify(card));
    if (enabled) {
      assert.equal(config.creditsPerPack, 100);
      assert.equal(config.capMode, 'balance');
    }
  }
});

test('Brief G pack route: explicit consent and fresh Turnstile before checkout', async t => {
  const token = 'p'.repeat(43);
  let purchases = 0;
  const store = {
    async authenticate() { return { id: 'guest-fixture', currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' }; },
    async preparePackPurchase(guestId) {
      purchases++;
      const purchase = { id: randomUUID(), guest_id: guestId, state: 'ready',
        checkout_id: 'cs_fixture', checkout_url: 'https://checkout.stripe.com/fixture', credits: 100, selected_country: 'AU' };
      stripe.checkout.sessions.retrieve = async id => ({ id, livemode: false, mode: 'payment',
        status: 'open', url: purchase.checkout_url, billing_address_collection: 'required',
        metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '100' } });
      return purchase;
    },
  };
  const stripe = { checkout: { sessions: { async retrieve() {
    throw new Error('test must configure a saved checkout before reuse');
  } } } };
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid };
  const handler = createBillingHandler({ config, store, stripe, env: {},
    notifyOperator: async () => {},
    verifyToken: async value => value === 'fixture' });
  const server = http.createServer((req, res) =>
    void handler(new URL(req.url, 'http://localhost').pathname, req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = body => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port,
      path: '/api/paid/pack', method: 'POST',
      headers: { origin: prepaid.origin, cookie: `${COOKIE}=${token}`,
        'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  assert.equal((await call({ cfToken: 'fixture', country: 'AU' })).status, 403);
  const consent = { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
    termsRevision: PREPAID_TERMS_REVISION, country: 'AU' };
  assert.equal((await call(consent)).status, 403);
  for (const stale of [{ consentVersion: 'prepaid-credits-v3' }, { termsRevision: '2000-01-01' },
    { termsRevision: undefined }]) {
    assert.equal((await call({ ...consent, cfToken: 'fixture', ...stale })).body.error,
      'explicit_prepaid_consent_required');
  }
  assert.equal(purchases, 0);
  const ok = await call({ ...consent, cfToken: 'fixture' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.url, 'https://checkout.stripe.com/fixture');
  assert.equal(ok.body.creditsPerPack, 100);
  assert.equal(purchases, 1);
});

test('Brief G pack UI and prepaid-only terms are wired in the panel', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  for (const id of ['paidPack', 'paidPackTerms', 'paidPackConsent', 'paidBuyPack', 'paidConfirmCode']) {
    assert.ok(index.includes(`id="${id}"`), id);
  }
  assert.match(script, /api\('pack', \{ consent: true,/);
  assert.match(script, /consentVersion: config\.prepaid\.consentVersion,\s+termsRevision: config\.prepaid\.termsRevision, cfToken/);
  assert.match(script, /paidPackTerms'\)\.textContent = config\.prepaid\.consentText/);
  assert.match(script, /element\('paidTerms'\)\.hidden = prepaidOnly/);
  assert.match(script, /element\('paidCheckTermsDetails'\)\.hidden = prepaidOnly/);
  assert.doesNotMatch(script, /redeemRecoveryEmailLink\(\);\s*\n\s*\} catch/);
});

test('the draft Terms revision is pinned to the Terms content', () => {
  const terms = fs.readFileSync(path.join(__dirname, '..', 'terms.html'), 'utf8').replace(/\r\n/g, '\n');
  const body = terms.match(/<main[\s\S]*<\/main>/)[0];
  assert.equal(createHash('sha256').update(body).digest('hex'), PREPAID_TERMS_SHA256);
  const revision = new Date(`${body.match(/Draft revision: ([^.]+)\./)[1]} UTC`);
  assert.equal(revision.toISOString().slice(0, 10), PREPAID_TERMS_REVISION);
  assert.match(body, /Not in effect pending operator and legal approval/);
});

test('consent contracts pin their versions and text', () => {
  const digest = text => createHash('sha256').update(text).digest('hex');
  assert.equal(PREPAID_CONSENT_VERSION, 'prepaid-credits-v4');
  assert.equal(digest(PREPAID_CONSENT_TEXT), '092baeb81a35efcda8d57094f903e5ec1aad414adfa39e441e72506676b0f15f');
  assert.equal(CONSENT_VERSION, 'sandbox-usd-equal-share-v1');
  assert.equal(digest(CONSENT_TEXT), '7a80ef90123ff76601bdcfe02113d822e4665229e86024c7f8d2ba58b24a7701');
});

test('Brief G /recover: script inventory, fragment first, explicit confirm only', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'recover.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'recover.js'), 'utf8');
  const sources = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(sources, ['/recover.min.js?v=1']);
  assert.doesNotMatch(html, /https?:\/\//, 'no third-party references in recover.html');
  assert.match(html, /id="recoverConfirm" disabled/);
  // Fragment cleared at the top, before any fetch or Turnstile load.
  assert.ok(script.indexOf('replaceState') < script.indexOf('fetch('));
  assert.ok(script.indexOf('replaceState') < script.indexOf('challenges.cloudflare.com'));
  // Redeem only inside the click handler.
  assert.ok(script.indexOf("addEventListener('click'") < script.indexOf('recovery-email/redeem'));
  assert.match(script, /existing_session_present/);
  assert.match(script, /link was not used/);
  // Served page and headers.
  const res = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; },
    end(b) { this.body = b || ''; } };
  serveRequestPath(res, '/recover');
  assert.equal(res.statusCode, 200);
  assert.match(String(res.body), /Confirm recovery link/);
  const headers = {};
  setSecurityHeaders({ setHeader: (k, v) => { headers[k] = v; } }, '/recover');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.doesNotMatch(headers['Content-Security-Policy'], /fonts\.googleapis/);
  assert.match(headers['Content-Security-Policy'], /default-src 'none'/);
});

test('Brief G suppression: URL candidates, paid fail-closed, free warn', async t => {
  const previousStaging = process.env.PROBE_STAGING;
  process.env.PROBE_STAGING = '1';
  t.after(() => {
    if (previousStaging === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previousStaging;
  });
  const sites = [
    { name: 'Fixture', sourceId: 'fixture', url: 'https://example.com/@{}' },
    { name: 'Sub', sourceId: 'sub', url: 'https://{}.example.net/' },
    { name: 'Query', sourceId: 'query', apiUrl: 'https://api.example.org/u?name={}' },
  ];
  assert.ok(urlSuppressionCandidates('https://example.com/@alice', sites)
    .some(c => c.username === 'alice' && c.sourceId === 'fixture'));
  assert.ok(urlSuppressionCandidates('https://alice.example.net/', sites)
    .some(c => c.username === 'alice' && c.sourceId === 'sub'));
  assert.ok(urlSuppressionCandidates('https://api.example.org/u?name=alice', sites)
    .some(c => c.username === 'alice' && c.sourceId === 'query'));
  assert.ok(urlSuppressionCandidates('https://unknown.example.org/people/alice', sites)
    .some(c => c.username === 'alice' && c.sourceId === null));

  const token = 's'.repeat(43);
  async function paidCall(suppression, endpoint, body) {
    let reservations = 0;
    const store = {
      async authenticate() { return { id: 'guest-fixture', currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' }; },
      async reserveCredit() { reservations++; },
      async enqueue() { reservations++; },
    };
    const config = { staging: true, identity: TEST_IDENTITY, enabled: true, origin: prepaid.origin, prepaid,
      rates: [{ sourceId: 'fixture', source: 'Fixture', hosts: ['example.com'], maximumMicros: 3000 }] };
    const handler = createBillingHandler({ config, sites, store, stripe: {}, env: {}, suppression });
    const server = http.createServer((req, res) =>
      void handler(new URL(req.url, 'http://localhost').pathname, req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const result = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port,
        path: `/api/paid/${endpoint}`, method: 'POST',
        headers: { origin: prepaid.origin, cookie: `${COOKIE}=${token}`,
          'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    return { ...result, reservations };
  }
  const suppressed = { suppressionConfigured: () => true,
    isSuppressed: username => username.toLowerCase() === 'alice' };
  const unconfigured = { suppressionConfigured: () => false, isSuppressed: () => false };
  const urlPin = await paidCall(suppressed, 'capture',
    { url: 'https://example.com/@alice', requestKey: randomUUID(), action: 'metadata' });
  assert.equal(urlPin.status, 403);
  assert.equal(urlPin.body.error, 'suppressed');
  assert.equal(urlPin.reservations, 0);
  for (const [endpoint, body] of [
    ['capture', { sourceId: 'fixture', username: 'bob', requestKey: randomUUID(), action: 'metadata' }],
    ['capture', { url: 'https://example.com/@bob', requestKey: randomUUID(), action: 'metadata' }],
    ['jobs', { sourceId: 'fixture', username: 'bob', requestKey: randomUUID() }],
  ]) {
    const blocked = await paidCall(unconfigured, endpoint, body);
    assert.equal(blocked.status, 503, endpoint);
    assert.equal(blocked.body.error, endpoint === 'jobs' ? 'paid_disabled' : 'suppression_unconfigured');
    assert.equal(blocked.reservations, 0);
  }

  // Free capture: suppressed refused; unconfigured warns and proceeds.
  const { SITES } = require('../lib/config');
  const auto = SITES.find(s => !s.defunct && !s.undetectable);
  const { Readable } = require('node:stream');
  async function freeCall(suppression, logger) {
    const req = Readable.from([JSON.stringify({ name: auto.name, username: 'alice' })]);
    req.method = 'POST'; req.socket = { remoteAddress: '127.0.0.1' };
    let status; let out = '';
    const res = { writeHead: s => { status = s; }, end: b => { out = b || ''; } };
    let fetches = 0;
    await handleFreeCapture(req, res, { skipRateLimit: true, suppression, logger,
      transport: async () => { fetches++; return { status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<title>alice</title><meta name="description" content="alice">', truncated: false }; } });
    return { status, body: JSON.parse(out), fetches };
  }
  const freeSuppressed = await freeCall(suppressed, console);
  assert.equal(freeSuppressed.status, 403);
  assert.equal(freeSuppressed.fetches, 0);
  handleFreeCapture.warnedUnconfigured = false;
  const warnings = [];
  const freeUnconfigured = await freeCall(unconfigured, { warn: m => warnings.push(m) });
  assert.equal(freeUnconfigured.status, 200);
  assert.equal(freeUnconfigured.fetches, 1);
  assert.ok(warnings.some(m => /without a configured suppression list/.test(m)));
});

test('Brief G queued jobs and scrub: claim suppression, residual fields, retention', async t => {
  const f = await fixture(t);
  const terms = hash('terms');
  async function queuedJob(username) {
    const guest = await f.guest();
    const id = randomUUID();
    await f.db.query('UPDATE probe_billing.guests SET reserved_micros=3000 WHERE id=$1', [guest.id]);
    await f.db.query(`INSERT INTO probe_billing.jobs
      (id,guest_id,request_key,source,username,target_url,rate,terms_hash,reservation_micros,state)
      VALUES($1,$2,$1,'Fixture',$3,'https://example.com/x','{"sourceId":"fixture"}',$4,3000,'queued')`,
    [id, guest.id, username, terms]);
    return { guest, id };
  }
  for (const checker of [
    { suppressionConfigured: () => true, isSuppressed: () => true },
    { suppressionConfigured: () => false, isSuppressed: () => false },
  ]) {
    const { guest, id } = await queuedJob('alice');
    const store = new Store(f.store.pool, { suppression: checker });
    assert.equal(await store.claimJob({ termsHash: terms }), null);
    const job = (await f.db.query('SELECT state FROM probe_billing.jobs WHERE id=$1', [id])).rows[0];
    assert.equal(job.state, 'cancelled');
    const row = (await f.db.query('SELECT reserved_micros FROM probe_billing.guests WHERE id=$1',
      [guest.id])).rows[0];
    assert.equal(String(row.reserved_micros), '0', 'reservation refunded');
  }

  // Scrub: residual source/rate/dispatch evidence and checkout URLs.
  const guest = await f.guest();
  const jobId = randomUUID();
  await f.db.query(`INSERT INTO probe_billing.jobs
    (id,guest_id,request_key,source,username,target_url,result,rate,terms_hash,reservation_micros,state,created_at,finished_at)
    VALUES($1,$2,$1,'Fixture','alice','https://example.com/@alice','{}','{"sourceId":"fixture"}',$3,3000,'settled',
      now()-interval '10 days',now()-interval '9 days')`, [jobId, guest.id, terms]);
  await f.db.query(`INSERT INTO probe_billing.attempts(id,job_id,state,dispatch_evidence)
    VALUES($1,$2,'response','{"domain":"example.com"}')`, [randomUUID(), jobId]);
  const setupId = randomUUID();
  await f.db.query(`INSERT INTO probe_billing.setups
    (id,guest_id,state,consent_version,terms_hash,checkout_url,created_at)
    VALUES($1,$2,'confirmed','v1',$3,'https://checkout.stripe.com/secret',now()-interval '10 days')`,
  [setupId, guest.id, terms]);
  const counts = await f.store.scrubExpiredJobs();
  assert.ok(counts.terminal >= 1);
  assert.ok(counts.checkoutUrls >= 1);
  const job = (await f.db.query('SELECT source,rate,username FROM probe_billing.jobs WHERE id=$1',
    [jobId])).rows[0];
  assert.equal(job.source, 'scrubbed');
  assert.deepEqual(job.rate, {});
  assert.equal(job.username, null);
  const attempt = (await f.db.query(
    'SELECT dispatch_evidence FROM probe_billing.attempts WHERE job_id=$1', [jobId])).rows[0];
  assert.equal(attempt.dispatch_evidence, null);
  const setup = (await f.db.query('SELECT checkout_url FROM probe_billing.setups WHERE id=$1',
    [setupId])).rows[0];
  assert.equal(setup.checkout_url, null);
});
