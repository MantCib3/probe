'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  PENDING_ATTEMPT_MAX_AGE_MS,
  createLedger,
  initializeLedger,
  readLedger,
  reconcileLedger,
} = require('../lib/engine-ledger');

function tempLedger(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-ledger-'));
  const file = path.join(directory, 'ledger.jsonl');
  t.after(() => {
    if (fs.existsSync(`${file}.lock`)) fs.unlinkSync(`${file}.lock`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  return { directory, file };
}

test('engine egress fails closed when a provisioned ledger is missing', t => {
  const { file } = tempLedger(t);
  const ledger = createLedger(file);
  assert.throws(() => ledger.startAttempt({
    runId: 'run-one', instanceId: 'forum-one', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0,
  }), /ledger is missing/);
  assert.equal(fs.existsSync(file), false);
});

test('ledger initialization never truncates history and pending outcomes are unreconciled', t => {
  const { file } = tempLedger(t);
  assert.equal(initializeLedger(file), true);
  assert.equal(initializeLedger(file), false);
  const start = Date.parse('2026-12-06T12:00:00.000Z');
  const ledger = createLedger(file, { now: () => start });
  ledger.startAttempt({
    runId: 'run-one', instanceId: 'forum-one', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0,
  });
  assert.equal(reconcileLedger(readLedger(file)).reconciled, false);

  const staleLedger = createLedger(file, { now: () => start + PENDING_ATTEMPT_MAX_AGE_MS + 1 });
  assert.throws(() => staleLedger.startAttempt({
    runId: 'run-two', instanceId: 'forum-two', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0,
  }), /stale pending outcome/);
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, 1);
});

test('ledger retries short lock contention and fails closed on a persistent lock', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const ledger = createLedger(file);
  const lockPath = `${file}.lock`;
  fs.writeFileSync(lockPath, 'stale');
  assert.throws(() => ledger.startAttempt({
    runId: 'run-one', instanceId: 'forum-one', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0,
  }), /ledger is locked/);
  assert.equal(readLedger(file).length, 0);
});
