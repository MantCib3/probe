'use strict';

// Task 1 (P0-3): the scan path must honour the catalog's expectedStatus and
// checkMethod, and a missing positive marker must abstain instead of
// confidently reporting not_found. These tests drive the real probe() path
// against a local fixture server — the classifier alone cannot prove the
// engine passes expectedStatus through.

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { probe } = require('../server');
const netGuard = require('../lib/net-guard');
const { classify } = require('../lib/classifier');

const expectedMarkerCases = [
  {
    name: 'opted-in missing marker',
    site: { positiveMissingStatus: 'not_found' },
    body: '<p>Directory</p>',
    status: 'not_found',
    confidence: 0.9,
    reason: 'site_positive_message',
  },
  {
    name: 'default missing marker',
    site: {},
    body: '<p>Directory</p>',
    status: 'unknown',
    confidence: 0.3,
    reason: 'site_positive_message_missing',
  },
  {
    name: 'opted-in incomplete body',
    site: { positiveMissingStatus: 'not_found' },
    body: '<p>Directory</p>',
    bodyIncomplete: true,
    status: 'unknown',
    confidence: 0.3,
    reason: 'site_positive_message_missing_incomplete_body',
  },
  {
    name: 'present marker',
    site: { positiveMissingStatus: 'not_found' },
    body: '<p>Profile owner</p>',
    status: 'found',
    confidence: 0.9,
    reason: 'site_expected_status',
  },
];

for (const fixture of expectedMarkerCases) {
  test(`expected status with ${fixture.name}`, () => {
    const site = { name: 'fixture', category: 'test', positiveMsg: 'Profile owner', ...fixture.site };
    const result = classify(site, 'alice', 'https://example.com/alice', 200, {}, fixture.body,
      'http', fixture.bodyIncomplete || false, 200);
    assert.equal(result.status, fixture.status);
    assert.equal(result.confidence, fixture.confidence);
    assert.equal(result.confidenceKind, 'uncalibrated_evidence_strength_bucket');
    assert.deepEqual(result.reasonCodes, [fixture.reason]);
  });
}

test('scan path honours expectedStatus, checkMethod and the unknown-by-default flip', async t => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/expected/alice') {
      // 201 is the catalog expected status (Fiverr's shape); the body carries
      // no username and no marker, so the generic ladder would say unknown.
      res.writeHead(201, { 'Content-Type': 'text/plain' });
      return res.end('created');
    }
    if (req.url === '/mismatch/alice') {
      // 200 against an expected 201, with the username in the body: the
      // generic ladder would call this found; expectedStatus must overrule it.
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<p>alice</p>');
    }
    if (req.url === '/missing-marker/alice') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<p>Directory</p>');
    }
    if (req.url === '/status-code/alice') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<p>Welcome to the site</p>');
    }
    if (req.url === '/status-code-error/alice') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<p>No such member</p>');
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  // The SSRF guard (PR #4) refuses loopback; exempt only this fixture host.
  netGuard.setTestHostAllowlist(['127.0.0.1']);
  t.after(() => netGuard.setTestHostAllowlist([]));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
  const check = (path, overrides = {}) => probe({
    name: path,
    category: 'test',
    url: `${baseUrl}${path}`,
    ...overrides,
  }, 'alice');

  const matched = await check('/expected/alice', { expectedStatus: 201 });
  assert.equal(matched.status, 'found');
  assert.deepEqual(matched.reasonCodes, ['site_expected_status']);
  assert.equal(matched.confidence, 0.9);
  assert.equal(matched.confidenceKind, 'uncalibrated_evidence_strength_bucket');

  const mismatched = await check('/mismatch/alice', { expectedStatus: 201 });
  assert.equal(mismatched.status, 'unknown');
  assert.deepEqual(mismatched.reasonCodes, ['site_expected_status_missing']);
  assert.equal(mismatched.confidence, 0.3);

  const missing = await check('/missing-marker/alice', { positiveMsg: 'Profile owner' });
  assert.equal(missing.status, 'unknown');
  assert.deepEqual(missing.reasonCodes, ['site_positive_message_missing']);
  assert.equal(missing.confidence, 0.3);

  const optedOut = await check('/missing-marker/alice', {
    positiveMsg: 'Profile owner',
    positiveMissingStatus: 'not_found',
  });
  assert.equal(optedOut.status, 'not_found');
  assert.deepEqual(optedOut.reasonCodes, ['site_positive_message']);
  assert.equal(optedOut.confidence, 0.9);

  const expectedOptedOut = await check('/missing-marker/alice', {
    expectedStatus: 200,
    positiveMsg: 'Profile owner',
    positiveMissingStatus: 'not_found',
  });
  assert.equal(expectedOptedOut.status, 'not_found');
  assert.deepEqual(expectedOptedOut.reasonCodes, ['site_positive_message']);
  assert.equal(expectedOptedOut.confidence, 0.9);

  const statusCode = await check('/status-code/alice', { checkMethod: 'status_code' });
  assert.equal(statusCode.status, 'found');
  assert.deepEqual(statusCode.reasonCodes, ['site_status_code_200']);
  assert.equal(statusCode.confidence, 0.68);
  assert.equal(statusCode.confidenceKind, 'uncalibrated_evidence_strength_bucket');

  const statusCodeError = await check('/status-code-error/alice', {
    checkMethod: 'status_code',
    errorMsg: 'No such member',
  });
  assert.equal(statusCodeError.status, 'not_found');
  assert.deepEqual(statusCodeError.reasonCodes, ['site_error_message']);
  assert.equal(statusCodeError.confidence, 0.92);
});
