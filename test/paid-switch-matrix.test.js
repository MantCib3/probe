'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { randomUUID } = require('node:crypto');
const { loadConfig, loadPrepaidConfig, PREPAID_CONSENT_VERSION,
  PREPAID_TERMS_REVISION } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash } = require('../lib/routes/billing');
const { startPackPurchase, startSetup, startRecovery } = require('../lib/billing/stripe');

const ORIGIN = 'https://staging.example.test';
const TEST_TOKEN = 'f'.repeat(43);
const STAGING = { environment: 'staging', serviceName: 'probe-staging', origin: ORIGIN,
  stripeMode: 'test', expectedLivemode: false, sandbox: true };
const PRODUCTION = { environment: 'production', serviceName: 'probe',
  origin: 'https://usernameprobe.com', stripeMode: 'live', expectedLivemode: true, sandbox: false };

test('saved checkout URLs are revalidated in both Stripe modes; legacy setup stays disabled', async () => {
  const guestId = randomUUID();
  const record = { id: randomUUID(), guest_id: guestId, state: 'ready',
    checkout_id: 'cs_fixture', checkout_url: 'https://checkout.stripe.com/c/pay/fixture',
    customer_id: 'cus_fixture', collection_id: randomUUID(), terms_hash: 'fixture-terms', credits: 100,
    selected_country: 'AU' };
  const cases = [
    { start: startPackPurchase, prepare: 'preparePackPurchase', mode: 'payment',
      metadata: { probe_pack: record.id, probe_guest: guestId, probe_credits: '100' } },
    { start: startSetup, prepare: 'prepareSetup', mode: 'setup',
      metadata: { probe_setup: record.id, probe_guest: guestId, probe_terms: record.terms_hash } },
    { start: startRecovery, prepare: 'prepareRecovery', mode: 'payment',
      metadata: { probe_recovery: record.id, probe_collection: record.collection_id,
        probe_guest: guestId, probe_terms: record.terms_hash } },
  ];
  for (const identity of [STAGING, PRODUCTION]) {
    for (const { start, prepare, mode, metadata } of cases) {
      for (const livemode of [false, true]) {
        let retrieves = 0;
        const stripe = { paidIdentity: identity, checkout: { sessions: { async retrieve(id) {
          retrieves++;
          return { id, livemode, mode, status: 'open', url: record.checkout_url,
            customer: record.customer_id, metadata, billing_address_collection: 'required' };
        } } } };
        const store = { [prepare]: async () => record };
        const action = () => start(store, stripe, guestId, { identity, termsHash: record.terms_hash },
          null, { country: 'AU' });
        if (start === startSetup) {
          await assert.rejects(action(), { publicCode: 'postpaid_setup_unavailable' });
          assert.equal(retrieves, 0);
          continue;
        }
        if (livemode === identity.expectedLivemode) assert.equal(await action(), record.checkout_url);
        else await assert.rejects(action(), { publicCode: 'invalid_hosted_checkout' });
        assert.equal(retrieves, 1);
      }
    }
  }
});

async function fixtureServer(t, handler, clientErrors) {
  const server = http.createServer((req, res) =>
    void handler(new URL(req.url, 'http://localhost').pathname, req, res));
  if (clientErrors) server.on('clientError', (error, socket) => {
    clientErrors.push(error.code);
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return (pathname, body, method = 'POST') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname,
      method,
      headers: { origin: ORIGIN, cookie: `${COOKIE}=${TEST_TOKEN}`,
        'content-type': 'application/json', 'x-probe-csrf': csrfFor(TEST_TOKEN) } },
    res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
}

test('fixture sends a bodyless GET without corrupting the next request', async t => {
  const clientErrors = [];
  const request = await fixtureServer(t, (pathname, req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString() }));
    });
  }, clientErrors);
  assert.deepEqual((await request('/api/paid/status', {}, 'GET')).body, { method: 'GET', body: '' });
  assert.deepEqual((await request('/api/paid/pack', { consent: true })).body,
    { method: 'POST', body: '{"consent":true}' });
  assert.deepEqual(clientErrors, []);
});

test('mock disable and rollback deny paid operations until re-enabled', async t => {
  const guest = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(TEST_TOKEN)),
    recovery_code_hash: 'confirmed' };
  const purchase = { id: randomUUID(), guest_id: guest.id, state: 'ready',
    credits: 100, checkout_id: 'cs_fixture', checkout_url: 'https://checkout.stripe.com/c/pay/fixture',
    selected_country: 'AU' };
  let prepares = 0;
  const store = {
    async authenticate() { return guest; },
    async hasPackHistory() { return true; },
    async preparePackPurchase() { prepares++; return purchase; },
  };
  const stripe = { paidIdentity: STAGING, checkout: { sessions: { async retrieve(id) {
    return { id, livemode: false, mode: 'payment', status: 'open', url: purchase.checkout_url,
      billing_address_collection: 'required',
      metadata: { probe_guest: guest.id, probe_pack: purchase.id, probe_credits: '100' } };
  } } } };
  const prepaid = { enabled: true, identity: STAGING, origin: ORIGIN,
    admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
    consentVersion: PREPAID_CONSENT_VERSION, creditsPerPack: 100 };
  const config = { identity: STAGING, enabled: false, origin: ORIGIN, prepaid };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe,
    notifyOperator: async () => {}, verifyToken: async () => true }));
  const pack = () => request('/api/paid/pack', { consent: true,
    consentVersion: PREPAID_CONSENT_VERSION,
    termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' });
  assert.equal((await pack()).status, 200);
  prepaid.enabled = false;
  for (const [path, body, method] of [
    ['/api/paid/pack', {}, 'POST'], ['/api/paid/capture', { action: 'metadata' }, 'POST'],
    ['/api/paid/capture', { action: 'screenshot' }, 'POST'], ['/api/paid/status', {}, 'GET'],
  ]) {
    assert.equal((await request(path, body, method)).status, 503);
  }
  assert.equal(prepares, 1);
  prepaid.checkoutEnabled = false;
  prepaid.captureEnabled = false;
  prepaid.zyteEnabled = false;
  prepaid.enabled = true;
  assert.equal((await pack()).body.error, 'checkout_disabled');
  assert.equal((await request('/api/paid/capture', { action: 'screenshot' })).body.error, 'capture_disabled');
  assert.equal(prepares, 1);
  prepaid.checkoutEnabled = true;
  prepaid.captureEnabled = true;
  prepaid.zyteEnabled = true;
  assert.equal((await pack()).status, 200);
  assert.equal(prepares, 2);
});

test('unset or mismatched deployment identity denies paid routes before store access', async t => {
  const staging = { PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1', NODE_ENV: 'test' };
  assert.equal(loadConfig(staging).identity.environment, 'staging');
  for (const env of [
    { ...staging, PROBE_ENVIRONMENT: undefined },
    { ...staging, RENDER: '1', RENDER_SERVICE_NAME: 'probe' },
  ]) {
    const config = loadConfig({ ...env, PAID_PREPAID_ENABLED: '1',
      PAID_CHECKOUT_ENABLED: '1', PAID_CAPTURE_ENABLED: '1', PAID_ZYTE_ENABLED: '1' });
    assert.equal(config.identity, null);
    assert.equal(config.prepaid.enabled, false);
    const request = await fixtureServer(t, createBillingHandler({ config, env: {} }));
    for (const [path, body, method] of [
      ['/api/paid/pack', {}, 'POST'], ['/api/paid/capture', { action: 'metadata' }, 'POST'],
      ['/api/paid/capture', { action: 'screenshot' }, 'POST'], ['/api/paid/status', {}, 'GET'],
    ]) assert.equal((await request(path, body, method)).status, 404);
  }
});

test('all admission and checkout switch combinations gate only their lane', async t => {
  const guest = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(TEST_TOKEN)),
    recovery_code_hash: 'recovery-confirmed' };
  let prepared = 0;
  let history = false;
  const store = {
    async authenticate() { return guest; },
    async hasPackHistory() { return history; },
    async preparePackPurchase() {
      prepared++;
      return { state: 'new', id: randomUUID(), credits: 100, amount_cents: 500, selected_country: 'AU' };
    },
    async packReady() {},
    async packUncertain() {},
  };
  const prepaid = { enabled: true, consentVersion: PREPAID_CONSENT_VERSION,
    origin: ORIGIN, packPriceCents: 500, creditsPerPack: 100, capCents: 1200,
    allowlistRequired: false, inviteHashes: [], identity: STAGING,
    consentText: 'Fixture prepaid terms.' };
  const config = { identity: STAGING, enabled: false, origin: ORIGIN,
    reason: 'postpaid disabled', prepaid };
  const stripe = {
    paidIdentity: STAGING,
    accounts: { async retrieve() { return { country: 'AU', default_currency: 'aud' }; } },
    paymentMethodConfigurations: { async list() {
      return { has_more: false, data: [{ id: 'pmc_fixture',
        name: 'PROBE sandbox card-only setup v1', livemode: false,
        active: true, card: { available: true, display_preference: { value: 'on' } },
        link: { display_preference: { value: 'off' } } }] };
    } },
    checkout: { sessions: { async create(params) {
      const metadata = params.metadata;
      return { id: 'cs_fixture', livemode: false, mode: 'payment',
        status: 'open', url: 'https://checkout.stripe.com/c/pay/fixture',
        metadata };
    } } },
  };
  const request = await fixtureServer(t, createBillingHandler({
    config, store, stripe, notifyOperator: async () => {},
    verifyToken: async () => true,
  }));

  for (const admission of [false, true]) {
    for (const checkout of [false, true]) {
      history = false;
      prepared = 0;
      prepaid.admissionEnabled = admission;
      prepaid.checkoutEnabled = checkout;
      prepaid.captureEnabled = true;
      prepaid.zyteEnabled = true;
      const response = await request('/api/paid/pack',
        { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
          termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' });
      if (!checkout) assert.equal(response.body.error, 'checkout_disabled');
      else if (!admission) assert.equal(response.body.error, 'admission_disabled');
      else {
        assert.equal(response.status, 200);
        assert.equal(response.body.url, 'https://checkout.stripe.com/c/pay/fixture');
        assert.equal(prepared, 1);
      }
      if (checkout) {
        history = true;
        prepared = 0;
        const admitted = await request('/api/paid/pack',
          { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
          termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' });
        if (admission) {
          assert.equal(admitted.status, 200);
        } else {
          assert.equal(admitted.status, 200, 'admission off must not block an admitted guest');
        }
        assert.equal(prepared, 1);
        history = false;
      }
    }
  }
});

test('all capture and Zyte switch combinations gate only their lane', async t => {
  const guest = { id: randomUUID(), currency: 'usd', csrf_hash: hash(csrfFor(TEST_TOKEN)),
    recovery_code_hash: 'recovery-confirmed' };
  let reserves = 0;
  const state = { balance: 10 };
  const store = {
    async authenticate() { return guest; },
    async status() { return { state: 'active', jobs: [] }; },
    async creditStatus() { return { balanceCredits: state.balance, reservedCredits: 0 }; },
    async reserveCredit() { reserves++; state.balance--; },
    async refundCreditPartial() { state.balance++; },
    async settleCredit() {},
  };
  const prepaid = { enabled: true, consentVersion: PREPAID_CONSENT_VERSION,
    origin: ORIGIN, packPriceCents: 500, creditsPerPack: 100, capCents: 1200,
    allowlistRequired: false, inviteHashes: [],
    admissionEnabled: true, checkoutEnabled: true, identity: STAGING,
    rates: [{ sourceId: 'fixture', mode: 'http', hosts: ['example.com'], maxRequests: 2 }] };
  const config = { identity: STAGING, enabled: false, origin: ORIGIN,
    reason: 'postpaid disabled', rates: [], prepaid };
  const site = { name: 'Fixture', sourceId: 'fixture', url: 'https://example.com/{}',
    checkMethod: 'message', positiveMsg: 'profile-marker', errorMsg: 'user not found' };
  const screenshotData = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4092, 7),
    Buffer.from([0xff, 0xd9])]).toString('base64');
  const captured = { status: 200, headers: { 'content-type': 'text/html' },
    body: '<title>Fixture profile</title>profile-marker', url: 'https://example.com/alice' };
  let screenshotCalls = 0;
  let zyteCalls = 0;
  const request = await fixtureServer(t, createBillingHandler({
    env: {}, config, store, stripe: {}, sites: [site],
    suppression: { suppressionConfigured: () => true, isSuppressed: () => false },
    captureTransport: async () => captured,
    captureScreenshotFetch: async () => { screenshotCalls++; return { ...captured, screenshot: screenshotData }; },
    captureZyteFetch: async () => { zyteCalls++; return captured; },
  }));
  const requestKey = randomUUID();

  for (const capture of [false, true]) {
    for (const zyte of [false, true]) {
      reserves = 0;
      prepaid.captureEnabled = capture;
      prepaid.zyteEnabled = zyte;

      const screenshot = await request('/api/paid/capture',
        { requestKey: randomUUID(), action: 'screenshot',
          url: `https://example.com/alice-${capture}-${zyte}-screenshot` });
      if (!capture) assert.equal(screenshot.body.error, 'capture_disabled');
      else if (!zyte) assert.equal(screenshot.body.error, 'paid_zyte_disabled');
      else {
        assert.equal(screenshot.status, 200);
        assert.equal(screenshot.body.path, 'zyte');
        assert.equal(screenshot.body.screenshot, screenshotData);
      }
      if (!capture || !zyte) {
        assert.equal(reserves, 0, 'disabled screenshot lane precedes reserve');
      }
      reserves = 0;

      const hard = await request('/api/paid/capture',
        { requestKey: randomUUID(), action: 'metadata',
          sourceId: 'fixture', username: `alice-${capture}-${zyte}-hard` });
      if (!capture) assert.equal(hard.body.error, 'capture_disabled');
      else if (!zyte) assert.equal(hard.body.error, 'paid_zyte_disabled');
      else {
        assert.equal(hard.status, 200);
        assert.equal(hard.body.path, 'zyte');
      }
      if (!capture || !zyte) {
        assert.equal(reserves, 0, 'disabled hard lane precedes reserve');
      }
      reserves = 0;

      const regular = await request('/api/paid/capture',
        { requestKey: randomUUID(), action: 'metadata',
          url: `https://example.com/alice-${capture}-${zyte}-regular` });
      if (!capture) {
        assert.equal(regular.body.error, 'capture_disabled');
        assert.equal(reserves, 0);
      } else {
        assert.equal(regular.status, 200,
          'regular capture succeeds independently of the Zyte switch');
        assert.equal(regular.body.path, 'regular');
        assert.equal(reserves, 1);
      }
    }
  }
  assert.equal(screenshotCalls, 1);
  assert.equal(zyteCalls, 1);
});

test('flat switches and prepaid default off for staging and production', () => {
  for (const [name, identity, env] of [
    ['staging', STAGING, { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
      PAID_ORIGIN: STAGING.origin }],
    ['production', PRODUCTION, { PROBE_ENVIRONMENT: 'production', RENDER: '1',
      RENDER_SERVICE_NAME: 'probe', PAID_ORIGIN: PRODUCTION.origin }],
  ]) {
    const config = loadPrepaidConfig(env, identity);
    assert.equal(config.identity?.environment, name);
    assert.equal(config.enabled, false, name);
    assert.equal(config.admissionEnabled, false, name);
    assert.equal(config.checkoutEnabled, false, name);
    assert.equal(config.captureEnabled, false, name);
    assert.equal(config.zyteEnabled, false, name);
  }

  for (const file of ['render.yaml', 'render.staging.yaml']) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /key: PAID_PREPAID_ENABLED\s+sync: false/);
    for (const name of ['PAID_ADMISSION_ENABLED', 'PAID_CHECKOUT_ENABLED',
      'PAID_CAPTURE_ENABLED', 'PAID_ZYTE_ENABLED']) {
      assert.match(text, new RegExp(`key: ${name}\\s+value: "0"`));
    }
  }
});

test('flat switches enable only their own lane and only for exact 1', () => {
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' };
  const switches = {
    PAID_ADMISSION_ENABLED: 'admissionEnabled',
    PAID_CHECKOUT_ENABLED: 'checkoutEnabled',
    PAID_CAPTURE_ENABLED: 'captureEnabled',
    PAID_ZYTE_ENABLED: 'zyteEnabled',
  };
  for (const [name, field] of Object.entries(switches)) {
    for (const value of ['1', '0', 'true', '', undefined]) {
      const config = loadPrepaidConfig({ ...env, [name]: value });
      assert.equal(config.enabled, false);
      for (const other of Object.values(switches)) {
        assert.equal(config[other], other === field && value === '1', `${name}=${value} ${other}`);
      }
    }
  }
});
