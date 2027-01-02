'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const sites = require('../sites.json');
const { classify } = require('../lib/classifier');
const { presentResult } = require('../lib/evidence-grade');
const { probeWithDeadline } = require('../lib/probe-engine');
const { setTestHostAllowlist } = require('../lib/net-guard');
const { getQuickSites } = require('../lib/routes/scan');

const byName = name => sites.find(site => site.name === name);
const stackOverflow = { ...byName('StackOverflow'), undetectable: false };

// Synthetic fixtures shaped like the documented Stack Exchange response; not live captures.
const user = (name, id) => ({ display_name: name, user_id: id, link: `https://stackoverflow.com/users/${id}/x` });
const reply = (items, extra = {}) => JSON.stringify({ items, has_more: false, ...extra });
const check = (body, status = 200) => classify(stackOverflow, 'alice',
  'https://stackoverflow.com/users?filter=alice', status, {}, body, 'http', false, 200);

test('social-profile evidence grades use each source’s actual positive reason', () => {
  const blueskySite = byName('Bluesky');
  const bluesky = classify(blueskySite, 'alice.bsky.social',
    'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=alice.bsky.social',
    200, {}, JSON.stringify({
      handle: 'alice.bsky.social',
      did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
    }), 'http', false, 0);
  assert.equal(bluesky.status, 'found');
  assert.deepEqual(bluesky.reasonCodes, ['bluesky_exact_handle_match']);
  const blueskyPresented = presentResult(bluesky);
  assert.equal(blueskyPresented.evidenceStrengthBucket, 'strong');
  assert.match(blueskyPresented.evidenceStrengthReason, /Bluesky.*exact handle/i);

  const instagramPresented = presentResult({
    name: 'Instagram', status: 'found', reasonCodes: ['instagram_profile_identity_match'],
  });
  assert.equal(instagramPresented.evidenceStrengthBucket, 'strong');
  assert.match(instagramPresented.evidenceStrengthReason, /Instagram.*identity marker.*requested handle/i);
  const instagramUnconfirmed = presentResult({
    name: 'Instagram', status: 'unknown', reasonCodes: ['instagram_profile_identity_unconfirmed'],
  });
  assert.equal(instagramUnconfirmed.evidenceStrengthBucket, 'none');

  const threadsSite = byName('Threads');
  const threads = classify(threadsSite, 'alice', 'https://www.threads.com/@alice',
    200, {}, '<html><head><meta property="og:type" content="profile" /></head></html>',
    'http', false, 200);
  assert.equal(threads.status, 'found');
  assert.deepEqual(threads.reasonCodes, ['site_expected_status']);
  const threadsPresented = presentResult(threads);
  assert.equal(threadsPresented.evidenceStrengthBucket, 'weak');
  assert.match(threadsPresented.evidenceStrengthReason, /Only the expected HTTP status/i);

  const threadsMarkerPresented = presentResult({
    ...threads, evidenceSignal: 'threads_og_type_profile',
  });
  assert.equal(threadsMarkerPresented.evidenceStrengthBucket, 'strong');
  assert.match(threadsMarkerPresented.evidenceStrengthReason, /og:type=profile/i);
  assert.match(threadsMarkerPresented.evidenceStrengthReason, /not who controls the account/i);
  const threadsWithPositiveReason = presentResult({
    name: 'Threads', status: 'found', reasonCodes: ['site_positive_message'],
  });
  assert.equal(threadsWithPositiveReason.evidenceStrengthReason,
    'Profile page returned and the account marker matched in page content');
  assert.match(presentResult({
    name: 'Threads', status: 'found', reasonCodes: ['site_positive_message'],
    evidenceSignal: 'threads_og_type_profile',
  }).evidenceStrengthReason, /og:type=profile/i);

  assert.equal(presentResult({
    name: 'Other source', status: 'found', reasonCodes: ['site_positive_message'],
  }).evidenceStrengthReason, 'Profile page returned and the account marker matched in page content');
  assert.equal(presentResult({
    name: 'Other source', status: 'found', reasonCodes: ['site_expected_status'],
  }).evidenceStrengthBucket, 'weak');
});

test('Threads strong marker copy requires the captured og:type=profile signal', async t => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(req.url.includes('unmarked')
      ? '<html><head><title>Threads</title></head></html>'
      : '<html><head><meta property="og:type" content="profile" /></head></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));

  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const site = { ...byName('Threads'), url: `${baseUrl}/@{}`,
    urlMain: baseUrl, checkUrl: `${baseUrl}/@{}` };
  const profile = await probeWithDeadline(site, 'alice', 3000).promise;
  assert.equal(profile.status, 'found');
  assert.deepEqual(profile.reasonCodes, ['site_expected_status']);
  assert.equal(profile.evidenceSignal, 'threads_og_type_profile');
  assert.equal(presentResult(profile).evidenceStrengthBucket, 'strong');

  const unmarked = await probeWithDeadline(site, 'unmarked', 3000).promise;
  assert.equal(unmarked.status, 'unknown');
  assert.equal(Object.hasOwn(unmarked, 'evidenceSignal'), false);
  assert.equal(presentResult(unmarked).evidenceStrengthBucket, 'none');
});

test('StackOverflow: only one whole display name is Found', () => {
  const found = check(reply([user('Alice Smith', 1), user('Alice', 2)]));
  assert.equal(found.status, 'found');
  assert.equal(found.url, 'https://stackoverflow.com/users/2/x');
  assert.equal(check(reply([user('Alice Smith', 1), user('malice', 3)])).status, 'not_found');
  assert.equal(check(reply([])).status, 'not_found');
});

test('StackOverflow: several exact names list candidates and truncated lists abstain', () => {
  const several = check(reply([user('alice', 1), user('ALICE', 2)]));
  assert.equal(several.status, 'unknown');
  assert.deepEqual(several.candidates.map(item => item.url),
    ['https://stackoverflow.com/users/1/x', 'https://stackoverflow.com/users/2/x']);
  for (const items of [[], [user('alice', 1)]]) {
    const truncated = check(reply(items, { has_more: true }));
    assert.equal(truncated.status, 'unknown');
    assert.deepEqual(truncated.reasonCodes, ['stackexchange_results_truncated']);
  }
});

test('StackOverflow: evidence grades accompany labeled v2 confidence', () => {
  for (const [result, bucket, reason] of [
    [check(reply([user('alice', 1)])), 'weak', /display name.*not unique/],
    [check(reply([])), 'weak', /no exact display-name match/],
    [check(reply([user('alice', 1), user('Alice', 2)])), 'none', /Several exact display-name matches/],
  ]) {
    const presented = presentResult(result);
    assert.equal(presented.evidenceStrengthBucket, bucket);
    assert.match(presented.evidenceStrengthReason, reason);
    assert.equal(presented.confidence, result.confidence);
    assert.equal(presented.confidenceKind, 'uncalibrated_evidence_strength_bucket');
    assert.equal(presented.calibrationState, 'uncalibrated');
    assert.equal(presented.status, result.status);
  }
});

test('StackOverflow: API errors, quota and malformed replies are never Not found', () => {
  const throttled = JSON.stringify({ error_id: 502, error_name: 'throttle_violation' });
  assert.equal(check(throttled, 400).status, 'blocked');
  assert.equal(check('', 429).status, 'blocked');
  assert.equal(check('', 403).status, 'blocked');
  for (const [body, status] of [
    [JSON.stringify({ error_id: 400, error_name: 'bad_parameter' }), 400],
    ['', 404], ['', 500], ['<html></html>', 200], ['{"items":[]', 200], ['{"items":[]}', 200],
  ]) assert.equal(check(body, status).status, 'unknown', `${status} ${body}`);
});

test('StackOverflow: compressed replies are inflated and redirects abstain', async t => {
  setTestHostAllowlist(['127.0.0.1']);
  const upstream = http.createServer((req, res) => {
    const name = req.url.slice(1);
    if (name === 'moved') { res.writeHead(302, { Location: '/' }); return res.end(); }
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' });
    if (name === 'broken') return res.end('not gzip');
    // Larger than the 32 KiB baseline read once inflated.
    const others = Array.from({ length: 99 }, (_, i) => ({ ...user(`${name} ${i}`, i), pad: 'x'.repeat(600) }));
    res.end(zlib.gzipSync(reply([...others, user(name, 100)])));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    setTestHostAllowlist([]);
    return new Promise(resolve => upstream.close(resolve));
  });
  const fixture = { ...stackOverflow, apiUrl: `http://127.0.0.1:${upstream.address().port}/{}` };
  const run = name => probeWithDeadline(fixture, name, 3000).promise;
  assert.equal((await run('alice')).status, 'found');
  assert.equal((await run('broken')).status, 'unknown');
  assert.equal((await run('moved')).status, 'unknown');
});

test('StackOverflow is automatic on staging only', () => {
  const read = env => execFileSync(process.execPath, ['-e',
    "process.stdout.write(String(require('./lib/config').getScanSites().find(s => s.name === 'StackOverflow').undetectable))"],
  { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  assert.equal(read({}), 'true');
  assert.equal(read({ PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' }), 'false');
});

test('unmeasured majors and Spotify stay manual or retired with a recorded reason', async () => {
  for (const name of ['Tumblr', 'Pinterest', 'Spotify']) {
    const site = byName(name);
    assert.equal(site.undetectable, true, name);
    assert.match(site.caveat, /Manual check/, name);
    const result = await probeWithDeadline(site, 'alice', 1000).promise;
    assert.equal(result.status, 'manual', name);
    assert.equal(result.statusCode, 0, name);
  }
  const discord = byName('Discord (User)');
  assert.equal(discord.defunct, true);
  assert.match(discord.caveat, /Retired/);
});

test('quick check includes X under its catalogue name', () => {
  assert.ok(getQuickSites().some(site => site.name === 'X (Twitter)'));
});

test('StackOverflow serializes checks and honors compressed API backoff without retrying', async t => {
  setTestHostAllowlist(['127.0.0.1']);
  let requests = 0;
  const upstream = http.createServer((req, res) => {
    requests++;
    assert.equal(req.headers['user-agent'], 'PROBE/1.0 (+https://usernameprobe.com)');
    res.writeHead(429, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' });
    setTimeout(() => res.end(zlib.gzipSync(JSON.stringify({ error_id: 502, backoff: 1 }))), 100);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    setTestHostAllowlist([]);
    return new Promise(resolve => upstream.close(resolve));
  });
  const fixture = { ...stackOverflow, apiUrl: `http://127.0.0.1:${upstream.address().port}/{}` };
  const first = probeWithDeadline(fixture, 'alice', 3000).promise;
  const concurrent = await probeWithDeadline(fixture, 'bob', 3000).promise;
  assert.equal(concurrent.status, 'blocked');
  assert.equal((await first).status, 'blocked');
  const duringBackoff = await probeWithDeadline(fixture, 'carol', 3000).promise;
  assert.equal(duringBackoff.status, 'blocked');
  assert.deepEqual(duringBackoff.reasonCodes, ['stackexchange_backoff']);
  assert.equal(requests, 1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await probeWithDeadline(fixture, 'dave', 3000).promise).status, 'blocked');
  assert.equal(requests, 2);
});
