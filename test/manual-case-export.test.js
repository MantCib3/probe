'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('case result allowlist retains manual attempts and applies the existing URL guard', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
  const start = source.indexOf('function exportResult(');
  const end = source.indexOf('\nfunction ', start + 1);
  const context = vm.createContext({
    stripControls: value => value.replace(/[\u0000-\u001f]/g, ''),
    safeCaseUrl: value => value.startsWith('https://') ? value : '#',
    exportProfile: () => null, exportEvidence: () => null, exportProvenance: () => null,
    captureHonestyFields: () => ({}),
  });
  vm.runInContext(source.slice(start, end), context);
  const result = context.exportResult({
    name: 'Synthetic manual', lane: 'manual', status: 'unknown', outcome: 'unknown',
    attempted: true, attemptedAt: '2027-01-01T00:00:00Z', statusCode: 200,
    finalUrl: 'https://example.test/alice', url: 'https://example.test/alice',
    reason: 'Control also matched\u0000', sourceNeedsFix: true, privateExtra: 'not exported',
    marker: 'manual_identity_marker', identityMarker: 'json_exact_handle',
  });
  assert.equal(result.lane, 'manual');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.attempted, true);
  assert.equal(result.attemptedAt, '2027-01-01T00:00:00Z');
  assert.equal(result.finalUrl, 'https://example.test/alice');
  assert.equal(result.reason, 'Control also matched');
  assert.equal(result.sourceNeedsFix, true);
  assert.equal(result.marker, 'manual_identity_marker');
  assert.equal(result.identityMarker, 'json_exact_handle');
  assert.equal(result.privateExtra, undefined);
  assert.equal(context.exportResult({ finalUrl: 'javascript:alert(1)' }).finalUrl, null);
});
