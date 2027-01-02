'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const sites = require('../sites.json');
const { probeManualAttempt, probeWithDeadline, manualDeadlineResult } = require('../lib/probe-engine');
const { manualIdentityMarker, manualIdentityMarkerType, inspectManualResponse, termsProhibitAutomation } = require('../lib/manual-attempt');
const { setTestHostAllowlist } = require('../lib/net-guard');

function enableStaging(t) {
  const saved = Object.fromEntries(['NODE_ENV', 'PROBE_STAGING', 'RENDER_SERVICE_NAME', 'PROBE_SERVICE_NAME']
    .map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.PROBE_STAGING = '1';
  process.env.RENDER_SERVICE_NAME = 'probe-staging';
  delete process.env.PROBE_SERVICE_NAME;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setTestHostAllowlist([]);
  });
}

test('manual attempts are staging-only, found-only, robots-aware and use the exact public profile URL', async t => {
  enableStaging(t);
  setTestHostAllowlist(['127.0.0.1']);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /profile/\n');
    }
    if (req.url === '/profile/alice') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user: { username: 'alice', id: 'public-1', name: 'Alice' } }));
    }
    if (req.url === '/api/alice') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ account: { handle: 'alice', id: 'api-1', name: 'Alice API' } }));
    }
    if (req.url === '/profile/echo') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<title>echo</title><p>Welcome echo</p>');
    }
    if (req.url === '/profile/missing') {
      res.writeHead(404);
      return res.end('Not found');
    }
    if (req.url === '/profile/blocked') {
      res.writeHead(403);
      return res.end('Access denied');
    }
    if (req.url === '/profile/rate-limited') {
      res.writeHead(429);
      return res.end('Try again later');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = `http://127.0.0.1:${server.address().port}`;
  const site = {
    name: 'Cameo', category: 'test', undetectable: true,
    url: `${root}/profile/{}`, apiUrl: `${root}/api/{}`, checkUrl: `${root}/api/{}`,
    caveat: 'robots.txt disallows the configured API path, and the public profile path has not yet been verified.',
  };
  const headersSeen = [];
  const run = username => probeManualAttempt(site, username, 4000, {
    requestGuard: async request => {
      headersSeen.push(request.headers);
      return () => {};
    },
  });

  const found = await probeWithDeadline(site, 'alice', 4000).promise;
  assert.equal(found.lane, 'manual');
  assert.equal(found.outcome, 'found');
  assert.equal(found.status, 'found');
  assert.equal(found.attempted, true);
  assert.ok(found.attemptedAt);
  assert.equal(found.statusCode, 200);
  assert.equal(found.finalUrl, `${root}/profile/alice`);
  assert.equal(found.marker, 'manual_identity_marker');
  assert.equal(found.identityMarker, 'json_exact_handle');
  assert.deepEqual(found.reasonCodes, ['manual_identity_marker']);
  assert.deepEqual(requests.slice(0, 2), ['/robots.txt', '/profile/alice']);

  const shell = await run('echo');
  assert.equal(shell.outcome, 'unknown', 'echoed handle text is not identity evidence');
  assert.equal(shell.captureMetadata.title, 'echo');
  assert.equal(shell.profile, undefined, 'unknown shell metadata is not attached as profile identity');
  const missing = await run('missing');
  assert.equal(missing.outcome, 'unknown', 'manual attempts never return not_found');
  const blocked = await run('blocked');
  assert.equal(blocked.outcome, 'blocked');
  const rateLimited = await run('rate-limited');
  assert.equal(rateLimited.outcome, 'blocked');

  assert.ok(headersSeen.length >= 2);
  for (const headers of headersSeen) {
    const userAgent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'user-agent')?.[1];
    assert.match(userAgent, /^PROBE\//);
    assert.equal(Object.keys(headers).some(name => /^(?:authorization|proxy-authorization|cookie)$/i.test(name)), false);
  }
  assert.ok(requests.every(path => !path.startsWith('/api/')), 'Cameo manual route uses the public profile, not its API');

  const apiSite = {
    name: 'API fixture', category: 'test', undetectable: true,
    url: `${root}/profile/{}`, checkUrl: `${root}/api/{}`,
  };
  const apiResult = await probeManualAttempt(apiSite, 'alice', 4000);
  assert.equal(apiResult.outcome, 'found');
  assert.equal(apiResult.finalUrl, `${root}/api/alice`);
  assert.ok(requests.includes('/api/alice'), 'configured public check route is used when not prohibited');
});

test('manual attempts robots-check every redirect and treat login walls as blocked', async t => {
  enableStaging(t);
  setTestHostAllowlist(['127.0.0.1']);
  const profileRequests = [];
  let robotsBody = 'User-agent: *\nDisallow: /profile/\n';
  let robotsStatus = 200;
  let profileStatus = 302;
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(robotsStatus, { 'content-type': 'text/plain' });
      return res.end(robotsBody);
    }
    profileRequests.push(req.url);
    if (req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<title>Sign in</title><form action="/login"><input type="password"></form>');
    }
    res.writeHead(profileStatus, { location: '/login' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = `http://127.0.0.1:${server.address().port}`;
  const site = { name: 'Manual fixture', category: 'test', undetectable: true, url: `${root}/profile/{}` };

  const prohibited = await probeManualAttempt(site, 'alice', 3000);
  assert.equal(prohibited.outcome, 'not_attempted_prohibited');
  assert.equal(prohibited.attempted, false);
  assert.equal(profileRequests.length, 0);

  robotsBody = 'User-agent: *\nAllow: /profile/\n';
  const redirected = await probeManualAttempt(site, 'alice', 3000);
  assert.equal(redirected.outcome, 'blocked');
  assert.equal(redirected.attempted, true);
  assert.deepEqual(profileRequests.slice(0, 2), ['/profile/alice', '/login']);
  assert.equal(redirected.finalUrl, `${root}/login`);

  robotsStatus = 403;
  const blockedRobots = await probeManualAttempt(site, 'alice', 3000);
  assert.equal(blockedRobots.outcome, 'not_attempted_robots_unverified');
  assert.equal(blockedRobots.attempted, false);

  robotsStatus = 503;
  const unverifiedRobots = await probeManualAttempt(site, 'alice', 3000);
  assert.equal(unverifiedRobots.outcome, 'not_attempted_robots_unverified');
  assert.equal(unverifiedRobots.attempted, false);
  assert.equal(unverifiedRobots.status, 'manual');

  robotsStatus = 200;
  robotsBody = 'User-agent: *\nAllow: /profile/\nDisallow: /login\n';
  const heldRedirect = await probeManualAttempt(site, 'alice', 3000);
  assert.equal(heldRedirect.outcome, 'unknown');
  assert.equal(heldRedirect.attempted, true);
  assert.equal(heldRedirect.finalUrl, `${root}/profile/alice`);
  assert.equal(profileRequests.at(-1), '/profile/alice', 'the redirected route is never fetched when robots disallows it');
});

test('manual prohibitions and deadline placeholders are explicit without changing scan placeholders', async t => {
  enableStaging(t);
  const names = ['Exercism', 'Pinterest', 'Etoro', 'Figma', 'Pr0gramm', 'Wikimapia'];
  for (const name of names) {
    assert.equal(termsProhibitAutomation({ name }), true);
    const result = await probeManualAttempt({
      name, category: 'test', undetectable: true, url: 'https://example.test/{}',
    }, 'alice', 100);
    assert.equal(result.outcome, 'not_attempted_prohibited', name);
  }
  for (const caveat of [
    'Figma prohibits programmatic access and disallows /api/.',
    'The community prohibits bots.',
    'No public terms permit automated access.',
  ]) assert.equal(termsProhibitAutomation({ name: 'Caveat fixture', caveat }), true, caveat);
  assert.equal(termsProhibitAutomation({
    name: 'Cameo', caveat: 'robots.txt disallows the configured API path; verify the public profile route.',
  }), false, 'Cameo is attempted through the robots-checked public profile route, not its API');
  const wikimapia = sites.find(site => site.name === 'Wikimapia');
  const denied = await probeManualAttempt(wikimapia, 'alice', 100);
  assert.equal(denied.reason, wikimapia.caveat);
  assert.match(denied.reason, /robots\.txt disallows \/user\//);
  const deadline = manualDeadlineResult({ name: 'Manual fixture', category: 'test', url: 'https://example.test/{}' }, 'alice');
  assert.deepEqual({
    lane: deadline.lane, outcome: deadline.outcome, attempted: deadline.attempted,
    status: deadline.status, attemptedAt: deadline.attemptedAt,
  }, {
    lane: 'manual', outcome: 'not_attempted_deadline', attempted: false,
    status: 'manual', attemptedAt: null,
  });
  const timed = await probeManualAttempt({
    name: 'Manual fixture', category: 'test', undetectable: true, url: 'https://example.test/{}',
  }, 'alice', 20, { requestGuard: () => new Promise(() => {}) });
  assert.equal(timed.outcome, 'not_attempted_deadline');
  assert.equal(timed.attempted, false);

  process.env.PROBE_STAGING = '0';
  const production = await probeManualAttempt({
    name: 'Manual fixture', category: 'test', undetectable: true, url: 'https://example.test/{}',
  }, 'alice', 100);
  assert.equal(production.outcome, 'not_attempted_prohibited');
});

test('manual identity requires exact account-bound metadata or JSON and rejects echoed shells', () => {
  const site = { name: 'Manual fixture' };
  assert.equal(manualIdentityMarker(site, 'alice',
    '{"user":{"username":"alice","id":"u1"}}', 'application/json'), true);
  assert.equal(manualIdentityMarker(site, 'alice',
    '{"username":"alice"}', 'application/json'), false);
  assert.equal(manualIdentityMarker(site, 'alice',
    '<meta name="profile:username" content="alice"><title>Sign in</title>',
    'text/html'), false);
  assert.equal(manualIdentityMarker(site, 'alice',
    '<meta name="profile:username" content="malice">',
    'text/html'), false);

  const instagram = { name: 'Instagram', url: 'https://www.instagram.com/{}/' };
  const ogProfile = '<meta property="og:type" content="profile">' +
    '<meta property="og:url" content="https://www.instagram.com/alice/">' +
    '<meta property="og:title" content="Alice (@alice) • Instagram photos and videos">';
  assert.equal(manualIdentityMarkerType(instagram, 'alice', ogProfile, 'text/html'), null);
  assert.equal(manualIdentityMarker(instagram, 'alice',
    ogProfile.replace('instagram.com/alice/', 'instagram.com/malice/'), 'text/html'), false);
  assert.equal(manualIdentityMarker(instagram, 'alice',
    '<meta property="og:type" content="profile"><meta property="og:url" content="https://www.instagram.com/alice/">' +
      '<meta property="og:title" content="Alice2 photos and videos">', 'text/html'), false);
  assert.equal(manualIdentityMarkerType(site, 'alice',
    '<script>window.__data = {"user":{"username":"alice","id":"u1","name":"Alice"}};</script>',
    'text/html'), 'embedded_json_exact_handle');
});

test('Instagram manual attempts abstain on unreviewed metadata, JSON and scripts', () => {
  const site = { name: 'Instagram', url: 'https://www.instagram.com/{}/', positiveMsg: 'username:{}' };
  const profile = 'https://www.instagram.com/alice/';
  const json = JSON.stringify({ user: { username: 'alice', id: '123', url: profile } });
  const ld = JSON.stringify({ '@type': 'Person', alternateName: '@alice', url: profile });
  for (const [body, contentType] of [
    ['<meta name="profile:username" content="alice">', 'text/html'],
    [`<meta property="og:type" content="profile"><meta property="og:url" content="${profile}">` +
      '<meta property="og:title" content="Alice (@alice)">', 'text/html'],
    [json, 'application/json'],
    [`<script type="application/json">${json}</script>`, 'text/html'],
    [`<script type="application/ld+json">${ld}</script>`, 'text/html'],
    [`<script>window.data = ${json}; // username:alice</script>`, 'text/html'],
    [`<script type="application/json">{"text":"<meta name='profile:username' content='alice'>"}</script>`, 'text/html'],
  ]) {
    assert.equal(manualIdentityMarkerType(site, 'alice', body, contentType), null, body);
    assert.equal(inspectManualResponse(site, 'alice', {
      statusCode: 200, body, contentType, url: profile, complete: true, headers: {},
    }).outcome, 'unknown', body);
  }
});
