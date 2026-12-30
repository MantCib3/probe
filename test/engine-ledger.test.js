'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const {
  EngineSpacingError,
  PENDING_ATTEMPT_MAX_AGE_MS,
  createLedger,
  initializeLedger,
  opaqueHostKey,
  recoverStaleAttempts,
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

test('spacing refusals report the remaining delay across both instance and hostname limits', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  let time = Date.parse('2026-12-06T12:00:00Z');
  const ledger = createLedger(file, { now: () => time });
  const request = {
    runId: 'spacing', instanceId: 'one', engineId: 'xenforo',
    operation: 'search', round: 0, controlSlot: 0, hostKey: opaqueHostKey('one.example.test'),
  };
  const record = fields => {
    const attemptId = ledger.startAttempt(fields);
    ledger.finishAttempt({ ...fields, attemptId, statusClass: '2xx', statusCode: 200 });
  };
  record(request);
  time += 200;
  const otherHostKey = opaqueHostKey('two.example.test');
  record({ ...request, instanceId: 'two', hostKey: otherHostKey });
  time += 400;
  assert.throws(() => ledger.startAttempt({ ...request, hostKey: otherHostKey }), error => {
    assert.ok(error instanceof EngineSpacingError);
    assert.match(error.message, /Engine host spacing limit \(1000 ms\) not met/);
    assert.equal(error.retryAfterMs, 600);
    return true;
  });
  assert.throws(() => ledger.startAttempt({ ...request, instanceId: 'three', hostKey: otherHostKey }), error => {
    assert.ok(error instanceof EngineSpacingError);
    assert.match(error.message, /Engine hostname spacing limit \(1000 ms\) not met/);
    assert.equal(error.retryAfterMs, 600);
    return true;
  });
  time += 599;
  assert.throws(() => ledger.startAttempt({ ...request, hostKey: otherHostKey }), EngineSpacingError);
  time++;
  record({ ...request, hostKey: otherHostKey });
  assert.equal(readLedger(file).length, 6);
});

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

test('attempt start and finish stay fast with a ledger containing thousands of events', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const timestamp = new Date(Date.now() - 1000).toISOString();
  const events = [];
  for (let index = 0; index < 3000; index++) {
    const attemptId = `seed-${index}`;
    const common = {
      attemptId, runId: `seed-run-${index}`, instanceId: `seed-instance-${index}`,
      engineId: 'discourse-json', egressPath: 'free', operation: 'search',
      round: 0, controlSlot: 0, timestamp, statusCode: 404,
    };
    events.push({ ...common, eventType: 'attempt', statusClass: 'pending' });
    events.push({ ...common, eventType: 'outcome', statusClass: '4xx' });
  }
  fs.writeFileSync(file, `${events.map(event => JSON.stringify(event)).join('\n')}\n`);

  let time = Date.now();
  const ledger = createLedger(file, {
    minSpacingMs: 0, maxPerInstance: 100, maxPerHost: 100, maxTotalPerDay: 10000,
    now: () => time++,
  });
  const started = process.hrtime.bigint();
  for (let index = 0; index < 40; index++) {
    const request = {
      runId: `perf-run-${index}`, instanceId: `perf-instance-${index}`,
      engineId: 'discourse-json', operation: 'search', round: 0, controlSlot: 0,
      hostKey: opaqueHostKey(`perf-${index}.example.test`),
    };
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({ ...request, attemptId, statusClass: '4xx', statusCode: 404 });
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 1500, `80 ledger updates took ${elapsedMs.toFixed(1)} ms`);
  assert.equal(readLedger(file).length, 6080);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});

test('stale recovery appends matching timeout outcomes without clearing live attempts or caps', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  let time = Date.parse('2026-12-06T12:00:00Z');
  const batch = { id: 'recovery-test', cap: 2, priorAttempts: 0 };
  const ledger = createLedger(file, { batch, minSpacingMs: 0, now: () => time });
  const fields = { runId: 'run-one', instanceId: 'forum-one', engineId: 'discourse-json',
    operation: 'search', round: 0, controlSlot: 0, hostKey: opaqueHostKey('forum.example.test') };
  const staleId = ledger.startAttempt(fields);
  time += PENDING_ATTEMPT_MAX_AGE_MS + 1;
  assert.throws(() => ledger.startAttempt({ ...fields, instanceId: 'forum-two' }), /stale pending/);
  assert.equal(recoverStaleAttempts(file, time), 1);
  const outcome = readLedger(file)[1];
  assert.equal(outcome.attemptId, staleId);
  assert.equal(outcome.batchId, batch.id);
  assert.equal(outcome.statusClass, 'timeout');
  const liveId = ledger.startAttempt({ ...fields, instanceId: 'forum-two' });
  assert.equal(recoverStaleAttempts(file, time), 0);
  assert.throws(() => ledger.startAttempt({ ...fields, instanceId: 'forum-three' }), /batch attempt cap/);
  ledger.finishAttempt({ ...fields, instanceId: 'forum-two', attemptId: liveId, statusClass: '2xx', statusCode: 200 });
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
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

test('batch cap includes prior attempts and survives restarts and rolling-window expiry', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  let time = Date.parse('2026-12-06T23:59:59.000Z');
  const batch = { id: 'phase4-b1', cap: 3, priorAttempts: 1 };
  const request = {
    runId: 'run-one', instanceId: 'forum-one', engineId: 'discourse-json',
    operation: 'robots', round: 0, controlSlot: 0,
  };
  let ledger = createLedger(file, { batch, now: () => time });
  let attemptId = ledger.startAttempt(request);
  ledger.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });

  time += 31 * 24 * 60 * 60 * 1000;
  ledger = createLedger(file, { batch, now: () => time });
  attemptId = ledger.startAttempt({ ...request, runId: 'run-two', instanceId: 'forum-two' });
  ledger.finishAttempt({
    ...request, runId: 'run-two', instanceId: 'forum-two',
    attemptId, statusClass: 'network_error', statusCode: 0,
  });
  assert.throws(() => ledger.startAttempt({ ...request, instanceId: 'forum-three' }), /batch attempt cap/);
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, 2);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});

test('batch configuration cannot be changed after the first reservation', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const batch = { id: 'phase4-b2', cap: 3, priorAttempts: 0 };
  const request = {
    runId: 'run-one', instanceId: 'forum-one', engineId: 'xenforo',
    operation: 'robots', round: 0, controlSlot: 0,
  };
  const ledger = createLedger(file, { batch });
  const attemptId = ledger.startAttempt(request);
  const changed = createLedger(file, { batch: { ...batch, cap: 4 } });
  assert.throws(() => changed.startAttempt({ ...request, instanceId: 'forum-two' }), /configuration changed/);
  assert.throws(() => changed.finishAttempt({
    ...request, attemptId, statusClass: '2xx', statusCode: 200,
  }), /does not match/);
  assert.equal(readLedger(file).length, 1);
  ledger.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});

test('batch reservations enforce one shared cap across competing processes', async t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const modulePath = require.resolve('../lib/engine-ledger');
  const script = `
    const { createLedger } = require(process.argv[1]);
    const ledger = createLedger(process.argv[2], {
      batch: { id: 'phase4-b2', cap: 1, priorAttempts: 0 }, minSpacingMs: 0
    });
    const fields = { runId: 'race', instanceId: process.argv[3], engineId: 'discourse-json',
      operation: 'robots', round: 0, controlSlot: 0 };
    function retryLock(action) {
      for (let retry = 0; ; retry++) {
        try { return action(); }
        catch (error) {
          if (!/ledger is locked/.test(error.message) || retry === 29) throw error;
        }
      }
    }
    try {
      const attemptId = retryLock(() => ledger.startAttempt(fields));
      retryLock(() => ledger.finishAttempt({ ...fields, attemptId, statusClass: '2xx', statusCode: 200 }));
      process.stdout.write('reserved');
    } catch (error) {
      if (!/batch attempt cap/.test(error.message)) throw error;
      process.stdout.write('capped');
    }
  `;
  const run = instanceId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, modulePath, file, instanceId]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
  });
  assert.deepEqual((await Promise.all([run('forum-one'), run('forum-two')])).sort(), ['capped', 'reserved']);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, 1);
});

test('batch cap charges robots and reserved local failures and stops the sixth attempt', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const ledger = createLedger(file, {
    batch: { id: 'mock-batch', cap: 5, priorAttempts: 0 }, minSpacingMs: 0,
  });
  for (let index = 0; index < 5; index++) {
    const request = {
      runId: 'mock-run', instanceId: `mock-${index}`, engineId: 'discourse-json',
      operation: index < 2 ? 'robots' : 'positive', round: 0, controlSlot: index,
    };
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({
      ...request, attemptId, statusClass: index === 2 ? 'local_failure' : '2xx',
      statusCode: index === 2 ? 0 : 200,
    });
  }
  assert.throws(() => ledger.startAttempt({
    runId: 'mock-run', instanceId: 'mock-six', engineId: 'discourse-json',
    operation: 'diagnostic', round: 0, controlSlot: 0,
  }), /batch attempt cap/);
  assert.equal(reconcileLedger(readLedger(file)).attempts, 5);
});

test('repeated host blocks persist across runs within a batch', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const hostKey = opaqueHostKey('host.invalid');
  const options = { batch: { id: 'mock-batch', cap: 10, priorAttempts: 0 }, minSpacingMs: 0 };
  for (let index = 0; index < 2; index++) {
    const ledger = createLedger(file, options);
    const request = {
      runId: `run-${index}`, instanceId: `mock-${index}`, engineId: 'discourse-json',
      operation: 'positive', round: 0, controlSlot: index, hostKey,
    };
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({ ...request, attemptId, statusClass: 'rate_limited', statusCode: 429 });
  }
  assert.throws(() => createLedger(file, options).startAttempt({
    runId: 'run-next', instanceId: 'mock-next', engineId: 'discourse-json',
    operation: 'robots', round: 0, controlSlot: 0, hostKey,
  }), /repeated blocks/);
});

test('diagnostic reserve survives restart and cannot be consumed by ordinary checks', t => {
  const { file } = tempLedger(t);
  initializeLedger(file);
  const batch = { id: 'mock-b2', cap: 5, priorAttempts: 0, diagnosticReserve: 2 };
  const add = (index, operation) => {
    const ledger = createLedger(file, { batch, minSpacingMs: 0 });
    const request = {
      runId: 'run-one', instanceId: `mock-${index}`, engineId: 'discourse-json',
      operation, round: 0, controlSlot: index,
    };
    const attemptId = ledger.startAttempt(request);
    ledger.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  };
  for (let index = 0; index < 3; index++) add(index, 'robots');
  assert.throws(() => add(3, 'positive'), /diagnostic reserve/);
  add(3, 'diagnostic');
  add(4, 'diagnostic');
  assert.throws(() => add(5, 'diagnostic'), /batch attempt cap/);
  assert.equal(reconcileLedger(readLedger(file)).reconciled, true);
});
