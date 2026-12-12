'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLedger, initializeLedger, opaqueHostKey, readLedger } = require('../lib/engine-ledger');
const { summarizeObservations } = require('../lib/engine-pilot-observation-report');

test('one-pass report aggregates allowlisted evidence and never copies private data', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-observation-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ledger.jsonl');
  initializeLedger(file);
  const ledger = createLedger(file, { minSpacingMs: 0 });
  const hostKey = opaqueHostKey('private-host.invalid');
  const common = {
    runId: 'private-run', instanceId: 'private-instance', engineId: 'discourse-json',
    round: 0, hostKey,
  };
  function add(operation, controlSlot, statusClass, statusCode) {
    const request = { ...common, operation, controlSlot };
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({ ...request, attemptId, statusClass, statusCode });
    return attemptId;
  }
  const primary = add('positive', 0, '2xx', 200);
  const alternate = add('diagnostic', 1, 'rate_limited', 429);
  add('robots', 2, '2xx', 200);
  const refresh = add('diagnostic', 3, 'rate_limited', 429);
  const observations = [
    { attemptId: primary, networkPath: 'github-actions', pageKind: 'primary',
      classification: { type: 'clean_found', rule: 'classifier_found' },
      inventory: { fields: { displayName: { types: ['string'] } }, parseError: null },
      bodyComplete: true, totalMs: 400,
      facts: { software: 'discourse', version: '3.2.1', cdn: 'cloudflare' },
      rawBody: 'private-profile-value' },
    { attemptId: alternate, networkPath: 'production', pageKind: 'alternate',
      diagnosticReason: 'documented_alternate_endpoint',
      classification: { type: 'rate_limit', rule: 'http_429', fingerprint: 'private-fingerprint' },
      inventory: { fields: { email: { types: ['string'] }, bio: { types: ['string'] } } }, totalMs: 600,
      requestUrl: 'https://private-host.invalid/private-handle' },
    { attemptId: refresh, networkPath: 'production', pageKind: 'other',
      diagnosticReason: 'robots_refresh',
      classification: { type: 'rate_limit', rule: 'http_429' } },
  ];
  const report = summarizeObservations(observations, readLedger(file));
  assert.ok(report.byEngineEgress.some(item => item.networkPath === 'github-actions'));
  observations[0].networkPath = 'production';
  const combinedReport = summarizeObservations(observations, readLedger(file));
  assert.equal(combinedReport.ledgerAttemptsWithoutObservation, 1);
  assert.equal(combinedReport.byEngineEgress[0].blockRate, 0.5);
  assert.equal(combinedReport.byEngineEgress[0].checks, 2);
  assert.equal(combinedReport.byEngineEgress[0].latencyMs.median, 500);
  assert.equal(combinedReport.byEngineEgress[0].proposedHold, true);
  assert.equal(combinedReport.byEngineEgress[0].diagnoses[0].responseType, 'rate_limit');
  assert.equal(combinedReport.metadataByEngine[0].fields.email.sensitive, true);
  assert.equal(combinedReport.metadataByEngine[0].fields.bio.observedOnAlternateButNotPrimary, 1);
  assert.equal(combinedReport.instanceFactsByEngine[0].versions['3.2.1'], 1);
  assert.equal(combinedReport.diagnosticReasons.documented_alternate_endpoint, 1);
  const markerMiss = summarizeObservations([{
    ...observations[0], positiveReason: 'engine_identity_unproven',
    classification: { type: 'unclassified', rule: 'no_recognized_signal' },
  }], readLedger(file));
  assert.ok(markerMiss.byEngineEgress[0].diagnoses.some(item =>
    item.remedies.includes('marker_alternatives')));
  const output = JSON.stringify(report);
  for (const privateValue of ['private-host.invalid', 'private-handle', 'private-profile-value',
    'private-fingerprint', 'private-instance', primary, alternate, hostKey]) {
    assert.equal(output.includes(privateValue), false);
  }
  assert.throws(() => summarizeObservations([{ ...observations[1], diagnosticReason: 'proxy_rotation' }], readLedger(file)),
    /Invalid or unmatched/);
  assert.throws(() => summarizeObservations([{ ...observations[0], inventory: {
    fields: { 'private-handle': { types: ['string'] } },
  } }], readLedger(file)), /Invalid private metadata field/);
});
