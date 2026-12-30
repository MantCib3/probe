'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../lib/billing/store');
const { PREPAID_CONSENT_VERSION,
  PREPAID_CONSENT_TEXT, PREPAID_TERMS_REVISION } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash, recoveryHash } =
  require('../lib/routes/billing');

const ORIGIN = 'https://staging.example.test';
const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: ORIGIN, stripeMode: 'test', expectedLivemode: false, sandbox: true });
const inviteCode = 'route-invite-fixture';
const inviteHash = createHash('sha256')
  .update(`probe-paid-beta-invite-v1:${inviteCode}`).digest('hex');
const prepaid = {
  enabled: true,
  identity: TEST_IDENTITY,
  origin: ORIGIN,
  consentVersion: PREPAID_CONSENT_VERSION,
  consentText: PREPAID_CONSENT_TEXT,
  consentText: 'Test purchase terms.',
  creditsPerPack: 100,
  packPriceCents: 500,
  capCents: 1200,
  capMode: 'balance',
  newGuestMaxPacks24h: 2,
  allowlistRequired: true,
  inviteHashes: [inviteHash],
  betaMaxPacksPerGuest: 2,
  betaMaxPacksTotal: 10,
  admissionEnabled: true,
  checkoutEnabled: true,
  captureEnabled: true,
  zyteEnabled: true,
};

async function createStore(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const migrationDir = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fs.readdir(migrationDir))
    .filter(file => /^\d+.*\.sql$/.test(file)).sort();
  for (const migration of migrations) {
    await db.exec(await fs.readFile(path.join(migrationDir, migration), 'utf8'));
  }
  const client = {
    release() {},
    async query(sql, values) {
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql)
        ? result.rows.length : result.affectedRows ?? result.rows.length };
    },
  };
  let queue = Promise.resolve();
  const pool = {
    query: client.query,
    async connect() {
      let release;
      const mine = new Promise(resolve => { release = resolve; });
      const prior = queue;
      queue = prior.then(() => mine);
      await prior;
      return { query: client.query, release: () => release() };
    },
  };
  return { db, store: new Store(pool, { identity: TEST_IDENTITY }) };
}

test('paid pack route passes verified invite claim options into prepaid storage', async t => {
  const { db, store } = await createStore(t);
  const token = randomUUID().replaceAll('-', '').padEnd(43, 'x').slice(0, 43);
  const guestId = await store.createGuest(hash(token), hash(csrfFor(token)),
    recoveryHash('recovery-code-fixture'));
  await store.confirmRecoveryCode(guestId, hash(token));
  const actions = [];
  const stripe = {
    accounts: { async retrieve() { return { country: 'AU', default_currency: 'aud' }; } },
    paymentMethodConfigurations: { async list() {
      return { has_more: false, data: [{ id: 'pmc_fixture', name: 'PROBE sandbox card-only setup v1',
        active: true, livemode: false,
        card: { available: true, display_preference: { value: 'on' } },
        link: { display_preference: { value: 'off' } } }] };
    } },
    checkout: { sessions: { async create() {
      return { id: 'cs_fixture', livemode: false, url: 'https://checkout.stripe.com/c/pay/fixture' };
    } } },
  };
  const config = { identity: TEST_IDENTITY, enabled: false, origin: ORIGIN, rates: [], prepaid };
  const handler = createBillingHandler({
    config,
    store,
    stripe,
    env: {},
    notifyOperator: async () => {},
    verifyToken: async (value, _ip, action, options) => {
      actions.push({ value, action, options });
      return value === 'fresh-paid-token';
    },
  });
  const server = http.createServer((req, res) =>
    void handler(new URL(req.url, 'http://localhost').pathname, req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: server.address().port,
      path: '/api/paid/pack', method: 'POST',
      headers: { origin: ORIGIN, cookie: `${COOKIE}=${token}`,
        'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify({ consent: true, consentVersion: PREPAID_CONSENT_VERSION,
      termsRevision: PREPAID_TERMS_REVISION,
      cfToken: 'fresh-paid-token', inviteCode }));
  });

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.url, 'https://checkout.stripe.com/c/pay/fixture');
  assert.deepEqual(actions, [{ value: 'fresh-paid-token', action: 'paid',
    options: { requireAction: true } }]);
  const claim = (await db.query(
    'SELECT invite_hash,guest_id,purchase_id FROM probe_billing.beta_invites WHERE invite_hash=$1',
    [inviteHash])).rows[0];
  assert.deepEqual(claim, { invite_hash: inviteHash, guest_id: guestId,
    purchase_id: (await db.query('SELECT id FROM probe_billing.credit_purchases WHERE guest_id=$1', [guestId])).rows[0].id });
});
