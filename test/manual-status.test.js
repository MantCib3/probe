'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { normalizeResult } = require('../lib/classifier');
const { presentResult } = require('../lib/evidence-grade');
const { planUsernameScan, probeWithDeadline } = require('../lib/probe-engine');
const { buildPartnerEnvelope } = require('../lib/partner-verdict');
const { probeFailureResult } = require('../lib/routes/scan');
const netGuard = require('../lib/net-guard');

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
