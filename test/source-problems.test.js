'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const sites = require('../sites.json');
const { probeWithDeadline } = require('../lib/probe-engine');
const { setTestHostAllowlist } = require('../lib/net-guard');

test('manual-only sources never request their configured endpoints', async t => {
  let requests = 0;
  const server = http.createServer((req, res) => { requests++; res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const name of ['Cameo', 'Kongregate', 'MyFitnessPal Community', 'Suzuri']) {
    const site = sites.find(item => item.name === name);
    assert.equal(site.undetectable, true, name);
    for (const username of ['alice', 'missing']) {
      const fixture = { ...site, apiUrl: `http://127.0.0.1:${server.address().port}/{}` };
      const result = await probeWithDeadline(fixture, username, 3000).promise;
      assert.equal(result.status, 'manual', name);
      assert.equal(result.statusCode, 0, name);
      assert.deepEqual(result.reasonCodes, ['manual_check_required'], name);
    }
  }
  assert.equal(requests, 0);
});

test('Norton retries a 503 once and reports a persistent outage as blocked', async t => {
  const counts = {};
  setTestHostAllowlist(['127.0.0.1']);
  const server = http.createServer((req, res) => {
    counts[req.url] = (counts[req.url] || 0) + 1;
    if (req.url === '/missing.json') { res.writeHead(404); return res.end(); }
    if (req.url === '/outage.json') { res.writeHead(503, { 'Retry-After': '0' }); return res.end(); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ user: { username: 'alice' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    setTestHostAllowlist([]);
    return new Promise(resolve => server.close(resolve));
  });
  const site = sites.find(item => item.name === 'community.norton.com forum');
  const fixture = { ...site, apiUrl: `http://127.0.0.1:${server.address().port}/{}.json` };
  for (const [username, expected] of [['alice', 'found'], ['missing', 'not_found'], ['outage', 'blocked']]) {
    const result = await probeWithDeadline(fixture, username, 5000).promise;
    assert.equal(result.status, expected);
  }
  assert.equal(counts['/outage.json'], 2);
});
