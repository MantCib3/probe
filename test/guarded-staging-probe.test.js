'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createGuardedStagingProbe } = require('../tools/guarded-staging-probe');
const { initializeBudget, openBudget } = require('../tools/guarded-census-budget');
const { probeWithDeadline } = require('../lib/probe-engine');
const { setTestHostAllowlist } = require('../lib/net-guard');

const headers = { 'User-Agent': 'PROBE/1.0' };
const request = (url, method = 'GET') => ({ url, method, headers });
const robots = body => ({ statusCode: 200, headers: { 'content-type': 'text/plain' }, body });
const site = { url: 'https://example.com/public/{}' };

function budgetFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-census-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'budget.sqlite');
  initializeBudget(file, 1000);
  return openBudget(file);
}

test('guard checks robots before requests and holds disallowed paths and cross-origin redirects', async t => {
  const seen = [];
  const guard = createGuardedStagingProbe({ budget: budgetFor(t), requestRobots: async url => {
    seen.push(url);
    return robots('User-agent: *\nDisallow: /private\n');
  } })(site, 'alice');
  (await guard(request('https://example.com/public/alice')))();
  await assert.rejects(guard(request('https://example.com/private/alice')), { code: 'staging_guard_robots_disallowed' });
  await assert.rejects(guard(request('https://elsewhere.com/alice')), { code: 'staging_guard_cross_origin_redirect' });
  assert.deepEqual(seen, ['https://example.com/robots.txt']);
});

test('guard holds non-GET and unavailable robots without requesting a profile', async t => {
  let calls = 0;
  const create = createGuardedStagingProbe({ budget: budgetFor(t), requestRobots: async () => {
    calls++;
    throw new Error('network failure');
  } });
  await assert.rejects(create(site, 'alice')(request('https://example.com/user', 'POST')), { code: 'staging_guard_non_get' });
  assert.equal(calls, 0);
  await assert.rejects(create(site, 'alice')(request('https://example.com/user')), { code: 'staging_guard_robots_unavailable' });
  assert.equal(calls, 1);
});

test('guard applies the request user agent and enforces the host request cap', async t => {
  const create = createGuardedStagingProbe({ budget: budgetFor(t), requestRobots: async () =>
    robots('User-agent: PROBE\nDisallow: /private\nUser-agent: *\nDisallow: /\n') });
  const guard = create(site, 'alice');
  for (let i = 0; i < 5; i++) (await guard(request(`https://example.com/public/${i}`)))();
  assert.throws(await guard(request('https://example.com/public/6')), { code: 'staging_guard_request_cap' });
  await assert.rejects(create({ url: 'https://other.example/{}' }, 'alice')({ url: 'https://other.example/public', method: 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0' } }), { code: 'staging_guard_robots_disallowed' });
});

test('guard holds an API request when the public profile path is disallowed', async t => {
  const seen = [];
  const guard = createGuardedStagingProbe({ budget: budgetFor(t), requestRobots: async url => {
    seen.push(url);
    return robots('User-agent: *\nDisallow: /public\n');
  } })(site, 'alice');
  await assert.rejects(guard(request('https://api.example.net/users/alice')), { code: 'staging_guard_robots_disallowed' });
  assert.deepEqual(seen, ['https://example.com/robots.txt']);
});

test('guard requires budget capacity before fetching robots', async t => {
  const budget = budgetFor(t);
  for (let i = 0; i < 6; i++) budget.reserve('example.com');
  let requests = 0;
  const guard = createGuardedStagingProbe({ budget, requestRobots: async () => {
    requests++;
    return robots('');
  } })(site, 'alice');
  await assert.rejects(guard(request('https://example.com/public/alice')), { code: 'staging_guard_request_cap' });
  assert.equal(requests, 0);
});

test('guard holds an expired reservation before fetching robots', async () => {
  let requests = 0;
  const guard = createGuardedStagingProbe({
    budget: { reserve: () => ({ reservedAt: 1, sendBy: 2 }) },
    now: () => 3,
    requestRobots: async () => { requests++; return robots(''); },
  })(site, 'alice');
  await assert.rejects(guard(request('https://example.com/public/alice')), { code: 'staging_guard_reservation_expired' });
  assert.equal(requests, 0);
});

test('production probe holds a request when its final reservation fails', async t => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
  const target = `http://127.0.0.1:${server.address().port}/users/{}`;
  const probe = probeWithDeadline({ name: 'fixture', url: target, checkMethod: 'status_code' }, 'alice', 5000, {
    requestGuard: async () => () => { throw Object.assign(new Error('held'), { code: 'fixture_held' }); },
  });
  assert.deepEqual((await probe.promise).reasonCodes, ['fixture_held']);
  assert.equal(requests, 0);
});

test('production probe invokes the opt-in guard again before following a redirect', async t => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(302, { location: '/second/alice' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
  const target = `http://127.0.0.1:${server.address().port}/first/{}`;
  const checked = [];
  const probe = probeWithDeadline({ name: 'fixture', url: target, checkMethod: 'status_code' }, 'alice', 5000, {
    requestGuard: async ({ url }) => {
      checked.push(new URL(url).pathname);
      if (checked.length === 2) throw Object.assign(new Error('held'), { code: 'fixture_held' });
    },
  });
  const result = await probe.promise;
  assert.deepEqual(paths, ['/first/alice']);
  assert.deepEqual(checked, ['/first/alice', '/second/alice']);
  assert.deepEqual(result.reasonCodes, ['fixture_held']);
});

test('production probe invokes the opt-in guard before a transient retry', async t => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(503);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
  const target = `http://127.0.0.1:${server.address().port}/users/{}`;
  let checks = 0;
  const probe = probeWithDeadline({ name: 'fixture', url: target, checkMethod: 'status_code' }, 'alice', 5000, {
    requestGuard: async () => {
      checks++;
      if (checks === 2) throw Object.assign(new Error('held'), { code: 'fixture_held' });
    },
  });
  const result = await probe.promise;
  assert.equal(requests, 1);
  assert.equal(checks, 2);
  assert.deepEqual(result.reasonCodes, ['fixture_held']);
});
