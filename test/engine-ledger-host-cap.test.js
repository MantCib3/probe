'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  createLedger,
  initializeLedger,
  opaqueHostKey,
  readLedger,
  reconcileLedger,
} = require('../lib/engine-ledger');

test('engine ledger enforces rolling hostname limits without persisting hostnames', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-host-cap-'));
  const file = path.join(directory, 'ledger.jsonl');
  initializeLedger(file);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  let time = Date.parse('2026-12-06T12:00:00.000Z');
  const ledger = createLedger(file, {
    maxPerInstance: 100,
    maxPerHost: 2,
    now: () => time,
  });
  const hostKey = opaqueHostKey('Forum.Example.Test.');
  assert.equal(hostKey, opaqueHostKey('forum.example.test'));
  const first = ledger.startAttempt({
    runId: 'host-cap',
    instanceId: 'forum-one',
    engineId: 'discourse-json',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    hostKey,
  });
  ledger.finishAttempt({
    attemptId: first,
    runId: 'host-cap',
    instanceId: 'forum-one',
    engineId: 'discourse-json',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    statusClass: '2xx',
    statusCode: 200,
    hostKey,
  });
  assert.throws(() => ledger.startAttempt({
    runId: 'host-cap',
    instanceId: 'forum-two',
    engineId: 'xenforo',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    hostKey,
  }), /hostname spacing limit/);
  time += 1000;
  const second = ledger.startAttempt({
    runId: 'host-cap',
    instanceId: 'forum-two',
    engineId: 'xenforo',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    hostKey,
  });
  ledger.finishAttempt({
    attemptId: second,
    runId: 'host-cap',
    instanceId: 'forum-two',
    engineId: 'xenforo',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    statusClass: '2xx',
    statusCode: 200,
    hostKey,
  });
  time += 1000;
  assert.throws(() => ledger.startAttempt({
    runId: 'host-cap',
    instanceId: 'forum-three',
    engineId: 'xenforo',
    operation: 'robots',
    round: 0,
    controlSlot: 0,
    hostKey,
  }), /hostname request limit/);
  const contents = fs.readFileSync(file, 'utf8');
  assert.equal(contents.includes('forum.example.test'), false);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});


test('default rolling limits allow 100 attempts per instance and host, not 101', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-default-cap-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ledger.jsonl');
  initializeLedger(file);
  let time = Date.parse('2026-12-06T12:00:00.000Z');
  const ledger = createLedger(file, { minSpacingMs: 0, now: () => time });
  const hostKey = opaqueHostKey('host.invalid');
  const request = { runId: 'boundary', instanceId: 'one', engineId: 'discourse-json',
    operation: 'robots', round: 0, controlSlot: 0, hostKey };
  for (let i = 0; i < 100; i++) {
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  }
  assert.throws(() => ledger.startAttempt(request), /host request limit \(100\)/);
  assert.throws(() => ledger.startAttempt({ ...request, instanceId: 'two' }), /hostname request limit \(100\)/);
  time += 30 * 24 * 60 * 60 * 1000 + 1;
  assert.doesNotThrow(() => ledger.startAttempt(request));
});
