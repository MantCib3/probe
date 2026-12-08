'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLedger, initializeLedger, opaqueHostKey, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { importHistory, prepareHistory } = require('../lib/engine-pilot-history');

const ROOT = path.resolve(__dirname, '..');

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-history-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledgerPath = path.join(directory, 'shared.jsonl');
  const pilotLedgerPath = path.join(directory, 'prior-b1.jsonl');
  const attestationPath = path.join(directory, 'attestation.json');
  initializeLedger(ledgerPath);
  initializeLedger(pilotLedgerPath);
  const pilot = createLedger(pilotLedgerPath, { minSpacingMs: 0 });
  for (let index = 0; index < 11; index++) {
    const request = {
      runId: `prior-${index}`, instanceId: `prior-site-${index}`, engineId: 'discourse-json',
      operation: 'positive', round: 1, controlSlot: 0,
      hostKey: opaqueHostKey(`prior-${index}.invalid`),
    };
    const attemptId = pilot.startAttempt(request);
    pilot.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  }
  const logs = [];
  for (const [fileName, count] of [
    ['phase-2b-final-request-log.json', 396],
    ['phase-2b-request-log.json', 650],
    ['phase-2b-rerun-request-log.json', 650],
    ['phase-3a-request-log.json', 199],
  ]) {
    const requests = Array.from({ length: count }, (_, index) => {
      const timestamp = new Date(Date.UTC(2026, 11, 6, 1, 0, index)).toISOString();
      const pending = fileName === 'phase-3a-request-log.json' && index === count - 1;
      return {
        timestamp, timestampCompleted: timestamp, host: 'history.invalid',
        url: `https://history.invalid/item/${index}`, method: 'GET', instanceId: `instance-${index}`,
        outcome: pending ? 'pending' : fileName.includes('first') || fileName.includes('rerun')
          ? 'network_error' : 'http_200',
        purpose: index === 0 ? 'robots_read' : 'battery_round_1_positive',
        status: pending ? null : fileName.includes('first') || fileName.includes('rerun') ? null : 200,
      };
    });
    const file = path.join(directory, fileName);
    fs.writeFileSync(file, JSON.stringify({ requests }));
    logs.push(file);
  }
  return { directory, ledgerPath, pilotLedgerPath, attestationPath, logs };
}

test('history import charges audited request records and prior B1 attempts without retaining identifiers', t => {
  const state = setup(t);
  const firstSource = JSON.parse(fs.readFileSync(state.logs[0], 'utf8'));
  firstSource.requests[0].url = firstSource.requests[0].url.replace('https:', 'http:');
  fs.writeFileSync(state.logs[0], JSON.stringify(firstSource));
  const result = importHistory({
    files: state.logs, pilotLedgerPath: state.pilotLedgerPath, ledgerPath: state.ledgerPath,
    attestationPath: state.attestationPath, roots: [ROOT, path.dirname(ROOT)],
  });
  assert.deepEqual(result, { sources: 5, records: 1906, imported: 1906 });
  const events = readLedger(state.ledgerPath);
  assert.equal(reconcileLedger(events).reconciled, true);
  assert.equal(events.filter(event => event.eventType === 'attempt').length, 1906);
  assert.equal(events.filter(event => event.eventType === 'outcome' &&
    event.statusClass === 'local_failure').length, 1);
  assert.ok(events.some(event => event.eventType === 'attempt' &&
    event.hostKey === opaqueHostKey('history.invalid')));
  const attestation = JSON.parse(fs.readFileSync(state.attestationPath, 'utf8'));
  assert.equal(attestation.attemptIds.length, 1906);
  assert.equal(JSON.stringify(attestation).includes('history.invalid'), false);
  assert.deepEqual(importHistory({
    files: state.logs, pilotLedgerPath: state.pilotLedgerPath, ledgerPath: state.ledgerPath,
    attestationPath: state.attestationPath, roots: [ROOT, path.dirname(ROOT)],
  }), { sources: 5, records: 1906, imported: 0 });
});

test('history import rejects a missing audited log or unresolved/invalid record', t => {
  const state = setup(t);
  assert.throws(() => prepareHistory(state.logs.slice(1), [ROOT, path.dirname(ROOT)]), /four audited/);
  const invalid = path.join(state.directory, 'phase-3a-request-log.json');
  const document = JSON.parse(fs.readFileSync(invalid, 'utf8'));
  document.requests[0].url = 'https://other.invalid/private';
  fs.writeFileSync(invalid, JSON.stringify(document));
  assert.throws(() => prepareHistory(state.logs, [ROOT, path.dirname(ROOT)]), /consistent timestamp, host, or method/);
  assert.throws(() => importHistory({
    files: state.logs, pilotLedgerPath: state.pilotLedgerPath, ledgerPath: state.ledgerPath,
    attestationPath: state.attestationPath, roots: [ROOT, path.dirname(ROOT)],
  }), /consistent timestamp, host, or method/);
});

test('history import rejects credentials and nonstandard ports for HTTP records', t => {
  const state = setup(t);
  const file = state.logs[0];
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  document.requests[0].url = 'http://user:pass@history.invalid/item/0';
  fs.writeFileSync(file, JSON.stringify(document));
  assert.throws(() => prepareHistory(state.logs, [ROOT, path.dirname(ROOT)]), /public HTTP\(S\)/);

  document.requests[0].url = 'http://history.invalid:8080/item/0';
  fs.writeFileSync(file, JSON.stringify(document));
  assert.throws(() => prepareHistory(state.logs, [ROOT, path.dirname(ROOT)]), /public HTTP\(S\)/);
});
