'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { analyzePilot, exactBinomialInterval } = require('../lib/engine-pilot-report');
const { createLedger, initializeLedger, opaqueHostKey } = require('../lib/engine-ledger');

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-pilot-report-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  const eventsPath = path.join(directory, 'events.jsonl');
  const resultsPath = path.join(directory, 'results.json');
  initializeLedger(ledgerPath);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, ledgerPath, eventsPath, resultsPath };
}

function addOutcome(ledger, {
  attemptId, hostKey, engineId, statusClass, statusCode, slot,
}) {
  const runId = `run-${engineId}`;
  const instanceId = `private-host-${slot}`;
  const common = {
    runId,
    instanceId,
    engineId,
    operation: 'search',
    round: 0,
    controlSlot: slot,
    hostKey,
  };
  const id = ledger.startAttempt(common);
  ledger.finishAttempt({
    ...common,
    attemptId: id,
    statusClass,
    statusCode,
  });
  return id;
}

test('exact interval uses Clopper-Pearson bounds', () => {
  const interval = exactBinomialInterval(1, 2);
  assert.equal(interval.method, 'Clopper-Pearson exact binomial');
  assert.ok(Math.abs(interval.lower - 0.0125791170934) < 1e-9);
  assert.ok(Math.abs(interval.upper - 0.987420882907) < 1e-9);
  assert.equal(exactBinomialInterval(0, 0), null);
  const pilot = exactBinomialInterval(3, 17);
  assert.ok(pilot.lower > 0.03 && pilot.lower < 0.04);
  assert.ok(pilot.upper > 0.43 && pilot.upper < 0.44);
});

test('report aggregates pass rates, block rates, host loads and caps without identifiers', t => {
  const files = setup(t);
  const ledger = createLedger(files.ledgerPath, {
    attemptCap: 20,
    maxTotalPerDay: 20,
    maxPerInstance: 100,
    maxPerHost: 100,
    minSpacingMs: 0,
  });
  const discourseHost = opaqueHostKey('private-discourse.example');
  const xenforoHost = opaqueHostKey('private-xenforo.example');
  addOutcome(ledger, {
    hostKey: discourseHost, engineId: 'discourse-json',
    statusClass: '2xx', statusCode: 200, slot: 0,
  });
  addOutcome(ledger, {
    hostKey: discourseHost, engineId: 'discourse-json',
    statusClass: 'rate_limited', statusCode: 429, slot: 1,
  });
  addOutcome(ledger, {
    hostKey: xenforoHost, engineId: 'xenforo',
    statusClass: 'blocked', statusCode: 403, slot: 0,
  });
  fs.writeFileSync(files.eventsPath, `${JSON.stringify({
    eventType: 'local_failure',
    attemptsCharged: 2,
    host: 'private-unreachable.example',
    handle: 'private-handle',
  })}\n`);
  fs.writeFileSync(files.resultsPath, JSON.stringify({
    instances: [
      { engineId: 'discourse-json', status: 'passed' },
      { engineId: 'discourse-json', status: 'failed', failureClass: 'marker_failure' },
      { engineId: 'discourse-json', status: 'held', failureClass: 'robots' },
      { engineId: 'xenforo', status: 'passed' },
    ],
  }));

  const report = analyzePilot({
    ledgerPath: files.ledgerPath,
    eventsPath: files.eventsPath,
    resultsPath: files.resultsPath,
    cap: 10,
  });
  const discourse = report.candidates.find(engine => engine.engine === 'discourse-json');
  assert.equal(report.attemptAccounting.ledgerAttempts, 3);
  assert.equal(report.attemptAccounting.chargedOutsideLedger, 2);
  assert.equal(report.attemptAccounting.totalCharged, 5);
  assert.equal(report.attemptAccounting.remaining, 5);
  assert.equal(report.attemptAccounting.withinCap, true);
  assert.deepEqual(report.hostLoad, {
    distinctHosts: 2,
    attemptsWithoutHostKey: 0,
    maxAttemptsOnOneHost: 2,
    currentRolling30DayMax: 2,
    hostsOverCurrentRollingLimit: 0,
    loadHistogram: [{ attempts: 1, hosts: 1 }, { attempts: 2, hosts: 1 }],
  });
  assert.equal(discourse.passed, 1);
  assert.equal(discourse.failed, 1);
  assert.equal(discourse.held, 1);
  assert.equal(discourse.passRateAmongTested, 0.5);
  assert.equal(discourse.screeningInclusiveYield, 1 / 3);
  assert.deepEqual(discourse.failureClasses, { marker_failure: 1, robots: 1 });
  assert.equal(discourse.forecast[0].admittedTarget, 226);
  assert.equal(discourse.forecast[1].admittedTarget, 950);
  assert.ok(report.blockRates.find(row =>
    row.engineId === 'discourse-json' && row.egressPath === 'free').blockRate === 0.5);

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('private-discourse.example'), false);
  assert.equal(serialized.includes('private-xenforo.example'), false);
  assert.equal(serialized.includes('private-unreachable.example'), false);
  assert.equal(serialized.includes('private-handle'), false);
  assert.equal(serialized.includes(discourseHost), false);
  assert.equal(report.privacy.identifiersOmitted, true);
});

test('report flags cap overrun and unreconciled ledgers', t => {
  const files = setup(t);
  const ledger = createLedger(files.ledgerPath, { attemptCap: 5, maxTotalPerDay: 5 });
  addOutcome(ledger, {
    hostKey: opaqueHostKey('private-host.example'),
    engineId: 'discourse-json',
    statusClass: '2xx',
    statusCode: 200,
    slot: 0,
  });
  ledger.startAttempt({
    runId: 'pending-run',
    instanceId: 'private-host-pending',
    engineId: 'discourse-json',
    operation: 'search',
    round: 0,
    controlSlot: 1,
  });
  fs.writeFileSync(files.eventsPath, `${JSON.stringify({
    eventType: 'local_failure',
    attemptsCharged: 2,
  })}\n`);
  const report = analyzePilot({
    ledgerPath: files.ledgerPath,
    eventsPath: files.eventsPath,
    cap: 3,
  });
  assert.equal(report.attemptAccounting.withinCap, false);
  assert.equal(report.attemptAccounting.overBy, 1);
  assert.equal(report.attemptAccounting.reconciliation.pending, 1);
  assert.equal(report.attemptAccounting.reconciliation.reconciled, false);
});

test('report defaults to the 100-attempt rolling host limit', t => {
  const files = setup(t);
  const now = Date.now();
  const ledger = createLedger(files.ledgerPath, {
    minSpacingMs: 0, maxPerInstance: 101, maxPerHost: 101, now: () => now,
  });
  const hostKey = opaqueHostKey('report.invalid');
  const add = () => addOutcome(ledger, {
    hostKey, engineId: 'discourse-json', statusClass: '2xx', statusCode: 200, slot: 0,
  });
  for (let i = 0; i < 100; i++) add();
  const report = () => analyzePilot({ ledgerPath: files.ledgerPath, cap: 100, now });
  assert.equal(report().hostLoad.hostsOverCurrentRollingLimit, 0);
  add();
  assert.equal(report().hostLoad.hostsOverCurrentRollingLimit, 1);
});

test('report rejects identifier-bearing class and engine fields', t => {
  const files = setup(t);
  fs.writeFileSync(files.resultsPath, JSON.stringify({
    instances: [{ engine: 'discourse-json', status: 'failed', failureClass: 'secret.example' }],
  }));
  assert.throws(() => analyzePilot({ ledgerPath: files.ledgerPath, resultsPath: files.resultsPath, cap: 10 }),
    /recognized failureClass/);
  fs.writeFileSync(files.resultsPath, JSON.stringify({
    instances: [{ engine: 'secret.example', status: 'passed' }],
  }));
  assert.throws(() => analyzePilot({ ledgerPath: files.ledgerPath, resultsPath: files.resultsPath, cap: 10 }),
    /unsupported engine/);
});

test('incomplete batches do not produce a screening-inclusive forecast', t => {
  const files = setup(t);
  fs.writeFileSync(files.resultsPath, JSON.stringify({
    instances: [
      { engine: 'discourse-json', status: 'passed' },
      { engine: 'discourse-json', status: 'pending' },
    ],
  }));
  const [engine] = analyzePilot({ ledgerPath: files.ledgerPath, resultsPath: files.resultsPath, cap: 10 }).candidates;
  assert.equal(engine.screeningInclusiveYield, null);
  assert.equal(engine.forecast[0].candidatesNeededAtObservedYield, null);
});

test('cap compliance is unknown without an external attempts log', t => {
  const files = setup(t);
  const report = analyzePilot({ ledgerPath: files.ledgerPath, cap: 60 });
  assert.equal(report.attemptAccounting.totalCharged, 0);
  assert.equal(report.attemptAccounting.withinCap, null);
  assert.equal(report.attemptAccounting.remaining, null);
  assert.equal(report.attemptAccounting.totalIsLowerBound, true);
  assert.equal(report.attemptAccounting.externalAttemptsLogProvided, false);
  assert.equal(report.candidates, null);
});

test('batch reports use the shared ledger for host load and conservatively account for prior attempts', t => {
  const files = setup(t);
  const hostKey = opaqueHostKey('private-host.example');
  const historical = createLedger(files.ledgerPath, { minSpacingMs: 0 });
  addOutcome(historical, {
    hostKey, engineId: 'discourse-json', statusClass: '2xx', statusCode: 200, slot: 0,
  });
  const batch = createLedger(files.ledgerPath, {
    minSpacingMs: 0, batch: { id: 'phase4-b1', cap: 60, priorAttempts: 2 },
  });
  addOutcome(batch, {
    hostKey, engineId: 'discourse-json', statusClass: 'rate_limited', statusCode: 429, slot: 1,
  });
  fs.writeFileSync(files.eventsPath, `${JSON.stringify({ eventType: 'local_failure', attemptsCharged: 1 })}\n`);
  const args = { ledgerPath: files.ledgerPath, eventsPath: files.eventsPath, cap: 60, batchId: 'phase4-b1' };
  let report = analyzePilot(args);
  assert.equal(report.attemptAccounting.ledgerAttempts, 1);
  assert.equal(report.attemptAccounting.reservedPriorAttempts, 2);
  assert.equal(report.attemptAccounting.totalCharged, 3);
  assert.equal(report.attemptAccounting.withinCap, null);
  assert.equal(report.hostLoad.maxAttemptsOnOneHost, 2);
  assert.equal(report.statusCounts[0].http200, 0);
  assert.equal(report.statusCounts[0].http429, 1);

  fs.writeFileSync(files.eventsPath, `${JSON.stringify({ eventType: 'local_failure', attemptsCharged: 2 })}\n`);
  report = analyzePilot(args);
  assert.equal(report.attemptAccounting.totalCharged, 3);
  assert.equal(report.attemptAccounting.withinCap, null);
  assert.throws(() => analyzePilot({ ...args, cap: 61 }), /recorded cap/);
  assert.throws(() => analyzePilot({ ...args, batchId: 'missing' }), /Batch is missing/);
});

test('batch reports validate a shared observation log and aggregate only the selected batch', t => {
  const files = setup(t);
  const hostKey = opaqueHostKey('private-host.example');
  const batch = id => createLedger(files.ledgerPath, {
    minSpacingMs: 0, batch: { id, cap: 10, priorAttempts: 0, diagnosticReserve: 2 },
  });
  const add = ledger => addOutcome(ledger, {
    hostKey, engineId: 'discourse-json', statusClass: '2xx', statusCode: 200, slot: 0,
  });
  const first = add(batch('b1'));
  const second = add(batch('b2'));
  const observation = attemptId => ({
    attemptId, networkPath: 'local', pageKind: 'primary',
    classification: { type: 'clean_found', rule: 'classifier_found' },
  });
  const observationsPath = path.join(files.directory, 'observations.jsonl');
  fs.writeFileSync(observationsPath, [observation(first), observation(second)]
    .map(record => JSON.stringify(record)).join('\n'));
  const options = { ledgerPath: files.ledgerPath, observationsPath, cap: 10, batchId: 'b1' };
  const report = analyzePilot(options);
  assert.equal(report.observations.observedAttempts, 1);
  assert.equal(report.observations.ledgerAttemptsWithoutObservation, 0);
  assert.equal(report.attemptAccounting.diagnosticReserve, 2);
  assert.deepEqual(report.attemptAccounting.purposes, { search: 1 });
  fs.appendFileSync(observationsPath, `\n${JSON.stringify(observation('unmatched'))}`);
  assert.throws(() => analyzePilot(options), /Invalid or unmatched/);
});
