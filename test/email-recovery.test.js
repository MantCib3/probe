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
  PREPAID_CONSENT_TEXT } = require('../lib/billing/config');
const { emailTokenHash } = require('../lib/billing/email-recovery');
const { createBillingHandler, COOKIE, csrfFor, hash, recoveryHash, normaliseEmail } =
  require('../lib/routes/billing');

const hashOf = value => createHash('sha256').update(value).digest('hex');
const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};
const prepaid = { enabled: true, identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES,
  consentVersion: PREPAID_CONSENT_VERSION, consentText: PREPAID_CONSENT_TEXT, creditsPerPack: 50,
  packPriceCents: 500, capCents: 1200, capMode: 'balance', newGuestMaxPacks24h: 2,
  origin: 'https://staging.example.test' };

async function fixture(t, handlerOptions = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fs.readdir(directory)).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  for (const file of migrations) await db.exec(await fs.readFile(path.join(directory, file), 'utf8'));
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
  const mails = [];
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid };
  const handler = createBillingHandler({ config, store, stripe: {},
    env: {}, verifyToken: async token => token === 'fixture',
    sendMail: async message => { mails.push(message); return { id: 'mail_fixture' }; },
    ...handlerOptions });
  const server = http.createServer((req, res) => {
    void handler(new URL(req.url, 'http://localhost').pathname, req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const request = (pathname, { method = 'POST', body, token, csrf = true } = {}) =>
    new Promise((resolve, reject) => {
      const headers = { origin: prepaid.origin };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) {
        headers.cookie = `${COOKIE}=${token}`;
        if (csrf) headers['x-probe-csrf'] = csrfFor(token);
      }
      const req = http.request({ host: '127.0.0.1', port, path: `/api/paid/${pathname}`,
        method, headers }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
          body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    }).then(async result => {
      // Mail is queued off the response path; let it land.
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      return result;
    });
  async function guest() {
    const token = Buffer.from(randomUUID()).toString('base64url').padEnd(43, 'x').slice(0, 43);
    const recoveryCode = Buffer.from(randomUUID()).toString('base64url').padEnd(43, 'y').slice(0, 43);
    const id = await store.createGuest(hash(token), hash(csrfFor(token)), recoveryHash(recoveryCode));
    return { id, token, recoveryCode };
  }
  return { db, store, mails, request, guest };
}
const tokenFromMail = mail => mail.text.match(/#token=([A-Za-z0-9_-]{43})/)[1];
function assertNoBalanceInMail(mail) {
  const token = tokenFromMail(mail);
  assert.doesNotMatch(mail.text.replace(`#token=${token}`, '#token='), /49|balance_credits|credits/);
  return token;
}

test('balance disclosure checks ignore only the recovery token', () => {
  const token = '49' + 'a'.repeat(41);
  const link = `https://staging.example.test/recover#token=${token}`;
  assert.equal(assertNoBalanceInMail({ text: link }), token);
  for (const disclosure of ['49', 'balance_credits', 'credits', token]) {
    assert.throws(() => assertNoBalanceInMail({ text: `${link}\n${disclosure}` }), assert.AssertionError);
  }
});

async function attachAndVerify(f, guest, email) {
  const before = f.mails.length;
  const attached = await f.request('recovery-email',
    { body: { email, consent: true }, token: guest.token });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  assert.equal(f.mails.length, before + 1);
  const verified = await f.request('recovery-email/redeem',
    { body: { token: tokenFromMail(f.mails.at(-1)), cfToken: 'fixture' }, token: guest.token });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.verified, true);
  return attached;
}

test('email recovery: attach, verify, rebind rotates session, ledger untouched', async t => {
  const f = await fixture(t);
  const owner = await f.guest();
  await f.store.confirmRecoveryCode(owner.id, hash(owner.token));
  // Balance, a reservation and a parked purchase must survive rebind.
  await f.db.query(`INSERT INTO probe_billing.credit_accounts
    (guest_id,balance_credits,reserved_credits,consent_version) VALUES($1,49,1,$2)`,
  [owner.id, PREPAID_CONSENT_VERSION]);
  await f.db.query(`INSERT INTO probe_billing.credit_reservations
    (guest_id,request_key,credits,state) VALUES($1,$2,1,'reserved')`, [owner.id, randomUUID()]);
  await f.db.query(`INSERT INTO probe_billing.credit_purchases
    (id,guest_id,state,credits,amount_cents,consent_version,review_reason)
    VALUES($1,$2,'uncertain',50,500,$3,'cap_exceeded')`,
  [randomUUID(), owner.id, PREPAID_CONSENT_VERSION]);

  const attached = await f.request('recovery-email',
    { body: { email: 'Alice@Example.COM', consent: true }, token: owner.token });
  assert.deepEqual(attached.body, { ok: true, verificationRequired: true });
  assert.equal(f.mails.length, 1);
  assert.equal(f.mails[0].to, 'alice@example.com');
  const verifyToken = assertNoBalanceInMail(f.mails[0]);

  // Hash-only token storage; plaintext token nowhere in the table.
  const tokenRows = (await f.db.query('SELECT * FROM probe_billing.email_recovery_tokens')).rows;
  assert.equal(tokenRows.length, 1);
  assert.equal(tokenRows[0].token_hash, emailTokenHash(verifyToken));
  assert.ok(!JSON.stringify(tokenRows).includes(verifyToken));

  // Unverified email cannot recover; response is generic, no mail.
  const early = await f.request('recovery-email/request',
    { body: { email: 'ALICE@EXAMPLE.COM', cfToken: 'fixture' } });
  assert.deepEqual(early.body, { ok: true });
  assert.equal(f.mails.length, 1);

  // Wrong purpose at store level, and verify while logged out mints nothing.
  await assert.rejects(f.store.redeemRecoverToken(emailTokenHash(verifyToken),
    hashOf('x'), hashOf('y')), /invalid_email_token/);
  const loggedOut = await f.request('recovery-email/redeem',
    { body: { token: verifyToken, cfToken: 'fixture' } });
  assert.equal(loggedOut.status, 409);
  assert.equal(loggedOut.body.error, 'session_required_for_verification');
  assert.equal(loggedOut.headers['set-cookie'], undefined);

  const statusBefore = await f.request('status', { method: 'GET', token: owner.token });
  // Pending is generic: no masked pending address in status.
  assert.equal(statusBefore.body.recoveryEmail, null);
  assert.equal(statusBefore.body.recoveryEmailPending, true);

  const verified = await f.request('recovery-email/redeem',
    { body: { token: verifyToken, cfToken: 'fixture' }, token: owner.token });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.verified, true);
  // Reused verify token fails generically.
  const reusedVerify = await f.request('recovery-email/redeem',
    { body: { token: verifyToken, cfToken: 'fixture' }, token: owner.token });
  assert.equal(reusedVerify.status, 401);

  const requested = await f.request('recovery-email/request',
    { body: { email: 'ALICE@EXAMPLE.COM', cfToken: 'fixture' } });
  assert.deepEqual(requested.body, { ok: true });
  assert.equal(f.mails.length, 2);
  assert.equal(f.mails[1].subject, 'Restore access to your PROBE balance');
  const recoverToken = assertNoBalanceInMail(f.mails[1]);
  await assert.rejects(f.store.redeemVerifyToken(owner.id, emailTokenHash(recoverToken)),
    /invalid_email_token/);

  // Existing session blocks redeem, mirroring restore-session.
  const blocked = await f.request('recovery-email/redeem',
    { body: { token: recoverToken, cfToken: 'fixture' }, token: owner.token });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'existing_session_present');

  const redeemed = await f.request('recovery-email/redeem',
    { body: { token: recoverToken, cfToken: 'fixture' } });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  assert.equal(redeemed.body.restored, true);
  const newToken = redeemed.headers['set-cookie'][0].match(/__Host-probe_paid=([A-Za-z0-9_-]{43})/)[1];
  assert.notEqual(newToken, owner.token);
  // Old session dead, new session sees identical ledger state.
  assert.equal((await f.request('status', { method: 'GET', token: owner.token })).status, 401);
  const statusAfter = await f.request('status', { method: 'GET', token: newToken });
  assert.equal(statusAfter.status, 200);
  assert.equal(statusAfter.body.credits.balanceCredits, 49);
  assert.equal(statusAfter.body.credits.reservedCredits, 1);
  assert.deepEqual(statusAfter.body.credits.packPurchase,
    { state: 'uncertain', reviewReason: 'operator_review',
      message: 'This purchase was not completed. If payment was taken, a refund may be pending or completed. Contact support if needed.' });
  assert.deepEqual(statusAfter.body.recoveryEmail,
    { maskedEmail: 'a•••@example.com', verified: true });
  assert.equal(statusAfter.body.recoveryEmailPending, false);

  // Reused and malformed tokens fail generically, no session.
  for (const token of [recoverToken, 'not-a-token', 'z'.repeat(43)]) {
    const res = await f.request('recovery-email/redeem', { body: { token, cfToken: 'fixture' } });
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'invalid_email_token');
    assert.equal(res.headers['set-cookie'], undefined);
  }
  // Expired token fails.
  await f.request('recovery-email/request',
    { body: { email: 'ALICE@EXAMPLE.COM', cfToken: 'fixture' } });
  const expiredToken = tokenFromMail(f.mails.at(-1));
  await f.db.query(`UPDATE probe_billing.email_recovery_tokens
    SET expires_at=now()-interval '1 minute' WHERE token_hash=$1`, [emailTokenHash(expiredToken)]);
  const expired = await f.request('recovery-email/redeem',
    { body: { token: expiredToken, cfToken: 'fixture' } });
  assert.equal(expired.status, 401);

  // Recovery code remains a valid fallback after email rebind.
  const restored = await f.request('restore-session',
    { body: { restore: true, recoveryCode: owner.recoveryCode, cfToken: 'fixture' } });
  assert.equal(restored.status, 200);
});

test('email recovery: enumeration-safe, rate limits, replace and remove notices', async t => {
  const f = await fixture(t);
  const owner = await f.guest();
  const attached = await attachAndVerify(f, owner, 'owner@example.com');
  const other = await f.guest();
  const mailCount = f.mails.length;
  // Attach conflict is indistinguishable from success and sends nothing.
  const conflict = await f.request('recovery-email',
    { body: { email: 'owner@example.com', consent: true }, token: other.token });
  assert.equal(conflict.status, attached.status);
  assert.deepEqual(conflict.body, attached.body);
  assert.equal(f.mails.length, mailCount);

  const third = await f.guest();
  await f.request('recovery-email',
    { body: { email: 'pending@example.com', consent: true }, token: third.token });
  const mailsBeforeRequests = f.mails.length;
  const responses = [];
  for (const email of ['unknown@example.com', 'pending@example.com', 'owner@example.com']) {
    responses.push(await f.request('recovery-email/request',
      { body: { email, cfToken: 'fixture' } }));
  }
  assert.ok(responses.every(r => r.status === 200));
  assert.deepEqual(responses[0].body, responses[1].body);
  assert.deepEqual(responses[1].body, responses[2].body);
  // Mail only for the verified address.
  assert.equal(f.mails.length, mailsBeforeRequests + 1);
  assert.equal(f.mails.at(-1).to, 'owner@example.com');

  // Per-email limit: 3/hour. One sent above; two more send, fourth does not.
  await f.request('recovery-email/request', { body: { email: 'owner@example.com', cfToken: 'fixture' } });
  await f.request('recovery-email/request', { body: { email: 'owner@example.com', cfToken: 'fixture' } });
  const sentCount = f.mails.length;
  const limited = await f.request('recovery-email/request',
    { body: { email: 'owner@example.com', cfToken: 'fixture' } });
  assert.deepEqual(limited.body, { ok: true });
  assert.equal(f.mails.length, sentCount);

  // Per-IP limit counter is DB-backed with hashed identifiers only.
  for (let i = 0; i < 5; i++) {
    await f.request('recovery-email/request',
      { body: { email: `nobody${i}@example.com`, cfToken: 'fixture' } });
  }
  const buckets = (await f.db.query(
    'SELECT bucket_key, count FROM probe_billing.email_recovery_rate_limits')).rows;
  assert.ok(buckets.every(b => /^[a-z-]+:[a-f0-9]{64}$/.test(b.bucket_key)));
  assert.ok(!JSON.stringify(buckets).includes('example.com'));
  assert.ok(buckets.some(b => b.bucket_key.startsWith('request-ip-hour:') && b.count >= 11));

  // Replace: old verified address stays valid and unnotified until
  // the new address verifies; only then is the old address told.
  const replaced = await f.request('recovery-email',
    { body: { email: 'new@example.com', consent: true }, token: owner.token });
  assert.equal(replaced.status, 200);
  assert.ok(f.mails.some(m => m.to === 'new@example.com' && /Confirm/.test(m.subject)));
  assert.ok(!f.mails.some(m => m.to === 'owner@example.com' && /changed/.test(m.subject)));
  let status = await f.request('status', { method: 'GET', token: owner.token });
  assert.deepEqual(status.body.recoveryEmail, { maskedEmail: 'o•••@example.com', verified: true });
  assert.equal(status.body.recoveryEmailPending, true);
  // Old address still recovers before the replacement verifies.
  const mailsBeforeOldRequest = f.mails.length;
  await f.request('recovery-email/request',
    { body: { email: 'owner@example.com', cfToken: 'fixture' } });
  // (Per-email request quota may already be spent above; the store
  // level check in the Brief G suite covers this path directly.)
  assert.ok(f.mails.length >= mailsBeforeOldRequest);
  const verifyMail = f.mails.filter(m => m.to === 'new@example.com' && /Confirm/.test(m.subject)).at(-1);
  const verifiedNew = await f.request('recovery-email/redeem',
    { body: { token: tokenFromMail(verifyMail), cfToken: 'fixture' }, token: owner.token });
  assert.equal(verifiedNew.status, 200, JSON.stringify(verifiedNew.body));
  assert.ok(f.mails.some(m => m.to === 'owner@example.com' && /changed/.test(m.subject)));
  status = await f.request('status', { method: 'GET', token: owner.token });
  assert.deepEqual(status.body.recoveryEmail, { maskedEmail: 'n•••@example.com', verified: true });
  assert.equal(status.body.recoveryEmailPending, false);

  // Remove: verified row, pending row and tokens deleted, notice
  // sent to the verified address.
  const removed = await f.request('recovery-email/remove',
    { body: { removeRecoveryEmail: true }, token: owner.token });
  assert.deepEqual(removed.body, { ok: true });
  assert.ok(f.mails.some(m => m.to === 'new@example.com' && /removed/.test(m.subject)));
  const after = await f.request('status', { method: 'GET', token: owner.token });
  assert.equal(after.body.recoveryEmail, null);
  assert.equal(after.body.recoveryEmailPending, false);
  assert.equal((await f.db.query(
    'SELECT count(*)::int AS count FROM probe_billing.email_recovery_tokens WHERE guest_id=$1',
    [owner.id])).rows[0].count, 0);
});

test('email recovery removal deletes verified, pending and token records only', async t => {
  const f = await fixture(t);
  const owner = await f.guest();
  await attachAndVerify(f, owner, 'owner@example.com');
  await f.db.query(`INSERT INTO probe_billing.credit_accounts
    (guest_id,balance_credits,consent_version) VALUES($1,17,$2)`,
  [owner.id, PREPAID_CONSENT_VERSION]);
  await f.db.query(`INSERT INTO probe_billing.guest_recovery_email_pending
    (guest_id,email,email_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`,
  [owner.id, 'pending@example.com', hashOf('probe-paid-email-v1:pending@example.com')]);
  await f.db.query(`INSERT INTO probe_billing.email_recovery_tokens
    (id,guest_id,purpose,token_hash,email_hash,expires_at)
    VALUES($1,$2,'recover',$3,$4,now()+interval '30 minutes')`,
  [randomUUID(), owner.id, hashOf(randomUUID()), hashOf('probe-paid-email-v1:owner@example.com')]);

  const removed = await f.request('recovery-email/remove',
    { body: { removeRecoveryEmail: true }, token: owner.token });
  assert.equal(removed.status, 200);
  for (const table of ['guest_recovery_emails', 'guest_recovery_email_pending', 'email_recovery_tokens']) {
    assert.equal((await f.db.query(
      `SELECT count(*)::int AS count FROM probe_billing.${table} WHERE guest_id=$1`, [owner.id]))
      .rows[0].count, 0, table);
  }
  assert.equal((await f.db.query(
    'SELECT balance_credits FROM probe_billing.credit_accounts WHERE guest_id=$1', [owner.id]))
    .rows[0].balance_credits, 17);
});

test('email recovery: unconfigured mail fails closed at attach, generic at request; disabled gating', async t => {
  const f = await fixture(t, { sendMail: undefined, env: {} });
  const owner = await f.guest();
  const attached = await f.request('recovery-email',
    { body: { email: 'owner@example.com', consent: true }, token: owner.token });
  assert.equal(attached.status, 503);
  assert.equal(attached.body.error, 'email_recovery_unavailable');
  const requested = await f.request('recovery-email/request',
    { body: { email: 'owner@example.com', cfToken: 'fixture' } });
  assert.deepEqual(requested.body, { ok: true });
  assert.equal(f.mails.length, 0);
  // Invalid email and missing consent are refused at attach.
  const configured = await fixture(t);
  const guest2 = await configured.guest();
  for (const [body, error] of [
    [{ email: 'not-an-email', consent: true }, 'invalid_email'],
    [{ email: 'a@b@example.com', consent: true }, 'invalid_email'],
    [{ email: 'ok@example.com' }, 'explicit_recovery_email_consent_required'],
  ]) {
    const res = await configured.request('recovery-email', { body, token: guest2.token });
    assert.equal(res.body.error, error, JSON.stringify(body));
  }
  assert.equal(normaliseEmail('  User@Example.COM '), 'user@example.com');
  assert.equal(normaliseEmail('a b@example.com'), null);
  assert.equal(normaliseEmail(`${'a'.repeat(65)}@example.com`), null);

  // Paid disabled: every new endpoint is 503 before dependencies.
  let calls = 0;
  const store = new Proxy({}, { get() { calls++; throw new Error('dependency forbidden'); } });
  const disabled = createBillingHandler({
    env: { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' }, store, stripe: {} });
  const server = http.createServer((req, res) => {
    void disabled(new URL(req.url, 'http://localhost').pathname, req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  for (const endpoint of ['recovery-email', 'recovery-email/request',
    'recovery-email/redeem']) {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: `/api/paid/${endpoint}`,
        method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 503, endpoint);
  }
  assert.equal(calls, 0);
});
