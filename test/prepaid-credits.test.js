'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../lib/billing/store');
const { PREPAID_CONSENT_VERSION,
  PREPAID_CONSENT_TEXT,
  PREPAID_TERMS_REVISION, prepaidConsentHash } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash } = require('../lib/routes/billing');
const { chooseCapturePath, DuplicateGuard } = require('../lib/credit-capture');

const hashOf = value => createHash('sha256').update(value).digest('hex');
const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};
const prepaid = { enabled: true, identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES,
  consentVersion: PREPAID_CONSENT_VERSION, consentText: PREPAID_CONSENT_TEXT, creditsPerPack: 50,
  packPriceCents: 500, capCents: 1200, capMode: 'lifetime', newGuestMaxPacks24h: 2,
  origin: 'https://staging.example.test' };

async function fixtureDb(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fs.readdir(directory)).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  for (const file of migrations) await db.exec(await fs.readFile(path.join(directory, file), 'utf8'));
  const client = {
    release() {},
    async query(sql, values) {
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\\s*SELECT/i.test(sql) ? result.rows.length
        : result.affectedRows ?? result.rows.length };
    },
  };
  // PGlite is one connection; serialize transactions the way the
  // guest row lock serializes separate pool clients in production.
  let queue = Promise.resolve();
  const pool = { query: client.query, async connect() {
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    const prior = queue;
    queue = prior.then(() => mine);
    await prior;
    return { query: client.query, release: () => release() };
  } };
  return { db, store: new Store(pool) };
}
async function grantPack(store, guestId, eventId = `evt_${randomUUID()}`) {
  const purchase = await store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' });
  await store.packReady(purchase.id, { id: `cs_${purchase.id}`, url: 'https://checkout.stripe.com/x' });
  const checkout = { id: `cs_${purchase.id}`, amount_total: 500, customer_details: { address: { country: 'AU' } },
    metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '50' } };
  const intent = { id: `pi_${purchase.id}`, amount: 500 };
  const result = await store.grantPack({ id: eventId, type: 'checkout.session.completed' }, checkout, intent, prepaid);
  return { purchase, checkout, intent, result };
}

test('each purchase records server-derived consent evidence that retries never rewrite', async t => {
  const { db, store } = await fixtureDb(t);
  const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
  const evidence = async id => (await db.query(`SELECT consent_hash, terms_revision, consented_at
    FROM probe_billing.credit_purchases WHERE id=$1`, [id])).rows[0];

  const purchase = await store.preparePackPurchase(guestId, { ...prepaid, consentHash: 'client-supplied' },
    null, { country: 'AU' });
  const original = await evidence(purchase.id);
  assert.equal(original.consent_hash, prepaidConsentHash(prepaid));
  assert.equal(original.terms_revision, PREPAID_TERMS_REVISION);
  assert.ok(original.consented_at);

  assert.equal((await store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' })).id, purchase.id);
  await assert.rejects(store.preparePackPurchase(guestId, { ...prepaid, consentText: 'changed' },
    null, { country: 'AU' }),
    /pack_purchase_pending_operator_review/);
  await assert.rejects(store.preparePackPurchase(guestId, { ...prepaid, consentText: undefined },
    null, { country: 'AU' }),
    /prepaid_consent_required/);
  assert.deepEqual(await evidence(purchase.id), original);

  // A row from before the migration is neither backfilled nor reused.
  await db.query(`UPDATE probe_billing.credit_purchases
    SET consent_hash=NULL, terms_revision=NULL, consented_at=NULL WHERE id=$1`, [purchase.id]);
  await assert.rejects(store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' }),
    /pack_purchase_pending_operator_review/);
  assert.deepEqual(await evidence(purchase.id), { consent_hash: null, terms_revision: null, consented_at: null });
  await assert.rejects(db.query('UPDATE probe_billing.credit_purchases SET terms_revision=$2 WHERE id=$1',
    [purchase.id, PREPAID_TERMS_REVISION]), /credit_purchases_consent_evidence/);
});

test('prepaid ledger: grant once, reserve/settle/refund, used key, stale release, revoke', async t => {
  const { db, store } = await fixtureDb(t);
  const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));

  const { purchase, checkout, intent, result } = await grantPack(store, guestId, 'evt_fixture_1');
  assert.equal(purchase.consent_version, PREPAID_CONSENT_VERSION);
  const consent = (await db.query('SELECT consent_version, consent_at FROM probe_billing.credit_accounts WHERE guest_id=$1',
    [guestId])).rows[0];
  assert.equal(consent.consent_version, PREPAID_CONSENT_VERSION);
  assert.ok(consent.consent_at);
  assert.equal(result.granted, true);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 50);
  // Duplicate webhook grants once.
  const again = await store.grantPack({ id: 'evt_fixture_1', type: 'checkout.session.completed' }, checkout, intent, prepaid);
  assert.equal(again.granted, false);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 50);

  const key1 = randomUUID();
  await store.reserveCredit(guestId, key1, 1, prepaid);
  assert.deepEqual(await store.creditStatus(guestId),
    { balanceCredits: 49, reservedCredits: 1, consentVersion: PREPAID_CONSENT_VERSION, packPurchase: null });
  // Used request key refused before any fetch, whatever the target.
  await assert.rejects(store.reserveCredit(guestId, key1, 1, prepaid), /request_key_used/);
  await store.settleCredit(guestId, key1);
  assert.equal((await store.creditStatus(guestId)).reservedCredits, 0);
  await assert.rejects(store.reserveCredit(guestId, key1, 1, prepaid), /request_key_used/);

  const key2 = randomUUID();
  await store.reserveCredit(guestId, key2, 1, prepaid);
  await store.refundCredit(guestId, key2);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 49);

  // Stale reservation released by recovery.
  const key3 = randomUUID();
  await store.reserveCredit(guestId, key3, 1, prepaid);
  await db.query(`UPDATE probe_billing.credit_reservations
    SET created_at=now()-interval '20 minutes' WHERE request_key=$1`, [key3]);
  assert.equal(await store.releaseStaleReservations(15), 1);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 49);

  // Tiered pricing: reserve 2, refund 1 when regular, settle 1.
  const key4 = randomUUID();
  await store.reserveCredit(guestId, key4, 2, prepaid);
  await store.refundCreditPartial(guestId, key4, 1);
  await store.settleCredit(guestId, key4);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 48);
  await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=49 WHERE guest_id=$1', [guestId]);

  // No username/URL/source stored in credit tables.
  const columns = (await db.query(`SELECT table_name,column_name FROM information_schema.columns
    WHERE table_schema='probe_billing' AND table_name LIKE 'credit_%'`)).rows;
  assert.ok(!columns.some(c => /username|url|source/.test(c.column_name) && c.column_name !== 'checkout_url'));

  // Refund webhook removes matching credits (clamped at zero).
  const revoked = await store.revokePackCredits(
    { id: 'evt_fixture_refund', type: 'charge.refunded' }, intent.id, 'refund');
  assert.equal(revoked.removedCredits, 49);
  assert.equal(revoked.shortfallCredits, 1);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 0);
  assert.equal(purchase.credits, 50);
});

test('prepaid ledger: concurrent reserves cannot overspend; disabled flag refuses', async t => {
  const { store } = await fixtureDb(t);
  const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
  await grantPack(store, guestId);
  // Drain to 1 credit, then race two reserves for it.
  await store.reserveCredit(guestId, randomUUID(), 49, prepaid);
  const outcomes = await Promise.allSettled([
    store.reserveCredit(guestId, randomUUID(), 1, prepaid),
    store.reserveCredit(guestId, randomUUID(), 1, prepaid),
  ]);
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(o => o.status === 'rejected' &&
    /insufficient_credits/.test(o.reason.message)).length, 1);
  const status = await store.creditStatus(guestId);
  assert.ok(status.balanceCredits >= 0);

  await assert.rejects(store.reserveCredit(guestId, randomUUID(), 1, { enabled: false }),
    /prepaid_disabled/);
  await assert.rejects(store.preparePackPurchase(guestId, { enabled: false }), /prepaid_disabled/);
});

test('capture path table and duplicate guard', () => {
  const diigo = { sourceId: 'diigo', name: 'diigo', url: 'https://www.diigo.com/profile/{}',
    apiUrl: 'https://www.diigo.com/interact_api/load_profile_info?name={}' };
  const profile = { sourceId: 'fixture', name: 'Fixture', url: 'https://example.com/{}' };
  const rate = { sourceId: 'diigo' };
  assert.equal(chooseCapturePath(diigo, rate), 'regular');
  assert.equal(chooseCapturePath(profile, { sourceId: 'fixture' }), 'zyte');
  assert.equal(chooseCapturePath(profile, null), 'regular');
  assert.equal(chooseCapturePath(null, null), 'regular');

  const guard = new DuplicateGuard('fixture-secret');
  const first = guard.claim('guest', 'metadata', 'url:https://example.com/a');
  assert.ok(first);
  assert.equal(guard.claim('guest', 'metadata', 'url:https://example.com/a'), null);
  assert.ok(guard.claim('guest', 'screenshot', 'url:https://example.com/a'));
  first.fail();
  // A failed capture cools down instead of freeing the target at once.
  assert.equal(guard.claim('guest', 'metadata', 'url:https://example.com/a'), null);
  const releasable = new DuplicateGuard('fixture-secret');
  const claim = releasable.claim('guest', 'metadata', 'url:https://example.com/a');
  claim.release();
  assert.ok(releasable.claim('guest', 'metadata', 'url:https://example.com/a'));
});

/* Endpoint tests through the handler with a fake store/transport. */
const site = { name: 'Fixture', sourceId: 'fixture', url: 'https://example.com/{}',
  checkMethod: 'message', positiveMsg: 'profile-marker', errorMsg: 'user not found' };
const HTML = '<title>Alice profile</title><meta name="description" content="About Alice">profile-marker';
function fakeStore(balance) {
  const token = 'a'.repeat(43);
  const state = { balance, settled: 0, refunded: 0, reserved: 0, usedKeys: new Set() };
  const store = {
    async authenticate() {
      return { id: 'guest-1', currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' };
    },
    async status() { return { state: 'new', jobs: [] }; },
    async creditStatus() { return { balanceCredits: state.balance, reservedCredits: 0 }; },
    async reserveCredit(id, key, credits) {
      if (state.usedKeys.has(key)) { const e = new Error('request_key_used'); e.publicCode = 'request_key_used'; e.status = 409; throw e; }
      if (state.balance < credits) { const e = new Error('insufficient_credits'); e.publicCode = 'insufficient_credits'; e.status = 402; throw e; }
      state.usedKeys.add(key); state.balance -= credits; state.reserved++; state.reservedCredits = credits;
    },
    async refundCreditPartial(id, key, credits) { state.balance += credits; state.partialRefunds = (state.partialRefunds || 0) + credits; },
    async settleCredit() { state.settled++; },
    async refundCredit() { state.refunded++; state.balance += state.reservedCredits || 1; },
  };
  return { store, state, token };
}
async function captureServer(t, store, options = {}) {
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: options.rates || [],
    prepaid };
  const handler = createBillingHandler({ config, sites: options.sites || [site], store, stripe: {}, suppression: { suppressionConfigured: () => true, isSuppressed: () => false }, ...options.handler });
  const server = http.createServer((req, res) => { void handler(new URL(req.url, 'http://localhost').pathname, req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return body => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/paid/capture', method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: prepaid.origin,
        Cookie: `${COOKIE}=${options.token}`, 'X-Probe-CSRF': csrfFor(options.token) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('capture endpoint: success charges one, failures charge nothing, no credits no fetch', async t => {
  let fetches = 0;
  const transport = async url => {
    fetches++;
    if (url.pathname === '/missing') return { status: 404, headers: { 'content-type': 'text/html' }, body: HTML };
    if (url.pathname === '/challenge') return { status: 200, headers: { 'content-type': 'text/html' }, body: '<title>Just a moment</title>user not found' };
    if (url.pathname === '/empty') return { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>profile-marker</html>' };
    if (url.pathname === '/redir-private') return { status: 302, headers: { location: 'http://127.0.0.1/admin' }, body: '' };
    if (url.pathname === '/large') return { status: 200, headers: { 'content-type': 'text/html' }, body: HTML + 'x'.repeat(600000), truncated: true };
    return { status: 200, headers: { 'content-type': 'text/html' }, body: HTML };
  };
  const { store, state, token } = fakeStore(10);
  const capture = await captureServer(t, store, { token, handler: { captureTransport: transport } });
  const call = extra => capture({ action: 'metadata', requestKey: randomUUID(), ...extra });

  const ok = await call({ url: 'https://example.com/alice' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.metadata.title, 'Alice profile');
  assert.equal(ok.body.path, 'regular');
  assert.equal(state.settled, 1);
  assert.equal(state.balance, 9);
  // Duplicate target within 5 minutes refused, no fetch, no charge.
  const dup = await call({ url: 'https://example.com/alice' });
  assert.equal(dup.body.error, 'duplicate_capture');
  assert.equal(state.balance, 9);

  for (const [body, error] of [
    [{ url: 'https://example.com/missing' }, 'capture_upstream_status'],
    [{ sourceId: 'fixture', username: 'challenge' }, 'capture_not_profile'],
    [{ url: 'https://example.com/empty' }, 'capture_no_metadata'],
    [{ url: 'https://example.com/redir-private' }, 'capture_forbidden_url'],
  ]) {
    const before = state.balance;
    const res = await call(body);
    assert.equal(res.body.error, error, JSON.stringify(body));
    assert.equal(state.balance, before, JSON.stringify(body));
  }
  const large = await call({ url: 'https://example.com/large' });
  assert.equal(large.status, 200);

  const broke = fakeStore(1);
  const brokeCapture = await captureServer(t, broke.store,
    { token: broke.token, handler: { captureTransport: transport } });
  const fetchesBefore = fetches;
  const refused = await brokeCapture({ action: 'metadata', requestKey: randomUUID(),
    url: 'https://example.com/carol' });
  assert.equal(refused.body.error, 'insufficient_credits');
  assert.equal(fetches, fetchesBefore);
});

test('capture endpoint: rate-card profile pin uses Zyte path', async t => {
  const { store, state, token } = fakeStore(3);
  let zyteCalls = 0;
  const capture = await captureServer(t, store, { token,
    rates: [{ sourceId: 'fixture', source: 'Fixture', mode: 'http', hosts: ['example.com'] }],
    handler: { captureZyteFetch: async () => {
      zyteCalls++;
      return { status: 200, headers: { 'content-type': 'text/html' }, body: HTML, url: 'https://example.com/alice' };
    } } });
  const res = await capture({ action: 'metadata', requestKey: randomUUID(),
    sourceId: 'fixture', username: 'alice' });
  assert.equal(res.status, 200);
  assert.equal(res.body.path, 'zyte');
  assert.equal(zyteCalls, 1);
  assert.equal(res.body.creditsCharged, 2);
  assert.equal(state.balance, 1);
  assert.equal(state.settled, 1);
});

test('failed subdomain capture does not log the username or target hostname', async t => {
  const { store, state, token } = fakeStore(3);
  const subdomain = { ...site, sourceId: 'subdomain-fixture', url: 'https://{}.example.com/' };
  const username = 'privatefixture';
  const target = `https://${username}.example.com/`;
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  t.after(() => { console.error = originalError; });
  const capture = await captureServer(t, store, {
    token, sites: [subdomain],
    rates: [{ sourceId: subdomain.sourceId, hosts: ['example.com'] }],
    handler: { captureZyteFetch: async () => ({
      status: 404, headers: { 'content-type': 'text/html' }, body: '', url: target,
    }) },
  });
  const result = await capture({ action: 'metadata', requestKey: randomUUID(),
    sourceId: subdomain.sourceId, username });
  assert.equal(result.body.error, 'capture_upstream_status');
  assert.equal(state.refunded, 1);
  assert.deepEqual(logged, ['[billing:capture] ALERT refunded_but_billed; details withheld.']);
  assert.doesNotMatch(logged.join('\n'), /privatefixture|example\.com/);
});

test('refund failure does not log the subdomain target', async t => {
  const { store, token } = fakeStore(3);
  store.refundCredit = async () => { throw new Error('refund failed'); };
  const subdomain = { ...site, sourceId: 'subdomain-fixture', url: 'https://{}.example.com/' };
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  t.after(() => { console.error = originalError; });
  const capture = await captureServer(t, store, {
    token, sites: [subdomain],
    rates: [{ sourceId: subdomain.sourceId, hosts: ['example.com'] }],
    handler: { captureZyteFetch: async () => ({
      status: 404, headers: { 'content-type': 'text/html' }, body: '',
      url: 'https://privatefixture.example.com/',
    }) },
  });
  const result = await capture({ action: 'metadata', requestKey: randomUUID(),
    sourceId: subdomain.sourceId, username: 'privatefixture' });
  assert.equal(result.body.error, 'capture_upstream_status');
  assert.deepEqual(logged, [
    '[billing:capture] ALERT capture_refund_failed; details withheld.',
    '[billing:capture] ALERT refunded_but_billed; details withheld.',
  ]);
  assert.doesNotMatch(logged.join('\n'), /privatefixture|example\.com/);
});

test('capture endpoint: client disconnect before write refunds', async t => {
  const { store, state, token } = fakeStore(2);
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid };
  const handler = createBillingHandler({ config, sites: [site], store, stripe: {},
    suppression: { suppressionConfigured: () => true, isSuppressed: () => false },
    captureTransport: async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      return { status: 200, headers: { 'content-type': 'text/html' }, body: HTML };
    } });
  const server = http.createServer((req, res) => { void handler(new URL(req.url, 'http://localhost').pathname, req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  await new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/paid/capture', method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: prepaid.origin,
        Cookie: `${COOKIE}=${token}`, 'X-Probe-CSRF': csrfFor(token) } }, () => {});
    req.on('error', () => {});
    req.end(JSON.stringify({ action: 'metadata', requestKey: randomUUID(),
      url: 'https://example.com/dave' }));
    setTimeout(() => { req.destroy(); resolve(); }, 30);
  });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(state.refunded, 1);
  assert.equal(state.settled, 0);
  assert.equal(state.balance, 2);
});

test('screenshot endpoint: Zyte path charges 2, private target refused before Zyte, blank refunded', async t => {
  const { fetchUrlScreenshot } = require('../lib/billing/zyte');
  let zyteCalls = 0;
  await assert.rejects(fetchUrlScreenshot('http://127.0.0.1/admin', 'key',
    async () => { zyteCalls++; throw new Error('must not be called'); },
    async () => {}), /capture_forbidden_url/);
  await assert.rejects(fetchUrlScreenshot('https://169.254.169.254/latest/meta-data', 'key',
    async () => { zyteCalls++; throw new Error('must not be called'); },
    async () => {}), /capture_forbidden_url/);
  assert.equal(zyteCalls, 0);

  const shot = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4092, 7),
    Buffer.from([0xff, 0xd9])]).toString('base64');
  const ok = fakeStore(5);
  const capture = await captureServer(t, ok.store, { token: ok.token,
    handler: { captureScreenshotFetch: async () => ({ status: 200,
      headers: { 'content-type': 'text/html' }, body: HTML, screenshot: shot,
      mimeType: 'image/jpeg', url: 'https://example.com/alice' }) } });
  const res = await capture({ action: 'screenshot', requestKey: randomUUID(),
    url: 'https://example.com/alice' });
  assert.equal(res.status, 200);
  assert.equal(res.body.screenshot, shot);
  assert.equal(res.body.creditsCharged, 2);
  assert.equal(ok.state.balance, 3);

  const blank = fakeStore(5);
  const blankCapture = await captureServer(t, blank.store, { token: blank.token,
    handler: { captureScreenshotFetch: async () => ({ status: 200,
      headers: { 'content-type': 'text/html' }, body: HTML, screenshot: 'AAAA',
      mimeType: 'image/jpeg', url: 'https://example.com/bob' }) } });
  const refused = await blankCapture({ action: 'screenshot', requestKey: randomUUID(),
    url: 'https://example.com/bob' });
  assert.equal(refused.body.error, 'capture_screenshot_blank');
  assert.equal(blank.state.balance, 5);
});

test('prepaid consent wording reflects pricing, cap and refund handling at version v4', () => {
  const { PREPAID_CONSENT_VERSION, PREPAID_CONSENT_TEXT } = require('../lib/billing/config');
  assert.equal(PREPAID_CONSENT_VERSION, 'prepaid-credits-v4');
  assert.match(PREPAID_CONSENT_TEXT,
    /Regular capture costs 1 credit; hard capture and screenshots cost 2/);
  assert.match(PREPAID_CONSENT_TEXT,
    /held balance including reservations is capped at USD 12/);
  assert.match(PREPAID_CONSENT_TEXT,
    /Losing the session and both recovery methods may lose access to the balance/);
  assert.match(PREPAID_CONSENT_TEXT,
    /automatic refund is attempted; a failed refund requires operator attention/);
  assert.doesNotMatch(PREPAID_CONSENT_TEXT, /business days/);
});

test('screenshot browserHtml respects editable paid read limit; image unaffected', async () => {
  const { fetchUrlScreenshot } = require('../lib/billing/zyte');
  const shot = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4092, 7),
    Buffer.from([0xff, 0xd9])]).toString('base64');
  const html = 'x'.repeat(600 * 1024) + '<title>Late</title>';
  const fetchImpl = async (url, init) => {
    const req = JSON.parse(init.body);
    return new Response(JSON.stringify({ url: req.url, statusCode: 200,
      browserHtml: html, screenshot: shot, echoData: req.echoData,
      httpResponseHeaders: [{ name: 'content-type', value: 'text/html' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const capped = await fetchUrlScreenshot('https://example.com/alice', 'key',
    fetchImpl, async () => {}, 512 * 1024);
  assert.equal(capped.body.length, 512 * 1024);
  assert.doesNotMatch(capped.body, /Late/);
  assert.equal(capped.screenshot, shot);
  const uncapped = await fetchUrlScreenshot('https://example.com/alice', 'key',
    fetchImpl, async () => {}, null);
  assert.match(uncapped.body, /Late/);
  assert.equal(uncapped.screenshot, shot);
});

test('fetchCaptureHtml honours editable limit with 512 KiB floor', async () => {
  const { fetchCaptureHtml } = require('../lib/billing/zyte');
  const rate = { sourceId: 'fixture', mode: 'http', hosts: ['example.com'] };
  const makeFetch = html => async (url, init) => {
    const req = JSON.parse(init.body);
    return new Response(JSON.stringify({ url: req.url, statusCode: 200,
      httpResponseBody: Buffer.from(html).toString('base64'),
      httpResponseHeaders: [{ name: 'content-type', value: 'text/html' }],
      echoData: req.echoData }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const headMeta = HTML + 'x'.repeat(600 * 1024);
  const capped = await fetchCaptureHtml(site, 'alice', rate, 'key', makeFetch(headMeta), async () => {}, 512 * 1024);
  assert.ok(capped.body.length <= 512 * 1024);
  assert.equal(capped.truncated, true);
  assert.match(capped.body, /Alice profile/);
  const lateMeta = 'x'.repeat(600 * 1024) + HTML;
  const uncapped = await fetchCaptureHtml(site, 'alice', rate, 'key', makeFetch(lateMeta), async () => {}, null);
  assert.match(uncapped.body, /Alice profile/);
  const floored = await fetchCaptureHtml(site, 'alice', rate, 'key', makeFetch(headMeta), async () => {}, 1024);
  assert.ok(floored.body.length > 1024 && floored.body.length <= 512 * 1024);
  assert.match(floored.body, /Alice profile/);
});

test('webhook cap re-check parks, redelivery stays parked, refund closes with 0 removed', async t => {
  const { db, store } = await fixtureDb(t);
  const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
  const balancePrepaid = { ...prepaid, capMode: 'balance', creditsPerPack: 50 };
  const purchase = await store.preparePackPurchase(guestId, balancePrepaid, null, { country: 'AU' });
  await store.packReady(purchase.id, { id: `cs_${purchase.id}`, url: 'https://checkout.stripe.com/x' });
  // Balance raised between creation and webhook (test-only DB update).
  await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=200 WHERE guest_id=$1', [guestId]);
  const checkout = { id: `cs_${purchase.id}`, amount_total: 500, customer_details: { address: { country: 'AU' } },
    metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '50' } };
  const intent = { id: `pi_${purchase.id}`, amount: 500 };
  const parked = await store.grantPack({ id: 'evt_cap_1', type: 'checkout.session.completed' },
    checkout, intent, balancePrepaid);
  assert.equal(parked.parked, true);
  assert.equal(parked.newlyParked, true);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 200);
  assert.equal((await store.creditStatus(guestId)).packPurchase.reviewReason, 'operator_review');
  const again = await store.grantPack({ id: 'evt_cap_2', type: 'checkout.session.async_payment_succeeded' },
    checkout, intent, balancePrepaid);
  assert.equal(again.parked, true);
  assert.equal(again.newlyParked, false);
  await assert.rejects(store.preparePackPurchase(guestId, balancePrepaid, null, { country: 'AU' }),
    /pack_purchase_pending_operator_review/);
  const closed = await store.revokePackCredits(
    { id: 'evt_refund_1', type: 'charge.refunded' }, intent.id, 'refund');
  assert.equal(closed.removedCredits, 0);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 200);
  assert.equal((await store.creditStatus(guestId)).packPurchase.state, 'refunded');
  assert.match((await store.creditStatus(guestId)).packPurchase.message, /refund may be pending or completed/i);
});

test('automatic refund: fail once, redelivery retries same key, exactly one refund', async t => {
  const { processWebhook } = require('../lib/billing/stripe');
  const { db, store } = await fixtureDb(t);
  const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
  const balancePrepaid = { ...prepaid, capMode: 'balance', creditsPerPack: 50 };
  const purchase = await store.preparePackPurchase(guestId, balancePrepaid, null, { country: 'AU' });
  await store.packReady(purchase.id, { id: `cs_${purchase.id}`, url: 'https://checkout.stripe.com/x' });
  await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=200 WHERE guest_id=$1', [guestId]);
  const checkout = { id: `cs_${purchase.id}`, livemode: false, mode: 'payment', status: 'complete',
    payment_status: 'paid', currency: 'usd', payment_intent: `pi_${purchase.id}`, amount_total: 500, customer_details: { address: { country: 'AU' } },
    metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '50' } };
  const intent = { id: `pi_${purchase.id}`, livemode: false, status: 'succeeded', amount: 500,
    amount_received: 500, currency: 'usd',
    metadata: { probe_pack: purchase.id, probe_guest: guestId } };
  const refundsByKey = new Map(); let failOnce = true; const keys = [];
  const stripe = {
    checkout: { sessions: { retrieve: async () => checkout } },
    paymentIntents: { retrieve: async () => intent },
    refunds: { create: async (params, opts) => {
      keys.push(opts.idempotencyKey);
      if (refundsByKey.has(opts.idempotencyKey)) return refundsByKey.get(opts.idempotencyKey);
      const refund = { id: 're_1', livemode: false, payment_intent: params.payment_intent,
        amount: 500, currency: 'usd', status: 'succeeded' };
      refundsByKey.set(opts.idempotencyKey, refund);
      if (failOnce) { failOnce = false; throw new Error('timeout after success'); }
      return refund;
    } },
  };
  const event = { id: 'evt_auto_1', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: checkout.id, metadata: checkout.metadata } } };
  await assert.rejects(processWebhook(store, stripe, event, balancePrepaid), /cap_refund_failed/);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 200);
  // Redelivery: same key returns original refund, exactly one exists.
  await processWebhook(store, stripe,
    { ...event, id: 'evt_auto_2', type: 'checkout.session.async_payment_succeeded' }, balancePrepaid);
  assert.equal(refundsByKey.size, 1);
  assert.ok(keys.every(k => k === `probe-pack-cap-refund-${purchase.id}`));
  const closed = await store.revokePackCredits(
    { id: 'evt_auto_refund', type: 'charge.refunded' }, intent.id, 'refund');
  assert.equal(closed.removedCredits, 0);
  assert.equal((await store.creditStatus(guestId)).packPurchase.state, 'refunded');
});

test('automatic refund: already-refunded guard, verification mismatch, config-unavailable park', async t => {
  const { processWebhook } = require('../lib/billing/stripe');
  const balancePrepaid = { ...prepaid, capMode: 'balance', creditsPerPack: 50 };
  async function parkedFixture(t, { balance = 200 } = {}) {
    const { db, store } = await fixtureDb(t);
    const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
    const purchase = await store.preparePackPurchase(guestId, balancePrepaid, null, { country: 'AU' });
    await store.packReady(purchase.id, { id: `cs_${purchase.id}`, url: 'https://checkout.stripe.com/x' });
    await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=$2 WHERE guest_id=$1',
      [guestId, balance]);
    const checkout = { id: `cs_${purchase.id}`, livemode: false, mode: 'payment', status: 'complete',
      payment_status: 'paid', currency: 'usd', payment_intent: `pi_${purchase.id}`, amount_total: 500, customer_details: { address: { country: 'AU' } },
      metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '50' } };
    const intent = { id: `pi_${purchase.id}`, livemode: false, status: 'succeeded', amount: 500,
      amount_received: 500, currency: 'usd',
      metadata: { probe_pack: purchase.id, probe_guest: guestId } };
    const event = { id: `evt_${randomUUID()}`, livemode: false, type: 'checkout.session.completed',
      data: { object: { id: checkout.id, metadata: checkout.metadata } } };
    return { db, store, guestId, purchase, checkout, intent, event };
  }
  // Already fully refunded: no refunds.create, retrieve expands latest_charge.
  {
    const f = await parkedFixture(t);
    f.intent.latest_charge = { id: 'ch_1', amount: 500, amount_refunded: 500 };
    let createCalls = 0; let retrieveOpts = null;
    const stripe = {
      checkout: { sessions: { retrieve: async () => f.checkout } },
      paymentIntents: { retrieve: async (id, opts) => { retrieveOpts = opts; return f.intent; } },
      refunds: { create: async () => { createCalls += 1; throw new Error('must not create'); } },
    };
    await processWebhook(f.store, stripe, f.event, balancePrepaid);
    assert.equal(createCalls, 0);
    assert.deepEqual(retrieveOpts, { expand: ['latest_charge'] });
    assert.equal((await f.store.creditStatus(f.guestId)).packPurchase.reviewReason, 'operator_review');
  }
  // Verification mismatch (wrong amount): failure, stays parked, no refund recorded.
  {
    const f = await parkedFixture(t);
    const stripe = {
      checkout: { sessions: { retrieve: async () => f.checkout } },
      paymentIntents: { retrieve: async () => f.intent },
      refunds: { create: async params => ({ id: 're_bad', livemode: false,
        payment_intent: params.payment_intent, amount: 499, currency: 'usd', status: 'succeeded' }) },
    };
    await assert.rejects(processWebhook(f.store, stripe, f.event, balancePrepaid), /cap_refund_failed/);
    const row = (await f.db.query(
      'SELECT state,refund_id,refund_attempt_count FROM probe_billing.credit_purchases WHERE id=$1',
      [f.purchase.id])).rows[0];
    assert.equal(row.state, 'uncertain');
    assert.equal(row.refund_id, null);
    assert.equal(row.refund_attempt_count, 1);
  }
  // Config-unavailable park (prepaid disabled at webhook) also auto-refunds.
  {
    const f = await parkedFixture(t, { balance: 0 });
    let refundParams = null;
    const stripe = {
      checkout: { sessions: { retrieve: async () => f.checkout } },
      paymentIntents: { retrieve: async () => f.intent },
      refunds: { create: async params => { refundParams = params;
        return { id: 're_cfg', livemode: false, payment_intent: params.payment_intent,
          amount: 500, currency: 'usd', status: 'pending' }; } },
    };
    await processWebhook(f.store, stripe, f.event, { ...balancePrepaid, enabled: false });
    assert.equal(refundParams.payment_intent, f.intent.id);
    assert.equal((await f.store.creditStatus(f.guestId)).balanceCredits, 0);
    const row = (await f.db.query(
      'SELECT refund_id FROM probe_billing.credit_purchases WHERE id=$1', [f.purchase.id])).rows[0];
    assert.equal(row.refund_id, 're_cfg');
  }
});
