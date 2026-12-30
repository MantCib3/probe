'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { probe } = require('../server');
const { setTestHostAllowlist } = require('../lib/net-guard');
const { createLedger, initializeLedger, opaqueHostKey, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadEngineCatalog } = require('../lib/engine-catalog');

setTestHostAllowlist(['127.0.0.1']);

test('engine probe fails closed before network when no fresh robots policy is attached', async t => {
  let requests = 0;
  const upstream = http.createServer((request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"user":{"username":"alice"}}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const url = `http://127.0.0.1:${upstream.address().port}/u/{}`;
  const result = await probe({
    name: 'Engine runtime fixture',
    category: 'forum',
    url,
    apiUrl: url,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-one',
  }, 'alice');
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['engine_robots_policy_missing_or_disallowed']);
  assert.equal(requests, 0);
});

test('engine probe logs its guarded request before egress and persists a body-free outcome', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-runtime-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const upstream = http.createServer((request, response) => {
    assert.equal(request.headers['user-agent'], 'PROBE');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"user":{"username":"alice"}}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const checkedAt = new Date().toISOString();
  const site = {
    name: 'Engine runtime fixture',
    category: 'forum',
    url: `${origin}/u/{}`,
    apiUrl: `${origin}/u/{}`,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-one',
    enginePolicy: loadEngineCatalog().templates['discourse-json'],
    engineRobotsPolicy: {
      instanceId: 'fixture-one',
      origin,
      checkedAt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'found');
  const events = readLedger(ledgerPath);
  assert.deepEqual(reconcileLedger(events), {
    attempts: 1,
    outcomes: 1,
    pending: 0,
    duplicateAttempts: 0,
    duplicateOutcomes: 0,
    orphanOutcomes: 0,
    reconciled: true,
  });
  assert.equal(events[0].operation, 'search');
  assert.equal(events[1].statusClass, '2xx');
  assert.ok(events.every(event => !Object.hasOwn(event, 'url') && !Object.hasOwn(event, 'handle')));
});

test('engine probe preserves a same-origin XenForo member identity after its normal redirect', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-redirect-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(`${ledgerPath}.lock`)) fs.unlinkSync(`${ledgerPath}.lock`);
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const paths = [];
  const upstream = http.createServer((request, response) => {
    paths.push(request.url);
    if (request.url.startsWith('/members/?username=')) {
      response.writeHead(302, { Location: '/members/alice.123/' });
      return response.end();
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<div class="memberHeader-content"><a href="/members/alice.123/">Alice</a></div>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const site = {
    name: 'XenForo redirect fixture',
    category: 'forum',
    url: `${origin}/members/?username={}`,
    checkUrl: `${origin}/members/?username={}`,
    urlMain: origin,
    engineId: 'xenforo',
    engineInstanceId: 'fixture-xf',
    enginePolicy: loadEngineCatalog().templates.xenforo,
    engineMode: 'full',
    engineRobotsPolicy: {
      instanceId: 'fixture-xf',
      origin,
      checkedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'found');
  assert.deepEqual(paths, ['/members/?username=alice', '/members/alice.123/']);
});

test('found-only engine redirects to absence-shaped paths remain unknown', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-found-only-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(`${ledgerPath}.lock`)) fs.unlinkSync(`${ledgerPath}.lock`);
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const upstream = http.createServer((request, response) => {
    response.writeHead(302, { Location: '/' });
    response.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const site = {
    name: 'Discourse redirect fixture',
    category: 'forum',
    url: `${origin}/u/{}.json`,
    apiUrl: `${origin}/u/{}.json`,
    urlMain: origin,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-discourse',
    enginePolicy: loadEngineCatalog().templates['discourse-json'],
    engineMode: 'found-only',
    engineRobotsPolicy: {
      instanceId: 'fixture-discourse',
      origin,
      checkedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['engine_ambiguous_redirect']);
});

let spacingFixtureClock = Date.now();

async function delayedEngineRedirect(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-spacing-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const upstream = http.createServer((request, response) => {
    requests.push({ path: request.url, at: Date.now() });
    if (requests.length === 1) {
      response.writeHead(302, { Location: '/members/alice.123/' });
      return response.end();
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<div class="memberHeader-content"><a href="/members/alice.123/">Alice</a></div>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  // Give each fixture a fresh scheduler slot, then delay the first actual
  // attempt inside the ledger lock, after its slot has been reserved.
  spacingFixtureClock += 60_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: spacingFixtureClock });
  const openSync = fs.openSync;
  let delayed = false;
  t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === `${ledgerPath}.lock` && !delayed) {
      delayed = true;
      t.mock.timers.tick(500);
    }
    return openSync(...args);
  });
  const timers = [];
  let notifyTimer;
  const setTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    timers.push(ms);
    notifyTimer?.();
    return setTimeout(callback, ms, ...args);
  });
  return {
    ledgerPath,
    requests,
    site: {
      name: 'Delayed XenForo redirect fixture',
      category: 'forum',
      url: `${origin}/members/?username={}`,
      checkUrl: `${origin}/members/?username={}`,
      urlMain: origin,
      engineId: 'xenforo',
      engineInstanceId: 'fixture-delayed-xf',
      enginePolicy: loadEngineCatalog().templates.xenforo,
      engineMode: 'full',
      engineRobotsPolicy: {
        instanceId: 'fixture-delayed-xf', origin,
        checkedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        redirected: false, rules: [],
      },
      engineLedgerPath: ledgerPath,
      engineAttemptCap: 10,
      ...overrides,
    },
    async nextTimer() {
      if (!timers.length) await new Promise(resolve => { notifyTimer = resolve; });
      notifyTimer = null;
      return timers.shift();
    },
  };
}

test('engine redirect waits for ledger spacing from the delayed actual attempt, not its scheduled slot', async t => {
  const fixture = await delayedEngineRedirect(t);
  const resultPromise = probe(fixture.site, 'alice');
  assert.equal(await fixture.nextTimer(), 600);
  t.mock.timers.tick(600);
  assert.equal(await fixture.nextTimer(), 400);
  t.mock.timers.tick(399);
  assert.equal(fixture.requests.length, 1);
  assert.equal(readLedger(fixture.ledgerPath).length, 2);
  t.mock.timers.tick(1);
  assert.equal((await resultPromise).status, 'found');
  assert.deepEqual(fixture.requests.map(request => request.path),
    ['/members/?username=alice', '/members/alice.123/']);
  const attempts = readLedger(fixture.ledgerPath).filter(event => event.eventType === 'attempt');
  assert.equal(attempts.length, 2);
  assert.equal(Date.parse(attempts[1].timestamp) - Date.parse(attempts[0].timestamp), 1000);
  assert.equal(fixture.requests[1].at - Date.parse(attempts[0].timestamp), 1000);
  assert.equal(reconcileLedger(readLedger(fixture.ledgerPath)).reconciled, true);
});

test('engine spacing wait is abort-aware and never sends the redirect after cancellation', async t => {
  const fixture = await delayedEngineRedirect(t);
  const controller = new AbortController();
  const resultPromise = probe(fixture.site, 'alice', controller.signal);
  t.mock.timers.tick(await fixture.nextTimer());
  const wait = await fixture.nextTimer();
  assert.equal(wait, 400);
  controller.abort();
  assert.equal((await resultPromise).status, 'timeout');
  t.mock.timers.tick(wait);
  assert.equal(fixture.requests.length, 1);
  assert.equal(readLedger(fixture.ledgerPath).length, 2);
});

test('engine spacing retry is bounded even when another attempt takes the available slot', async t => {
  const fixture = await delayedEngineRedirect(t);
  const resultPromise = probe(fixture.site, 'alice');
  t.mock.timers.tick(await fixture.nextTimer());
  const wait = await fixture.nextTimer();
  const ledger = createLedger(fixture.ledgerPath, { now: () => Date.now() + wait });
  const fields = {
    runId: 'competing-run', instanceId: 'competing-instance', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0, hostKey: opaqueHostKey('127.0.0.1'),
  };
  const attemptId = ledger.startAttempt(fields);
  ledger.finishAttempt({ ...fields, attemptId, statusClass: '2xx', statusCode: 200 });
  t.mock.timers.tick(wait);
  const result = await resultPromise;
  assert.equal(result.status, 'error');
  assert.deepEqual(result.reasonCodes, ['engine_egress_paused']);
  t.mock.timers.tick(10_000);
  assert.equal(fixture.requests.length, 1);
  assert.equal(readLedger(fixture.ledgerPath).length, 4);
});

for (const failure of ['cap', 'integrity']) {
  test(`engine redirect still fails closed on a ledger ${failure} refusal`, async t => {
    const fixture = await delayedEngineRedirect(t, failure === 'cap' ? { engineAttemptCap: 1 } : {});
    const resultPromise = probe(fixture.site, 'alice');
    const delay = await fixture.nextTimer();
    if (failure === 'integrity') fs.appendFileSync(fixture.ledgerPath, '{"invalid":true}\n');
    t.mock.timers.tick(delay);
    const result = await resultPromise;
    assert.equal(result.status, 'error');
    assert.deepEqual(result.reasonCodes, ['engine_egress_paused']);
    assert.equal(fixture.requests.length, 1);
  });
}
