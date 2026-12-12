'use strict';

const { runBatteryRound } = require('./engine-battery');
const { replayBattery } = require('./engine-pilot-replay');

async function runPilotRound({
  instanceId, engineId, mode, runId, plan, robotsPolicy, ledger, attemptCap,
  transport, readObservations, captureStore, now = () => Date.now(), wait, isPaused,
}) {
  if (!ledger || typeof ledger.read !== 'function' || typeof readObservations !== 'function' ||
      !captureStore || typeof captureStore.read !== 'function' || typeof transport !== 'function') {
    throw new TypeError('Pilot round requires a persistent ledger, observations and capture store');
  }
  const replay = () => replayBattery({
    events: ledger.read(), observations: readObservations(), plan, runId, instanceId,
    verifyCapture: id => captureStore.read(id),
  });
  const before = replay();
  if (before.complete) return { status: 'complete', results: before.results };
  const round = before.next.round;
  const completedResults = before.results.filter(result => result.round === round);
  const previous = before.results.filter(result => result.round === round - 1);
  const previousRoundAt = previous.length ? previous[previous.length - 1].checkedAt : null;
  const result = await runBatteryRound({
    instanceId, engineId, mode, runId, plan, robotsPolicy, ledger, attemptCap, transport,
    round, completedResults, previousRoundAt, now, ...(wait ? { wait } : {}),
    ...(isPaused ? { isPaused } : {}),
    verifyCompleted: (row, attempt) => {
      const observed = readObservations().filter(item => item.attemptId === attempt.attemptId);
      return observed.length === 1 && observed[0].verdict === row.status &&
        observed[0].response && observed[0].response.statusCode === row.statusCode &&
        Buffer.isBuffer(captureStore.read(attempt.attemptId));
    },
  });
  const after = replay();
  return { status: result.status === 'complete' && !after.complete ? 'round_complete' : result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    results: after.results, complete: after.complete };
}

module.exports = { runPilotRound };
