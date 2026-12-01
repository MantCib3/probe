'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { probeWithDeadline } = require('../server');
const catalog = require('../sites.json');
const { setTestHostAllowlist } = require('../lib/net-guard');
// Fixtures serve on 127.0.0.1; the engine's SSRF guard refuses private
// hosts unless a test allowlists them (see lib/net-guard.js).
setTestHostAllowlist(['127.0.0.1']);

test('HN query selects bounded profile keys and preserves three positive decisions; missing users abstain', async t => {
  const site = catalog.find(candidate => candidate.name === 'Hacker News');
  const endpoint = new URL(site.apiUrl.replace('{}', 'pg'));
  assert.equal(endpoint.origin, 'https://hacker-news.firebaseio.com');
  assert.equal(endpoint.pathname, '/v0/user/pg.json');
  assert.equal(endpoint.searchParams.get('orderBy'), '"$key"');
  assert.equal(endpoint.searchParams.get('startAt'), '"about"');
  assert.equal(endpoint.searchParams.get('endAt'), '"id"');
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    assert.equal(url.search, endpoint.search);
    const username = url.pathname.split('/').pop().replace(/\.json$/, '');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');
    if (username.startsWith('absent')) return res.end('{}');
    res.end(JSON.stringify({ about: 'Account bio', created: 1609459200, id: username }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const fixture = { ...site, url: `${base}/user?id={}`, apiUrl: `${base}/v0/user/{}.json${endpoint.search}` };
  for (const username of ['account1', 'account2', 'account3', 'absent1', 'absent2', 'absent3']) {
    const result = await probeWithDeadline(fixture, username, 15000).promise;
    // Task 1 (P0-3): Hacker News has positiveMsg '"id":' and expectedStatus
    // 200, so an absent user (the Firebase API returns '{}') now reaches the
    // expected-status branch, where a missing marker abstains instead of
    // confidently reporting not_found. That is the intended flip — a missing
    // marker is evidence of nothing — but for HN the '{}' response IS a
    // genuine absence signal, so this is a known degradation to restore in
    // the per-source programme (P0-1): give HN an explicit
    // positiveMissingStatus of 'not_found', or a JSON absence rule, as a
    // deliberate reviewed catalog decision. Do not silently re-add it here;
    // Task 1 changes no catalog entries.
    assert.equal(result.status, username.startsWith('absent') ? 'unknown' : 'found', JSON.stringify(result));
    if (username.startsWith('absent')) {
      assert.deepEqual(result.reasonCodes, ['site_positive_message_missing']);
      assert.equal(result.confidence, 0.3);
    }
    assert.deepEqual(result.profile, username.startsWith('absent') ? undefined : { bio: 'Account bio', joined: '2021-01-01' });
  }
});
