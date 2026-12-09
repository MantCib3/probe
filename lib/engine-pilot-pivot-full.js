'use strict';

const {
  MAX_SLICE_SIZE, createProbeSetup, readResults,
  refreshHosts, runHosts, runWithConfirmation, validatePivotFullManifest,
} = require('./engine-pilot-bulk');
const { baseRecord } = require('./engine-pilot-html-probe');
const { RESULT_STATUSES, finalizePivotResult, verdictForPivot } = require('./engine-pilot-pivot');

const BATCH = Object.freeze({ id: 'phase4-pivot-full', cap: 6000, priorAttempts: 0 });
const PHRASE = 'GO PIVOT FULL DISCOURSE 6000';

function loadPivotFullSetup(batchName, manifestPath, env = process.env, {
  offline = false, offset = 0, limit = MAX_SLICE_SIZE,
} = {}) {
  if (batchName !== 'pivot-full') throw new Error('Pivot-full batch must be pivot-full');
  return createProbeSetup({
    manifestPath, env, offline, batch: BATCH,
    resultsEnv: 'PROBE_ENGINE_PIVOT_FULL_RESULTS_PATH',
    lockEnv: 'PROBE_ENGINE_PIVOT_FULL_LOCK_PATH',
    validateManifest: validatePivotFullManifest, step: 'PIVOT-FULL', operation: 'claimed',
    handlesFor: host => [host.usernameClaimed], resultStatuses: RESULT_STATUSES,
    recordForHost: (host, status, reason, now) => ({
      ...baseRecord(host, status, reason, now), engine: host.engine,
      pivotFields: [], statusCode: null, verdict: null,
    }),
    verdictForHost: verdictForPivot, decorateResult: finalizePivotResult,
    retrySkips: true, maxInstances: MAX_SLICE_SIZE, offset, limit,
  });
}

async function operatorRun(batch, manifest, env, confirm, options = {}) {
  const setup = loadPivotFullSetup(batch, manifest, env, options);
  return runWithConfirmation(setup, confirm, PHRASE, options);
}

module.exports = {
  BATCH, PHRASE, MAX_SLICE_SIZE, loadPivotFullSetup, operatorRun, readResults,
  refreshHosts, runHosts, validatePivotFullManifest,
};
