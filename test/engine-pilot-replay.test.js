'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBatteryPlan } = require('../lib/engine-battery');
const { replayBattery } = require('../lib/engine-pilot-replay');

const positives = Array.from({ length: 5 }, (_, i) => ({
  id: `positive-${i}`, handle: `positive-${i}`, path: `/u/positive-${i}`, independentlyVerified: i < 2,
}));
const negatives = Array.from({ length: 3 }, (_, i) => ({
  id: `negative-${i}`, handle: `negative-${i}`, path: `/u/negative-${i}`, kind: 'high-entropy',
}));
const plan = createBatteryPlan(positives, negatives, { id: 'edge', handle: 'edge', path: '/u/edge' });
const sequence = plan.rounds.flatMap(round => [
  ...round.checks.map(check => ({ ...check, round: round.round })),
  ...(round.round === 1 ? [plan.edgeProbe] : []),
]);

function records(count) {
  const events = [];
  const observations = [];
  for (let i = 0; i < count; i++) {
    const check = sequence[i];
    const timestamp = new Date(Date.UTC(2026, 11, 6, 9 + check.round, 0, i)).toISOString();
    const common = {
      attemptId: `attempt-${i}`, runId: 'run', instanceId: 'instance', engineId: 'discourse-json',
      operation: check.role, round: check.round, controlSlot: check.slot, timestamp,
    };
    events.push({ ...common, eventType: 'attempt' });
    events.push({ ...common, eventType: 'outcome', statusCode: 200, statusClass: '2xx' });
    observations.push({
      attemptId: common.attemptId, runId: common.runId, instanceId: common.instanceId,
      engineId: common.engineId, operation: common.operation, round: common.round,
      verdict: check.role === 'positive' ? 'found' : 'unknown', response: { statusCode: 200 },
    });
  }
  return { events, observations, plan, runId: 'run', instanceId: 'instance',
    verifyCapture: () => Buffer.from('mock') };
}

test('replay returns the next unchecked slot without repeating completed checks', () => {
  const input = records(3);
  const replay = replayBattery(input);
  assert.equal(replay.results.length, 3);
  assert.equal(replay.next.slot, sequence[3].slot);
  assert.equal(replay.complete, false);
  assert.equal(replayBattery(records(sequence.length)).complete, true);
});

test('replay refuses pending, missing, duplicated, reordered, and unretained evidence', () => {
  const pending = records(1);
  pending.events.pop();
  assert.throws(() => replayBattery(pending), /reconciliation/);
  const missing = records(1);
  missing.observations = [];
  assert.throws(() => replayBattery(missing), /do not match/);
  const duplicate = records(1);
  duplicate.observations.push(duplicate.observations[0]);
  assert.throws(() => replayBattery(duplicate), /duplicate/);
  const reordered = records(1);
  reordered.events.forEach(event => { event.controlSlot++; });
  assert.throws(() => replayBattery(reordered), /do not match/);
  assert.throws(() => replayBattery({ ...records(1), verifyCapture: () => null }), /missing or unreadable/);
});

test('replay rejects battery rounds less than one hour apart', () => {
  const input = records(plan.rounds[0].checks.length + 2);
  const secondRound = input.events.filter(event => event.round === 2);
  const firstRoundEnd = input.events.filter(event => event.round === 1).at(-1).timestamp;
  for (const event of secondRound) event.timestamp = firstRoundEnd;
  assert.throws(() => replayBattery(input), /too close/);
});
