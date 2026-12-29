'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { indexedTarget, createIndexedSearch, requestIndex, MAX_BYTES, HOST_LIMIT } = require('../lib/indexed-search');
const { extractBingEntries, isUpstreamFailureBody, handleDorkSearch, handleSelectedIndexedSearch } = require('../lib/routes/dork-search');
const { verdictProjection } = require('../lib/evidence-envelope');
const root = path.join(__dirname, '..');
const analystCore = fs.readFileSync(path.join(root, 'client', 'analyst-core.js'), 'utf8');
const utility = fs.readFileSync(path.join(root, 'client', 'util.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(root, 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(root, 'lib', 'trace-presentation.js'), 'utf8');

const xParams = { target: 'Alice', sourceId: 'X (Twitter)', site: 'x.com',
  profileUrl: 'https://x.com/Alice', pinStatus: 'found' };
const igParams = { target: 'Alice', sourceId: 'Instagram', site: 'instagram.com',
  profileUrl: 'https://www.instagram.com/Alice/', pinStatus: 'found' };
const target = params => indexedTarget(new URLSearchParams(params));
const link = (url, title, snippet) => `<li class="b_algo"><h2><a href="${url}">${title}</a></h2><div class="b_caption"><p>${snippet}</p></div></li>`;
const page = body => ({ status: 200, contentType: 'text/html', body });
const robots = { status: 200, contentType: 'text/plain', body: 'User-agent: *\nAllow: /search' };

function harness({ rows, suppress = () => false, response = robots, now = () => 1000 } = {}) {
  const calls = [];
  const search = createIndexedSearch({ extract: extractBingEntries, failureBody: isUpstreamFailureBody,
    suppression: suppress, now, request: async (url, options) => {
      calls.push(url);
      options.check();
      return url.endsWith('/robots.txt') ? response : page(rows || '');
    } });
  return { search, calls };
}

test('only exact X and Instagram Found profiles are valid targets', () => {
  assert.ok(target(xParams));
  assert.ok(target(igParams));
  for (const change of [{ pinStatus: 'unknown' }, { sourceId: 'Instagram' },
    { profileUrl: 'https://x.com/Alice2' }, { profileUrl: 'https://x.com/Alice?x=1' },
    { profileUrl: 'https://x.com.evil.example/Alice' }, { profileUrl: 'http://x.com/Alice' },
    { target: 'Alice/other' }, { site: 'reddit.com' }]) {
    assert.equal(target({ ...xParams, ...change }), null);
  }
});

test('only exact snippet usernames and attributable matching post links yield index-only clues', async () => {
  for (const [params, good, wrong, validSnippet] of [
    [xParams, 'https://x.com/Alice/status/123', 'https://x.com/Bob/status/123', 'Posted by @Alice'],
    [igParams, 'https://www.instagram.com/p/ABC/', 'https://www.instagram.com/p/ABC/', 'Posted by @Alice'],
  ]) {
    const text = [
      link(good, 'Alice', validSnippet),
      link(good.replace(/123|ABC/, '456'), 'Alice', 'No username in this snippet'),
      link(good.replace(/123|ABC/, '789'), 'Alice', 'Posted by @Alice2'),
      link(wrong, 'Alice', params === xParams ? validSnippet : 'Mentioning @Alice'),
      link(good.replace(/123|ABC/, '987'), 'Alice', 'Posted by @Alice, deleted'),
    ].join('');
    const { search, calls } = harness({ rows: text });
    const clues = await search(target(params));
    assert.equal(clues.length, 1);
    assert.equal(clues[0].kind, 'indexed_authored');
    assert.equal(clues[0].verdictContribution, 'none');
    assert.equal(clues[0].tier, 'B');
    assert.equal(clues[0].acquisitionClass, 'indexed');
    assert.equal(clues[0].provenance.extractionMethod, 'public_index');
    assert.match(clues[0].provenance.sourceUrl, /^https:\/\/www\.bing\.com\/search\?/);
    assert.match(clues[0].payload.label, /index-only, incomplete/);
    assert.match(clues[0].payload.coverage, /denominator unknown/);
    const verdict = { status: 'found', confidence: 0.5 };
    assert.deepEqual(verdictProjection({ ...verdict, clues }), verdictProjection(verdict));
    assert.equal(calls.length, 2);
    assert.equal(calls[0], 'https://www.bing.com/robots.txt');
    assert.equal(new URL(calls[1]).hostname, 'www.bing.com');
  }
});

test('robots, suppression, host limits, and concurrency fail closed', async () => {
  const denied = harness({ response: { ...robots, body: 'User-agent: *\nDisallow: /search' } });
  await assert.rejects(denied.search(target(xParams)));
  assert.equal(denied.calls.length, 1);
  const bad = harness({ response: { ...robots, status: 503 } });
  await assert.rejects(bad.search(target(xParams)));
  const suppressed = harness({ suppress: () => true });
  await assert.rejects(suppressed.search(target(xParams)));
  assert.equal(suppressed.calls.length, 0);
  let checks = 0;
  const changed = harness({ suppress: () => ++checks === 4 });
  await assert.rejects(changed.search(target(xParams)));
  assert.equal(changed.calls.length, 1);
  let blocked = false;
  const afterFetch = createIndexedSearch({ extract: extractBingEntries, failureBody: isUpstreamFailureBody,
    suppression: () => blocked,
    request: async url => {
      if (url.endsWith('/robots.txt')) return robots;
      blocked = true;
      return page(link('https://x.com/Alice/status/123', 'Alice', 'Posted by @Alice'));
    } });
  await assert.rejects(afterFetch(target(xParams)));
  const limited = harness({ rows: '<p>No results found</p>' });
  for (let i = 0; i < HOST_LIMIT - 1; i++) await limited.search(target(xParams));
  await assert.rejects(limited.search(target(xParams)));
  assert.equal(limited.calls.length, HOST_LIMIT);
  let release;
  const search = createIndexedSearch({ extract: extractBingEntries, failureBody: isUpstreamFailureBody,
    suppression: () => false, request: () => new Promise(resolve => { release = resolve; }) });
  const first = search(target(xParams));
  await assert.rejects(search(target(xParams)));
  release({ ...robots, body: 'User-agent: *\nDisallow: /search' });
  await assert.rejects(first);
});

test('network reader rejects redirects, oversized and suppressed responses', async t => {
  let scenario = 'redirect';
  t.mock.method(https, 'get', (url, options, callback) => {
    assert.equal(url.origin, 'https://www.bing.com');
    assert.equal(typeof options.lookup, 'function');
    assert.equal(options.agent, false);
    const req = new EventEmitter();
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = scenario === 'redirect' ? 302 : 200;
      res.headers = {};
      res.complete = true;
      res.destroy = () => {};
      callback(res);
      if (scenario !== 'redirect') res.emit('data', Buffer.alloc(scenario === 'large' ? MAX_BYTES + 1 : 1));
      res.emit('end');
    });
    return req;
  });
  await assert.rejects(requestIndex('https://www.bing.com/search', { check() {} }));
  scenario = 'large';
  await assert.rejects(requestIndex('https://www.bing.com/search', { check() {} }));
  scenario = 'suppressed';
  await assert.rejects(requestIndex('https://www.bing.com/search', { check() { throw new Error('suppressed'); } }));
  await assert.rejects(requestIndex('https://evil.example/search', { check() {} }));
});

test('indexed route remains closed outside staging and uses no-store', async t => {
  const old = process.env.PROBE_STAGING;
  t.after(() => { if (old === undefined) delete process.env.PROBE_STAGING; else process.env.PROBE_STAGING = old; });
  delete process.env.PROBE_STAGING;
  const result = await new Promise(resolve => {
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { resolve({ status: this.status, headers: this.headers, body }); } };
    handleDorkSearch(res, new URL(`https://probe.test/?mode=selected-indexed&${new URLSearchParams(xParams)}`));
  });
  assert.equal(result.status, 404);
  assert.equal(result.headers['Cache-Control'], 'no-store');
});

test('indexed POST requires auxiliary reservation and Turnstile before searching', async t => {
  const old = process.env.PROBE_STAGING;
  const oldNodeEnv = process.env.NODE_ENV;
  const oldRenderService = process.env.RENDER_SERVICE_NAME;
  const oldProbeService = process.env.PROBE_SERVICE_NAME;
  t.after(() => {
    if (old === undefined) delete process.env.PROBE_STAGING; else process.env.PROBE_STAGING = old;
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
    if (oldRenderService === undefined) delete process.env.RENDER_SERVICE_NAME; else process.env.RENDER_SERVICE_NAME = oldRenderService;
    if (oldProbeService === undefined) delete process.env.PROBE_SERVICE_NAME; else process.env.PROBE_SERVICE_NAME = oldProbeService;
  });
  process.env.PROBE_STAGING = '1';
  process.env.NODE_ENV = 'test';
  delete process.env.RENDER_SERVICE_NAME;
  delete process.env.PROBE_SERVICE_NAME;
  let reservations = 0, verifies = 0, searches = 0, refunds = 0;
  const options = {
    reserve: (ip, path) => { reservations++; assert.equal(path, '/api/discourse-activity');
      return { ok: true, release() {}, refund() { refunds++; } }; },
    verify: async (token, ip, action, settings) => {
      verifies++; assert.equal(action, 'aux'); assert.equal(settings.requireAction, true); return token === 'valid';
    },
    search: async () => { searches++; return []; },
  };
  async function run(body) {
    const req = new EventEmitter();
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = new EventEmitter();
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.end = value => { res.body = JSON.parse(value); res.writableEnded = true; res.emit('finish'); };
    const pending = handleSelectedIndexedSearch(req, res, options);
    req.emit('data', JSON.stringify(body));
    req.emit('end');
    await pending;
    return res;
  }
  assert.equal((await run({ ...xParams, cfToken: 'invalid' })).status, 403);
  assert.equal(searches, 0);
  assert.equal(refunds, 1);
  const result = await run({ ...xParams, cfToken: 'valid' });
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(searches, 1);
  assert.equal(verifies, 2);
  assert.equal(reservations, 2);
  await run({ ...xParams, profileUrl: 'https://x.com/Bob', cfToken: 'valid' });
  assert.equal(searches, 1);
  assert.equal(refunds, 2);
  process.env.NODE_ENV = 'production';
  assert.equal((await run({ ...xParams, cfToken: 'valid' })).status, 404);
  assert.equal(reservations, 3);
  process.env.NODE_ENV = 'test';
  delete process.env.PROBE_STAGING;
  await run({ ...xParams, cfToken: 'valid' });
  assert.equal(reservations, 3);
});

test('indexed tier and acquisition survive local sanitisation and case export', async () => {
  const { search } = harness({ rows: link('https://x.com/Alice/status/123', 'Alice', 'Posted by @Alice') });
  const [clue] = await search(target(xParams));
  const core = fs.readFileSync(require.resolve('../client/analyst-core.js'), 'utf8');
  const start = core.indexOf('function safeTraceUrl(');
  const end = core.indexOf('\nfunction exportCapture(', start);
  const sandbox = vm.createContext({ URL, Date,
    isIsoTimestamp: value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
    safeCaseUrl: value => typeof value === 'string' && value.startsWith('https://') ? value : '#',
    stripControls: value => value,
    exportProfile: () => null, exportEvidence: () => null, exportProvenance: () => null });
  vm.runInContext(core.slice(start, end), sandbox);
  const [local] = sandbox.sanitiseTraceClues([clue]);
  assert.equal(local.tier, 'B');
  assert.equal(local.acquisitionClass, 'indexed');
  assert.equal(local.verdictContribution, 'none');
  const exported = sandbox.exportResult({ url: xParams.profileUrl, traceClues: [local] });
  assert.equal(exported.traceClues[0].tier, 'B');
  assert.equal(exported.traceClues[0].acquisitionClass, 'indexed');
  assert.match(exported.traceClues[0].payload.label, /index-only, incomplete/);
  assert.equal(sandbox.sanitiseTraceClues([{ ...clue, acquisitionClass: 'first-party' }]).length, 0);
});

test('UI requires a matching Found pin, one request, and retains only local pin custody', async () => {
  const source = fs.readFileSync(require.resolve('../script.js'), 'utf8');
  const start = source.indexOf('function indexedPinTarget(');
  const end = source.indexOf('\nasync function resolvePivotLinks()', start);
  const elements = { npSelectedIndexedLookup: {}, npSelectedIndexedStatus: {}, npSelectedIndexedPin: { value: 'p' } };
  const pin = { localId: 'p', status: 'found', name: 'X (Twitter)', username: 'Alice', url: xParams.profileUrl };
  let calls = 0, stored = 0;
  const context = vm.createContext({ URL, URLSearchParams, AbortSignal, JSON,
    $: id => elements[id], pinnedItems: [pin], results: [], sanitiseTraceClues: value => value,
    pinStore: { putPin: async () => { stored++; } }, renderArchiveClues() {}, updateNotepad() {},
    acquireTurnstileToken: async () => 'valid',
    fetch: async (url, options) => { calls++; assert.equal(new URL(url, 'https://probe.test').searchParams.get('mode'), 'selected-indexed');
      assert.equal(options.method, 'POST');
      assert.equal(JSON.parse(options.body).site, 'x.com');
      return { ok: true, json: async () => ({ ok: true, site: 'x.com', clues: [] }) }; } });
  const supportStart = analystCore.indexOf('function safeCaseUrl(');
  const supportEnd = analystCore.indexOf('\nfunction exportResult(', supportStart);
  assert.ok(supportStart >= 0 && supportEnd > supportStart);
  const traceCheckStart = source.indexOf('function recordTraceCheck(');
  const traceCheckEnd = source.indexOf('\nfunction togglePin(', traceCheckStart);
  assert.ok(traceCheckStart >= 0 && traceCheckEnd > traceCheckStart);
  vm.runInContext(utility + '\n' + captureHonesty + '\n' + tracePresentation + '\n' +
    analystCore.slice(supportStart, supportEnd) + '\n' +
    source.slice(traceCheckStart, traceCheckEnd), context);
  vm.runInContext(source.slice(start, end), context);
  pin.status = 'unknown';
  await vm.runInContext('lookupSelectedIndexedTraces()', context);
  assert.equal(calls, 0);
  pin.status = 'found';
  pin.url = 'https://x.com/Bob';
  await vm.runInContext('lookupSelectedIndexedTraces()', context);
  assert.equal(calls, 0);
  pin.url = xParams.profileUrl;
  await vm.runInContext('lookupSelectedIndexedTraces()', context);
  assert.equal(calls, 1);
  assert.equal(stored, 1);
  assert.match(elements.npSelectedIndexedStatus.textContent, /not first-party/);
});
