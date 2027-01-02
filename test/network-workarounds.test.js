'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { probeWithDeadline } = require('../lib/probe-engine');
const { publicLookup } = require('../lib/net-guard');

const github = require('../sites.json').find(site => site.name === 'GitHub');
const lichess = require('../sites.json').find(site => site.name === 'Lichess');

function mockRequests(t, handler) {
  const original = https.request;
  const requests = [];
  https.request = (options, callback) => {
    requests.push({ ...options, at: Date.now() });
    const req = new EventEmitter();
    req.end = () => {
      const action = handler(options, requests.length);
      if (action.hold) return;
      const respond = () => {
        if (action.error) return req.emit('error', action.error);
        const res = Readable.from([action.body || '']);
        res.statusCode = action.status;
        res.headers = action.headers || {};
        res.complete = true;
        callback(res);
      };
      if (action.delay) setTimeout(respond, action.delay);
      else process.nextTick(respond);
    };
    req.destroy = error => req.emit('error', error || Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
    options.signal?.addEventListener('abort', () => req.destroy(), { once: true });
    return req;
  };
  t.after(() => { https.request = original; });
  return requests;
}

test('GitHub retries one network error then uses a credential-free guarded public profile', async t => {
  process.env.GITHUB_TOKEN = 'secret-token-fixture';
  t.after(() => { delete process.env.GITHUB_TOKEN; });
  const logs = [];
  const originalLog = console.error;
  console.error = value => logs.push(value);
  t.after(() => { console.error = originalLog; });
  const requests = mockRequests(t, (options, count) => count <= 2
    ? { error: Object.assign(new Error('secret-token-fixture'), { code: 'ECONNRESET' }) }
    : { status: 200, body: 'public profile' });
  const result = await probeWithDeadline(github, 'alice', 5000).promise;
  assert.equal(result.status, 'found');
  assert.deepEqual(requests.map(request => request.hostname), ['api.github.com', 'api.github.com', 'github.com']);
  assert.ok(requests[0].headers.authorization.endsWith(process.env.GITHUB_TOKEN));
  assert.equal(requests[2].headers.authorization, undefined);
  assert.equal(requests[2].path, '/alice');
  assert.ok(requests.every(request => request.lookup === publicLookup && request.agent === false));
  assert.ok(!JSON.stringify({ result, logs }).includes('secret-token-fixture'));
});

test('GitHub does not fall back on HTTP blocking, missing profiles or unsafe error codes', async t => {
  let action = { status: 429, headers: { 'retry-after': '0' } };
  const requests = mockRequests(t, () => action);
  assert.equal((await probeWithDeadline(github, 'blocked', 3000).promise).status, 'blocked');
  assert.equal(requests.length, 1);
  action = { status: 404 };
  assert.equal((await probeWithDeadline(github, 'missing', 3000).promise).status, 'not_found');
  assert.equal(requests.length, 2);
  action = { error: Object.assign(new Error('private address blocked'), { code: 'secret-code' }) };
  assert.equal((await probeWithDeadline(github, 'unsafe', 3000).promise).status, 'error');
  assert.equal(requests.length, 3);
  action = { status: 403 };
  assert.equal((await probeWithDeadline(github, 'forbidden', 3000).promise).status, 'blocked');
  assert.equal(requests.length, 4);
});

test('GitHub falls back on a complete non-blocking server error but not a WAF response', async t => {
  let blocked = false;
  const requests = mockRequests(t, options => options.hostname === 'api.github.com'
    ? { status: 503, body: 'Service unavailable', headers: blocked ? { 'x-amzn-waf-action': 'challenge' } : {} }
    : { status: 404 });
  assert.equal((await probeWithDeadline(github, 'outage', 3000).promise).status, 'not_found');
  assert.deepEqual(requests.map(request => request.hostname), ['api.github.com', 'api.github.com', 'github.com']);
  blocked = true;
  assert.equal((await probeWithDeadline(github, 'waf', 3000).promise).status, 'blocked');
  assert.equal(requests.length, 4);
});

test('GitHub keeps server-directed throttling and refuses fallback redirects', async t => {
  let throttled = true;
  const requests = mockRequests(t, options => options.hostname === 'api.github.com'
    ? { status: 503, body: 'temporarily unavailable', headers: throttled ? { 'retry-after': '60' } : {} }
    : { status: 302, headers: { location: 'https://other.example/alice' } });
  assert.equal((await probeWithDeadline(github, 'throttled', 3000).promise).status, 'unknown');
  assert.equal(requests.length, 1);
  throttled = false;
  assert.equal((await probeWithDeadline(github, 'redirect', 3000).promise).status, 'unknown');
  assert.deepEqual(requests.map(request => request.hostname), ['api.github.com', 'api.github.com', 'api.github.com', 'github.com']);
});

test('GitHub stops after a 5xx retry returns a block or missing profile', async t => {
  let count = 0;
  let finalStatus = 403;
  const requests = mockRequests(t, () => ({ status: ++count % 2 ? 503 : finalStatus }));
  assert.equal((await probeWithDeadline(github, 'blocked-retry', 3000).promise).status, 'blocked');
  assert.equal(requests.length, 2);
  count = 0;
  finalStatus = 404;
  assert.equal((await probeWithDeadline(github, 'missing-retry', 3000).promise).status, 'not_found');
  assert.ok(requests.every(request => request.hostname === 'api.github.com'));
});

test('GitHub fallback and retry each pass through the request guard', async t => {
  const requests = mockRequests(t, options => options.hostname === 'api.github.com'
    ? { error: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) } : { status: 200 });
  const guarded = [];
  const result = await probeWithDeadline(github, 'guarded', 4000, { requestGuard: async request => {
    guarded.push(new URL(request.url).hostname);
    return () => {};
  } }).promise;
  assert.equal(result.status, 'found');
  assert.equal(requests.length, 3);
  assert.deepEqual(guarded, ['api.github.com', 'api.github.com', 'github.com']);
});

test('GitHub deadline prevents a scheduled retry and fallback', async t => {
  const requests = mockRequests(t, () => ({ error: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }));
  const result = await probeWithDeadline(github, 'deadline', 30).promise;
  assert.equal(result.status, 'timeout');
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(requests.length <= 1);
});

test('Lichess serializes requests, respects Retry-After, cancels queued work and caches within a scan', async t => {
  let calls = 0;
  const requests = mockRequests(t, () => {
    calls++;
    return calls === 1
      ? { status: 429, headers: { 'retry-after': '1' } }
      : { status: 404 };
  });
  const cache = new Map();
  const first = await probeWithDeadline(lichess, 'limited', 4000, { scanCache: cache }).promise;
  assert.equal(first.status, 'blocked');
  assert.equal((await probeWithDeadline(lichess, 'limited', 4000, { scanCache: cache }).promise).status, 'blocked');
  const cancelled = probeWithDeadline(lichess, 'cancelled', 4000, { scanCache: cache });
  const later = probeWithDeadline(lichess, 'later', 4000, { scanCache: cache });
  cancelled.cancel();
  assert.equal((await cancelled.promise).status, 'timeout');
  assert.equal((await later.promise).status, 'not_found');
  assert.equal(requests.length, 2);
  assert.ok(requests[1].at - requests[0].at >= 1000);
  assert.equal((await probeWithDeadline(lichess, 'later', 4000, { scanCache: cache }).promise).status, 'not_found');
  assert.equal(requests.length, 2);
});

test('Lichess runs at most one request at a time and coalesces cached queued results', async t => {
  let active = 0;
  let maxActive = 0;
  const original = https.request;
  const requests = [];
  https.request = (options, callback) => {
    requests.push(options.path);
    const req = new EventEmitter();
    req.end = () => {
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        const res = Readable.from(['']);
        res.statusCode = 404;
        res.headers = {};
        res.complete = true;
        callback(res);
      }, 100);
    };
    return req;
  };
  t.after(() => { https.request = original; });
  const scanCache = new Map();
  const probes = ['duplicate', 'duplicate', 'other'].map(name =>
    probeWithDeadline(lichess, name, 4000, { scanCache }).promise);
  assert.deepEqual((await Promise.all(probes)).map(result => result.status), ['not_found', 'not_found', 'not_found']);
  assert.equal(maxActive, 1);
  assert.deepEqual(requests, ['/api/user/duplicate', '/api/user/other']);
});
