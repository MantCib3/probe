'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createBatteryPlan } = require('../lib/engine-battery');
const { createLedger, initializeLedger, readLedger } = require('../lib/engine-ledger');
const { runPilotRound } = require('../lib/engine-pilot-round');

test('pilot round resumes from recorded captures without repeating attempts', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-round-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ledger.jsonl');
  initializeLedger(file);
  let time = Date.now();
  let paused = false;
  const observations = [];
  const positives = Array.from({ length: 5 }, (_, i) => ({
    id: `positive-${i}`, handle: `positive-${i}`, path: `/u/positive-${i}`, independentlyVerified: i < 2,
  }));
  const negatives = Array.from({ length: 3 }, (_, i) => ({
    id: `negative-${i}`, handle: `negative-${i}`, path: `/u/negative-${i}`, kind: 'high-entropy',
  }));
  const plan = createBatteryPlan(positives, negatives, { id: 'edge', handle: 'edge', path: '/u/edge' });
  const ledger = createLedger(file, { now: () => time, minSpacingMs: 1000 });
  const options = {
    instanceId: 'instance', engineId: 'discourse-json', mode: 'found-only', runId: 'run',
    plan, ledger, attemptCap: 20,
    robotsPolicy: { instanceId: 'instance', origin: 'https://forum.invalid', redirected: false,
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 60000).toISOString(), rules: [] },
    readObservations: () => observations,
    captureStore: { read: () => Buffer.from('mock') },
    transport: async (_, request) => {
      const { reservation } = request;
      const verdict = request.role === 'positive' ? 'found' : 'unknown';
      observations.push({ ...reservation, verdict, response: { statusCode: 200 } });
      if (observations.length === 1) paused = true;
      return { status: verdict, statusCode: 200 };
    },
    isPaused: () => paused, now: () => time, wait: async delay => { time += delay; },
  };
  const first = await runPilotRound(options);
  assert.equal(first.reason, 'operator_paused');
  paused = false;
  const second = await runPilotRound(options);
  assert.equal(second.status, 'round_complete');
  assert.equal(second.results.length, plan.rounds[0].checks.length + 1);
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, second.results.length);
  const third = await runPilotRound(options);
  assert.equal(third.reason, 'battery_round_spacing_not_met');
  assert.equal(readLedger(file).filter(event => event.eventType === 'attempt').length, second.results.length);
});
