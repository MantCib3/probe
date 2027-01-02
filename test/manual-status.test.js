'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const sites = require('../sites.json');
const { normalizeResult } = require('../lib/classifier');
const { presentResult } = require('../lib/evidence-grade');
const { planUsernameScan, probeWithDeadline } = require('../lib/probe-engine');
const { buildPartnerEnvelope } = require('../lib/partner-verdict');
const { probeFailureResult } = require('../lib/routes/scan');
const netGuard = require('../lib/net-guard');
const { manualResult } = require('../lib/manual-attempt');

test('manual-only source stays distinct while automatic fixture verdicts are preserved', async t => {
  let requests = 0;
  const upstream = http.createServer((req, res) => {
    requests++;
    if (req.url === '/missing/alice') {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Profile for alice</body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  netGuard.setTestHostAllowlist(['127.0.0.1']);
  t.after(() => netGuard.setTestHostAllowlist([]));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const manual = await probeWithDeadline({
    name: 'Manual fixture', category: 'test', undetectable: true, requiresAuth: true,
    url: `${baseUrl}/profile/{}`, checkUrl: `${baseUrl}/profile/{}`,
  }, 'not a valid handle').promise;
  assert.equal(manual.status, 'manual');
  assert.equal(manual.statusCode, 0);
  assert.deepEqual(manual.reasonCodes, ['manual_check_required']);
  assert.equal(manual.url, `${baseUrl}/profile/not%20a%20valid%20handle`);
  assert.equal(manual.detectionMethod, null);
  assert.equal(requests, 0, 'manual-only sources must not be probed');
  const manualPlan = planUsernameScan([{
    name: 'Manual fixture', category: 'test', undetectable: true, url: `${baseUrl}/profile/{}`,
  }], 'not a valid handle');
  assert.equal(manualPlan.queue.length, 1, 'manual-only sources bypass username preflight');
  assert.equal(manualPlan.skipped.length, 0);

  const normalizedManual = normalizeResult(manual, { observedAt: '2026-01-01T00:00:00Z' });
  assert.equal(normalizedManual.evidence.method, null);
  assert.equal(normalizedManual.evidence.checkedAt, undefined);
  assert.equal(normalizedManual.provenance.observedAt, null);
  const projected = presentResult(normalizedManual);
  assert.equal(projected.status, 'manual');
  assert.equal(projected.evidenceStrengthBucket, 'none');
  assert.match(projected.evidenceStrengthReason, /check it manually/);
  const partner = buildPartnerEnvelope({ checkedAt: '2026-01-01T00:00:00Z', results: [projected] });
  assert.equal(partner.results[0].verdict, 'manual');
  assert.equal(partner.results[0].state, 'manual');
  assert.equal(partner.results[0].checkedAt, null);
  assert.equal(partner.counts.manual, 1);
  assert.equal(partner.counts.unknown, 0);

  const manualLichess = await probeWithDeadline({
    name: 'Lichess', category: 'test', undetectable: true,
    url: 'https://lichess.org/@/{}', checkUrl: 'https://lichess.org/api/user/{}',
  }, 'alice').promise;
  assert.equal(manualLichess.status, 'manual', 'manual-only sources bypass limiter fallback statuses');

  assert.equal(probeFailureResult({
    name: 'Manual fixture', category: 'test', undetectable: true, url: `${baseUrl}/profile/{}`,
  }, 'alice').status, 'manual');
  const automaticFailure = probeFailureResult({
    name: 'Automatic fixture', category: 'test', url: `${baseUrl}/profile/{}`,
  }, 'alice');
  assert.equal(automaticFailure.status, 'unknown');
  assert.deepEqual(automaticFailure.reasonCodes, ['probe_rejected']);

  const automatic = { name: 'Automatic fixture', category: 'test', url: `${baseUrl}/profile/{}` };
  const found = await probeWithDeadline(automatic, 'alice').promise;
  const missing = await probeWithDeadline({ ...automatic, url: `${baseUrl}/missing/{}` }, 'alice').promise;
  assert.equal(found.status, 'found');
  assert.equal(missing.status, 'not_found');
  assert.equal(found.detectionMethod, 'http');
  assert.equal(found.evidence.method, 'http');
  assert.ok(found.evidence.checkedAt);
  assert.equal(requests, 2, 'automatic sources still use their normal probe path');
});

test('Instagram status-only automatic Found now needs exact profile identity metadata', async t => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/redirectlogin' || req.url === '/redirectchallenge') {
      res.writeHead(302, { Location: req.url === '/redirectlogin' ? '/accounts/login/' : '/challenge/' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (req.url === '/alice') {
      return res.end('<meta name="profile:username" content="alice"><title>Alice</title>');
    }
    if (req.url === '/fake') {
      return res.end('<meta name="profile:username" content="alice"><title>Alice</title>');
    }
    if (req.url === '/loginwall') {
      return res.end('<meta name="profile:username" content="loginwall"><title>Log in • Instagram</title>');
    }
    if (req.url === '/challengewall') {
      return res.end('<title>Challenge required</title>');
    }
    res.end('<title>alice</title><p>Welcome alice</p>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  netGuard.setTestHostAllowlist(['127.0.0.1']);
  t.after(() => netGuard.setTestHostAllowlist([]));
  const url = `http://127.0.0.1:${upstream.address().port}/{}`;
  const site = { name: 'Instagram', category: 'test', url, checkUrl: url, expectedStatus: 200 };
  const probe = async username => probeWithDeadline(site, username, 3000).promise;

  const found = await probe('alice');
  assert.equal(found.status, 'found');
  assert.deepEqual(found.reasonCodes, ['instagram_profile_identity_match']);
  const echoed = await probe('echoed');
  assert.equal(echoed.status, 'unknown');
  assert.deepEqual(echoed.reasonCodes, ['instagram_profile_identity_unconfirmed']);
  const mismatched = await probe('fake');
  assert.equal(mismatched.status, 'unknown');
  assert.deepEqual(mismatched.reasonCodes, ['instagram_profile_identity_unconfirmed']);
  for (const username of ['loginwall', 'challengewall', 'redirectlogin', 'redirectchallenge']) {
    const result = await probe(username);
    assert.equal(result.status, 'blocked', username);
    assert.ok(['instagram_login_or_challenge', 'redirect_bot_challenge'].includes(result.reasonCodes[0]));
  }
});

test('Instagram structured identity requires a profile marker bound to the exact handle and URL', async t => {
  let body = '';
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(body);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  netGuard.setTestHostAllowlist(['127.0.0.1']);
  t.after(() => netGuard.setTestHostAllowlist([]));
  const url = `http://127.0.0.1:${upstream.address().port}/{}/`;
  const profile = url.replace('{}', 'imalysn');
  const site = { name: 'Instagram', category: 'test', url, checkUrl: url, expectedStatus: 200 };
  const probe = async fixture => {
    body = fixture;
    return probeWithDeadline(site, 'imalysn', 3000).promise;
  };
  const og = (type, target = profile, title = 'Example (@imalysn)') =>
    `${type === null ? '' : `<meta property="og:type" content="${type}">`}` +
    `<meta property="og:url" content="${target}"><meta property="og:title" content="${title}">`;
  const ld = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

  assert.equal((await probe(og('profile'))).status, 'found');
  assert.equal((await probe(ld({ '@type': 'Person', alternateName: '@imalysn', url: profile }))).status, 'found');
  for (const fixture of [
    og('website'), og(null), og('profile', profile.replace('imalysn', 'other')),
    og('profile', profile, 'Example (@imalysn2)'),
    ld({ '@type': 'Person', alternateName: '@imalysn', url: profile.replace('imalysn', 'other') }),
    ld({ suggested: { '@type': 'Person', alternateName: '@imalysn', url: profile } }),
    `<script type="application/json">${JSON.stringify({ suggested: { username: 'imalysn', url: profile } })}</script>`,
  ]) {
    const result = await probe(fixture);
    assert.equal(result.status, 'unknown', fixture);
    assert.deepEqual(result.reasonCodes, ['instagram_profile_identity_unconfirmed']);
  }
});

test('Threads evidenceSignal is presentation-only and requires its actual profile marker', async t => {
  const threads = sites.find(site => site.name === 'Threads');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    if (req.url === '/marked') return res.end(threads.positiveMsg);
    res.end('<title>Threads</title>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  netGuard.setTestHostAllowlist(['127.0.0.1']);
  t.after(() => netGuard.setTestHostAllowlist([]));
  const url = `http://127.0.0.1:${upstream.address().port}/{}`;
  const site = { ...threads, url, checkUrl: url };
  const marked = await probeWithDeadline(site, 'marked', 3000).promise;
  assert.equal(marked.status, 'found');
  assert.equal(marked.evidenceSignal, 'threads_og_type_profile');
  assert.ok(['site_expected_status', 'site_positive_message'].includes(marked.reasonCodes[0]));
  const unmarked = await probeWithDeadline(site, 'unmarked', 3000).promise;
  assert.notEqual(unmarked.evidenceSignal, 'threads_og_type_profile');
});

test('a manually verified identity marker is presented as strong found evidence', () => {
  const raw = manualResult({
    name: 'Manual fixture', category: 'test', url: 'https://example.com/{}',
  }, 'alice', 'found');
  const result = presentResult(raw);
  assert.equal(result.lane, 'manual');
  assert.equal(result.status, 'found');
  assert.deepEqual(result.reasonCodes, ['manual_identity_marker']);
  assert.equal(result.evidenceStrengthBucket, 'strong');
  assert.match(result.evidenceStrengthReason, /manually checked.*identity marker.*exact handle/i);
});
