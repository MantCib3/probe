'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

process.env.NODE_ENV = 'test';
process.env.TURNSTILE_SECRET = 'fixture-secret';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';
process.env.PROBE_STAGING = '1';
process.env.STAGING_PROBE_KEY = 'a'.repeat(64);

let hashImpl = async items => items.map(() => ({ status: 'ok', hash: '0123456789abcdef', observedAt: '2026-01-01T00:00:00.000Z' }));
const backendPath = require.resolve('../lib/avatar-hash');
require.cache[backendPath] = {
  id: backendPath, filename: backendPath, loaded: true,
  exports: { MAX_AVATARS: 12, hashAvatars: (...args) => hashImpl(...args) },
};
const { PUBLIC_AUX_POLICIES } = require('../lib/scan-scheduler');
let dispatch;
const originalCreateServer = http.createServer;
http.createServer = callback => {
  dispatch = callback;
  return new EventEmitter();
};
try { require('../server'); } finally { http.createServer = originalCreateServer; }

function request(method, body, ip = 'avatar-route-fixture') {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.method = method;
  req.url = '/api/avatar-hash';
  req.headers = {};
  req.socket = { remoteAddress: ip };
  const res = new EventEmitter();
  res.headers = {};
  res.setHeader = (key, value) => { res.headers[key.toLowerCase()] = value; };
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  };
  res.end = data => {
    res.body = data;
    res.writableEnded = true;
    res.emit('finish');
  };
  const finished = once(res, 'finish');
  dispatch(req, res);
  return { res, finished };
}

function turnstile(t, action = 'aux') {
  t.mock.method(https, 'request', (_options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => process.nextTick(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      res.emit('data', JSON.stringify({ success: true, action, hostname: 'fixture.example' }));
      res.emit('end');
    });
    return req;
  });
}

const good = { pictureUrl: 'https://cdn.example/avatar.png', sourceUrl: 'https://codepen.io/Alice', handle: 'alice', sourceId: 'codepen' };

test('aux policy and method routing protect the endpoint', async () => {
  assert.deepEqual(PUBLIC_AUX_POLICIES['/api/avatar-hash'], { weight: 8, limit: 10, turnstile: true });
  for (const method of ['GET', 'HEAD', 'PUT']) {
    const { res, finished } = request(method);
    await finished;
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

test('missing or wrong-action Turnstile tokens are rejected and refunded', async t => {
  turnstile(t, 'scan');
  for (let i = 0; i < 12; i++) {
    const { res, finished } = request('POST', JSON.stringify({ items: [good] }), 'refund-avatar');
    await finished;
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  const { res, finished } = request('POST', JSON.stringify({ items: [good], cfToken: 'wrong-action' }), 'refund-avatar');
  await finished;
  assert.equal(res.statusCode, 403);
});

test('only catalogue-verified identities are hashed and results preserve positions', async t => {
  turnstile(t);
  let received;
  hashImpl = async (items, signal) => {
    received = items;
    assert.equal(signal.aborted, false);
    return items.map(() => ({ status: 'ok', hash: '0123456789abcdef', observedAt: '2026-01-01T00:00:00.000Z' }));
  };
  const items = [
    { ...good, handle: 'bob' },
    good,
    { ...good, sourceId: 'missing' },
    { ...good, sourceUrl: 'https://evil.example/Alice' },
    { ...good, sourceUrl: null },
  ];
  const { res, finished } = request('POST', JSON.stringify({ items, cfToken: 'token' }), 'verified-avatar');
  await finished;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(received, [good]);
  const { results } = JSON.parse(res.body);
  assert.deepEqual(results.map(result => result.status), ['unavailable', 'ok', 'unavailable', 'unavailable', 'unavailable']);
  assert.deepEqual(results.filter(result => result.status === 'unavailable').map(result => result.reason),
    ['ineligible', 'ineligible', 'ineligible', 'ineligible']);
  assert.ok(results.every(result => !Object.hasOwn(result, 'clue')));
});

test('all-invalid identities skip the backend, and endpoint limits are enforced', async t => {
  turnstile(t);
  hashImpl = async () => { throw new Error('unexpected backend call'); };
  for (let i = 0; i < 10; i++) {
    const body = JSON.stringify({ items: [{ ...good, handle: 'other' }], cfToken: 'token' });
    const { res, finished } = request('POST', body, 'limit-avatar');
    await finished;
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).results[0].status, 'unavailable');
  }
  const { res, finished } = request('POST', JSON.stringify({ items: [], cfToken: 'token' }), 'limit-avatar');
  await finished;
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('body cap, batch validation and backend errors are generic', async t => {
  turnstile(t);
  for (const body of [
    'x'.repeat(32769),
    JSON.stringify({ items: Array(13).fill(good), cfToken: 'token' }),
    JSON.stringify({ items: {}, cfToken: 'token' }),
  ]) {
    const { res, finished } = request('POST', body, 'invalid-avatar');
    await finished;
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { error: 'Invalid request.' });
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  hashImpl = async () => { throw new Error('sensitive upstream detail'); };
  const { res, finished } = request('POST', JSON.stringify({ items: [good], cfToken: 'token' }), 'error-avatar');
  await finished;
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(res.body, /sensitive/);
});

test('client disconnect aborts backend work', async t => {
  turnstile(t);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let signal;
  let finishHash;
  hashImpl = (_items, inputSignal) => {
    signal = inputSignal;
    started();
    return new Promise(resolve => { finishHash = resolve; });
  };
  const { res } = request('POST', JSON.stringify({ items: [good], cfToken: 'token' }), 'abort-avatar');
  await ready;
  res.destroyed = true;
  res.emit('close');
  assert.equal(signal.aborted, true);
  finishHash([{ status: 'unavailable' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.writableEnded, undefined);
});

test('scan, classifier and enrichment dependency trees do not import avatar code', () => {
  const forbidden = new Set([backendPath, require.resolve('../lib/routes/intel')]);
  for (const name of ['../lib/routes/scan', '../lib/classifier', '../lib/enrichment']) {
    require(name);
    const visited = new Set();
    const pending = [require.cache[require.resolve(name)]];
    while (pending.length) {
      const module = pending.pop();
      if (!module || visited.has(module.filename)) continue;
      visited.add(module.filename);
      assert.equal(forbidden.has(module.filename), false, `${name} imports ${path.relative(process.cwd(), module.filename)}`);
      pending.push(...module.children);
    }
  }
});
