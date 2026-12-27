'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const Stripe = require('stripe');
const { randomUUID } = require('node:crypto');
const { loadConfig, CONSENT_VERSION, CONSENT_TEXT, PILOT_SOURCE_IDS,
  APPROVED_SOURCE_IDS, PILOT_SUPPLIER_MICROS, PILOT_MARGIN_MICROS, paidTargetTemplate } = require('../lib/billing/config');
const { transaction } = require('../lib/billing/db');
const { Store, reserveAllowed, centsForDebt, intentPaymentMethodId } = require('../lib/billing/store');
const { startSetup, processWebhook, collect, createStripe, assertAustralianAccount, checkSandboxConfiguration, cardOnlyConfiguration } = require('../lib/billing/stripe');
const { execute, targetFor, classifyResponse, readHttpProviderData,
  decodeHttpBodyPrefix, PAID_MAX_BODY } = require('../lib/billing/zyte');
const { createBillingHandler, COOKIE, csrfFor, recoveryHash, hash, readRaw } = require('../lib/routes/billing');
const { tick } = require('../scripts/billing-worker');

const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const RESOLVED_STAGING_IDENTITY = Object.freeze({ ...TEST_IDENTITY,
  origin: 'https://probe-staging.onrender.com' });
const PREPAID_OFF = { enabled: false, identity: TEST_IDENTITY,
  admissionEnabled: false, checkoutEnabled: false, captureEnabled: false, zyteEnabled: false };
const config = { staging: true, identity: TEST_IDENTITY, enabled: true, origin: 'https://staging.example.test',
  consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT, termsHash: 'a'.repeat(64),
  creditMicros: 1000000, thresholdMicros: 500000, minimumCents: 1,
  prepaid: PREPAID_OFF,
  rates: [{ sourceId: 'fixture', source: 'Fixture', mode: 'http', hosts: ['example.com'], supplierMicros: 2000,
    marginMicros: 1000, maximumMicros: 3000 }] };
const site = { name: 'Fixture', sourceId: 'fixture', category: 'developer', url: 'https://example.com/{}',
  checkMethod: 'message', positiveMsg: 'profile-marker', errorMsg: 'user not found' };
const accounts = { async retrieve() { return { country: 'AU', default_currency: 'aud' }; } };
const paymentMethodConfigurations = { async list() {
  return { has_more: false, data: [{ id: 'pmc_fixture', name: 'PROBE sandbox card-only setup v1',
    active: true, livemode: false, card: { available: true, display_preference: { value: 'on' } },
    link: { display_preference: { value: 'off' } } }] };
} };
const guest = () => ({ currency: 'usd', id: randomUUID(), state: 'active', customer_id: 'cus_fixture',
  payment_method_id: 'pm_fixture', consent_version: CONSENT_VERSION, terms_hash: config.termsHash,
  consent_at: new Date(), expires_at: new Date(Date.now() + 3600000),
  cap_micros: null, debt_micros: '0', paid_micros: '0', reserved_micros: '0',
  remainder_numerator: '0', remainder_denominator: '1' });
function poolWith(query) {
  const queries = [];
  const client = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return { rows: [], rowCount: 0 };
      return query(sql, values);
    },
    release() {},
  };
  return { queries, async connect() { return client; }, query: client.query };
}
async function fixtureServer(t, handler) {
  const server = http.createServer((req, res) => { void handler(new URL(req.url, 'http://localhost').pathname, req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return (pathname, options = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: `/api/paid/${pathname}`,
      method: options.method || 'GET', headers: options.headers || {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}
test('disabled and non-staging endpoints never initialize dependencies or spend', async t => {
  let calls = 0;
  const store = new Proxy({}, { get() { calls++; throw new Error('external dependency forbidden'); } });
  const request = await fixtureServer(t, createBillingHandler({
    env: { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' }, store, stripe: {} }));
  assert.equal((await request('config')).body.enabled, false);
  assert.equal((await request('jobs', { method: 'POST', body: {} })).status, 503);
  for (const endpoint of ['replacement','recovery','resume','recovery-code','restore-session']) {
    assert.equal((await request(endpoint, { method: 'POST', body: {} })).status, 503);
  }
  // Unsigned webhooks remain closed while paid surfaces are disabled.
  assert.equal((await request('webhook', { method: 'POST' })).status, 503);
  assert.equal(calls, 0);
  const other = await fixtureServer(t, createBillingHandler({ env: {}, store, stripe: {} }));
  assert.equal((await other('config')).status, 404);
  assert.equal(loadConfig({ PROBE_STAGING: '1', PAID_INFRA_ENABLED: '1' }, [site]).enabled, false);
  assert.throws(() => createStripe({ NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    STRIPE_SECRET_KEY: 'sk_live_fixture' }, RESOLVED_STAGING_IDENTITY), /sandbox_key/);
});
test('billing handler logs safe database diagnostics and returns a generic error', async t => {
  const logs = [];
  t.mock.method(console, 'error', message => logs.push(message));
  const store = { async authenticate() {
    throw Object.assign(new Error('******private-host/db SELECT secret'), { code: '28P01' });
  } };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  const response = await request('status', { headers: { cookie: `${COOKIE}=${'f'.repeat(43)}` } });
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { error: 'billing_unavailable' });
  assert.deepEqual(logs, ['[billing] handler failed: Database authentication failed (28P01). Check the database password and exact session-pooler username from Supabase Connect.']);
});
test('paid jobs require a catalog source ID on the rate card before enqueue or reservation', async t => {
  const token = 'f'.repeat(43);
  const owner = { ...guest(), csrf_hash: hash(csrfFor(token)) };
  const enqueued = [];
  const store = {
    async authenticate(value) { return value === hash(token) ? owner : null; },
    async enqueue(...args) { enqueued.push(args); return 'fixture-job'; },
  };
  const request = await fixtureServer(t, createBillingHandler({ config, sites: [site], store, stripe: {}, suppression: { suppressionConfigured: () => true, isSuppressed: () => false } }));
  const headers = { origin: config.origin, cookie: `${COOKIE}=${token}`, 'content-type': 'application/json',
    'x-probe-csrf': csrfFor(token) };
  const base = { username: 'alice', requestKey: randomUUID() };
  const offCard = await request('jobs', { method: 'POST', headers, body: { ...base, sourceId: 'not-on-card' } });
  assert.equal(offCard.status, 400);
  assert.equal(enqueued.length, 0);
  const legacyName = await request('jobs', { method: 'POST', headers, body: { ...base, source: 'Fixture' } });
  assert.equal(legacyName.status, 400);
  assert.equal(enqueued.length, 0);
  const accepted = await request('jobs', { method: 'POST', headers, body: { ...base, sourceId: 'fixture' } });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.reservationMicros, 3000);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0][2], site);
});
test('Newgrounds paid requests use a fixed host policy and its reviewed GET adapter', async () => {
  const source = require('../sites.json').find(item => item.sourceId === 'newgrounds');
  const rate = { sourceId: 'newgrounds', mode: 'http', hosts: ['newgrounds.com'], maxRequests: 6 };
  const target = targetFor(source, 'alice', rate);
  assert.equal(target, 'https://alice.newgrounds.com/');
  assert.throws(() => targetFor(source, 'alice.attacker.test', rate), /invalid_source_username/);
  assert.throws(() => targetFor(source, 'alice', { ...rate, hosts: ['attacker.test'] }), /paid_host_guard/);
  assert.throws(() => targetFor({ ...source, url: 'https://{}.attacker.test/' }, 'alice', rate),
    /unsupported_paid_source/);

  const job = { source: source.name, username: 'alice', rate, attempt_id: randomUUID(), target_url: target };
  const outcome = await execute(job, source, 'fixture', async (_url, options) => {
    const request = JSON.parse(options.body);
    assert.deepEqual(request.customHttpRequestHeaders, [
      { name: 'User-Agent', value: 'PROBE/1.0 (+https://usernameprobe.com)' },
    ]);
    return Response.json({ url: target, statusCode: 200, echoData: request.echoData,
      httpResponseHeaders: [], httpResponseBody: Buffer.from('Account').toString('base64') });
  }, async () => {}, async () => {});
  assert.equal(outcome.result.status, 'found');
});
test('paid expansion IDs resolve only to their approved catalog targets and rates', t => {
  const sites = require('../sites.json');
  const expansionIds = ['7cup', 'cloudflare', 'codepen', 'kickstarter', 'newgrounds', 'diigo', 'redbubble'];
  assert.equal(APPROVED_SOURCE_IDS.length, 22);
  assert.deepEqual(expansionIds.filter(id => !APPROVED_SOURCE_IDS.includes(id)), []);
  assert.equal(APPROVED_SOURCE_IDS.includes('peerlist'), false);

  const approvedSites = APPROVED_SOURCE_IDS.map(sourceId => sites.find(source => source.sourceId === sourceId));
  assert.equal(approvedSites.every(Boolean), true);
  const targets = {
    '7cup': 'https://www.7cups.com/@alice',
    cloudflare: 'https://community.cloudflare.com/u/alice/card.json',
    codepen: 'https://codepen.io/alice',
    kickstarter: 'https://www.kickstarter.com/profile/alice',
    newgrounds: 'https://alice.newgrounds.com/',
    diigo: 'https://www.diigo.com/interact_api/load_profile_info?name=alice',
    redbubble: 'https://www.redbubble.com/people/alice/shop',
  };
  const rates = approvedSites.map(source => {
    const template = paidTargetTemplate(source);
    assert.equal(typeof template, 'string', `${source.sourceId} has a supported template`);
    const host = source.sourceId === 'newgrounds'
      ? 'newgrounds.com' : new URL(template.replaceAll('{}', 'alice')).hostname;
    return { sourceId: source.sourceId, mode: 'http', hosts: [host],
      supplierMicros: PILOT_SUPPLIER_MICROS, marginMicros: PILOT_MARGIN_MICROS };
  });
  const ratesById = new Map(rates.map(rate => [rate.sourceId, rate]));
  for (const [sourceId, expectedTarget] of Object.entries(targets)) {
    const source = sites.find(item => item.sourceId === sourceId);
    assert.equal(targetFor(source, 'alice', ratesById.get(sourceId)), expectedTarget);
  }
  for (const [sourceId, patch] of [
    ['cloudflare', { apiUrl: 'https://community.cloudflare.com/private/{}' }],
    ['diigo', { apiUrl: 'https://www.diigo.com/private/{}' }],
    ['redbubble', { checkUrl: 'https://www.redbubble.com/private/{}' }],
    ['newgrounds', { url: 'https://{}.attacker.test/' }],
  ]) {
    const source = sites.find(item => item.sourceId === sourceId);
    assert.throws(() => targetFor({ ...source, ...patch }, 'alice', ratesById.get(sourceId)),
      /unsupported_paid_source/);
  }

  const directory = path.join(__dirname, '..', 'billing-private', `fixture-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'rate-fixture.json');
  fs.writeFileSync(file, JSON.stringify({ currency: 'usd', billability: 'authoritative-reconciliation',
    allocationPolicy: 'domain-window-equal-share-usd-v1', costBasis: 'pre-credit', measured: true,
    measurementReference: 'UNIT-TEST-ONLY-NOT-LAUNCH-RATES', creditMicros: config.creditMicros,
    thresholdMicros: config.thresholdMicros, minimumCents: 50, sources: rates }));
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_INFRA_ENABLED: '1', PAID_MONEY_PATH_VERIFIED: '1',
    PAID_USD_MONEY_PATH_VERIFIED: '1', STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', ZYTE_API_KEY: 'fixture', DATABASE_URL: 'not-contacted',
    PAID_ORIGIN: 'https://probe-staging.onrender.com', PAID_RATE_CONFIG_PATH: file, TURNSTILE_SECRET: 'fixture',
    TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com' };
  const loaded = loadConfig(env, sites);
  assert.equal(loaded.enabled, true);
  assert.equal(loaded.rates.length, 22);
});
test('recovery routes require the owning cookie, same origin, CSRF and explicit current consent; settlement and resume are separate actions', async t => {
  const token = 'r'.repeat(43);
  const owner = { ...guest(), state: 'action_required', csrf_hash: hash(csrfFor(token)) };
  const recoverySetup = { id: randomUUID(), guest_id: owner.id,
    collection_id: randomUUID(), terms_hash: config.termsHash,
    customer_id: owner.customer_id, checkout_id: 'cs_recovery_fixture',
    checkout_url: 'https://checkout.stripe.com/c/pay/fixture#intact' };
  let resumed = 0;
  let prepared = 0;
  const store = {
    async authenticate(value) { return value === hash(token) ? owner : null; },
    async prepareRecovery(id) {
      assert.equal(id, owner.id); prepared++;
      return { ...recoverySetup, state: 'ready' };
    },
    async resume(id, terms) { assert.equal(id, owner.id); assert.equal(terms.termsHash, config.termsHash); resumed++; },
  };
  const stripe = { checkout: { sessions: { async retrieve(id) {
    assert.equal(id, recoverySetup.checkout_id);
    return { id, livemode: false, mode: 'payment', status: 'open', url: recoverySetup.checkout_url,
      customer: owner.customer_id, metadata: { probe_recovery: recoverySetup.id,
        probe_collection: recoverySetup.collection_id, probe_guest: owner.id,
        probe_terms: recoverySetup.terms_hash } };
  } } } };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe }));
  const headers = { origin: config.origin, 'content-type': 'application/json',
    cookie: `${COOKIE}=${token}`, 'x-probe-csrf': csrfFor(token) };
  const body = { consent: true, consentVersion: CONSENT_VERSION, termsHash: config.termsHash, settleDebt: true };
  for (const endpoint of ['recovery','resume','replacement']) {
    assert.equal((await request(endpoint, { method: 'GET', headers })).status, 405);
    assert.equal((await request(endpoint, { method: 'POST', headers: { ...headers, cookie: '' }, body })).status, 401);
    assert.equal((await request(endpoint, { method: 'POST', headers: { ...headers, origin: 'https://foreign.test' }, body })).status, 403);
    assert.equal((await request(endpoint, { method: 'POST', headers: { ...headers, 'x-probe-csrf': '' }, body })).status, 403);
    assert.equal((await request(endpoint, { method: 'POST', headers, body: { ...body, consent: false } })).status, 403);
    assert.equal((await request(endpoint, { method: 'POST', headers, body: { ...body, termsHash: 'b'.repeat(64) } })).status, 403);
  }
  assert.equal((await request('recovery', { method: 'POST', headers, body: { ...body, settleDebt: false } })).status, 403);
  const recovery = await request('recovery', { method: 'POST', headers, body });
  assert.equal(recovery.status, 200);
  assert.equal(recovery.body.url, 'https://checkout.stripe.com/c/pay/fixture#intact');
  assert.equal(recovery.body.authorized, false);
  assert.equal(prepared, 1);
  assert.equal(resumed, 0);
  assert.equal((await request('resume', { method: 'POST', headers, body })).status, 200);
  assert.equal(resumed, 1);
});
test('real rate parser requires explicit gates, measured per-source USD rates, private storage and test keys', t => {
  const directory = path.join(__dirname, '..', 'billing-private', `fixture-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'rate-fixture.json');
  const pilotSites = require('../sites.json').filter(source => PILOT_SOURCE_IDS.includes(source.sourceId));
  const pilotRates = pilotSites.map(source => ({
    sourceId: source.sourceId, mode: 'http',
    hosts: [new URL(source.url.replaceAll('{}', 'probe')).hostname],
    supplierMicros: PILOT_SUPPLIER_MICROS, marginMicros: PILOT_MARGIN_MICROS,
  }));
  const card = { currency: 'usd', billability: 'authoritative-reconciliation', measured: true,
    allocationPolicy: 'domain-window-equal-share-usd-v1', costBasis: 'pre-credit',
    measurementReference: 'UNIT-TEST-ONLY-NOT-LAUNCH-RATES', creditMicros: config.creditMicros,
    thresholdMicros: config.thresholdMicros, minimumCents: 50, sources: pilotRates };
  fs.writeFileSync(file, JSON.stringify(card));
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_INFRA_ENABLED: '1', PAID_MONEY_PATH_VERIFIED: '1',
    PAID_USD_MONEY_PATH_VERIFIED: '1',
    STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture', ZYTE_API_KEY: 'fixture',
    DATABASE_URL: 'not-contacted', PAID_ORIGIN: RESOLVED_STAGING_IDENTITY.origin, PAID_RATE_CONFIG_PATH: file,
    TURNSTILE_SECRET: 'fixture', TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com' };
  assert.equal(loadConfig(env, pilotSites).enabled, true);
  assert.equal(loadConfig(env, pilotSites).rates.length, 13);
  assert.equal(loadConfig(env, pilotSites).rates[0].maximumMicros, 180000);
  for (const patch of [{ PAID_MONEY_PATH_VERIFIED: '0' }, { PAID_USD_MONEY_PATH_VERIFIED: '0' },
    { PAID_USD_MONEY_PATH_VERIFIED: undefined }, { STRIPE_SECRET_KEY: 'sk_live_fixture' },
    { PROBE_STAGING: '0' }, { RENDER: '1', RENDER_SERVICE_NAME: 'probe-production' },
    { TURNSTILE_SECRET: '' }, { PAID_ORIGIN: 'http://staging.example.test' },
    { PAID_RATE_CONFIG_PATH: path.join(__dirname, 'fixture.json') }]) {
    assert.equal(loadConfig({ ...env, ...patch }, pilotSites).enabled, false);
  }
  const baseline = loadConfig(env, pilotSites).termsHash;
  for (const ipType of ['datacenter', 'residential']) {
    fs.writeFileSync(file, JSON.stringify({ ...card, sources: card.sources.map((rate, index) =>
      index === 0 ? { ...rate, ipType } : rate) }));
    const configured = loadConfig(env, pilotSites);
    assert.equal(configured.enabled, true);
    assert.equal(configured.rates[0].ipType, ipType);
    assert.notEqual(configured.termsHash, baseline);
  }
  fs.writeFileSync(file, JSON.stringify(card));
  assert.notEqual(loadConfig(env, pilotSites.map((source, index) => index === 0 ?
    { ...source, positiveMsg: 'changed-marker' } : source)).termsHash, baseline);
  for (const patch of [{ measured: false }, { minimumCents: 0 }, { minimumCents: 49 },
    { thresholdMicros: 499999 }, { currency: 'aud' },
    { sources: [{ ...card.sources[0], hosts: ['127.0.0.1'] }] },
    { sources: [{ ...card.sources[0], mode: 'browser' }] },
    { sources: [{ ...card.sources[0], ipType: 'automatic' }] },
    { sources: [{ ...card.sources[0], hosts: ['example.com', '*.example.com'] }] },
    { sources: [{ ...card.sources[0], supplierMicros: 1.1 }] },
    { sources: [{ ...card.sources[0], maximumMicros: 1, supplierMicros: 2000000 }] }]) {
    fs.writeFileSync(file, JSON.stringify({ ...card, ...patch }));
    assert.equal(loadConfig(env, pilotSites).enabled, false);
  }
  const additions = require('../sites.json').filter(source => ['etsy', 'poshmark'].includes(source.sourceId));
  assert.equal(additions.length, 2);
  const additionalRates = additions.map(source => ({
    sourceId: source.sourceId, mode: 'http',
    hosts: [new URL(source.url.replaceAll('{}', 'probe')).hostname],
    supplierMicros: PILOT_SUPPLIER_MICROS, marginMicros: PILOT_MARGIN_MICROS,
  }));
  const expandedCard = { ...card, sources: [...card.sources, ...additionalRates] };
  fs.writeFileSync(file, JSON.stringify(expandedCard));
  const expandedSites = [...pilotSites, ...additions];
  assert.equal(loadConfig(env, expandedSites).enabled, true);
  assert.equal(loadConfig(env, expandedSites).rates.length, 15);
  const etsy = additions.find(source => source.sourceId === 'etsy');
  const etsyRate = additionalRates.find(rate => rate.sourceId === 'etsy');
  const poshmark = additions.find(source => source.sourceId === 'poshmark');
  const poshmarkRate = additionalRates.find(rate => rate.sourceId === 'poshmark');
  assert.equal(targetFor(etsy, 'alice', etsyRate), 'https://www.etsy.com/people/alice');
  assert.equal(targetFor(poshmark, 'alice', poshmarkRate), 'https://poshmark.com/closet/alice');
  assert.throws(() => targetFor(etsy, 'alice', poshmarkRate), /paid_integrity_guard/);
  for (const modified of [
    { ...etsy, checkUrl: 'https://www.etsy.com/api/{}' },
    { ...etsy, url: 'https://www.etsy.com/other/{}' },
    { ...etsy, apiUrl: 'https://www.etsy.com/api/{}' },
    { ...etsy, request: { method: 'POST' } },
    { ...etsy, requestAdapter: { method: 'GET' } },
    { ...etsy, credential: { env: 'FIXTURE_KEY' } },
  ]) {
    assert.throws(() => targetFor(modified, 'alice', etsyRate), /unsupported_paid_source/);
    assert.equal(loadConfig(env, expandedSites.map(source => source === etsy ? modified : source)).enabled, false);
  }
  fs.writeFileSync(file, JSON.stringify({ ...expandedCard, sources: expandedCard.sources.slice(1) }));
  assert.equal(loadConfig(env, expandedSites).enabled, false);
  fs.writeFileSync(file, JSON.stringify({ ...card,
    sources: [...card.sources, { ...etsyRate, sourceId: 'unapproved' }] }));
  assert.equal(loadConfig(env, [...expandedSites, { ...etsy, sourceId: 'unapproved' }]).enabled, false);
});
test('session cookies are random Secure HttpOnly hashed, rate-controlled and bot checked', async t => {
  const created = [];
  const store = { async createGuest(...args) { created.push(args); }, async authenticate() { return null; } };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {}, verifyToken: async token => token === 'fixture' }));
  const headers = { origin: config.origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const missing = await request('session', { method: 'POST', headers, body: {} });
  assert.equal(missing.status, 403);
  const response = await request('session', { method: 'POST', headers, body: { cfToken: 'fixture' } });
  assert.equal(response.status, 201);
  const cookie = response.headers['set-cookie'][0];
  assert.match(cookie, /; Path=\/; HttpOnly; Secure; SameSite=Strict;/);
  const token = cookie.split(';')[0].split('=')[1];
  assert.equal(token.length, 43);
  assert.equal(created[0][0], hash(token));
  assert.equal(created[0][1], hash(response.body.csrf));
  assert.match(response.body.recoveryCode, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created[0][2], recoveryHash(response.body.recoveryCode));
  assert.notEqual(response.body.recoveryCode, token);
  assert.equal(response.body.csrf, csrfFor(token));
  assert.equal(JSON.stringify(created).includes(token), false);
  assert.equal(JSON.stringify(created).includes(response.body.recoveryCode), false);
});
test('recovery codes restore only through explicit same-origin bot-verified POST, rotate cookies and never expose code/hash on status', async t => {
  const code = 'k'.repeat(43);
  const existingToken = 'j'.repeat(43);
  const owner = { ...guest(), token_hash: hash(existingToken), csrf_hash: hash(csrfFor(existingToken)) };
  const restored = [];
  const replaced = [];
  const store = {
    async authenticate(value) { return value === owner.token_hash ? owner : null; },
    async restoreSession(...values) {
      if (values[0] !== recoveryHash(code)) {
        const error = new Error('invalid_recovery_code'); error.publicCode = error.message; error.status = 401; throw error;
      }
      restored.push(values);
    },
    async setRecoveryCode(...values) { replaced.push(values); },
    async createGuest() { assert.fail('Restoration must not create another guest.'); },
  };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {}, verifyToken: async value => value === 'fixture' }));
  const headers = { origin: config.origin, 'content-type': 'application/json' };
  const body = { restore: true, recoveryCode: code, cfToken: 'fixture' };
  assert.equal((await request('restore-session', { method: 'GET', headers })).status, 405);
  for (const patch of [{ restore: false }, { recoveryCode: 'short' }, { extra: true }]) {
    assert.equal((await request('restore-session', { method: 'POST', headers, body: { ...body, ...patch } })).status, 400);
  }
  assert.equal((await request('restore-session', { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body })).status, 403);
  assert.equal((await request('restore-session', { method: 'POST', headers, body: { ...body, cfToken: '' } })).status, 403);
  assert.equal((await request('restore-session', { method: 'POST', headers, body: { ...body, recoveryCode: 'x'.repeat(43) } })).status, 401);
  assert.equal((await request('restore-session', { method: 'POST', headers: { ...headers, cookie: `${COOKIE}=${existingToken}` }, body })).status, 409);
  assert.equal(restored.length, 0);
  const result = await request('restore-session', { method: 'POST', headers: { ...headers, cookie: `${COOKIE}=${'z'.repeat(43)}` }, body });
  assert.equal(result.status, 200);
  assert.equal(result.body.authorized, false);
  assert.equal(result.body.restored, true);
  const cookie = result.headers['set-cookie'][0];
  const token = cookie.split(';')[0].split('=')[1];
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(restored[0], [recoveryHash(code), hash(token), hash(csrfFor(token))]);
  assert.notEqual(token, existingToken);
  assert.equal(JSON.stringify(restored).includes(code), false);
  assert.equal(Object.hasOwn(result.body, 'recoveryCode'), false);
  const auth = { ...headers, cookie: `${COOKIE}=${existingToken}`, 'x-probe-csrf': csrfFor(existingToken) };
  assert.equal((await request('recovery-code', { method: 'POST', headers: auth, body: {} })).status, 400);
  assert.equal((await request('recovery-code', { method: 'POST', headers: { ...auth, 'x-probe-csrf': '' }, body: { replaceRecoveryCode: true } })).status, 403);
  const replacement = await request('recovery-code', { method: 'POST', headers: auth, body: { replaceRecoveryCode: true } });
  assert.equal(replacement.status, 200);
  assert.deepEqual(replaced[0], [owner.id, hash(existingToken), recoveryHash(replacement.body.recoveryCode)]);
});
test('forged sessions, missing CSRF, cross-origin and cross-site requests fail closed', async t => {
  const token = 'b'.repeat(43);
  const owner = { ...guest(), csrf_hash: hash(csrfFor(token)) };
  let changes = 0;
  const store = { async authenticate(value) { return value === hash(token) ? owner : null; },
    async revoke() { changes++; }, async status(id) { assert.equal(id, owner.id); return { state: 'active', jobs: [], usage: [] }; } };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  const headers = { origin: config.origin, cookie: `${COOKIE}=${token}`, 'content-type': 'application/json',
    'x-probe-csrf': csrfFor(token) };
  assert.equal((await request('status')).status, 401);
  assert.equal((await request('status', { headers: { cookie: `${COOKIE}=${'x'.repeat(43)}` } })).status, 401);
  assert.equal((await request('revoke', { method: 'POST', headers: { ...headers, 'x-probe-csrf': '' }, body: {} })).status, 403);
  assert.equal((await request('revoke', { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body: {} })).status, 403);
  assert.equal((await request('revoke', { method: 'POST', headers: { ...headers, 'sec-fetch-site': 'cross-site' }, body: {} })).status, 403);
  assert.equal((await request('status', { headers: { cookie: headers.cookie } })).status, 200);
  assert.equal((await request('revoke', { method: 'POST', headers, body: {} })).status, 200);
  assert.equal(changes, 1);
  assert.equal((await request('session', { method: 'POST', headers: { ...headers, cookie: `${COOKIE}=${'x'.repeat(43)}` }, body: {} })).status, 401);
});
test('setup requires explicit current consent and does not authorize through a return URL', async t => {
  const token = 'c'.repeat(43);
  const owner = { ...guest(), csrf_hash: hash(csrfFor(token)) };
  let setupCalls = 0;
  const store = { async authenticate() { return owner; }, async prepareSetup() { setupCalls++; throw new Error('not expected'); } };
  const request = await fixtureServer(t, createBillingHandler({ config, store, stripe: {} }));
  const headers = { origin: config.origin, cookie: `${COOKIE}=${token}`, 'content-type': 'application/json', 'x-probe-csrf': csrfFor(token) };
  for (const body of [{}, { consent: true }, { consent: true, consentVersion: CONSENT_VERSION, termsHash: 'wrong' }]) {
    assert.equal((await request('setup', { method: 'POST', headers, body })).status, 403);
  }
  assert.equal((await request('setup', { headers })).status, 405);
  assert.equal(setupCalls, 0);
});
test('hosted setup creation uses durable ownership metadata and distinct idempotency keys', async () => {
  const setup = { id: randomUUID(), state: 'creating', customer_id: null,
    checkout_id: null, checkout_url: null };
  const calls = [];
  const store = {
    async prepareSetup(guestId, terms) {
      setup.guest_id = guestId; setup.terms_hash = terms.termsHash; return setup;
    },
    async setupCustomer(id, customer) { assert.equal(id, setup.id); setup.customer_id = customer; },
    async setupReady(id, checkout) {
      setup.state = 'ready'; setup.checkout_id = checkout.id; setup.checkout_url = checkout.url;
    },
    async setupUncertain() { throw new Error('unexpected'); },
  };
  const stripe = {
    accounts,
    paymentMethodConfigurations,
    customers: { async create(params, opts) { calls.push({ params, opts }); return { id: 'cus_fixture' }; } },
    checkout: { sessions: { async create(params, opts) {
      calls.push({ params, opts });
      assert.equal(params.mode, 'setup');
      assert.equal(params.currency, 'usd');
      assert.equal(params.payment_method_configuration, 'pmc_fixture');
      assert.equal(Object.hasOwn(params, 'payment_method_types'), false);
      assert.equal(params.customer, 'cus_fixture');
      assert.equal(params.setup_intent_data.metadata.probe_setup, setup.id);
      assert.equal(params.success_url.includes('?'), false);
      return { id: 'cs_test_fixture', livemode: false, url: 'https://checkout.stripe.com/c/pay/cs_test_fixture' };
    }, async retrieve(id) {
      assert.equal(id, setup.checkout_id);
      return { id, livemode: false, mode: 'setup', status: 'open', url: setup.checkout_url,
        customer: setup.customer_id, metadata: { probe_setup: setup.id, probe_guest: setup.guest_id,
        probe_terms: config.termsHash } };
    } } },
  };
  const id = randomUUID();
  const first = await startSetup(store, stripe, id, config);
  assert.equal(await startSetup(store, stripe, id, config), first);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].opts.idempotencyKey, calls[1].opts.idempotencyKey);
});
test('uncertain setup is persisted rather than silently re-created', async () => {
  let uncertain = 0;
  const store = { async prepareSetup() { return { id: randomUUID(), state: 'creating', customer_id: 'cus_fixture' }; },
    async setupUncertain() { uncertain++; } };
  await assert.rejects(startSetup(store, { accounts, paymentMethodConfigurations, checkout: { sessions: { async create() { throw new Error('network'); } } } },
    randomUUID(), config), /setup_uncertain/);
  assert.equal(uncertain, 1);
});
test('Stripe account must be Australian with USD settlement before new hosted setup/collection', async () => {
  await assertAustralianAccount({ accounts });
  await assert.rejects(assertAustralianAccount({ accounts: { async retrieve() {
    return { country: 'US', default_currency: 'aud' };
  } } }), /australian_aud_account_required/);
});
test('sandbox readiness retrieves only AU/USD configuration and never exposes identity or secrets', async () => {
  let calls = 0;
  const identityEnv = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' };
  const stripe = { accounts: { async retrieve() {
    calls++;
    return { country: 'AU', default_currency: 'aud', id: 'acct_private', email: 'private@example.com' };
  } } };
  const result = await checkSandboxConfiguration(stripe,
    { ...identityEnv, STRIPE_WEBHOOK_SECRET: 'whsec_private' }, TEST_IDENTITY);
  assert.deepEqual(result, { country: 'AU', currency: 'usd', settlementCurrency: 'aud', mode: 'test', webhookSecretConfigured: true,
    stripeRequests: 1, paymentRequests: 0, providerRequests: 0, acceptanceVerified: false });
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal((await checkSandboxConfiguration(stripe, identityEnv, TEST_IDENTITY)).webhookSecretConfigured, false);
  assert.throws(() => createStripe({ ...identityEnv, STRIPE_SECRET_KEY: 'sk_live_private' },
    RESOLVED_STAGING_IDENTITY), /sandbox_key_required/);
  await assert.rejects(checkSandboxConfiguration({ accounts: { async retrieve() {
    return { country: 'US', default_currency: 'aud' };
  } } }, identityEnv, TEST_IDENTITY), /australian_aud_account_required/);
});
test('current Checkout uses a verified dedicated card-only configuration, not removed payment_method_types', async () => {
  assert.equal(await cardOnlyConfiguration({ paymentMethodConfigurations }, TEST_IDENTITY), 'pmc_fixture');
  let created;
  const defaults = { id: 'pmc_default', is_default: true, livemode: false,
    card: { available: true, display_preference: { value: 'on' } },
    link: { available: true, display_preference: { value: 'on' } } };
  const api = { async list() { return { data: [defaults], has_more: false }; },
    async create(params, opts) {
      created = { params, opts };
      return { ...defaults, id: 'pmc_new', active: true, name: params.name,
        link: { available: true, display_preference: { value: 'off' } } };
    } };
  assert.equal(await cardOnlyConfiguration({ paymentMethodConfigurations: api }, TEST_IDENTITY), 'pmc_new');
  assert.equal(created.params.card.display_preference.preference, 'on');
  assert.equal(created.params.link.display_preference.preference, 'off');
  assert.equal(created.opts.idempotencyKey, 'probe-sandbox-card-only-setup-config-v1');
  for (const override of [{ active: false }, { livemode: true },
    { link: { display_preference: { value: 'on' } } }]) {
    const base = (await paymentMethodConfigurations.list()).data[0];
    const invalid = { ...base, ...override };
    await assert.rejects(cardOnlyConfiguration({ paymentMethodConfigurations: {
      async list() { return { data: [invalid], has_more: false }; },
    } }, TEST_IDENTITY), /card_configuration_required/);
  }
  await assert.rejects(cardOnlyConfiguration({ paymentMethodConfigurations: {
    async list() { return { data: [], has_more: true }; },
  } }, TEST_IDENTITY), /payment_configuration_operator_review/);
});
test('webhook consumes signed raw bytes; invalid signatures and live events never authorize', async t => {
  const sdk = new Stripe('sk_test_fixture');
  const secret = 'whsec_fixture';
  const event = { id: 'evt_fixture', type: 'unrelated', livemode: false, data: { object: { id: 'obj_fixture' } } };
  const raw = JSON.stringify(event);
  let retrieved = 0;
  sdk.checkout.sessions.retrieve = async () => { retrieved++; throw new Error('forbidden'); };
  const request = await fixtureServer(t, createBillingHandler({ config, store: {}, stripe: sdk,
    env: { STRIPE_WEBHOOK_SECRET: secret } }));
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': 'bad' }, body: event })).status, 400);
  const signature = sdk.webhooks.generateTestHeaderString({ payload: raw, secret });
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': signature }, body: event })).status, 200);
  const live = { ...event, livemode: true };
  const liveSignature = sdk.webhooks.generateTestHeaderString({ payload: JSON.stringify(live), secret });
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': liveSignature }, body: live })).status, 400);
  assert.equal(retrieved, 0);
});
test('locked billing accepts real signatures only for isolated sandbox setup fixtures', async t => {
  const guestId = randomUUID();
  const setupId = randomUUID();
  const sdk = new Stripe('sk_test_fixture');
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0',
    PAID_MONEY_PATH_VERIFIED: '0', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' };
  const event = { id: 'evt_acceptance', type: 'checkout.session.completed', livemode: false,
    data: { object: { id: 'cs_test_fixture', metadata: { probe_setup: setupId } } } };
  let confirms = 0;
  let reads = 0;
  const pool = { async query(sql) {
    reads++;
    return { rows: sql.includes('FROM probe_billing.setups') ?
      [{ guest_id: guestId, checkout_id: 'cs_test_fixture' }] : [{ id: guestId, currency: 'usd' }] };
  } };
  sdk.checkout.sessions.retrieve = async () => ({ id: 'cs_test_fixture', livemode: false,
    mode: 'setup', currency: 'usd', status: 'complete', setup_intent: 'seti_fixture',
    metadata: { probe_setup: setupId, probe_guest: guestId } });
  sdk.setupIntents.retrieve = async () => ({ livemode: false, status: 'succeeded', usage: 'off_session', payment_method: 'pm_fixture' });
  sdk.paymentMethods.retrieve = async () => ({ livemode: false, type: 'card' });
  const store = { async setupForCheckout() { return { id: setupId }; }, async confirmSetup() { confirms++; } };
  const sandboxConfig = { ...config, identity: RESOLVED_STAGING_IDENTITY,
    prepaid: { ...PREPAID_OFF, identity: RESOLVED_STAGING_IDENTITY }, enabled: false };
  const request = await fixtureServer(t, createBillingHandler({ env, config: sandboxConfig,
    store, stripe: sdk, acceptancePool: pool }));
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': 'bad' }, body: event })).status, 400);
  assert.equal(reads, 0);
  const signature = sdk.webhooks.generateTestHeaderString({ payload: JSON.stringify(event), secret: env.STRIPE_WEBHOOK_SECRET });
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': signature }, body: event })).status, 200);
  assert.equal(confirms, 1);
  const payment = { ...event, type: 'payment_intent.succeeded' };
  const paymentSignature = sdk.webhooks.generateTestHeaderString({ payload: JSON.stringify(payment), secret: env.STRIPE_WEBHOOK_SECRET });
  assert.equal((await request('webhook', { method: 'POST', headers: { 'stripe-signature': paymentSignature }, body: payment })).status, 403);
  for (const route of ['session', 'setup', 'jobs']) {
    assert.equal((await request(route, { method: 'POST', body: {} })).status, 503);
  }
  assert.equal(confirms, 1);
});
test('verified SetupIntent must be succeeded off-session test card before confirmation', async () => {
  const setupId = randomUUID();
  const guestId = randomUUID();
  let confirmations = 0;
  const event = { id: 'evt_setup', type: 'checkout.session.completed', livemode: false,
    data: { object: { id: 'cs_fixture', metadata: { probe_setup: setupId } } } };
  const intent = { id: 'seti_fixture', status: 'succeeded', usage: 'off_session', livemode: false,
    customer: 'cus_fixture', payment_method: 'pm_fixture' };
  const stripe = {
    checkout: { sessions: { async retrieve() { return { id: 'cs_fixture', mode: 'setup', currency: 'usd', status: 'complete',
      livemode: false, customer: 'cus_fixture', setup_intent: intent.id, metadata: { probe_setup: setupId, probe_guest: guestId } }; } } },
    setupIntents: { async retrieve() { return intent; } },
    paymentMethods: { async retrieve() { return { id: 'pm_fixture', customer: 'cus_fixture', type: 'card', livemode: false }; } },
  };
  const store = { async setupForCheckout() { return { id: setupId }; }, async confirmSetup() { confirmations++; } };
  await processWebhook(store, stripe, event, { identity: TEST_IDENTITY });
  intent.status = 'requires_action';
  await assert.rejects(processWebhook(store, stripe, event, { identity: TEST_IDENTITY }), /setup_not_verified/);
  intent.status = 'succeeded';
  intent.livemode = true;
  await assert.rejects(processWebhook(store, stripe, event, { identity: TEST_IDENTITY }), /setup_not_verified/);
  assert.equal(confirmations, 1);
});
test('duplicate setup webhook does not reapply consent and revocation remains terminal in SQL', async () => {
  const owner = guest();
  const setup = { id: randomUUID(), guest_id: owner.id, customer_id: owner.customer_id,
    checkout_id: 'cs_fixture', state: 'ready', consent_at: new Date(), terms_hash: config.termsHash,
    consent_version: CONSENT_VERSION };
  const seen = new Set();
  const pool = poolWith(async (sql, values) => {
    if (sql.startsWith('SELECT guest_id FROM probe_billing.setups')) return { rows: [{ guest_id: owner.id }] };
    if (sql.startsWith('SELECT * FROM probe_billing.setups')) return { rows: [setup] };
    if (sql.startsWith('SELECT * FROM probe_billing.guests')) return { rows: [owner] };
    if (sql.includes('INSERT INTO probe_billing.payment_events')) {
      if (seen.has(values[0])) return { rows: [], rowCount: 0 };
      seen.add(values[0]); return { rows: [{ currency: 'usd', id: values[0] }], rowCount: 1 };
    }
    if (sql.includes("UPDATE probe_billing.setups SET state='confirmed'")) setup.state = 'confirmed';
    return { rows: [], rowCount: 1 };
  });
  const store = new Store(pool);
  const event = { id: 'evt_once', type: 'checkout.session.completed' };
  const checkout = { id: setup.checkout_id, currency: 'usd', customer: owner.customer_id, metadata: { probe_setup: setup.id, probe_guest: owner.id } };
  await assert.rejects(store.confirmSetup({ id: 'evt_aud', type: 'checkout.session.completed' },
    { ...checkout, currency: 'aud' }, {}, {}), /setup_ownership_mismatch/);
  const intent = { id: 'seti_fixture', customer: owner.customer_id,
    metadata: { probe_setup: setup.id, probe_guest: owner.id, probe_terms: setup.terms_hash } };
  const method = { id: owner.payment_method_id, customer: owner.customer_id };
  await store.confirmSetup(event, checkout, intent, method);
  await store.confirmSetup(event, checkout, intent, method);
  await store.confirmSetup({ ...event, id: 'evt_other_duplicate' }, checkout, intent, method);
  assert.equal(pool.queries.filter(q => q.sql.includes('UPDATE probe_billing.guests SET customer_id')).length, 1);
  assert.match(pool.queries.find(q => q.sql.includes('UPDATE probe_billing.guests SET customer_id')).sql,
    /state IN \('revoked','action_required'\) THEN state/);
  await assert.rejects(store.confirmSetup({ ...event, id: 'evt_wrong' }, checkout,
    { ...intent, customer: 'cus_other' }, method), /ownership_mismatch/);
});
test('caps and credit use exact micro-units including reservations and previously collected usage', () => {
  const owner = guest();
  owner.cap_micros = '7000'; owner.paid_micros = '2000'; owner.reserved_micros = '2000';
  reserveAllowed(owner, 3000, config);
  assert.throws(() => reserveAllowed(owner, 3001, config), /customer_cap/);
  owner.cap_micros = null; owner.debt_micros = '999000';
  assert.throws(() => reserveAllowed(owner, 3000, config), /credit_limit/);
  for (const state of ['new','revoked','action_required']) assert.throws(() => reserveAllowed({ ...guest(), state }, 1, config), /consent_or_payment/);
  assert.throws(() => reserveAllowed({ ...guest(), terms_hash: 'old' }, 1, config), /consent_or_payment/);
  assert.equal(centsForDebt('19999', 1), 1);
  assert.equal(centsForDebt('9999', 1), 0);
  assert.equal(centsForDebt('19999', 2), 0);
});
test('transactions roll back failures and release/discard connections exactly once', async () => {
  let releases = 0;
  const operations = [];
  const pool = { async connect() { return {
    async query(sql) { operations.push(sql); }, release() { releases++; },
  }; } };
  await assert.rejects(transaction(pool, async () => { throw new Error('fixture'); }), /fixture/);
  assert.deepEqual(operations, ['BEGIN','ROLLBACK']);
  assert.equal(releases, 1);
  let discarded = 0;
  await assert.rejects(transaction({ async connect() { return {
    async query(sql) { if (sql === 'ROLLBACK') throw new Error('connection gone'); },
    release(force) { assert.equal(force, true); discarded++; },
  }; } }, async () => { throw new Error('original'); }), /original/);
  assert.equal(discarded, 1);
});
test('Zyte adapter preserves positive/negative/challenge, body cap and identity evidence', () => {
  const rate = config.rates[0];
  const target = targetFor(site, 'alice', rate);
  const data = body => ({ url: target, statusCode: 200, httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
    httpResponseBody: Buffer.from(body).toString('base64') });
  assert.equal(classifyResponse(site, 'alice', target, rate, data('<title>Alice</title>profile-marker alice')).status, 'found');
  assert.equal(classifyResponse(site, 'alice', target, rate, { ...data('missing'), statusCode: 404 }).status, 'not_found');
  assert.equal(classifyResponse(site, 'alice', target, rate, data('<title>Just a moment</title>profile-marker alice')).status, 'blocked');
  assert.notEqual(classifyResponse(site, 'alice', target, rate, data('x'.repeat(32768) + 'profile-marker alice')).status, 'found');
  assert.equal(classifyResponse(site, 'alice', target, rate, { ...data('profile-marker alice'), url: 'https://example.com/bob' }).status, 'unknown');
  assert.throws(() => targetFor(site, '../admin', rate), /invalid_source_username/);
  assert.throws(() => targetFor({ ...site, url: 'http://127.0.0.1/{}' }, 'alice', rate), /paid_host_guard/);
  assert.throws(() => classifyResponse(site, 'alice', target, rate, { ...data('x'), url: 'https://evil.example/alice' }), /paid_host_guard/);
  assert.equal(classifyResponse(site, 'alice', target, { ...rate, mode: 'browser' },
    { ...data(''), browserHtml: '<title>Just a moment</title>profile-marker alice' }).status, 'blocked');
});
test('paid body cap finds VSCO evidence beyond 32 KiB and bounds decoded body bytes', () => {
  const freeLimit = require('../lib/config').MAX_BODY;
  assert.equal(freeLimit, 32768);
  const source = require('../sites.json').find(item => item.sourceId === 'vsco');
  const rate = { mode: 'http', hosts: ['vsco.co'], maxRequests: 6 };
  const target = targetFor(source, 'alice', rate);
  const body = 'x'.repeat(354708) + 'permaSubdomain';
  const data = { url: target, statusCode: 200, httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
    httpResponseBody: Buffer.from(body).toString('base64') };
  assert.equal(classifyResponse(source, 'alice', target, rate, data).status, 'found');
  const beyondCap = 'x'.repeat(PAID_MAX_BODY + 5) + 'permaSubdomain';
  const decoded = decodeHttpBodyPrefix(Buffer.from(beyondCap).toString('base64'), PAID_MAX_BODY);
  assert.equal(decoded.bytes.length, PAID_MAX_BODY);
  assert.equal(decoded.incomplete, true);
  assert.notEqual(classifyResponse(source, 'alice', target, rate, {
    ...data, httpResponseBody: Buffer.from(beyondCap).toString('base64'),
  }).status, 'found');
});
test('HTTP provider JSON streams large base64 bodies into a bounded prefix', async () => {
  const html = 'x'.repeat(1024 * 1024);
  const encoded = Buffer.from(html).toString('base64');
  const raw = JSON.stringify({ httpResponseBody: encoded, url: 'https://example.com/alice',
    statusCode: 200, httpResponseHeaders: [], echoData: { probeAttempt: 'fixture' } });
  const data = await readHttpProviderData(new Response(raw), PAID_MAX_BODY);
  assert.equal(data.httpResponseBody.length, Math.ceil(PAID_MAX_BODY / 3) * 4);
  assert.equal(data.httpResponseBodyTruncated, true);
  assert.equal(data.url, 'https://example.com/alice');
  assert.deepEqual(data.echoData, { probeAttempt: 'fixture' });
});

test('paid lab capture preserves verdicts and the paid body cap without exposing excluded bodies', async () => {
  const rate = config.rates[0];
  const target = targetFor(site, 'alice', rate);
  const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(), target_url: target };
  const run = (statusCode, body, captureLabBody) => execute(job, site, 'fixture', async (_url, options) => {
    const request = JSON.parse(options.body);
    return Response.json({ url: target, statusCode, httpResponseHeaders: [],
      echoData: request.echoData, httpResponseBody: Buffer.from(body).toString('base64') });
  }, async () => {}, async () => {}, undefined, { captureLabBody });
  const page = 'profile-marker alice' + 'x'.repeat(PAID_MAX_BODY + 20);
  const baseline = await run(200, page, false);
  const captured = await run(200, page, true);
  assert.equal(captured.result.status, baseline.result.status);
  assert.deepEqual(captured.result.reasonCodes, baseline.result.reasonCodes);
  assert.equal(captured.labBody.body.length, PAID_MAX_BODY);
  assert.equal(captured.labBody.truncated, true);
  assert.equal(Object.hasOwn(baseline, 'labBody'), false);
  for (const status of [403, 404]) {
    const excluded = await run(status, 'profile-marker alice', true);
    assert.ok(['blocked', 'not_found'].includes(excluded.result.status));
    assert.equal(excluded.labBody, null);
  }
});

test('paid redirects are validated and billed hop by hop without Zyte followRedirect', async () => {
  const rate = { ...config.rates[0], maxRequests: 6 };
  const target = targetFor(site, 'alice', rate);
  const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(), target_url: target };
  const dispatches = [];
  const outcomes = [];
  let calls = 0;
  const result = await execute(job, site, 'fixture', async (_url, options) => {
    calls++;
    const request = JSON.parse(options.body);
    assert.equal(request.followRedirect, false);
    const responseUrl = request.url;
    const data = calls === 1
      ? { url: responseUrl, statusCode: 302, httpResponseHeaders: [{ name: 'Location', value: 'https://www.example.com/alice' }],
        httpResponseBody: '' }
      : { url: responseUrl, statusCode: 200, httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        httpResponseBody: Buffer.from('profile-marker alice').toString('base64') };
    return new Response(JSON.stringify({ ...data, echoData: request.echoData }), {
      status: 200, headers: { 'request-id': `provider-hop-${calls}` },
    });
  }, async () => {}, async evidence => { dispatches.push(evidence); },
  async evidence => { outcomes.push(evidence); });
  assert.equal(result.state, 'response');
  assert.equal(result.result.status, 'found');
  assert.equal(calls, 2);
  assert.deepEqual(dispatches.map(item => item.hop), [0, 1]);
  assert.deepEqual(dispatches.map(item => item.domain), ['example.com', 'www.example.com']);
  assert.deepEqual(outcomes.map(item => item.state), ['response', 'response']);
  assert.deepEqual(outcomes.map(item => item.targetStatus), [302, 200]);
});

test('direct paid targets reject unsafe URL forms and fail closed on private DNS resolution', async () => {
  const rate = config.rates[0];
  for (const url of [
    'http://example.com/{}',
    'https://user:pass@example.com/{}',
    'https://example.com:8443/{}',
    'https://127.0.0.1/{}',
    'https://169.254.169.254/{}',
    'https://[::1]/{}',
  ]) {
    assert.throws(() => targetFor({ ...site, url }, 'alice', rate), /paid_host_guard/);
  }
  const target = targetFor(site, 'alice', rate);
  const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(), target_url: target };
  let dispatches = 0;
  const outcome = await execute(job, site, 'fixture', async () => { dispatches++; },
    async () => { throw Object.assign(new Error('private DNS answer'), { publicCode: 'paid_dns_guard' }); },
    async () => {});
  assert.equal(dispatches, 0);
  assert.equal(outcome.state, 'probe_error');
  assert.deepEqual(outcome.diagnostic, { stage: 'pre_dispatch', code: 'paid_dns_guard' });
});

test('redirect targets reject private, metadata, IPv6, userinfo, ports, HTTP and cross-site URLs', async () => {
  const rate = { ...config.rates[0], maxRequests: 6 };
  const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(),
    target_url: targetFor(site, 'alice', rate) };
  const badLocations = [
    ['http://example.com/alice', 'redirect_unsafe_target'],
    ['https://user:pass@example.com/alice', 'redirect_unsafe_target'],
    ['https://example.com:8443/alice', 'redirect_unsafe_target'],
    ['https://169.254.169.254/latest/meta-data/', 'redirect_unsafe_target'],
    ['https://[::1]/alice', 'redirect_unsafe_target'],
    ['https://evil.test/alice', 'redirect_cross_site'],
  ];
  for (const [location, reason] of badLocations) {
    let calls = 0;
    let authorizations = 0;
    const result = await execute(job, site, 'fixture', async (_url, options) => {
      calls++;
      const request = JSON.parse(options.body);
      return Response.json({ url: request.url, statusCode: 302,
        httpResponseHeaders: [{ name: 'Location', value: location }],
        httpResponseBody: '', echoData: request.echoData }, { headers: { 'request-id': `ref-${calls}` } });
    }, async () => {}, async () => { authorizations++; });
    assert.equal(calls, 1, location);
    assert.equal(authorizations, 1, location);
    assert.deepEqual(result.result.reasonCodes, [reason]);
  }
});

test('redirect loop, hop limit and per-hop DNS validation stop before another Zyte request', async () => {
  const rate = { ...config.rates[0], maxRequests: 6 };
  const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(),
    target_url: targetFor(site, 'alice', rate) };
  let calls = 0;
  const loop = await execute(job, site, 'fixture', async (_url, options) => {
    calls++;
    const request = JSON.parse(options.body);
    return Response.json({ url: request.url, statusCode: 302,
      httpResponseHeaders: [{ name: 'Location', value: request.url }], httpResponseBody: '',
      echoData: request.echoData }, { headers: { 'request-id': `loop-${calls}` } });
  }, async () => {}, async () => {});
  assert.equal(calls, 1);
  assert.deepEqual(loop.result.reasonCodes, ['redirect_loop']);

  calls = 0;
  const limit = await execute(job, site, 'fixture', async (_url, options) => {
    calls++;
    const request = JSON.parse(options.body);
    const next = new URL(request.url);
    next.searchParams.set('hop', String(calls));
    return Response.json({ url: request.url, statusCode: 302,
      httpResponseHeaders: [{ name: 'Location', value: next.href }], httpResponseBody: '',
      echoData: request.echoData }, { headers: { 'request-id': `limit-${calls}` } });
  }, async () => {}, async () => {});
  assert.equal(calls, 6);
  assert.deepEqual(limit.result.reasonCodes, ['redirect_limit']);

  calls = 0;
  let dnsChecks = 0;
  const rebound = await execute(job, site, 'fixture', async (_url, options) => {
    calls++;
    const request = JSON.parse(options.body);
    return Response.json({ url: request.url, statusCode: 302,
      httpResponseHeaders: [{ name: 'Location', value: 'https://www.example.com/alice' }],
      httpResponseBody: '', echoData: request.echoData }, { headers: { 'request-id': `dns-${calls}` } });
  }, async () => {
    dnsChecks++;
    if (dnsChecks === 2) throw Object.assign(new Error('private resolution'), { publicCode: 'paid_dns_guard' });
  }, async () => {});
  assert.equal(dnsChecks, 2);
  assert.equal(calls, 1);
  assert.equal(rebound.state, 'uncertain');
});
test('provider HTTP failure differs from billable target 404; timeout never retries', async () => {
  const job = { source: site.name, username: 'alice', rate: config.rates[0], attempt_id: randomUUID(),
    target_url: targetFor(site, 'alice', config.rates[0]) };
  let calls = 0;
  let dispatchEvidence;
  const fetch404 = async (_url, opts) => {
    calls++;
    assert.equal(JSON.parse(opts.body).followRedirect, false);
    assert.equal(opts.redirect, 'error');
    assert.equal(dispatchEvidence.requestBytes, Buffer.byteLength(opts.body));
    assert.equal(dispatchEvidence.domain, 'example.com');
    assert.equal(dispatchEvidence.pricing.mode, 'http');
    assert.equal(dispatchEvidence.pricing.ipType, 'automatic');
    assert.equal(Object.hasOwn(dispatchEvidence, 'url'), false);
    assert.equal(Object.hasOwn(dispatchEvidence, 'username'), false);
    return new Response(JSON.stringify({ url: job.target_url, statusCode: 404, echoData: JSON.parse(opts.body).echoData,
      httpResponseHeaders: [], httpResponseBody: Buffer.from('missing').toString('base64') }),
    { status: 200, headers: { 'request-id': 'provider-fixture' } });
  };
  const result = await execute(job, site, 'fixture-key', fetch404, async () => {}, async evidence => { dispatchEvidence = evidence; });
  assert.equal(result.state, 'response');
  assert.equal(result.providerStatus, 200); assert.equal(result.targetStatus, 404);
  assert.equal(result.result.status, 'not_found');
  const failure = await execute(job, site, 'fixture-key', async () => new Response('failure', { status: 500 }), async () => {}, async () => {});
  assert.equal(failure.state, 'provider_error');
  const unknown = await execute(job, site, 'fixture-key', async () => { calls++; throw new Error('timeout'); }, async () => {}, async () => {});
  assert.equal(unknown.state, 'uncertain');
  assert.equal(calls, 2);
  const malformedResponses = [];
  const malformed = await execute(job, site, 'fixture-key',
    async () => new Response('not-json', { status: 200, headers: { 'request-id': 'retained-provider-reference' } }),
    async () => {}, async () => {}, evidence => malformedResponses.push(evidence));
  assert.equal(malformed.state, 'uncertain');
  assert.equal(malformed.providerRef, 'retained-provider-reference');
  assert.equal(malformed.providerStatus, 200);
  assert.deepEqual(malformed.diagnostic, { stage: 'decode', code: 'provider_json_invalid' });
  assert.deepEqual(malformedResponses, [{ hop: 0, state: 'uncertain',
    providerRef: 'retained-provider-reference', providerStatus: 200, targetStatus: null }]);
  const timedOutBody = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{"httpResponseBody":"'));
    controller.error(Object.assign(new Error('provider stream timeout'), { name: 'TimeoutError' }));
  } });
  const streamingTimeout = await execute(job, site, 'fixture-key',
    async () => new Response(timedOutBody, { status: 200 }),
    async () => {}, async () => {}, async () => {});
  assert.deepEqual(streamingTimeout.diagnostic, { stage: 'decode', code: 'provider_timeout' });
  let forbidden = 0;
  const guard = await execute({ ...job, target_url: 'https://evil.test/' }, site, 'fixture',
    async () => { forbidden++; }, async () => {});
  assert.equal(guard.state, 'probe_error'); assert.equal(forbidden, 0);
  const revoked = await execute(job, site, 'fixture-key', async () => { forbidden++; }, async () => {},
    async () => { throw new Error('revoked before dispatch'); });
  assert.equal(revoked.state, 'probe_error'); assert.equal(forbidden, 0);
});
test('Zyte failures retain safe phase-specific diagnostics without leaking responses or retrying', async () => {
  const job = { source: site.name, username: 'alice', rate: config.rates[0], attempt_id: randomUUID(),
    target_url: targetFor(site, 'alice', config.rates[0]) };
  for (const [response, code, stage] of [
    [() => new Response('x'.repeat(8 * 1024 * 1024 + 1)), 'provider_response_too_large', 'decode'],
    [() => new Response(JSON.stringify({ echoData: { probeAttempt: job.attempt_id }, url: job.target_url, statusCode: 200 })),
      'provider_target_headers_missing', 'classify'],
    [() => { throw Object.assign(new Error('private token and URL must never escape'), { name: 'TimeoutError' }); },
      'provider_timeout', 'transport'],
  ]) {
    let calls = 0;
    const outcome = await execute(job, site, 'fixture', async () => { calls++; return response(); },
      async () => {}, async () => {});
    assert.equal(calls, 1);
    assert.equal(outcome.state, 'uncertain');
    assert.deepEqual(outcome.diagnostic, { stage, code });
    assert.equal(JSON.stringify(outcome).includes('private token'), false);
  }
  const denied = await execute(job, site, 'fixture', async () => new Response('not retained', { status: 451 }),
    async () => {}, async () => {});
  assert.deepEqual(denied.diagnostic, { stage: 'provider', code: 'provider_policy_restriction' });
});

test('large valid supplier pages preserve bounded positive and negative classification', async () => {
  const job = { source: site.name, username: 'alice', rate: config.rates[0], attempt_id: randomUUID(),
    target_url: targetFor(site, 'alice', config.rates[0]) };
  for (const statusCode of [200, 404]) {
    let calls = 0;
    const outcome = await execute(job, site, 'fixture', async (_url, options) => {
      calls++;
      const body = '<title>Alice</title>profile-marker alice ' + 'x'.repeat(2 * 1024 * 1024);
      return Response.json({ url: job.target_url, statusCode, echoData: JSON.parse(options.body).echoData,
        httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        httpResponseBody: Buffer.from(body).toString('base64') });
    }, async () => {}, async () => {});
    assert.equal(calls, 1);
    assert.equal(outcome.state, 'response');
    assert.equal(outcome.result.status, statusCode === 200 ? 'found' : 'not_found');
    if (statusCode === 404) assert.equal(outcome.result.profile, undefined);
  }
});

test('LoLProfile search-query reflection is not paid profile evidence', () => {
  const source = require('../sites.json').find(source => source.name === 'LoLProfile');
  const username = 'pf4bf343b2e7825';
  for (const mode of ['http', 'browser']) {
    const rate = { mode, hosts: ['lolprofile.net'] };
    const target = targetFor(source, username, rate);
    const body = `<title>Search results</title><input value="${username}"><script>const query="${username}"</script>`;
    const data = { url: target, statusCode: 200,
      httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      httpResponseBody: Buffer.from(body).toString('base64'), browserHtml: body };
    const result = classifyResponse(source, username, target, rate, data);
    assert.equal(result.status, 'unknown');
    assert.equal(result.profile, undefined);
    const missing = source.errorMsg;
    assert.equal(classifyResponse(source, username, target, rate, {
      ...data, browserHtml: missing, httpResponseBody: Buffer.from(missing).toString('base64'),
    }).status, 'not_found');
  }
});

test('PSN reflected missing usernames cannot become paid browser profiles', () => {
  const source = require('../sites.json').find(source => source.name === 'PSN Profiles');
  const username = 'pf09e6b942e20dd';
  const rate = { mode: 'browser', hosts: ['psnprofiles.com'] };
  const target = targetFor(source, username, rate);
  const data = { url: target, statusCode: 200, httpResponseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
    browserHtml: `<title>PSNProfiles</title><input value="${username}"><script>const requestedUser="${username}"</script>` };
  const result = classifyResponse(source, username, target, rate, data);
  assert.equal(result.status, 'unknown');
  assert.equal(result.profile, undefined);
  assert.deepEqual(result.reasonCodes, ['site_200_abstention']);
  assert.equal(classifyResponse(source, username, target, rate, { ...data, statusCode: 404 }).status, 'not_found');
  assert.equal(classifyResponse(source, username, target, rate, { ...data, statusCode: 403 }).status, 'blocked');
});
test('Zyte IP transport is explicit when approved, unchanged by default and guarded before dispatch', async () => {
  for (const mode of ['http', 'browser']) {
    for (const ipType of [undefined, 'datacenter', 'residential']) {
      const rate = { ...config.rates[0], mode, ...(ipType === undefined ? {} : { ipType }) };
      const job = { source: site.name, username: 'alice', rate, attempt_id: randomUUID(),
        target_url: targetFor(site, 'alice', rate) };
      const result = await execute(job, site, 'fixture', async (url, options) => {
        const request = JSON.parse(options.body);
        assert.equal(request.ipType, ipType);
        assert.equal(Object.hasOwn(request, 'ipType'), ipType !== undefined);
        assert.equal(request.browserHtml === true, mode === 'browser');
        assert.equal(request.httpResponseBody === true, mode === 'http');
        assert.equal(request.followRedirect, false);
        return new Response(JSON.stringify({ url: job.target_url, statusCode: 404,
          echoData: request.echoData, httpResponseHeaders: [],
          ...(mode === 'browser' ? { browserHtml: 'missing' } : { httpResponseBody: Buffer.from('missing').toString('base64') }) }),
        { status: 200 });
      }, async () => {}, async () => {});
      assert.equal(result.state, 'response');
    }
  }
  for (const patch of [{ ipType: 'proxy' }, { mode: 'residential' }]) {
    let calls = 0;
    const job = { source: site.name, username: 'alice', rate: { ...config.rates[0], ...patch },
      attempt_id: randomUUID(), target_url: targetFor(site, 'alice', config.rates[0]) };
    const result = await execute(job, site, 'fixture', async () => { calls++; },
      async () => {}, async () => { calls++; });
    assert.equal(result.state, 'probe_error');
    assert.equal(calls, 0);
  }
});
test('isolated synthetic accounting fixtures exercise reconciliation but cannot bypass USD allocation', async t => {
  const names = ['PROBE_STAGING', 'PAID_INFRA_ENABLED', 'PAID_WORKER_ENABLED', 'PAID_MONEY_PATH_VERIFIED', 'PAID_USD_MONEY_PATH_VERIFIED'];
  const previous = names.map(name => process.env[name]);
  Object.assign(process.env, { PROBE_STAGING: '1', PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0', PAID_MONEY_PATH_VERIFIED: '0', PAID_USD_MONEY_PATH_VERIFIED: '0' });
  t.after(() => names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; }));
  for (const state of ['response','provider_error','uncertain','probe_error']) {
    const owner = guest();
    const job = { id: randomUUID(), guest_id: owner.id, state: 'reconcile', source: 'AccountingFixture',
      rate: { ...config.rates[0], synthetic: true },
      reservation_micros: '3000', result: { status: 'unknown' } };
    const attempt = { state, provider_status: state === 'provider_error' ? 500 : 200, target_status: 404, provider_ref: 'provider-fixture' };
    const pool = poolWith(async sql => {
      if (sql.includes('SELECT guest_id FROM probe_billing.jobs')) return { rows: [{ guest_id: owner.id }] };
      if (sql.includes('SELECT * FROM probe_billing.guests')) return { rows: [owner] };
      if (sql.includes('SELECT * FROM probe_billing.jobs')) return { rows: [job] };
      if (sql.includes('SELECT * FROM probe_billing.attempts')) return { rows: [attempt] };
      return { rows: [], rowCount: 1 };
    });
    const store = new Store(pool);
    const input = { sandboxFixture: true, jobId: job.id, supplierMicros: 2000, authoritative: true, disposition: 'billed',
      evidenceReference: 'fixture-usage-export:fixture', providerReference: 'provider-fixture' };
    await assert.rejects(store.reconcile(input), /usd_allocation_reconciliation_required/);
    await assert.rejects(store.reconcileFixture({ ...input, authoritative: false }), /authoritative_evidence/);
    await assert.rejects(store.reconcileFixture({ ...input, providerReference: 'other' }), /provider_reference_mismatch/);
    if (state === 'response') {
      await assert.rejects(store.reconcileFixture({ ...input, supplierMicros: 2001 }), /supplier_rate_exceeded/);
      attempt.provider_ref = null;
      await assert.rejects(store.reconcileFixture(input), /supplier_reference_unverified/);
      attempt.provider_ref = 'provider-fixture';
    }
    await store.reconcileFixture(input);
    const ledger = pool.queries.find(q => q.sql.includes('INSERT INTO probe_billing.ledger'));
    assert.equal(ledger.values[2], state === 'response' ? 'usage' : 'absorbed');
    assert.equal(ledger.values[3], state === 'response' ? 3000 : 0);
  }
});
test('collection retries are keyed to durable claims, cents leave remainder, stale unknowns freeze', async () => {
  const collection = { currency: 'usd', id: randomUUID(), guest_id: randomUUID(), amount_cents: 3,
    customer_id: 'cus_fixture', payment_method_id: 'pm_fixture', created_at: new Date() };
  const keys = [];
  let results = 0; let frozen = 0;
  const stripe = { accounts, paymentMethodConfigurations, paymentIntents: { async create(params, opts) {
    keys.push(opts.idempotencyKey);
    assert.equal(params.off_session, true); assert.equal(params.confirm, true); assert.equal(params.currency, 'usd');
    assert.equal(params.payment_method_configuration, 'pmc_fixture');
    assert.equal(Object.hasOwn(params, 'payment_method_types'), false);
    return { id: 'pi_fixture', status: 'succeeded', livemode: false };
  } } };
  const store = { identity: TEST_IDENTITY,
    async paymentResult() { results++; }, async freezeCollection() { frozen++; } };
  await collect(store, stripe, collection); await collect(store, stripe, collection);
  assert.equal(keys[0], keys[1]);
  assert.equal(results, 2);
  await collect(store, stripe, { ...collection, created_at: new Date(Date.now() - 21 * 3600000) });
  assert.equal(frozen, 1); assert.equal(keys.length, 2);
  const sql = new Store(poolWith(async () => ({ rows: [] })), { identity: TEST_IDENTITY });
  await sql.claimCollection(config);
  assert.match(sql.pool.queries[1].sql, /interval '1 day'/);
  assert.match(sql.pool.queries[1].sql, /'claimed','pending','uncertain','failed'/);
});
test('payment failure and uncertainty suspend spending; succeeded webhook cannot bill twice', async () => {
  const owner = guest();
  const collection = { currency: 'usd', id: randomUUID(), guest_id: owner.id, amount_cents: '1', state: 'claimed',
    payment_intent_id: null };
  const pool = poolWith(async (sql, values) => {
    if (sql.startsWith('SELECT guest_id FROM probe_billing.collections')) return { rows: [{ guest_id: owner.id }] };
    if (sql.startsWith('SELECT * FROM probe_billing.guests')) return { rows: [owner] };
    if (sql.startsWith('SELECT * FROM probe_billing.collections')) return { rows: [{ ...collection }] };
    if (sql.includes("SET state='succeeded'")) collection.state = 'succeeded';
    return { rows: [], rowCount: 1 };
  });
  const store = new Store(pool, { identity: TEST_IDENTITY });
  const intent = { id: 'pi_fixture', amount: 1, amount_received: 1, currency: 'usd', livemode: false,
    customer: owner.customer_id, payment_method: owner.payment_method_id, status: 'succeeded',
    metadata: { probe_collection: collection.id, probe_guest: owner.id } };
  await store.paymentResult(collection.id, intent);
  await store.paymentResult(collection.id, intent);
  assert.equal(pool.queries.filter(q => q.sql.includes('INSERT INTO probe_billing.ledger')).length, 1);
  await assert.rejects(store.paymentResult(collection.id, { ...intent, customer: 'cus_other' }), /ownership_mismatch/);
  collection.state = 'claimed';
  await store.paymentResult(collection.id, { ...intent, status: 'requires_action' });
  assert.equal(pool.queries.some(q => q.sql.includes("ELSE 'action_required'")), true);
  let frozen = 0; let uncertain = 0;
  await assert.rejects(collect({ identity: TEST_IDENTITY,
    async collectionUncertain() { uncertain++; }, async freezeCollection() { frozen++; } },
    { accounts, paymentMethodConfigurations, paymentIntents: { async create() { throw new Error('network'); } } },
    { ...collection, created_at: new Date() }), /payment_uncertain/);
  assert.equal(uncertain, 1); assert.equal(frozen, 1);
});
test('expired leases retain reservations and never requeue uncertain provider side effects', async () => {
  const pool = poolWith(async () => ({ rows: [] }));
  await new Store(pool).recover();
  assert.equal(pool.queries.some(q => q.sql.includes("state='queued'")), false);
  assert.equal(pool.queries.some(q => q.sql.includes('reserved_micros')), false);
  const storeSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'billing', 'store.js'), 'utf8');
  assert.match(storeSource, /SET state='reconcile',lease_until=NULL/);
  assert.match(storeSource, /job_id=\$1 AND state IN \('started','dispatched'\)/);
});
test('declines retain strict ownership when Stripe clears the primary payment method', async () => {
  assert.equal(intentPaymentMethodId({ payment_method: 'pm_primary' }), 'pm_primary');
  assert.equal(intentPaymentMethodId({ payment_method: { id: 'pm_expanded' } }), 'pm_expanded');
  assert.equal(intentPaymentMethodId({ status: 'requires_payment_method', payment_method: null,
    last_payment_error: { payment_method: { id: 'pm_failed' } } }), 'pm_failed');
  assert.equal(intentPaymentMethodId({ status: 'succeeded', payment_method: null,
    last_payment_error: { payment_method: 'pm_failed' } }), null);
  const owner = guest();
  const collection = { currency: 'usd', id: randomUUID(), guest_id: owner.id, amount_cents: '100', state: 'claimed' };
  const pool = poolWith(async sql => {
    if (sql.startsWith('SELECT guest_id FROM probe_billing.collections')) return { rows: [{ guest_id: owner.id }] };
    if (sql.startsWith('SELECT * FROM probe_billing.guests')) return { rows: [owner] };
    if (sql.startsWith('SELECT * FROM probe_billing.collections')) return { rows: [collection] };
    return { rows: [], rowCount: 1 };
  });
  const intent = { id: 'pi_declined', livemode: false, currency: 'usd', amount: 100,
    customer: owner.customer_id, payment_method: null, status: 'requires_payment_method',
    metadata: { probe_collection: collection.id, probe_guest: owner.id },
    last_payment_error: { payment_method: { id: owner.payment_method_id } } };
  const store = new Store(pool, { identity: TEST_IDENTITY });
  await store.paymentResult(collection.id, intent);
  assert.ok(pool.queries.some(q => q.sql.includes("SET state='failed'")));
  await assert.rejects(store.paymentResult(collection.id, { ...intent,
    last_payment_error: { payment_method: { id: 'pm_foreign' } } }), /payment_ownership_mismatch/);
  let frozen = 0;
  await assert.rejects(collect({ identity: TEST_IDENTITY,
    async paymentResult() { throw new Error('failed ledger'); },
    async collectionUncertain() {}, async freezeCollection() { frozen++; } },
  { accounts, paymentMethodConfigurations, paymentIntents: { async create() {
    throw Object.assign(new Error('declined'), { payment_intent: intent });
  } } }, { ...collection, created_at: new Date(), customer_id: owner.customer_id,
    payment_method_id: owner.payment_method_id }), /failed ledger/);
  assert.equal(frozen, 1);
});
test('disabled worker performs no DB or external work and raw bodies are bounded buffers', async () => {
  await assert.rejects(tick({}, {}, { enabled: false }, () => { throw new Error('external'); }), /disabled/);
  const request = new PassThrough();
  const promise = readRaw(request, 4);
  request.end(Buffer.from([0xff, 0x00, 0x41]));
  assert.deepEqual(await promise, Buffer.from([0xff, 0x00, 0x41]));
  const large = new PassThrough();
  const rejection = assert.rejects(readRaw(large, 4), /body_too_large/);
  large.end('12345');
  await rejection;
});
test('frontend is opt-in, separated from free scans, same-origin and has no guest URL tokens', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  assert.match(html, /type="checkbox" id="paidOptIn" disabled/);
  assert.doesNotMatch(html, /id="paidOptIn"[^>]*checked/);
  assert.match(script, /credentials: 'same-origin'/);
  assert.match(script, /if \(!optIn.checked \|\| state !== 'active'\)/);
  assert.match(script, /window.location.assign\(url.href\)/);
  assert.match(script, /element\('paidJobs'\).append\(item\)/);
  assert.doesNotMatch(script, /sk_test_|sk_live_|ZYTE_API_KEY/);
});
