'use strict';

// Brief F: paid capture rate config, credit recycling,
// settle/truncation and the S3 capture fixes. Offline only.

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
const { loadPrepaidConfig, PREPAID_CONSENT_VERSION,
  PREPAID_CONSENT_TEXT } = require('../lib/billing/config');
const { createBillingHandler, COOKIE, csrfFor, hash } = require('../lib/routes/billing');
const { CaptureBudget, DuplicateGuard, evaluateCapture, validateScreenshot,
  httpHop, extractMetadata } = require('../lib/credit-capture');
const { setTestHostAllowlist } = require('../lib/net-guard');
setTestHostAllowlist(['127.0.0.1']);

const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};
const site = { name: 'Fixture', sourceId: 'fixture', url: 'https://example.com/{}',
  checkMethod: 'message', positiveMsg: 'profile-marker', errorMsg: 'user not found' };
const HTML = '<title>Alice profile</title><meta name="description" content="About Alice">profile-marker';
test('capture title extraction skips malformed repeated openings', () => {
  const html = '<title'.repeat(10000) + '<title class="page">Alice</title>';
  assert.equal(extractMetadata(html, 'https://example.com/alice').title, 'Alice');
});
test('capture metadata extraction skips malformed repeated openings', () => {
  const html = '<meta'.repeat(10000) + '<meta name="description" content="About Alice">';
  assert.equal(extractMetadata(html, 'https://example.com/alice').description, 'About Alice');
});
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4092, 7),
  Buffer.from([0xff, 0xd9])]).toString('base64');
const basePrepaid = { enabled: true, consentVersion: PREPAID_CONSENT_VERSION,
  consentText: PREPAID_CONSENT_TEXT,
  creditsPerPack: 100, packPriceCents: 500, capCents: 1200, capMode: 'balance',
  newGuestMaxPacks24h: 2, origin: 'https://staging.example.test', rates: [],
  identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES };

function fakeStore(balance, extra = () => ({})) {
  const token = 'b'.repeat(43);
  const state = { balance, settled: 0, refunded: 0, reserved: 0, parked: 0,
    delivered: 0, usedKeys: new Set(), order: [] };
  const store = {
    async authenticate() {
      return { id: 'guest-1', currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' };
    },
    async status() { return { state: 'new', jobs: [] }; },
    async creditStatus() { return { balanceCredits: state.balance, reservedCredits: 0 }; },
    async reserveCredit(id, key, credits) {
      if (state.usedKeys.has(key)) {
        const e = new Error('request_key_used'); e.publicCode = 'request_key_used'; e.status = 409; throw e;
      }
      if (state.balance < credits) {
        const e = new Error('insufficient_credits'); e.publicCode = 'insufficient_credits'; e.status = 402; throw e;
      }
      state.usedKeys.add(key); state.balance -= credits; state.reserved++;
      state.reservedCredits = credits; state.order.push('reserve');
    },
    async refundCreditPartial(id, key, credits) { state.balance += credits; },
    async settleCredit() { state.settled++; state.order.push('settle'); },
    async refundCredit() { state.refunded++; state.balance += state.reservedCredits || 1; },
    ...extra(state),
  };
  return { store, state, token };
}
async function captureServer(t, store, token, options = {}) {
  const prepaid = { ...basePrepaid, ...(options.prepaid || {}) };
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false, origin: prepaid.origin,
    rates: options.rates || [], prepaid };
  const handler = createBillingHandler({ config, sites: options.sites || [site],
    store, stripe: {}, env: {},
    suppression: { suppressionConfigured: () => true, isSuppressed: () => false },
    ...(options.handler || {}) });
  const server = http.createServer((req, res) =>
    void handler(new URL(req.url, 'http://localhost').pathname, req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  return body => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/paid/capture',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: prepaid.origin,
        Cookie: `${COOKIE}=${token}`, 'X-Probe-CSRF': csrfFor(token) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('prepaid config loads capture rates and requires Zyte key; empty rates disable', t => {
  const sites = require('../sites.json').filter(s => ['quora', 'fiverr'].includes(s.sourceId));
  const dir = path.join(__dirname, '..', 'billing-private', `fixture-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rates.json');
  const card = { prepaidCreditsPerPack: 100, prepaidCapMode: 'balance',
    prepaidNewGuestMaxPacks24h: 2,
    sources: sites.map(s => ({ sourceId: s.sourceId, mode: 'http',
      hosts: [new URL(s.url.replaceAll('{}', 'probe')).hostname],
      supplierMicros: 5000, marginMicros: 25000 })) };
  fs.writeFileSync(file, JSON.stringify(card));
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_PREPAID_ENABLED: '1', STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', DATABASE_URL: 'postgres://fixture',
    ZYTE_API_KEY: 'fixture', PAID_ORIGIN: 'https://probe-staging.onrender.com',
    RESEND_API_KEY: 'fixture', RESEND_FROM: 'probe@example.test',
    RESEND_TO: 'operator@example.test', PAID_PREPAID_MIGRATIONS_VERIFIED: '1',
    PAID_RATE_CONFIG_PATH: file, TURNSTILE_SECRET: 'fixture',
    TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com' };
  const loaded = loadPrepaidConfig(env, true, sites);
  assert.equal(loaded.enabled, true);
  assert.ok(loaded.rates.length > 0, 'prepaid-enabled implies rates non-empty');
  assert.equal(loaded.capture.failureBudgetPerDay, 10);
  assert.equal(loaded.capture.zyteDailyCapGlobal, 500);
  assert.equal(loadPrepaidConfig({ ...env, ZYTE_API_KEY: '' }, true, sites).enabled, false);
  fs.writeFileSync(file, JSON.stringify({ ...card, sources: [] }));
  assert.equal(loadPrepaidConfig(env, true, sites).enabled, false);
  fs.writeFileSync(file, JSON.stringify({ ...card, sources: [],
    captureSources: [card.sources[0]], prepaidFailureBudgetPerDay: 3,
    prepaidZyteDailyCapGlobal: 42, prepaidZyteDailyCapPerGuest: 7 }));
  const dedicated = loadPrepaidConfig(env, true, sites);
  assert.equal(dedicated.enabled, true);
  assert.equal(dedicated.rates.length, 1);
  assert.equal(dedicated.capture.failureBudgetPerDay, 3);
  assert.equal(dedicated.capture.zyteDailyCapGlobal, 42);
});

test('catalogue screenshot supported with prepaid rate, refused before reserve without', async t => {
  const ok = fakeStore(5);
  const capture = await captureServer(t, ok.store, ok.token, {
    prepaid: { rates: [{ sourceId: 'fixture', mode: 'http', hosts: ['example.com'] }] },
    handler: { captureScreenshotFetch: async () => ({ status: 200,
      headers: { 'content-type': 'text/html' }, body: HTML, screenshot: JPEG,
      mimeType: 'image/jpeg', url: 'https://example.com/alice' }) } });
  const res = await capture({ action: 'screenshot', requestKey: randomUUID(),
    sourceId: 'fixture', username: 'alice' });
  assert.equal(res.status, 200);
  assert.equal(res.body.creditsCharged, 2);

  const refused = fakeStore(5);
  const capture2 = await captureServer(t, refused.store, refused.token, {
    handler: { captureScreenshotFetch: async () => { throw new Error('must not fetch'); } } });
  const res2 = await capture2({ action: 'screenshot', requestKey: randomUUID(),
    sourceId: 'fixture', username: 'alice' });
  assert.equal(res2.body.error, 'capture_screenshot_unsupported_source');
  assert.equal(refused.state.reserved, 0);
  assert.equal(refused.state.balance, 5);
});

test('recycling budget exhaustion stops billed captures and refunds each failure', async t => {
  let fetches = 0;
  const { store, state, token } = fakeStore(20);
  const capture = await captureServer(t, store, token, {
    prepaid: { capture: { failureBudgetPerDay: 2, zyteDailyCapPerGuest: 50,
      zyteDailyCapGlobal: 500 } },
    handler: { captureScreenshotFetch: async () => {
      fetches++;
      return { status: 200, headers: { 'content-type': 'text/html' },
        body: '<title>Just a moment</title>', screenshot: JPEG,
        mimeType: 'image/jpeg', url: 'https://example.com/x' };
    } } });
  for (const name of ['one', 'two']) {
    const res = await capture({ action: 'screenshot', requestKey: randomUUID(),
      url: `https://example.com/${name}` });
    assert.equal(res.body.error, 'capture_blocked');
    assert.equal(state.balance, 20, 'failed capture refunded in full');
  }
  const third = await capture({ action: 'screenshot', requestKey: randomUUID(),
    url: 'https://example.com/three' });
  assert.equal(third.body.error, 'capture_failure_cooldown');
  assert.equal(fetches, 2, 'budget exhaustion prevents the provider fetch');
  assert.equal(state.balance, 20);
});

test('capture budget caps: per-guest and global daily Zyte limits', () => {
  const budget = new CaptureBudget({ failureBudgetPerDay: 10,
    zyteDailyCapPerGuest: 1, zyteDailyCapGlobal: 2 });
  budget.recordBilled('guest-a');
  assert.throws(() => budget.recordBilled('guest-a'), /capture_zyte_guest_daily_cap/);
  budget.recordBilled('guest-b');
  assert.throws(() => budget.recordBilled('guest-c'), /capture_zyte_daily_cap/);
  const guard = new DuplicateGuard('secret', 60000, 20);
  const claim = guard.claim('g', 'metadata', 'url:https://example.com/a');
  claim.fail();
  assert.equal(guard.claim('g', 'metadata', 'url:https://example.com/a'), null);
});

test('delivered state precedes settle; post-write settle failure parks, never refunds', async t => {
  const { store, state, token } = fakeStore(5, s => ({
    async markCaptureBilled() { s.order.push('billed'); },
    async markCaptureDelivered() { s.delivered++; s.order.push('delivered'); },
    async settleCapture() { s.order.push('settleCapture'); throw new Error('db down'); },
    async parkCaptureReconciliation() { s.parked++; s.order.push('park'); },
  }));
  const capture = await captureServer(t, store, token, {
    handler: { captureScreenshotFetch: async () => ({ status: 200,
      headers: { 'content-type': 'text/html' }, body: HTML, screenshot: JPEG,
      mimeType: 'image/jpeg', url: 'https://example.com/alice' }) } });
  const res = await capture({ action: 'screenshot', requestKey: randomUUID(),
    url: 'https://example.com/alice' });
  assert.equal(res.status, 200, 'delivered response stands');
  assert.deepEqual(state.order, ['reserve', 'billed', 'delivered', 'settleCapture', 'park']);
  assert.equal(state.refunded, 0);
  assert.equal(state.parked, 1);
});

test('refund failure in catch is alerted, not swallowed', async t => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = original; });
  const { store, token } = fakeStore(5, () => ({
    async refundCredit() { throw new Error('db down'); },
  }));
  const capture = await captureServer(t, store, token, {
    handler: { captureTransport: async () => ({ status: 404,
      headers: { 'content-type': 'text/html' }, body: HTML }) } });
  const res = await capture({ action: 'metadata', requestKey: randomUUID(),
    url: 'https://example.com/missing' });
  assert.equal(res.body.error, 'capture_upstream_status');
  assert.ok(errors.some(e => e.includes('ALERT capture_refund_failed')));
});

test('worker tick releases stale reservations in prepaid-only mode', async () => {
  const { tick } = require('../scripts/billing-worker');
  let released = 0;
  const store = { async releaseStaleReservations(minutes, alert) {
    released++; assert.equal(minutes, 15); assert.equal(alert, 60); return 1;
  } };
  await tick(store, null, { enabled: false, prepaid: { enabled: true } }, () => {});
  assert.equal(released, 1);
  await assert.rejects(tick(store, null, { enabled: false, prepaid: { enabled: false } },
    () => {}), /disabled/);
});

test('truncation: early-stop httpHop, screenshot bytes, Zyte body flag', async t => {
  const meta = '<title>Early</title><meta name="description" content="d">';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write(meta);
    const iv = setInterval(() => res.write('y'.repeat(65536)), 5);
    res.on('close', () => clearInterval(iv));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const early = await httpHop(new URL(`http://127.0.0.1:${server.address().port}/`),
    Date.now() + 10000, { paid: true });
  assert.equal(early.truncated, true, 'early-stop destroy is truncated');

  const { fetchUrlScreenshot, fetchCaptureHtml } = require('../lib/billing/zyte');
  const multibyte = 'é'.repeat(5000) + '<title>Late</title>';
  const shotFetch = async (url, init) => {
    const req = JSON.parse(init.body);
    return new Response(JSON.stringify({ url: req.url, statusCode: 200,
      browserHtml: multibyte, screenshot: JPEG, echoData: req.echoData,
      httpResponseHeaders: [{ name: 'content-type', value: 'text/html' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const capped = await fetchUrlScreenshot('https://example.com/alice', 'key',
    shotFetch, async () => {}, 1000);
  assert.ok(Buffer.byteLength(capped.body, 'utf8') <= 1000, 'slice bytes, not chars');
  assert.equal(capped.truncated, true);
  const uncapped = await fetchUrlScreenshot('https://example.com/alice', 'key',
    shotFetch, async () => {}, null);
  assert.equal(uncapped.truncated, false);

  const rate = { sourceId: 'fixture', mode: 'http', hosts: ['example.com'] };
  const htmlFetch = async (url, init) => {
    const req = JSON.parse(init.body);
    return new Response(JSON.stringify({ url: req.url, statusCode: 200,
      httpResponseBody: Buffer.from(HTML + 'x'.repeat(600 * 1024)).toString('base64'),
      httpResponseHeaders: [{ name: 'content-type', value: 'text/html' }],
      echoData: req.echoData }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const fetched = await fetchCaptureHtml(site, 'alice', rate, 'key',
    htmlFetch, async () => {}, 512 * 1024);
  assert.equal(fetched.truncated, true);
});

test('eligibility and block patterns: undetectable, URL pin, free capture, suppression hook', async t => {
  const previousStaging = process.env.PROBE_STAGING;
  process.env.PROBE_STAGING = '1';
  t.after(() => {
    if (previousStaging === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previousStaging;
  });
  const manual = { ...site, sourceId: 'manual', name: 'Manual', undetectable: true };
  const a = fakeStore(5);
  const captureA = await captureServer(t, a.store, a.token, { sites: [manual],
    handler: { captureTransport: async () => { throw new Error('must not fetch'); } } });
  const resA = await captureA({ action: 'metadata', requestKey: randomUUID(),
    sourceId: 'manual', username: 'alice' });
  assert.equal(resA.body.error, 'capture_undetectable_unsupported');
  assert.equal(a.state.reserved, 0);

  assert.throws(() => evaluateCapture({ status: 200,
    headers: { 'content-type': 'text/html' },
    body: '<title>Just a moment</title>checking', url: 'https://example.com/a' }),
    err => err.publicCode === 'capture_blocked');
  assert.throws(() => evaluateCapture({ status: 200,
    headers: { 'content-type': 'text/html' },
    body: '<title>Page not found</title>', url: 'https://example.com/a' }),
    err => err.publicCode === 'capture_not_found');

  const { handleFreeCapture } = require('../lib/routes/free-capture');
  const { SITES } = require('../lib/config');
  const auto = SITES.find(s => !s.defunct && !s.undetectable);
  const { Readable } = require('node:stream');
  const req = Readable.from([JSON.stringify({ name: auto.name, username: 'alice' })]);
  req.method = 'POST'; req.headers = {}; req.socket = { remoteAddress: '127.0.0.1' };
  let status; let out = '';
  await handleFreeCapture(req, { writeHead: s => { status = s; },
    end: b => { out = b || ''; } }, { skipRateLimit: true,
    transport: async () => ({ status: 200, headers: { 'content-type': 'text/html' },
      body: '<title>Attention Required</title>cf-challenge-running' }) });
  assert.equal(status, 502);
  assert.equal(JSON.parse(out).error, 'capture_blocked');

  const b = fakeStore(5);
  const captureB = await captureServer(t, b.store, b.token, {
    handler: { isSuppressedUrl: () => true,
      captureTransport: async () => { throw new Error('must not fetch'); } } });
  const resB = await captureB({ action: 'metadata', requestKey: randomUUID(),
    url: 'https://example.com/alice' });
  assert.equal(resB.body.error, 'suppressed');
  assert.equal(b.state.reserved, 0);

  const c = fakeStore(5);
  const captureC = await captureServer(t, c.store, c.token, {
    handler: { suppression: { suppressionConfigured: () => true,
      isSuppressed: username => username === 'alice' } } });
  const resC = await captureC({ action: 'metadata', requestKey: randomUUID(),
    url: 'https://example.com/?username=alice' });
  assert.equal(resC.body.error, 'suppressed');
  assert.equal(c.state.reserved, 0);

  const { isSuppressedUrl } = require('../lib/suppression');
  assert.equal(isSuppressedUrl('https://example.com/@alice', [site],
    (username, sourceId) => username === 'alice' && sourceId === 'fixture'), true);
  assert.equal(isSuppressedUrl('https://example.com/@bob', [site],
    username => username === 'alice'), false);
});

test('S3: envelope truncation, redirect cap, deadline, screenshot validation', async () => {
  const { responseBytes, readHttpProviderData, fetchCaptureHtml } =
    require('../lib/billing/zyte');
  const big = new Response('x'.repeat(10000));
  const bytes = await responseBytes(big, 1000);
  assert.equal(bytes.length, 1000);
  assert.equal(bytes.truncated, true);

  const envelope = JSON.stringify({ url: 'https://example.com/alice', statusCode: 200,
    httpResponseBody: Buffer.alloc(7 * 1024 * 1024, 65).toString('base64'),
    httpResponseHeaders: [{ name: 'content-type', value: 'text/html' }] });
  const data = await readHttpProviderData(new Response(envelope), 512 * 1024);
  assert.equal(data.statusCode, 200);
  assert.equal(data.httpResponseBodyTruncated, true);

  let calls = 0;
  const redirectFetch = async (url, init) => {
    calls++;
    const req = JSON.parse(init.body);
    const isFirst = req.url.endsWith('/alice');
    return new Response(JSON.stringify({ url: req.url,
      statusCode: isFirst ? 302 : 200,
      httpResponseBody: Buffer.from(isFirst ? '' : HTML).toString('base64'),
      httpResponseHeaders: isFirst
        ? [{ name: 'location', value: 'https://example.com/alice-profile' }]
        : [{ name: 'content-type', value: 'text/html' }],
      echoData: req.echoData }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const oneRate = { sourceId: 'fixture', mode: 'http', hosts: ['example.com'], maxRequests: 1 };
  await assert.rejects(fetchCaptureHtml(site, 'alice', oneRate, 'key',
    redirectFetch, async () => {}), /capture_redirect_limit/);
  assert.equal(calls, 1, 'rate.maxRequests=1 honoured');
  const twoRate = { ...oneRate, maxRequests: 2 };
  const followed = await fetchCaptureHtml(site, 'alice', twoRate, 'key',
    redirectFetch, async () => {});
  assert.match(followed.body, /Alice profile/);
  assert.equal(calls, 3);

  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  await assert.rejects(fetchCaptureHtml(site, 'alice', twoRate, 'key',
    hanging, async () => {}, null, { deadlineMs: 50 }));

  assert.throws(() => validateScreenshot('AAAA'),
    err => err.publicCode === 'capture_screenshot_blank');
  assert.throws(() => validateScreenshot(Buffer.alloc(4096, 7).toString('base64')),
    err => err.publicCode === 'capture_screenshot_invalid');
  assert.ok(validateScreenshot(JPEG) >= 2048);
});

test('S3: free-capture client IP and eviction; pin too-large message preserved', async t => {
  const previousStaging = process.env.PROBE_STAGING;
  process.env.PROBE_STAGING = '1';
  t.after(() => {
    if (previousStaging === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previousStaging;
  });
  const { rateLimited, evictHits, hits, handleFreeCapture, MAX_TRACKED_IPS } =
    require('../lib/routes/free-capture');
  hits.clear();
  const now = Date.now();
  for (let i = 0; i < MAX_TRACKED_IPS + 5; i++) hits.set(`10.0.0.${i}`, [now - 7200000]);
  evictHits(now);
  assert.ok(hits.size <= MAX_TRACKED_IPS);
  hits.clear();
  for (let i = 0; i < 30; i++) rateLimited('203.0.113.9', now);
  assert.equal(rateLimited('203.0.113.9', now), true);
  assert.equal(rateLimited('203.0.113.10', now), false);
  hits.clear();

  const { Readable } = require('node:stream');
  const req = Readable.from(['{}']);
  req.method = 'POST'; req.headers = {}; req.socket = { remoteAddress: '127.0.0.1' };
  let status;
  for (let i = 0; i < 30; i++) rateLimited('198.51.100.7');
  await handleFreeCapture(req, { writeHead: s => { status = s; }, end: () => {} },
    { getClientIp: () => '198.51.100.7' });
  assert.equal(status, 429, 'rate limit keyed by getClientIp, not socket');
  hits.clear();

  const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  assert.match(script, /screenshotTooLarge/);
  assert.doesNotMatch(script,
    /putCapture\(p\.url, captures\[p\.url\], \(\) => \{\s*p\.captureError = 'Screenshot too large/);
});

test('durable budget, caps, delivered park and stale settle in the ledger', async t => {
  const { PGlite } = require('@electric-sql/pglite');
  const { Store } = require('../lib/billing/store');
  const db = new PGlite();
  t.after(() => db.close());
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fsp.readdir(directory))
    .filter(f => /^\d+.*\.sql$/.test(f)).sort();
  for (const file of migrations) {
    await db.exec(await fsp.readFile(path.join(directory, file), 'utf8'));
  }
  const client = { release() {}, async query(sql, values) {
    const result = await db.query(sql, values);
    return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql)
      ? result.rows.length : result.affectedRows ?? result.rows.length };
  } };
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
  const hashOf = v => createHash('sha256').update(v).digest('hex');
  async function fundedGuest() {
    const guestId = await store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
    await db.query(`INSERT INTO probe_billing.credit_accounts
      (guest_id,balance_credits,consent_version) VALUES($1,100,$2)`,
    [guestId, PREPAID_CONSENT_VERSION]);
    return guestId;
  }
  const prepaid = { ...basePrepaid, capture: { failureBudgetPerDay: 1,
    zyteDailyCapPerGuest: 10, zyteDailyCapGlobal: 1 } };
  const guestA = await fundedGuest();
  const guestB = await fundedGuest();
  const keyA = randomUUID();
  await store.reserveCredit(guestA, keyA, 2, prepaid, { costClass: 'hard' });
  await store.markCaptureBilled(guestA, keyA, prepaid);
  // Global cap of 1 already consumed.
  const keyB = randomUUID();
  await store.reserveCredit(guestB, keyB, 2, prepaid, { costClass: 'hard' });
  await assert.rejects(store.markCaptureBilled(guestB, keyB, prepaid),
    /capture_zyte_daily_cap/);
  await store.refundCredit(guestB, keyB);
  // Refunded-but-billed budget of 1 now exhausted for guest A.
  await store.refundCredit(guestA, keyA);
  assert.equal((await store.creditStatus(guestA)).balanceCredits, 100);
  await assert.rejects(
    store.reserveCredit(guestA, randomUUID(), 2, prepaid, { costClass: 'hard' }),
    /capture_failure_cooldown/);
  // Regular capture is not blocked by the billed-failure budget.
  const keyRegular = randomUUID();
  await store.reserveCredit(guestA, keyRegular, 2, prepaid, { costClass: 'regular' });
  await store.markCaptureDelivered(guestA, keyRegular, 1);
  await assert.rejects(store.refundCredit(guestA, keyRegular), /reservation_not_open/,
    'delivered capture is never refunded');
  await store.parkCaptureReconciliation(guestA, keyRegular);
  await db.query(`UPDATE probe_billing.credit_reservations
    SET created_at=now()-interval '2 hours' WHERE request_key=$1`, [keyRegular]);
  assert.equal(await store.releaseStaleReservations(15, 60), 0,
    'parked reconciliation is left for the operator');
  await store.settleCapture(guestA, keyRegular, 1);
  assert.equal((await store.creditStatus(guestA)).balanceCredits, 99);
  // Stale delivered (not parked) settles; stale reserved releases.
  const keyDelivered = randomUUID();
  await store.reserveCredit(guestA, keyDelivered, 2, prepaid, { costClass: 'regular' });
  await store.markCaptureDelivered(guestA, keyDelivered, 1);
  const keyStale = randomUUID();
  await store.reserveCredit(guestA, keyStale, 2, prepaid, { costClass: 'regular' });
  await db.query(`UPDATE probe_billing.credit_reservations
    SET created_at=now()-interval '20 minutes'
    WHERE request_key IN ($1,$2)`, [keyDelivered, keyStale]);
  assert.equal(await store.releaseStaleReservations(15, 60), 2);
  assert.equal((await store.creditStatus(guestA)).balanceCredits, 98);
  assert.equal((await store.creditStatus(guestA)).reservedCredits, 0);
});
