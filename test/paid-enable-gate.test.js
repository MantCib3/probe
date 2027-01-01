'use strict';

// Brief H (PAID-ENABLE-GATE): per-route enablement, webhook event
// gating, prepaid configuration prerequisites and card-testing
// controls. Offline only: fake store/Stripe/Turnstile, no live calls.

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { loadConfig, loadPrepaidConfig, PREPAID_CONSENT_VERSION, CONSENT_VERSION,
  APPROVED_SOURCE_IDS, PREPAID_TERMS_REVISION } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash, webhookEventClass } =
  require('../lib/routes/billing');
const { resolvePaidIdentity } = require('../lib/deployment-identity');
const CONFIG_SITES = require('../sites.json').filter(site => site.sourceId === 'quora');

const identity = resolvePaidIdentity({ NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' });
const ORIGIN = identity.origin;
const prepaidOn = { enabled: true, consentVersion: PREPAID_CONSENT_VERSION,
  creditsPerPack: 100, packPriceCents: 500, capCents: 1200, capMode: 'balance',
  newGuestMaxPacks24h: 2, origin: ORIGIN, identity, admissionEnabled: true, checkoutEnabled: true };
const prepaidOff = { enabled: false, consentVersion: PREPAID_CONSENT_VERSION,
  packPriceCents: 500, capCents: 1200, identity };

async function fixtureServer(t, handler) {
  const server = http.createServer((req, res) => {
    void handler(new URL(req.url, 'http://localhost').pathname, req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return (pathname, options = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname,
      method: options.method || 'GET', headers: options.headers || {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
      });
    });
    req.on('error', reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}
function forbiddenStore() {
  const state = { calls: 0 };
  const store = new Proxy({}, { get() { state.calls++; throw new Error('store must not be touched'); } });
  return { store, state };
}

test('legacy postpaid routes fail closed for every identity and paid-switch combination', async t => {
  const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  const routes = ['setup', 'replacement', 'recovery', 'resume', 'revoke', 'cap', 'jobs'];
  for (const paidIdentity of [null, identity]) {
    for (const enabled of [false, true]) {
      for (const prepaidEnabled of [false, true]) {
        const { store, state } = forbiddenStore();
        const config = { identity: paidIdentity, staging: true, enabled, origin: ORIGIN, rates: [],
          reason: 'disabled', prepaid: prepaidEnabled ? prepaidOn : prepaidOff };
        const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
        for (const route of routes) {
          for (const method of methods) {
            const res = await request(`/api/paid/${route}`, { method });
            const label = `${route} identity=${Boolean(paidIdentity)} postpaid=${enabled} prepaid=${prepaidEnabled} ${method}`;
            assert.equal(res.status, paidIdentity ? 503 : 404, label);
            if (method !== 'HEAD') assert.deepEqual(res.body, { error: paidIdentity ? 'paid_disabled' : 'not_found' }, label);
          }
        }
        if (paidIdentity) {
          const publicConfig = await request('/api/paid/config');
          assert.equal(publicConfig.body.enabled, false);
          assert.equal(publicConfig.body.prepaid.enabled, prepaidEnabled);
        }
        assert.equal(state.calls, 0, `postpaid=${enabled} prepaid=${prepaidEnabled}`);
      }
    }
  }
});

test('prepaid-only deployment returns 503 for every postpaid route before handler work', async t => {
  const { store, state } = forbiddenStore();
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [],
    reason: 'postpaid disabled', prepaid: prepaidOn };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  for (const route of ['setup', 'replacement', 'recovery', 'resume', 'revoke', 'cap', 'jobs']) {
    // No origin, cookie or CSRF: the gate fires before all of them.
    const res = await request(`/api/paid/${route}`, { method: 'POST', body: {} });
    assert.equal(res.status, 503, route);
    assert.equal(res.body.error, 'paid_disabled', route);
  }
  assert.equal(state.calls, 0);
  const publicConfig = await request('/api/paid/config');
  assert.equal(publicConfig.status, 200);
  assert.equal(publicConfig.body.enabled, false);
  assert.equal(publicConfig.body.prepaid.enabled, true);
});

test('normal production configuration cannot expose legacy postpaid setup or replacement', async t => {
  const env = { NODE_ENV: 'production', PROBE_ENVIRONMENT: 'production', PAID_INFRA_ENABLED: '1',
    PAID_MONEY_PATH_VERIFIED: '1', PAID_USD_MONEY_PATH_VERIFIED: '1' };
  const config = loadConfig(env, []);
  assert.equal(config.enabled, false);
  const { store, state } = forbiddenStore();
  const request = await fixtureServer(t, createBillingHandler({ env, config, store, stripe: {} }));
  for (const route of ['setup', 'replacement']) {
    const res = await request(`/api/paid/${route}`, { method: 'POST', body: {} });
    assert.ok([404, 503].includes(res.status));
  }
  assert.equal(state.calls, 0);
});

test('postpaid-only deployment returns 503 for every prepaid route before handler work', async t => {
  const { store, state } = forbiddenStore();
  const config = { identity, staging: true, enabled: true, origin: ORIGIN, rates: [],
    consentVersion: CONSENT_VERSION, termsHash: 'a'.repeat(64), prepaid: prepaidOff };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  for (const route of ['pack', 'capture', 'recovery-email',
    'recovery-email/request', 'recovery-email/redeem']) {
    const res = await request(`/api/paid/${route}`, { method: 'POST', body: {} });
    assert.equal(res.status, 503, route);
    assert.equal(res.body.error, 'prepaid_disabled', route);
  }
  const removal = await request('/api/paid/recovery-email/remove', { method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: {} });
  assert.equal(removal.status, 401, 'email removal remains available but requires a session');
  assert.equal(state.calls, 0);
});

test('both surfaces disabled: shared routes 503, config still readable', async t => {
  const { store, state } = forbiddenStore();
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [],
    reason: 'disabled', prepaid: prepaidOff };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  for (const route of ['session', 'recovery-code', 'restore-session']) {
    assert.equal((await request(`/api/paid/${route}`, { method: 'POST', body: {} })).status, 503, route);
  }
  assert.equal((await request('/api/paid/status')).status, 503);
  assert.equal((await request('/api/paid/config')).status, 200);
  assert.equal((await request('/api/paid/unknown', { method: 'POST', body: {} })).status, 404);
  assert.equal(state.calls, 0);
});

test('webhook event classification separates prepaid close-out from postpaid work', () => {
  const pack = randomUUID();
  assert.equal(webhookEventClass({ type: 'checkout.session.completed',
    data: { object: { metadata: { probe_pack: pack } } } }), 'prepaid');
  assert.equal(webhookEventClass({ type: 'checkout.session.expired',
    data: { object: { metadata: { probe_pack: pack } } } }), 'prepaid');
  for (const type of ['charge.refunded', 'charge.dispute.created', 'refund.failed']) {
    assert.equal(webhookEventClass({ type, data: { object: {} } }), 'prepaid', type);
  }
  for (const key of ['probe_setup', 'probe_recovery', 'probe_collection']) {
    assert.equal(webhookEventClass({ type: 'checkout.session.completed',
      data: { object: { metadata: { [key]: randomUUID() } } } }), 'postpaid', key);
  }
  assert.equal(webhookEventClass({ type: 'customer.created',
    data: { object: {} } }), 'other');
  assert.equal(webhookEventClass({ type: 'checkout.session.completed',
    data: { object: { metadata: {} } } }), 'other');
});

function webhookFixture(t, config) {
  const revoked = [];
  const store = {
    async revokePackCredits(event, paymentIntentId, reason) {
      revoked.push({ event, paymentIntentId, reason });
      return { removedCredits: 0 };
    },
  };
  const stripe = {};
  return fixtureServer(t, createBillingHandler({
    env: { STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }, config, store, stripe,
  })).then(request => ({ request, revoked }));
}
const signed = event => {
  const raw = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac('sha256', 'whsec_fixture')
    .update(`${timestamp}.`).update(raw).digest('hex');
  return { method: 'POST', headers: {
    'stripe-signature': `t=${timestamp},v1=${signature}`,
  }, body: event };
};

test('prepaid-only webhook: postpaid events 503, prepaid close-out still processed', async t => {
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [],
    reason: 'postpaid disabled', prepaid: prepaidOn };
  const { request, revoked } = await webhookFixture(t, config);
  const postpaid = await request('/api/paid/webhook', signed({
    id: 'evt_setup', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: 'cs_fixture', metadata: { probe_setup: randomUUID() } } } }));
  assert.equal(postpaid.status, 503);
  assert.equal(postpaid.body.error, 'paid_disabled');
  const refund = await request('/api/paid/webhook', signed({
    id: 'evt_refund', livemode: false, type: 'charge.refunded',
    data: { object: { id: 'ch_fixture', payment_intent: 'pi_fixture' } } }));
  assert.equal(refund.status, 200);
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].reason, 'refund');
});

test('prepaid disabled (rollback): signed prepaid webhook still closes out, postpaid stays gated', async t => {
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [],
    reason: 'disabled', prepaid: prepaidOff };
  const { request, revoked } = await webhookFixture(t, config);
  const dispute = await request('/api/paid/webhook', signed({
    id: 'evt_dispute', livemode: false, type: 'charge.dispute.created',
    data: { object: { id: 'dp_fixture', payment_intent: 'pi_fixture' } } }));
  assert.equal(dispute.status, 200);
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].reason, 'dispute');
  const postpaid = await request('/api/paid/webhook', signed({
    id: 'evt_collection', livemode: false, type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_fixture', metadata: { probe_collection: randomUUID() } } } }));
  assert.equal(postpaid.status, 503);
  // Unsigned requests expose no surface.
  const unsigned = await request('/api/paid/webhook', { method: 'POST', body: {} });
  assert.equal(unsigned.status, 503);
  assert.equal(revoked.length, 1);
});

test('rollback switches stop purchases and capture while preserving status, recovery and signed close-out', async t => {
  const token = 'r'.repeat(43);
  const guest = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(token)),
    recovery_code_hash: 'confirmed' };
  const calls = { checkout: 0, capture: 0, recovery: 0, revoked: 0 };
  const store = {
    async authenticate() { return guest; },
    async status() { return { state: 'active', jobs: [] }; },
    async creditStatus() { return { balanceCredits: 5, reservedCredits: 0 }; },
    async setRecoveryCode() { calls.recovery++; },
    async preparePackPurchase() { calls.checkout++; throw new Error('unexpected checkout'); },
    async reserveCredit() { calls.capture++; throw new Error('unexpected capture'); },
    async revokePackCredits() { calls.revoked++; return { removedCredits: 0 }; },
  };
  const prepaid = { ...prepaidOn, captureEnabled: true, zyteEnabled: true };
  const config = { identity, enabled: false, origin: ORIGIN, rates: [], prepaid };
  const request = await fixtureServer(t, createBillingHandler({
    env: { STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }, config, store, stripe: {},
    notifyOperator: async () => {}, verifyToken: async () => true,
  }));
  const headers = { origin: ORIGIN, cookie: `${COOKIE}=${token}`, 'content-type': 'application/json',
    'x-probe-csrf': csrfFor(token) };
  prepaid.admissionEnabled = false;
  prepaid.checkoutEnabled = false;
  const pack = await request('/api/paid/pack', { method: 'POST', headers,
    body: { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
      termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' } });
  assert.equal(pack.body.error, 'checkout_disabled');
  prepaid.captureEnabled = false;
  prepaid.zyteEnabled = false;
  const capture = await request('/api/paid/capture', { method: 'POST', headers,
    body: { action: 'screenshot', requestKey: randomUUID(), url: 'https://example.com/alice' } });
  assert.equal(capture.body.error, 'capture_disabled');
  const status = await request('/api/paid/status', { headers });
  assert.equal(status.status, 200);
  assert.equal(status.body.credits.balanceCredits, 5);
  const recovery = await request('/api/paid/recovery-code', { method: 'POST', headers,
    body: { replaceRecoveryCode: true } });
  assert.equal(recovery.status, 200);
  assert.equal(calls.recovery, 1);
  const refund = await request('/api/paid/webhook', signed({
    id: 'evt_rollback_refund', livemode: false, type: 'charge.refunded',
    data: { object: { id: 'ch_fixture', payment_intent: 'pi_fixture' } } }));
  assert.equal(refund.status, 200);
  assert.equal(calls.revoked, 1);
  prepaid.enabled = false;
  assert.equal((await request('/api/paid/status', { headers })).status, 503);
  assert.equal((await request('/api/paid/recovery-code', { method: 'POST', headers,
    body: { replaceRecoveryCode: true } })).status, 503);
  assert.equal(calls.recovery, 1);
  assert.equal(calls.checkout, 0);
  assert.equal(calls.capture, 0);
});

test('missing paid identity blocks even signed webhooks before storage access', async t => {
  const { store, state } = forbiddenStore();
  const config = { identity: null, enabled: false, prepaid: prepaidOff };
  const request = await fixtureServer(t, createBillingHandler({
    env: { STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }, config, store, stripe: {},
  }));
  const event = signed({ id: 'evt_no_identity', livemode: false, type: 'charge.refunded',
    data: { object: { id: 'ch_fixture', payment_intent: 'pi_fixture' } } });
  assert.equal((await request('/api/paid/webhook', event)).status, 404);
  assert.equal((await request('/api/paid/config')).status, 404);
  assert.equal(state.calls, 0);
});

test('legacy consent routes remain disabled for missing termsHash', async t => {
  const token = 'g'.repeat(43);
  const owner = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(token)) };
  let setupCalls = 0;
  const store = {
    async authenticate() { return owner; },
    async prepareSetup() { setupCalls++; throw new Error('must not be called'); },
    async resume() { setupCalls++; throw new Error('must not be called'); },
  };
  const config = { identity, staging: true, enabled: true, origin: ORIGIN, rates: [],
    consentVersion: CONSENT_VERSION, termsHash: 'a'.repeat(64), prepaid: prepaidOff };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  const headers = { origin: ORIGIN, cookie: `${COOKIE}=${token}`,
    'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) };
  for (const route of ['setup', 'replacement', 'recovery', 'resume']) {
    for (const body of [
      { consent: true, consentVersion: CONSENT_VERSION },
      { consent: true, consentVersion: CONSENT_VERSION, termsHash: null },
      { consent: true, consentVersion: CONSENT_VERSION, termsHash: '' },
    ]) {
      const res = await request(`/api/paid/${route}`, { method: 'POST', headers, body });
      assert.equal(res.status, 503, `${route} ${JSON.stringify(body)}`);
      assert.equal(res.body.error, 'paid_disabled', route);
    }
  }
  assert.equal(setupCalls, 0);
});

test('pack purchase requires a fresh paid-action Turnstile token before Checkout', async t => {
  const token = 'p'.repeat(43);
  const owner = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' };
  const purchase = { id: randomUUID(), guest_id: owner.id, state: 'ready', credits: 100,
    checkout_id: 'cs_fixture', checkout_url: 'https://checkout.stripe.com/c/pay/fixture', selected_country: 'AU' };
  const verifyCalls = [];
  let prepared = 0;
  const store = {
    async authenticate() { return owner; },
    async preparePackPurchase() {
      prepared++;
      return purchase;
    },
  };
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [], prepaid: prepaidOn };
  const stripe = { checkout: { sessions: { retrieve: async id => ({
    id, livemode: false, mode: 'payment', status: 'open', url: purchase.checkout_url, billing_address_collection: 'required',
    metadata: { probe_pack: purchase.id, probe_guest: owner.id, probe_credits: '100' },
  }) } } };
  const request = await fixtureServer(t, createBillingHandler({
    config, store, stripe,
    notifyOperator: async () => {},
    verifyToken: async (value, ip, action, options) => {
      verifyCalls.push({ value, action, options });
      return value === 'fresh-fixture-token';
    },
  }));
  const headers = { origin: ORIGIN, cookie: `${COOKIE}=${token}`,
    'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) };
  const consent = { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
    termsRevision: PREPAID_TERMS_REVISION, country: 'AU' };
  const missing = await request('/api/paid/pack', { method: 'POST', headers, body: consent });
  assert.equal(missing.status, 403);
  assert.equal(missing.body.error, 'security_check_failed');
  const wrong = await request('/api/paid/pack',
    { method: 'POST', headers, body: { ...consent, cfToken: 'stale-or-foreign', country: 'AU' } });
  assert.equal(wrong.status, 403);
  assert.equal(prepared, 0);
  const ok = await request('/api/paid/pack',
    { method: 'POST', headers, body: { ...consent, cfToken: 'fresh-fixture-token', country: 'AU' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.creditsPerPack, 100);
  assert.equal(prepared, 1);
  assert.ok(verifyCalls.length >= 2);
  for (const call of verifyCalls) {
    assert.equal(call.action, 'paid');
    assert.deepEqual(call.options, { requireAction: true });
  }
});

test('paid session Turnstile verification also requires the exact action', async t => {
  const verifyCalls = [];
  const store = {
    async authenticate() { return null; },
    async createGuest() {},
  };
  const config = { identity, staging: true, enabled: false, origin: ORIGIN, rates: [], prepaid: prepaidOn };
  const request = await fixtureServer(t, createBillingHandler({
    config, store, stripe: {},
    verifyToken: async (value, ip, action, options) => {
      verifyCalls.push({ value, action, options });
      return value === 'fixture';
    },
  }));
  const headers = { origin: ORIGIN, 'content-type': 'application/json' };
  const res = await request('/api/paid/session',
    { method: 'POST', headers, body: { cfToken: 'fixture' } });
  assert.equal(res.status, 201);
  assert.deepEqual(verifyCalls, [{ value: 'fixture', action: 'paid',
    options: { requireAction: true } }]);
});

/* loadPrepaidConfig prerequisites */
function prepaidEnv(t, cardPatch = {}, envPatch = {}) {
  const directory = path.join(__dirname, '..', 'billing-private', `gate-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'rate-fixture.json');
  const sources = CONFIG_SITES.map(site => ({ sourceId: site.sourceId, mode: 'http',
    hosts: [new URL(site.url.replaceAll('{}', 'probe')).hostname] }));
  fs.writeFileSync(file, JSON.stringify({
    prepaidCreditsPerPack: 100, prepaidCapMode: 'balance',
    prepaidNewGuestMaxPacks24h: 2, sources, ...cardPatch,
  }));
  return {
    NODE_ENV: 'test',
    PROBE_ENVIRONMENT: 'staging',
    PROBE_STAGING: '1',
    PAID_PREPAID_ENABLED: '1',
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
    DATABASE_URL: 'postgresql://fixture.invalid/probe',
    ZYTE_API_KEY: 'fixture',
    RESEND_API_KEY: 'fixture',
    RESEND_FROM: 'fixture@example.test',
    RESEND_TO: 'operator@example.test',
    PAID_PREPAID_MIGRATIONS_VERIFIED: '1',
    PAID_ORIGIN: ORIGIN,
    TURNSTILE_SECRET: 'fixture',
    TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com',
    PAID_RATE_CONFIG_PATH: file,
    ...envPatch,
  };
}
function captureConfig(env) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { return { config: loadPrepaidConfig(env, identity, CONFIG_SITES), lines }; }
  finally { console.error = original; }
}

test('prepaid config enables only when every prerequisite is present and pinned', t => {
  const { config, lines } = captureConfig(prepaidEnv(t));
  assert.equal(config.enabled, true);
  assert.equal(config.creditsPerPack, 100);
  assert.equal(config.capMode, 'balance');
  assert.deepEqual(config.failedPrerequisites, []);
  assert.deepEqual(lines, []);
  // Flag off is silent; an invalid deployment identity also disables prepaid.
  const off = captureConfig({ ...prepaidEnv(t), PAID_PREPAID_ENABLED: '0' });
  assert.equal(off.config.enabled, false);
  assert.deepEqual(off.lines, []);
  assert.equal(captureConfig(prepaidEnv(t, {}, { PROBE_ENVIRONMENT: 'invalid' })).config.enabled, false);
});

test('prepaid config names each failed prerequisite without secret values', t => {
  const cases = [
    [{}, { ZYTE_API_KEY: '' }, 'ZYTE_API_KEY'],
    [{}, { RESEND_API_KEY: '' }, 'RESEND_API_KEY'],
    [{}, { RESEND_FROM: '' }, 'RESEND_FROM'],
    [{}, { RESEND_TO: '' }, 'RESEND_TO'],
    [{}, { PAID_PREPAID_MIGRATIONS_VERIFIED: undefined }, 'PAID_PREPAID_MIGRATIONS_VERIFIED'],
    [{}, { STRIPE_SECRET_KEY: 'sk_live_fixture' }, 'STRIPE_SECRET_KEY'],
    [{}, { DATABASE_URL: '' }, 'DATABASE_URL'],
    [{}, { TURNSTILE_HOSTNAMES: 'other.example.test' }, 'TURNSTILE_HOSTNAMES'],
    [{ prepaidCreditsPerPack: 50 }, {}, 'prepaidCreditsPerPack=100'],
    [{ prepaidCreditsPerPack: undefined }, {}, 'prepaidCreditsPerPack=100'],
    [{ prepaidCapMode: 'lifetime' }, {}, 'prepaidCapMode=balance'],
    [{ prepaidCapMode: undefined }, {}, 'prepaidCapMode=balance'],
    [{ prepaidNewGuestMaxPacks24h: undefined }, {}, 'prepaidNewGuestMaxPacks24h'],
  ];
  for (const [cardPatch, envPatch, name] of cases) {
    const { config, lines } = captureConfig(prepaidEnv(t, cardPatch, envPatch));
    assert.equal(config.enabled, false, name);
    assert.ok(config.failedPrerequisites.some(failed => failed.includes(name)),
      `${name} in ${config.failedPrerequisites}`);
    assert.equal(lines.length, 1, name);
    assert.ok(lines[0].includes(name), lines[0]);
    assert.doesNotMatch(lines[0], /sk_test_fixture|sk_live_fixture|whsec_fixture/);
  }
  // Several failures are all named in one log line.
  const many = captureConfig(prepaidEnv(t, { prepaidCreditsPerPack: 1 },
    { ZYTE_API_KEY: '', RESEND_TO: '' }));
  assert.equal(many.config.enabled, false);
  for (const name of ['ZYTE_API_KEY', 'RESEND_TO', 'prepaidCreditsPerPack=100']) {
    assert.ok(many.lines[0].includes(name), many.lines[0]);
  }
});

test('docs truth: jobs payload, approved sources, webhook events and pending alert proof', () => {
  const root = path.join(__dirname, '..');
  const billing = fs.readFileSync(path.join(root, 'BILLING_SETUP.md'), 'utf8');
  const staging = fs.readFileSync(path.join(root, 'STAGING.md'), 'utf8');
  assert.match(billing, /POST \/api\/paid\/jobs`: `\{ "sourceId":/);
  assert.doesNotMatch(billing, /POST \/api\/paid\/jobs`: `\{ "source":/);
  for (const sourceId of APPROVED_SOURCE_IDS) {
    assert.ok(billing.includes(`\`${sourceId}\``), `approved source ${sourceId} documented`);
  }
  for (const event of ['charge.refunded', 'charge.dispute.created', 'refund.failed',
    'checkout.session.completed', 'checkout.session.expired']) {
    assert.ok(billing.includes(`\`${event}\``), `webhook event ${event} documented`);
  }
  assert.match(billing, /PAID-ENABLE-GATE/);
  assert.match(billing, /NOT READY TO ENABLE/);
  assert.match(staging, /alert demonstration[^\n]*pending/i);
  assert.doesNotMatch(staging, /alert demonstration (?:passed|completed|verified)/i);
});

test('privacy wording distinguishes legacy routes from missing paid identity', () => {
  const privacy = fs.readFileSync(path.join(__dirname, '..', 'privacy.html'), 'utf8');
  assert.match(privacy, /without a configured paid identity, the older pay-later routes fail closed with 404\. with a paid identity configured, those routes are unavailable and return 503 regardless of paid-service settings/i);
});
