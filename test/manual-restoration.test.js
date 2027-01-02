'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const sites = require('../sites.json');
const { classify } = require('../lib/classifier');
const { probeWithDeadline } = require('../lib/probe-engine');
const { setTestHostAllowlist } = require('../lib/net-guard');

for (const name of ['Tellonym', 'HackerOne', '247CTF']) {
  const site = sites.find(item => item.name === name);
  const check = (status, body = '', headers = {}) => classify(site, 'alice',
    site.url.replace('{}', 'alice'), status, headers, body, 'http');
  test(`${name}: restored detection preserves positive, missing and challenge outcomes`, () => {
    assert.ok(!site.undetectable);
    assert.equal(check(200, `<html><head><title>alice</title></head><body>${site.positiveMsg}alice</body></html>`).status, 'found');
    assert.equal(check(404, 'Not found').status, 'not_found');
    assert.equal(check(403, 'Cloudflare challenge').status, 'blocked');
    assert.equal(check(200, '<title>Just a moment</title>window._cf_chl_opt').status, 'blocked');
    assert.notEqual(check(200, '<title>Generic page</title>alice').status, 'found');
  });
}

test('known unreliable sources stay manual rather than misclassify challenges or reflected names', () => {
  for (const name of ['Spotify', 'Anime-Planet', 'Playstation Network', 'TF2 Backpack Examiner', 'Wikimapia']) {
    assert.equal(sites.find(item => item.name === name).undetectable, true, name);
  }
});

test('Codecademy remains manual and never requests or classifies a shell', async t => {
  const site = sites.find(item => item.name === 'Codecademy');
  assert.equal(site.undetectable, true);
  assert.match(site.caveat, /shell.*positive identity evidence/);
  assert.equal(site.url, 'https://www.codecademy.com/profiles/{}');
  let requests = 0;
  const upstream = http.createServer((req, res) => {
    requests++;
    res.end('<html><body>Welcome</body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const fixture = { ...site, checkUrl: `http://127.0.0.1:${upstream.address().port}/{}` };
  for (const username of ['alice', 'madeup_handle_123']) {
    const result = await probeWithDeadline(fixture, username, 3000).promise;
    assert.equal(result.status, 'manual');
    assert.equal(result.statusCode, 0);
    assert.deepEqual(result.reasonCodes, ['manual_check_required']);
    assert.equal(result.url, `https://www.codecademy.com/profiles/${username}`);
  }
  assert.equal(requests, 0);
});

test('Threads detects the early profile marker but abstains on login redirects', async t => {
  const site = sites.find(item => item.name === 'Threads');
  assert.ok(!site.undetectable);
  setTestHostAllowlist(['127.0.0.1']);
  const upstream = http.createServer((req, res) => {
    if (req.url === '/known') return res.end('<meta property="og:type" content="profile" />');
    if (req.url === '/login-redirect') { res.writeHead(302, { Location: '/login?next=/login-redirect' }); return res.end(); }
    if (req.url === '/challenge') { res.writeHead(302, { Location: '/cdn-cgi/challenge/x' }); return res.end(); }
    if (req.url === '/missing') { res.writeHead(404); return res.end(); }
    res.end('<html><head><title>Generic page</title></head></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    setTestHostAllowlist([]);
    return new Promise(resolve => upstream.close(resolve));
  });
  const url = `http://127.0.0.1:${upstream.address().port}/{}`;
  const fixture = { ...site, url, checkUrl: url };
  const check = async username => (await probeWithDeadline(fixture, username, 15000).promise).status;
  assert.equal(await check('known'), 'found');
  assert.equal(await check('login-redirect'), 'unknown');
  assert.equal(await check('challenge'), 'blocked');
  assert.equal(await check('missing'), 'not_found');
  assert.equal(await check('generic'), 'unknown');
});

test('Wellfound requires a matching profile canonical URL and preserves negative and blocked results', async t => {
  const site = sites.find(item => item.name === 'Wellfound');
  assert.ok(!site.undetectable);
  setTestHostAllowlist(['127.0.0.1']);
  const upstream = http.createServer((req, res) => {
    if (req.url === '/u/redirected') { res.writeHead(301, { Location: '/p/redirected' }); return res.end(); }
    if (req.url === '/u/missing') { res.writeHead(404); return res.end(); }
    if (req.url === '/u/blocked') { res.writeHead(403); return res.end(); }
    if (req.url === '/u/other') return res.end('<link href="https://wellfound.com/u/different" rel="canonical"><p>other</p>');
    const name = req.url.split('/').pop();
    const type = req.url.startsWith('/p/') ? 'p' : 'u';
    res.end(`<link href="https://wellfound.com/${type}/${name}" rel="canonical">`);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    setTestHostAllowlist([]);
    return new Promise(resolve => upstream.close(resolve));
  });
  const url = `http://127.0.0.1:${upstream.address().port}/u/{}`;
  const fixture = { ...site, url, checkUrl: url };
  const check = async username => (await probeWithDeadline(fixture, username, 15000).promise).status;
  assert.equal(await check('alice'), 'found');
  assert.equal(await check('redirected'), 'found');
  assert.equal(await check('missing'), 'not_found');
  assert.equal(await check('blocked'), 'blocked');
  assert.equal(await check('other'), 'unknown');
});
