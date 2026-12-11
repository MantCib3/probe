'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { createGuard, MAX_REQUESTS } = require('./helpers/core-live-guard');
const { probeGuardedLive } = require('../lib/probe-engine');
const { setTestHostAllowlist } = require('../lib/net-guard');

const options = { method: 'GET', headers: { 'User-Agent': 'PROBE' } };

test('robots are fetched first and a disallowed path is held', async () => {
  const calls = [];
  const { guard, requestCount } = createGuard({
    request: async url => {
      calls.push(url);
      return { statusCode: 200, headers: {}, body: 'User-agent: *\nDisallow: /private\n' };
    },
    wait: async () => {},
  });
  await assert.rejects(guard('https://example.com/private/user', options), /disallows/);
  assert.deepEqual(calls, ['https://example.com/robots.txt']);
  assert.equal(requestCount(), 1);
});

test('unavailable robots, login paths and credentialed requests are held', async () => {
  let requests = 0;
  const { guard } = createGuard({
    request: async () => { requests++; return { statusCode: 403, headers: {}, body: '' }; },
    wait: async () => {},
  });
  await assert.rejects(guard('https://example.com/user', options), /unavailable/);
  await assert.rejects(guard('https://example.com/login', options), /login/);
  await assert.rejects(guard('https://example.com/user', { method: 'GET', headers: { Cookie: 'x=y' } }), /credentialed/);
  assert.equal(requests, 1);
});

test('guard charges every profile request and enforces the hard cap', async () => {
  let clock = 0;
  const { guard, requestCount } = createGuard({
    request: async () => ({ statusCode: 404, headers: {}, body: '' }),
    now: () => clock,
    wait: async ms => { clock += ms; },
  });
  for (let i = 0; i < MAX_REQUESTS - 1; i++) await guard('https://example.com/user', options);
  await assert.rejects(guard('https://example.com/user', options), /cap reached/);
  assert.equal(requestCount(), MAX_REQUESTS);
});

test('core probe does not open a connection when the test guard refuses it', async () => {
  const result = await probeGuardedLive(
    { name: 'Example', category: 'social', url: 'https://example.com/{}', checkMethod: 'status_code' },
    'alice',
    async () => { throw new Error('test refusal'); },
  );
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['live_test_request_held']);
});

test('redirects and retries are guarded before another connection', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(302, { Location: '/next/alice', 'Set-Cookie': 'sid=fixture' });
    } else {
      res.writeHead(503);
    }
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(async () => {
    setTestHostAllowlist([]);
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const route of ['redirect', 'retry']) {
    let guarded = 0;
    const result = await probeGuardedLive(
      { name: route, category: 'social', url: `${base}/${route}/{}`, checkMethod: 'status_code' },
      'alice',
      async (_url, options) => {
        assert.equal(options.headers.Cookie, undefined);
        if (++guarded === 2) throw new Error('second request held');
      },
    );
    assert.equal(result.status, 'unknown');
    assert.equal(guarded, 2);
  }
  assert.deepEqual(requests, ['/redirect/alice', '/retry/alice']);
});
