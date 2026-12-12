'use strict';

const { reconcileLedger } = require('./engine-ledger');
const { MIN_ROUND_GAP_MS } = require('./engine-catalog');

const VERDICTS = new Set(['found', 'not_found', 'unknown', 'blocked', 'error', 'timeout', 'challenge']);

function replayBattery({ events, observations, plan, runId, instanceId, verifyCapture }) {
  if (!Array.isArray(events) || !Array.isArray(observations) || !plan ||
      !Array.isArray(plan.rounds) || plan.rounds.length !== 3 || !plan.edgeProbe ||
      typeof runId !== 'string' || typeof instanceId !== 'string' ||
      typeof verifyCapture !== 'function') {
    throw new TypeError('Battery replay requires private records and a complete plan');
  }
  if (!reconcileLedger(events).reconciled) throw new Error('Ledger needs reconciliation before resuming');
  const expected = plan.rounds.flatMap(round => [
    ...round.checks.map(check => ({ ...check, round: round.round })),
    ...(round.round === 1 ? [plan.edgeProbe] : []),
  ]);
  const attempts = events.filter(event => event.eventType === 'attempt' &&
    event.runId === runId && event.instanceId === instanceId &&
    ['positive', 'negative', 'edge'].includes(event.operation));
  if (attempts.length > expected.length) throw new Error('Battery has extra attempts');
  const outcomes = new Map(events.filter(event => event.eventType === 'outcome')
    .map(event => [event.attemptId, event]));
  const observationMap = new Map();
  for (const observation of observations) {
    if (!observation || typeof observation.attemptId !== 'string' || observationMap.has(observation.attemptId)) {
      throw new Error('Observation log has invalid or duplicate records');
    }
    observationMap.set(observation.attemptId, observation);
  }
  const results = [];
  let previousRoundEnd = null;
  for (let index = 0; index < attempts.length; index++) {
    const attempt = attempts[index];
    const check = expected[index];
    const outcome = outcomes.get(attempt.attemptId);
    const observation = observationMap.get(attempt.attemptId);
    if (!check || attempt.round !== check.round || attempt.controlSlot !== check.slot ||
        attempt.operation !== check.role || !outcome || !observation ||
        observation.instanceId !== attempt.instanceId || observation.runId !== attempt.runId ||
        observation.engineId !== attempt.engineId || observation.operation !== attempt.operation ||
        observation.round !== attempt.round || !VERDICTS.has(observation.verdict) ||
        !observation.response || observation.response.statusCode !== outcome.statusCode ||
        outcome.statusClass === 'local_failure' ||
        Date.parse(outcome.timestamp) < Date.parse(attempt.timestamp)) {
      throw new Error('Battery attempts or observations do not match the saved plan');
    }
    if (index && attempt.round !== attempts[index - 1].round &&
        Date.parse(attempt.timestamp) - previousRoundEnd < MIN_ROUND_GAP_MS) {
      throw new Error('Recorded battery rounds are too close together');
    }
    if (!Buffer.isBuffer(verifyCapture(attempt.attemptId))) {
      throw new Error('Battery capture is missing or unreadable');
    }
    previousRoundEnd = Date.parse(outcome.timestamp);
    results.push({
      round: attempt.round, slot: attempt.controlSlot, role: check.role, final: check.final,
      status: observation.verdict, statusCode: outcome.statusCode, checkedAt: outcome.timestamp,
    });
  }
  return {
    results,
    next: expected[attempts.length] || null,
    complete: attempts.length === expected.length,
    lastOutcomeAt: previousRoundEnd === null ? null : new Date(previousRoundEnd).toISOString(),
  };
}

module.exports = { replayBattery };
