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
const { parseRobotsTxt } = require('../lib/engine-robots');

const xParams = { target: 'Alice', sourceId: 'X (Twitter)', site: 'x.com',
  profileUrl: 'https://x.com/Alice', pinStatus: 'found' };
const igParams = { target: 'Alice', sourceId: 'Instagram', site: 'instagram.com',
  profileUrl: 'https://www.instagram.com/Alice/', pinStatus: 'found' };
const target = params => indexedTarget(new URLSearchParams(params));
const link = (url, title, snippet) => `<li class="b_algo"><h2><a href="${url}">${title}</a></h2><div class="b_caption"><p>${snippet}</p></div></li>`;
const robots = 'User-agent: *\nDisallow: /search\nDisallow: /Search\n';
const configured = () => ({ enabled: true, provider: 'brave', braveKey: 'fixture' });
const page = body => ({ status: 200, body: JSON.stringify({ web: { results: extractBingEntries(body).map(row =>
  ({ url: row.url, title: row.title, description: row.snippet })) } }) });

function harness({ rows, suppress = () => false, response, now = () => 1000 } = {}) {
  const calls = [];
  const search = createIndexedSearch({ config: configured,
    suppression: suppress, now, request: async (url, options) => {
      calls.push(url);
      options.check();
      return response || page(rows || '');
    } });
  return { search, calls };
}

test('only exact X and Instagram Found or user-added profiles are valid targets', () => {
  assert.ok(target(xParams));
  assert.ok(target(igParams));
  assert.ok(target({ ...xParams, pinStatus: 'manual' }));
  for (const change of [{ pinStatus: 'unknown' }, { sourceId: 'Instagram' },
    { profileUrl: 'https://x.com/Alice2' }, { profileUrl: 'https://x.com/Alice?x=1' },
    { profileUrl: 'https://x.com.evil.example/Alice' }, { profileUrl: 'http://x.com/Alice' },
    { target: 'Alice/other' }, { site: 'reddit.com' }]) {
    assert.equal(target({ ...xParams, ...change }), null);
  }
});

test('profile aliases canonicalize without accepting URL normalization or lookalikes', () => {
  for (const [params, alias, expected] of [
    [xParams, 'https://www.x.com/Alice/', 'https://x.com/Alice/'],
    [igParams, 'https://instagram.com/Alice/', 'https://www.instagram.com/Alice/'],
  ]) {
    assert.equal(target({ ...params, profileUrl: alias }).profileUrl, expected);
    for (const profileUrl of [alias + '?', alias + '#', alias + '?next=x',
      alias.replace('https://', 'https://user@'), alias.replace('https://', 'https://evil.'),
      alias.replace('/Alice/', '/other/../Alice/'), alias.replace('/Alice/', '/%41lice/'),
      alias.replace('.com/', '.com:443/'), ` ${alias}`]) {
      assert.equal(target({ ...params, profileUrl }), null, profileUrl);
    }
  }
});

test('search deduplicates canonical activity URLs and reports returned clue count', async () => {
  const rows = [
    { url: 'https://www.x.com/Alice/status/123/', description: 'Posted by @Alice' },
    { url: 'https://twitter.com/alice/status/123', description: 'Posted by @Alice' },
    { url: 'https://x.com/Alice/status/456?', description: 'Posted by @Alice' },
    { url: 'https://x.com/other/../Alice/status/789', description: 'Posted by @Alice' },
    { url: 'https://x.com.evil.example/Alice/status/999', description: 'Posted by @Alice' },
    { url: 'https://x.com/Alice/status/222', description: 'Posted by @Alice' },
  ];
  const search = createIndexedSearch({ config: configured, suppression: () => false,
    request: async () => ({ status: 200, body: JSON.stringify({ web: { results: rows } }) }) });
  const clues = await search(target(xParams));
  assert.equal(clues.length, 2);
  assert.equal(new URL(clues[0].payload.url).hostname, 'x.com');
  for (const clue of clues) {
    assert.equal(clue.payload.coverage, '2 results returned; denominator unknown; public/indexed only, never all');
    assert.equal(clue.provenance.sourceUrl, 'https://api.search.brave.com/res/v1/web/search');
    assert.equal(clue.verdictContribution, 'none');
  }
  await assert.rejects(search({ ...target(xParams), site: 'attacker.example' }));
});

test('host quota applies when the clock begins at zero', async () => {
  const limited = harness({ now: () => 0 });
  for (let i = 0; i < HOST_LIMIT; i++) await limited.search(target(xParams));
  await assert.rejects(limited.search(target(xParams)), { code: 'quota' });
});

test('Instagram result aliases are deduplicated and the provider result cap is enforced', async () => {
  const rows = [
    { url: 'https://instagram.com/p/PostA', description: 'Posted by @Alice' },
    { url: 'https://www.instagram.com/p/PostA/', description: 'Posted by @Alice' },
    ...Array.from({ length: 10 }, (_, i) => ({
      url: `https://instagram.com/reel/Post${i}/`, description: 'Posted by @Alice',
    })),
  ];
  const search = createIndexedSearch({ config: configured, suppression: () => false,
    request: async () => ({ status: 200, body: JSON.stringify({ web: { results: rows } }) }) });
  const clues = await search(target(igParams));
  assert.equal(clues.length, 7);
  assert.ok(clues.every(clue => new URL(clue.payload.url).hostname === 'www.instagram.com'));
  assert.ok(clues.every(clue => clue.payload.coverage.startsWith('7 results returned; denominator unknown;')));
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
    assert.equal(clues[0].provenance.sourceUrl, 'https://api.search.brave.com/res/v1/web/search');
    assert.match(clues[0].payload.label, /index-only, incomplete/);
    assert.match(clues[0].payload.coverage, /denominator unknown/);
    const verdict = { status: 'found', confidence: 0.5 };
    assert.deepEqual(verdictProjection({ ...verdict, clues }), verdictProjection(verdict));
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]).hostname, 'api.search.brave.com');
  }
});

test('real Bing robots deny search; disabled API, suppression, limits, and concurrency fail closed', async () => {
  assert.equal(parseRobotsTxt(robots, 'PROBE').allows('/search?q=alice'), false);
  let requests = 0;
  const disabled = createIndexedSearch({ suppression: () => false, config: () => ({}), request: async () => { requests++; } });
  await assert.rejects(disabled(target(xParams)), { code: 'not_configured' });
  assert.equal(requests, 0);
  const bad = harness({ response: { status: 503 } });
  await assert.rejects(bad.search(target(xParams)));
  const quota = harness({ response: { status: 429 } });
  await assert.rejects(quota.search(target(xParams)), { code: 'quota' });
  assert.deepEqual(await harness().search(target(xParams)), []);
  const suppressed = harness({ suppress: () => true });
  await assert.rejects(suppressed.search(target(xParams)));
  assert.equal(suppressed.calls.length, 0);
  let checks = 0;
  const changed = harness({ suppress: () => ++checks === 3 });
  await assert.rejects(changed.search(target(xParams)));
  assert.equal(changed.calls.length, 1);
  let blocked = false;
  const afterFetch = createIndexedSearch({ config: configured,
    suppression: () => blocked,
    request: async url => {
      blocked = true;
      return page(link('https://x.com/Alice/status/123', 'Alice', 'Posted by @Alice'));
    } });
  await assert.rejects(afterFetch(target(xParams)));
  const limited = harness({ rows: '<p>No results found</p>' });
  for (let i = 0; i < HOST_LIMIT; i++) await limited.search(target(xParams));
  await assert.rejects(limited.search(target(xParams)));
  assert.equal(limited.calls.length, HOST_LIMIT);
  let release;
  const search = createIndexedSearch({ config: configured,
    suppression: () => false, request: () => new Promise(resolve => { release = resolve; }) });
  const first = search(target(xParams));
  await assert.rejects(search(target(xParams)));
  release(page(''));
  await first;
});

test('network reader rejects redirects, oversized and suppressed responses', async t => {
  let scenario = 'redirect';
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url.origin, 'https://api.search.brave.com');
    assert.equal(typeof options.lookup, 'function');
    assert.equal(options.agent, false);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {};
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
  const options = { provider: 'brave', key: 'fixture', check() {} };
  await assert.rejects(requestIndex('https://api.search.brave.com/res/v1/web/search', options));
  scenario = 'large';
  await assert.rejects(requestIndex('https://api.search.brave.com/res/v1/web/search', options));
  scenario = 'suppressed';
  await assert.rejects(requestIndex('https://api.search.brave.com/res/v1/web/search', { ...options, check() { throw new Error('suppressed'); } }));
  await assert.rejects(requestIndex('https://evil.example/search', options));
});

test('Exa adapter is explicit and returns only attributable snippet observations', async () => {
  const search = createIndexedSearch({ suppression: () => false,
    config: () => ({ enabled: true, provider: 'exa', exaKey: 'fixture' }),
    request: async (url, options) => {
      assert.equal(url, 'https://api.exa.ai/search');
      assert.equal(options.provider, 'exa');
      return { status: 200, body: JSON.stringify({ results: [
        { url: 'https://x.com/Alice/status/123', highlights: ['Posted by @Alice'],
          publishedDate: '2026-12-20T14:30:00Z' },
      ] }) };
    } });
  const clues = await search(target(xParams));
  assert.equal(clues.length, 1);
  assert.equal(clues[0].tier, 'B');
  assert.equal(clues[0].verdictContribution, 'none');
  assert.equal(clues[0].payload.timestamp, '2026-12-20T14:30:00.000Z');
});

test('Brave preserves only valid published timestamps, not relative ages', async () => {
  const search = createIndexedSearch({ config: configured, suppression: () => false,
    request: async () => ({ status: 200, body: JSON.stringify({ web: { results: [
      { url: 'https://x.com/Alice/status/123', description: 'Posted by @Alice', page_age: '2026-12-19T13:00:00Z' },
      { url: 'https://x.com/Alice/status/124', description: 'Posted by @Alice', page_age: '2 days ago' },
    ] } }) }) });
  const clues = await search(target(xParams));
  assert.equal(clues[0].payload.timestamp, '2026-12-19T13:00:00.000Z');
  assert.equal(clues[1].payload.timestamp, undefined);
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

test('indexed POST reports provider request outcomes without exposing suppression', async t => {
  const keys = ['PROBE_STAGING', 'NODE_ENV', 'RENDER_SERVICE_NAME', 'PROBE_SERVICE_NAME'];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) {
    if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
  } });
  process.env.PROBE_STAGING = '1';
  process.env.NODE_ENV = 'test';
  delete process.env.RENDER_SERVICE_NAME;
  delete process.env.PROBE_SERVICE_NAME;
  async function run(search) {
    const req = new EventEmitter();
    req.headers = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = new EventEmitter();
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.end = value => { res.body = JSON.parse(value); res.writableEnded = true; res.emit('finish'); };
    const pending = handleSelectedIndexedSearch(req, res, {
      reserve: () => ({ ok: true, release() {}, refund() {} }),
      verify: async () => true, search,
    });
    req.emit('data', JSON.stringify({ ...xParams, cfToken: 'valid' }));
    req.emit('end');
    await pending;
    return res;
  }
  const config = () => ({ enabled: true, provider: 'exa', exaKey: 'fixture' });
  const create = (suppression, request) => createIndexedSearch({ config, suppression, request });
  const empty = await run(create(() => false, async () => ({ status: 200, body: '{"results":[]}' })));
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.search, { engine: 'exa', attempted: 1, completed: 1, failed: 0 });
  assert.deepEqual(empty.body.clues, []);
  const quota = await run(create(() => false, async () => ({ status: 429 })));
  assert.equal(quota.status, 429);
  assert.deepEqual(quota.body.search, { engine: 'exa', attempted: 1, completed: 0, failed: 1 });
  const suppressed = await run(create(() => true, async () => { throw new Error('must not fetch'); }));
  const unavailable = await run(create(() => false, async () => { throw new Error('network'); }));
  let blocked = false;
  const changed = await run(create(() => blocked, async () => {
    blocked = true;
    return { status: 200, body: '{"results":[]}' };
  }));
  assert.equal(suppressed.status, 503);
  assert.deepEqual(suppressed.body, unavailable.body);
  assert.deepEqual(changed.body, unavailable.body);
  assert.deepEqual(unavailable.body.search, { engine: 'exa', attempted: null, completed: null, failed: null });
  assert.equal(unavailable.headers['Cache-Control'], 'no-store');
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
  assert.equal(stored, 0);
  assert.match(elements.npSelectedIndexedStatus.textContent, /not first-party/);
});
