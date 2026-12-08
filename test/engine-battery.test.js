'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createBatteryPlan, evaluateBattery, runBatteryRound } = require('../lib/engine-battery');
const { createBatteryTransport } = require('../lib/engine-battery-transport');
const {
  blockRateSummary,
  createLedger,
  initializeLedger,
  readLedger,
  reconcileLedger,
} = require('../lib/engine-ledger');

const positives = Array.from({ length: 5 }, (_, index) => ({
  id: `positive-${index + 1}`,
  handle: `positive-handle-${index + 1}`,
  path: `/u/positive-${index + 1}.json`,
  independentlyVerified: index < 2,
}));
const negatives = Array.from({ length: 3 }, (_, index) => ({
  id: `negative-${index + 1}`,
  handle: `high-entropy-negative-${index + 1}`,
  path: `/u/high-entropy-negative-${index + 1}.json`,
  kind: 'high-entropy',
}));
const edgeProbe = { id: 'edge', handle: 'edge-handle', path: '/u/edge-handle.json' };
const fixtureEvidence = {
  sourceDerivedSoft404: {
    sourceDerived: true,
    sanitized: true,
    sha256: 'a'.repeat(64),
    statusCode: 200,
    status: 'unknown',
    capturedAt: '2026-12-06T10:00:00.000Z',
  },
  blockedResponses: [
    { kind: 'http', statusCode: 403, status: 'blocked' },
    { kind: 'http', statusCode: 429, status: 'blocked' },
    { kind: 'http', statusCode: 500, status: 'unknown' },
    { kind: 'challenge', statusCode: 200, status: 'blocked' },
  ],
  redirect: { statusCode: 302, status: 'unknown', identityLost: true },
  identityMarkerByteOffset: 128,
  readLimitBytes: 32768,
};

function tempLedger(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-battery-'));
  const file = path.join(directory, 'ledger.jsonl');
  initializeLedger(file);
  t.after(() => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  return file;
}

test('battery plan allocates 2+2+1 positives, three negatives per round, and one excluded edge probe', () => {
  const plan = createBatteryPlan(positives, negatives, edgeProbe);
  assert.deepEqual(plan.rounds.map(round => round.checks.filter(check => check.role === 'positive' && !check.final).length), [2, 2, 1]);
  assert.deepEqual(plan.rounds.map(round => round.checks.filter(check => check.role === 'negative').length), [3, 3, 3]);
  assert.equal(plan.rounds.flatMap(round => round.checks).filter(check => check.final).length, 3);
  assert.equal(plan.edgeProbe.role, 'edge');
  assert.throws(() => createBatteryPlan(positives.slice(0, 4), negatives, edgeProbe), /five known positives/);
  const verifiedOutsidePlan = positives.map(control => ({ ...control, independentlyVerified: false }))
    .concat([
      { ...positives[0], id: 'extra-verified-1', handle: 'extra-verified-handle-1', independentlyVerified: true },
      { ...positives[1], id: 'extra-verified-2', handle: 'extra-verified-handle-2', independentlyVerified: true },
    ]);
  assert.throws(() => createBatteryPlan(verifiedOutsidePlan, negatives, edgeProbe), /two independently verified/);
  assert.throws(() => createBatteryPlan([
    ...positives.slice(0, 4),
    { ...positives[4], handle: positives[0].handle },
  ], negatives, edgeProbe), /unique ids, private handles/);
});

test('found-only battery runner logs attempts before transport, enforces robots and minimum spacing', async t => {
  const file = tempLedger(t);
  let time = Date.parse('2026-12-06T09:00:00.000Z');
  const ledger = createLedger(file, {
    attemptCap: 300,
    now: () => time,
  });
  const plan = createBatteryPlan(positives, negatives, edgeProbe);
  const robotsPolicy = {
    instanceId: 'forum-one',
    origin: 'https://forum.example.test',
    checkedAt: new Date(time - 1000).toISOString(),
    expiresAt: new Date(time + 24 * 60 * 60 * 1000 - 1000).toISOString(),
    redirected: false,
    rules: [],
  };
  const results = [];
  let lastTransportAt = null;
  const transport = async (control, options) => {
    assert.equal(options.allowRedirects, false);
    assert.equal(options.retryLimit, 0);
    if (lastTransportAt !== null) assert.ok(time - lastTransportAt >= 1000);
    lastTransportAt = time;
    const status = options.role === 'positive' ? 'found' : options.role === 'negative' ? 'unknown' : 'unknown';
    return { status, statusCode: options.role === 'negative' ? 404 : 200 };
  };
  for (let round = 1; round <= 3; round++) {
    if (round > 1) time += 60 * 60 * 1000;
    const result = await runBatteryRound({
      instanceId: 'forum-one',
      engineId: 'discourse-json',
      mode: 'found-only',
      round,
      plan,
      robotsPolicy,
      previousRoundAt: round > 1 ? new Date(time - 60 * 60 * 1000).toISOString() : null,
      ledger,
      runId: 'pilot-one',
      attemptCap: 300,
      transport,
      now: () => time,
      wait: async delay => { time += delay; },
    });
    assert.equal(result.status, 'complete');
    results.push(...result.results);
  }
  assert.equal(ledger.recentAttemptCount('forum-one', 'pilot-one'), 18);
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, 18);
  assert.ok(readLedger(file).every(event => !Object.hasOwn(event, 'handle') && !Object.hasOwn(event, 'url')));
  assert.deepEqual(reconcileLedger(readLedger(file)), {
    attempts: 18,
    outcomes: 18,
    pending: 0,
    duplicateAttempts: 0,
    duplicateOutcomes: 0,
    orphanOutcomes: 0,
    reconciled: true,
  });
  const evaluated = evaluateBattery({
    mode: 'found-only',
    positiveControls: positives,
    negativeControls: negatives,
    plan,
    results,
    roundsAt: [
      '2026-12-06T09:00:00.000Z',
      '2026-12-06T10:00:00.000Z',
      '2026-12-06T11:00:00.000Z',
    ],
    fixtureEvidence,
    now: Date.parse('2026-12-06T11:00:00.000Z'),
  });
  assert.equal(evaluated.passed, true);
  assert.equal(evaluated.finalPositiveRechecks, 3);
  assert.equal(evaluated.batterySpecSha256.length, 64);
  assert.equal(evaluated.batteryScriptSha256.length, 64);
  assert.equal(evaluated.knownPositiveCount, 5);
  assert.equal(blockRateSummary(readLedger(file))[0].blockRate, 0);
  const hard404 = evaluateBattery({
    mode: 'found-only', positiveControls: positives, negativeControls: negatives,
    plan, results, roundsAt: [
      '2026-12-06T09:00:00.000Z', '2026-12-06T10:00:00.000Z', '2026-12-06T11:00:00.000Z',
    ], fixtureEvidence: {
      sourceDerivedHard404: {
        sourceDerived: true, sanitized: true, sha256: 'b'.repeat(64),
        statusCode: 404, status: 'unknown', positiveStatusCode: 200, positiveStatus: 'found',
        capturedAt: '2026-12-06T10:00:00.000Z',
      },
      identityMarkerByteOffset: 128, readLimitBytes: 32768,
    }, now: Date.parse('2026-12-06T11:00:00.000Z'),
  });
  assert.equal(hard404.passed, true);
  const withoutFixtures = evaluateBattery({
    mode: 'found-only', positiveControls: positives, negativeControls: negatives,
    plan, results, roundsAt: [
      '2026-12-06T09:00:00.000Z', '2026-12-06T10:00:00.000Z', '2026-12-06T11:00:00.000Z',
    ], now: Date.parse('2026-12-06T11:00:00.000Z'),
  });
  assert.equal(withoutFixtures.passed, false);
  assert.ok(withoutFixtures.failures.includes('fixture_evidence_missing_or_invalid'));
});

test('battery stays held before any request when robots policy is missing, stale, or disallows a path', async t => {
  const file = tempLedger(t);
  const plan = createBatteryPlan(positives, negatives, edgeProbe);
  const ledger = createLedger(file, { attemptCap: 300 });
  let requests = 0;
  const common = {
    instanceId: 'forum-one',
    engineId: 'xenforo',
    mode: 'full',
    round: 1,
    plan,
    ledger,
    runId: 'pilot-two',
    attemptCap: 300,
    transport: async () => { requests++; return { status: 'found', statusCode: 200 }; },
  };
  const stale = await runBatteryRound({
    ...common,
    robotsPolicy: {
      instanceId: 'forum-one',
      origin: 'https://forum.example.test',
      checkedAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-08T00:00:00.000Z',
      redirected: false,
      rules: [],
    },
  });
  assert.equal(stale.status, 'held');
  const disallowed = await runBatteryRound({
    ...common,
    robotsPolicy: {
      instanceId: 'forum-one',
      origin: 'https://forum.example.test',
      checkedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 1000).toISOString(),
      redirected: false,
      rules: [{ allow: false, path: '/u/positive-1' }],
    },
  });
  assert.equal(disallowed.status, 'held');
  assert.equal(requests, 0);
  assert.equal(readLedger(file).length, 0);
});

test('operator pause stops the battery before its next request', async t => {
  const file = tempLedger(t);
  let time = Date.parse('2026-12-06T09:00:00.000Z');
  let paused = false;
  const ledger = createLedger(file, { attemptCap: 20, now: () => time });
  const result = await runBatteryRound({
    instanceId: 'forum-one', engineId: 'discourse-json', mode: 'found-only',
    round: 1, plan: createBatteryPlan(positives, negatives, edgeProbe), ledger,
    runId: 'pause-test', attemptCap: 20,
    robotsPolicy: {
      instanceId: 'forum-one', origin: 'https://forum.invalid',
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60000).toISOString(), redirected: false, rules: [],
    },
    isPaused: () => paused,
    transport: async () => { paused = true; return { status: 'found', statusCode: 200 }; },
    now: () => time, wait: async delay => { time += delay; },
  });
  assert.equal(result.reason, 'operator_paused');
  assert.equal(reconcileLedger(readLedger(file)).attempts, 1);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});

test('resuming a round skips ledger-backed completed checks', async t => {
  const file = tempLedger(t);
  let time = Date.now();
  let paused = false;
  const sent = [];
  const ledger = createLedger(file, { attemptCap: 20, now: () => time });
  const common = {
    instanceId: 'forum-one', engineId: 'discourse-json', mode: 'found-only',
    round: 1, plan: createBatteryPlan(positives, negatives, edgeProbe), ledger,
    runId: 'resume-test', attemptCap: 20,
    robotsPolicy: {
      instanceId: 'forum-one', origin: 'https://forum.invalid',
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60000).toISOString(), redirected: false, rules: [],
    },
    isPaused: () => paused,
    transport: async (_, options) => {
      sent.push(options.controlSlot);
      paused = sent.length === 1;
      return { status: options.role === 'positive' ? 'found' : 'unknown', statusCode: 200 };
    },
    now: () => time, wait: async delay => { time += delay; },
  };
  const first = await runBatteryRound(common);
  assert.equal(first.reason, 'operator_paused');
  paused = false;
  const resumed = await runBatteryRound({
    ...common, completedResults: first.results, verifyCompleted: () => true,
  });
  assert.equal(resumed.status, 'complete');
  assert.equal(sent.filter(slot => slot === sent[0]).length, 1);
  assert.equal(resumed.results.length, common.plan.rounds[0].checks.length + 1);
  await assert.rejects(() => runBatteryRound({ ...common, verifyCompleted: () => true,
    completedResults: [{ ...first.results[0], statusCode: 999 }] }), /does not match the ledger/);
  await assert.rejects(() => runBatteryRound({ ...common, completedResults: first.results }),
    /verified private evidence/);
});

test('battery local setup failure is captured and charged before stopping', async t => {
  const file = tempLedger(t);
  const time = Date.now();
  const ledger = createLedger(file, { attemptCap: 20, now: () => time });
  let captures = 0;
  const transport = createBatteryTransport({}, () => { throw new Error('invalid control'); },
    ({ capture }) => {
      captures++;
      assert.equal(capture.errorCode, 'local_failure');
      assert.deepEqual(readLedger(file).map(event => event.eventType), ['attempt']);
    });
  await assert.rejects(() => runBatteryRound({
    instanceId: 'forum-one', engineId: 'discourse-json', mode: 'found-only',
    round: 1, plan: createBatteryPlan(positives, negatives, edgeProbe), ledger,
    runId: 'local-failure-test', attemptCap: 20, transport, now: () => time,
    robotsPolicy: {
      instanceId: 'forum-one', origin: 'https://forum.invalid',
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60000).toISOString(), redirected: false, rules: [],
    },
  }), error => error.code === 'PILOT_LOCAL_FAILURE');
  assert.equal(captures, 1);
  assert.equal(readLedger(file)[1].statusClass, 'local_failure');
});

test('capture persistence failure holds the charged battery attempt', async t => {
  const file = tempLedger(t);
  const time = Date.now();
  const ledger = createLedger(file, { attemptCap: 20, now: () => time });
  let requests = 0;
  await assert.rejects(() => runBatteryRound({
    instanceId: 'forum-one', engineId: 'discourse-json', mode: 'found-only',
    round: 1, plan: createBatteryPlan(positives, negatives, edgeProbe), ledger,
    runId: 'capture-failure', attemptCap: 20,
    robotsPolicy: {
      instanceId: 'forum-one', origin: 'https://forum.invalid',
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60000).toISOString(), redirected: false, rules: [],
    },
    transport: async () => {
      requests++;
      throw Object.assign(new Error('capture failed'), { code: 'PILOT_CAPTURE_FAILED' });
    },
    now: () => time,
  }), error => error.code === 'PILOT_CAPTURE_FAILED');
  assert.equal(requests, 1);
  assert.equal(reconcileLedger(readLedger(file)).pending, 1);
});

test('found-only battery records consistent network errors without retrying', async t => {
  const file = tempLedger(t);
  let time = Date.parse('2026-12-06T09:00:00.000Z');
  const ledger = createLedger(file, { attemptCap: 20, now: () => time });
  const plan = createBatteryPlan(positives, negatives, edgeProbe);
  const result = await runBatteryRound({
    instanceId: 'forum-one',
    engineId: 'discourse-json',
    mode: 'found-only',
    round: 1,
    plan,
    robotsPolicy: {
      instanceId: 'forum-one',
      origin: 'https://forum.example.test',
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    ledger,
    runId: 'network-errors',
    attemptCap: 20,
    transport: async (_control, options) => {
      if (options.role === 'negative') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return { status: options.role === 'positive' ? 'found' : 'unknown', statusCode: 200 };
    },
    now: () => time,
    wait: async delay => { time += delay; },
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.results.filter(item => item.role === 'negative' && item.status === 'timeout').length, 3);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});
