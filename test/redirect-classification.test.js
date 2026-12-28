'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { probe } = require('../server');
const { setTestHostAllowlist } = require('../lib/net-guard');
// Fixtures serve on 127.0.0.1; the engine's SSRF guard refuses private
// hosts unless a test allowlists them (see lib/net-guard.js).
setTestHostAllowlist(['127.0.0.1']);

test('redirects without reliable direct evidence abstain instead of becoming found', async t => {
  let loopRequests = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/missing-location') {
      res.writeHead(302);
      res.end();
    } else if (req.url === '/malformed-location') {
      res.writeHead(302, { location: 'http://[' });
      res.end();
    } else if (req.url === '/malformed-whitespace-location') {
      res.writeHead(302, { location: '/invalid location' });
      res.end();
    } else if (req.url === '/loop') {
      loopRequests++;
      res.writeHead(302, { location: '/loop' });
      res.end();
    } else if (req.url === '/login') {
      res.writeHead(302, { location: '/login?next=/alice' });
      res.end();
    } else if (req.url === '/configured-not-found') {
      res.writeHead(302, { location: '/login' });
      res.end();
    } else if (req.url === '/truncated-positive') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('x'.repeat(40000));
    } else if (req.url === '/interrupted-positive') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': '100' });
      res.flushHeaders();
      res.write('partial response');
      setTimeout(() => res.socket.destroy(), 250);
    } else if (req.url === '/users/alice') {
      res.writeHead(302, { location: '/users/bob' });
      res.end();
    } else if (req.url === '/users/bob') {
      res.end('PROFILE_MARKER bob');
    } else if (req.url === '/canonical/alice') {
      res.writeHead(301, { location: '/canonical/alice/' });
      res.end();
    } else if (req.url === '/canonical/alice/') {
      res.end('PROFILE_MARKER alice');
    } else if (req.url === '/chain/alice') {
      res.writeHead(302, { location: '/intermediate' });
      res.end();
    } else if (req.url === '/intermediate') {
      res.writeHead(302, { location: '/canonical/alice/' });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const check = (path, overrides = {}) => probe({
    name: path,
    category: 'test',
    url: `${baseUrl}${path}`,
    ...overrides,
  }, 'alice');

  const missingLocation = await check('/missing-location');
  assert.equal(missingLocation.status, 'unknown');
  assert.deepEqual(missingLocation.reasonCodes, ['redirect_location_missing']);

  const malformedLocation = await check('/malformed-location');
  assert.equal(malformedLocation.status, 'unknown');
  assert.deepEqual(malformedLocation.reasonCodes, ['redirect_location_invalid']);

  const malformedWhitespaceLocation = await check('/malformed-whitespace-location');
  assert.equal(malformedWhitespaceLocation.status, 'unknown');
  assert.deepEqual(malformedWhitespaceLocation.reasonCodes, ['redirect_location_invalid']);

  const exhausted = await check('/loop');
  assert.equal(exhausted.status, 'unknown');
  assert.deepEqual(exhausted.reasonCodes, ['redirect_hop_limit']);
  assert.equal(loopRequests, 4);

  const auth = await check('/login');
  assert.equal(auth.status, 'unknown');
  assert.deepEqual(auth.reasonCodes, ['redirect_auth_login']);
  assert.equal(auth.captureMetadata, undefined);

  const configuredNotFound = await check('/configured-not-found', { notFoundStatus: 302 });
  assert.equal(configuredNotFound.status, 'not_found');
  assert.deepEqual(configuredNotFound.reasonCodes, ['site_specific_not_found_status']);

  // 40 KiB fully received is a complete body (F-3c-10): size alone no
  // longer labels it incomplete, so the reason is the complete-body one.
  const truncated = await check('/truncated-positive', { positiveMsg: 'PROFILE_MARKER' });
  assert.equal(truncated.status, 'unknown');
  assert.deepEqual(truncated.reasonCodes, ['site_positive_message_missing']);

  const interrupted = await check('/interrupted-positive', { positiveMsg: 'PROFILE_MARKER' });
  assert.equal(interrupted.status, 'unknown');
  assert.deepEqual(interrupted.reasonCodes, ['site_positive_message_missing_incomplete_body']);

  for (const overrides of [{ skipBodyCheck: true }, { positiveMsg: 'PROFILE_MARKER' }]) {
    const unrelated = await check('/users/alice', overrides);
    assert.equal(unrelated.status, 'unknown');
    assert.deepEqual(unrelated.reasonCodes, ['redirect_profile_identity_lost']);
    assert.equal(unrelated.profile, undefined);
    assert.equal(unrelated.captureMetadata, undefined);
    assert.equal(unrelated.evidence.statusCode, 200);
    assert.equal(unrelated.evidence.method, 'http');
    assert.equal(typeof unrelated.evidence.bodyHash, 'string');
  }
  const canonical = await check('/canonical/alice', { positiveMsg: 'PROFILE_MARKER' });
  assert.equal(canonical.status, 'found');
  const chain = await check('/chain/alice', { positiveMsg: 'PROFILE_MARKER' });
  assert.equal(chain.status, 'found');
});
