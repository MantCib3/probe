'use strict';

process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';
process.env.TURNSTILE_HOSTNAMES = 'localhost';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter, once } = require('node:events');
const { Readable } = require('node:stream');
const { handleTraceArchive } = require('../lib/routes/trace-archive');

async function request(body, ip) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { headers: {}, socket: { remoteAddress: ip } });
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = data => { res.body = JSON.parse(data); res.writableEnded = true; res.emit('finish'); };
  const done = once(res, 'finish');
  await handleTraceArchive(req, res);
  await done;
  return res;
}

test('archive route suppresses sensitive hosts and caps guarded upstream requests', async t => {
  const calls = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    calls.push(url.href);
    assert.equal(url.host, 'web.archive.org');
    assert.equal(typeof options.lookup, 'function');
    const req = new EventEmitter();
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = true;
      res.destroy = () => {};
      callback(res);
      const original = new URL(url.href).searchParams.get('url');
      res.emit('data', Buffer.from(JSON.stringify([
        ['timestamp', 'original', 'statuscode'],
        ['20200102030405', original, '200'],
      ])));
      res.emit('end');
    });

    return req;
  });
  const body = { profileUrl: 'https://forum.breastcancernow.org/u/alice', handle: 'alice', sourceId: 'site', cfToken: 'fixture' };
  assert.equal((await request(body, 'fixture-1')).statusCode, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request({ ...body, overrideHost: 'evil.example' }, 'fixture-3')).statusCode, 400);
  const result = await request({ ...body, overrideHost: 'forum.breastcancernow.org' }, 'fixture-2');
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(result.body.requestCount, 1);
  assert.equal(result.body.requestCap, 1);
  assert.equal(result.body.clues[0].verdictContribution, 'none');
  assert.match(result.body.clues[0].payload.label, /session-only sensitive-host override: forum\.breastcancernow\.org/);
  assert.equal((await request({ ...body, overrideHost: 'forum.breastcancernow.org' }, 'fixture-4')).statusCode, 429);
  assert.equal(calls.length, 1);
});

test('archive route distinguishes empty and respects upstream Retry-After cooldown', async t => {
  let clock = Date.now() + 2000;
  t.mock.method(Date, 'now', () => clock);
  let calls = 0;
  let mode = 'empty';
  t.mock.method(https, 'get', (url, options, callback) => {
    calls++;
    const req = new EventEmitter();
    req.destroy = () => {};
    queueMicrotask(() => {
      const res = new EventEmitter();
      Object.assign(res, { statusCode: mode === 'empty' ? 200 : 429, headers: { 'retry-after': '5' },
        complete: true, destroy() {} });
      callback(res);
      if (mode === 'empty') res.emit('end');
    });
    return req;
  });
  const body = { profileUrl: 'https://example.com/alice', handle: 'alice', sourceId: 'site', cfToken: 'fixture' };
  const empty = await request(body, 'empty-fixture');
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.reason, 'checked_empty');
  assert.deepEqual(empty.body.clues, []);
  clock += 1000;
  mode = 'limited';
  const limited = await request(body, 'limited-fixture');
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.body.reason, 'rate_limited');
  clock += 1000;
  const cooling = await request(body, 'cooldown-fixture');
  assert.equal(cooling.body.reason, 'rate_limited');
  assert.equal(calls, 2);
  clock += 4000;
  mode = 'empty';
  assert.equal((await request(body, 'after-cooldown-fixture')).body.reason, 'checked_empty');
  assert.equal(calls, 3);
});
