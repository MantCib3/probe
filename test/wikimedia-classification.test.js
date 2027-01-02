'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const sites = require('../sites.json');
const hints = require('../metadata-hints.json');
const { classify, hasIntegrityAbstention } = require('../lib/classifier');
const { buildRequest } = require('../source-request-adapter');
const { probeWithDeadline, fetchFollowUpPage } = require('../lib/probe-engine');
const { followUpPlan } = require('../profile-metadata');
const { setTestHostAllowlist } = require('../lib/net-guard');

const local = sites.find(site => site.name === 'Wikipedia');
const global = sites.find(site => site.name === 'Meta-Wiki (Wikimedia)');
const localRow = row => JSON.stringify({ query: { users: [row] } });
const globalRow = row => JSON.stringify({ query: { globaluserinfo: row } });
const check = (site, body, name = 'alice_smith', incomplete = false, status = 200) =>
  classify(site, name, site.url, status, {}, body, 'http', incomplete);

// Synthetic fixtures follow MediaWiki's ApiQueryUsers and CentralAuth
// ApiQueryGlobalUserInfo source, not live captures.
test('Wikipedia classifies only the exact English Wikipedia local account', () => {
  const found = check(local, localRow({ name: 'Alice smith', userid: 42 }));
  assert.equal(found.status, 'found');
  assert.deepEqual(found.reasonCodes, ['wikipedia_local_account_match']);
  const missing = check(local, localRow({ name: 'Alice smith', missing: true }));
  assert.equal(missing.status, 'not_found');
  assert.deepEqual(missing.reasonCodes, ['wikipedia_local_account_missing']);
  assert.equal(check(local, localRow({ name: 'Alice smith', missing: true, centralids: { CentralAuth: 12 } })).status, 'not_found');
  assert.equal(check(local, localRow({ name: 'Alice Smith', userid: 42 })).status, 'unknown');
  assert.equal(check(local, localRow({ name: 'Alice smith', userid: 42 }), 'Alice smith').status, 'found');
});

test('Meta classifies the global account without claiming a user page', () => {
  for (const extra of [{}, { locked: true }, { hidden: true }]) {
    const result = check(global, globalRow({ name: 'Alice smith', id: 7, ...extra }));
    assert.equal(result.status, 'found');
    assert.deepEqual(result.reasonCodes, ['wikimedia_global_account_match']);
  }
  const missing = check(global, globalRow({ missing: true }));
  assert.equal(missing.status, 'not_found');
  assert.deepEqual(missing.reasonCodes, ['wikimedia_global_account_missing']);
  assert.equal(check(global, globalRow({ name: 'Other', id: 7 })).status, 'unknown');
});

test('both Wikimedia APIs abstain on errors, ambiguity and incomplete responses', () => {
  for (const [site, wrap, idKey, reason] of [
    [local, localRow, 'userid', 'wikipedia_local_account_inconclusive'],
    [global, globalRow, 'id', 'wikimedia_global_account_inconclusive'],
  ]) {
    const row = { name: 'Alice smith', [idKey]: 7 };
    const bodies = [
      '{', JSON.stringify({ error: { code: 'invaliduser' } }),
      JSON.stringify({ errors: [{ code: 'invaliduser' }] }),
      JSON.stringify({ warnings: {}, query: site === local ? { users: [row] } : { globaluserinfo: row } }),
      wrap({ name: 'Alice smith', invalid: true }),
      wrap({ name: 'Alice smith', [idKey]: 0 }),
      wrap({ name: 'Alice smith', [idKey]: '7' }),
      wrap({ name: 'Alice smith', missing: '' }),
      wrap({ name: 'Alice smith' }),
      wrap({ ...row, missing: true }),
      wrap({ ...row, invalid: true }),
      wrap({ name: 'Someone else', missing: true }),
      wrap({ name: 7, missing: true }),
      JSON.stringify({ query: { users: [row, row], globaluserinfo: [row, row] } }),
      JSON.stringify({ continue: {}, query: site === local ? { users: [row] } : { globaluserinfo: row } }),
    ];
    for (const body of bodies) {
      const result = check(site, body);
      assert.equal(result.status, 'unknown', body);
      assert.deepEqual(result.reasonCodes, [reason]);
      assert.equal(hasIntegrityAbstention(result), true);
    }
    assert.equal(check(site, wrap(row), 'alice_smith', true).status, 'unknown');
    assert.equal(check(site, wrap(row), 'alice_smith', false, 500).status, 'unknown');
    assert.equal(check(site, wrap(row), 'alice_smith', false, 429).status, 'blocked');
  }
});

test('Wikimedia request and metadata plans use public read-only API endpoints', () => {
  for (const site of [local, global]) {
    assert.equal(site.credential, undefined);
    assert.deepEqual(buildRequest(site, 'alice'), { method: 'GET', headers: {}, body: null });
    for (const url of [site.apiUrl, hints.sites[site.name].followUp.url]) {
      const parsed = new URL(url.replace(/\{\}/g, 'alice'));
      assert.equal(parsed.protocol, 'https:');
      assert.equal(parsed.pathname, '/w/api.php');
      assert.equal(parsed.searchParams.get('action'), 'query');
      assert.equal(parsed.searchParams.get('formatversion'), '2');
      assert.equal(parsed.username, '');
      assert.equal(parsed.password, '');
      assert.ok(![...parsed.searchParams.keys()].some(key => /token|password|create|edit/i.test(key)));
    }
  }
  assert.equal(new URL(local.apiUrl).searchParams.get('list'), 'users');
  assert.equal(new URL(global.apiUrl).searchParams.get('meta'), 'globaluserinfo');
});

test('Wikimedia primary probes actually send GET without authentication', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.includes('list=users')
      ? localRow({ name: 'Alice', missing: true }) : globalRow({ missing: true }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const site of [local, global]) {
    const fixture = { ...site, apiUrl: site.apiUrl.replace(/^https:\/\/[^/]+/, origin) };
    const result = await probeWithDeadline(fixture, 'alice', 3000).promise;
    assert.equal(result.status, 'not_found');
  }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(new URL(request.url, origin).searchParams.get('action'), 'query');
  }
});

test('Wikimedia metadata follow-ups actually send GET without authentication', async t => {
  const originalRequest = https.request;
  t.after(() => { https.request = originalRequest; });
  const requests = [];
  https.request = (options, onResponse) => {
    requests.push(options);
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-type': 'application/json' };
      response.destroy = () => response.emit('close');
      onResponse(response);
      response.emit('data', Buffer.from('{}'));
      response.emit('close');
    };
    return request;
  };
  for (const site of [local, global]) {
    const plan = followUpPlan(site, 'alice', null);
    assert.ok(plan);
    assert.ok(await fetchFollowUpPage(site, plan, null));
  }
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(new URL(request.path, 'https://example.org').searchParams.get('action'), 'query');
    assert.equal(new URL(request.path, 'https://example.org').pathname, '/w/api.php');
    assert.ok(!Object.keys(request.headers).some(name => /authorization|cookie|token|api[-_]?key/i.test(name)));
  }
});
