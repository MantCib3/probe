'use strict';

const {
  createProbeSetup, readResults,
  refreshHosts, runHosts, runWithConfirmation, validatePivotManifest,
} = require('./engine-pilot-bulk');
const { baseRecord } = require('./engine-pilot-html-probe');

const BATCH = Object.freeze({ id: 'phase4-pivot-discourse', cap: 300, priorAttempts: 0 });
const PHRASE = 'GO PIVOT DISCOURSE 300';
const SEED = 20261209;
const MAX_SAMPLE_PER_SET = 40;
const RESULT_STATUSES = Object.freeze(['pivot-yes', 'pivot-no', 'inconclusive', 'filtered-out', 'skip']);

function isNonEmpty(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(isNonEmpty);
  if (value && typeof value === 'object') return Object.values(value).some(isNonEmpty);
  return false;
}

function matchingFields(user, pattern) {
  return Object.keys(user).filter(name => pattern.test(name) && isNonEmpty(user[name]));
}

function containsAnotherHandle(value, ownUsername) {
  const own = String(ownUsername || '').toLowerCase().replace(/^@/, '');
  const text = typeof value === 'string' ? value : '';
  const mentions = [...text.matchAll(/@([A-Za-z0-9][A-Za-z0-9_.-]{1,30})/g)]
    .map(match => match[1]);
  const usernameLike = [...text.matchAll(/(?:^|[\s([{])([A-Za-z0-9][A-Za-z0-9_.-]{2,30})(?=$|[\s)\]},.!?])/g)]
    .map(match => match[1])
    .filter(handle => /[_.-]|\d/.test(handle));
  return [...mentions, ...usernameLike].some(handle => handle.toLowerCase() !== own);
}

function stringValues(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringValues);
  return [];
}

function inspectPivotFields(body, ownUsername) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const document = JSON.parse(bytes.toString('utf8'));
  const user = document && document.user;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return { fields: [], fieldNames: [] };
  const fields = new Set();
  const fieldNames = new Set();
  const bioFields = matchingFields(user, /bio/i);
  const websiteFields = matchingFields(user, /website|web.?url|profile.?url|link/i);
  const locationFields = matchingFields(user, /location/i);
  const dateFields = Object.keys(user).filter(name =>
    /created|joined|registered/i.test(name) && typeof user[name] === 'string' &&
    isNonEmpty(user[name]) &&
    Number.isFinite(Date.parse(user[name])));
  if (bioFields.length) { fields.add('bio'); bioFields.forEach(name => fieldNames.add(name)); }
  if (websiteFields.length) { fields.add('website'); websiteFields.forEach(name => fieldNames.add(name)); }
  if (locationFields.length) { fields.add('location'); locationFields.forEach(name => fieldNames.add(name)); }
  if (dateFields.length) { fields.add('join_date'); dateFields.forEach(name => fieldNames.add(name)); }
  const userFieldNames = Object.keys(user).filter(name => /user.?fields/i.test(name));
  const userFieldValues = userFieldNames.flatMap(name => stringValues(user[name]));
  if (userFieldValues.some(value => /https?:\/\/\S+/i.test(value))) {
    fields.add('website');
    userFieldNames.forEach(name => fieldNames.add(name));
  }
  const handleSources = [
    ...bioFields.map(name => user[name]),
    ...userFieldNames.map(name => user[name]),
  ].flatMap(stringValues);
  if (handleSources.some(value => containsAnotherHandle(value, ownUsername))) {
    fields.add('another_handle');
    fieldNames.add('another_handle');
  }
  return { fields: [...fields], fieldNames: [...fieldNames] };
}

function extractPivotFields(body, ownUsername) {
  return inspectPivotFields(body, ownUsername).fields;
}

function verdictForPivot(evidence) {
  const item = evidence[0];
  if (item && (item.observation.verdict === 'blocked' ||
      item.observation.response.statusCode === 429 ||
      ['blocked', 'rate_limited', 'challenge'].includes(item.outcome.statusClass))) {
    return { status: 'filtered-out',
      reason: ['blocked', 'rate_limited', 'challenge'].includes(item.outcome.statusClass)
        ? item.outcome.statusClass : 'blocked' };
  }
  if (item && (item.observation.reasonCodes.includes('engine_login_wall') ||
      item.observation.classification?.type === 'login_wall')) {
    return { status: 'filtered-out', reason: 'login-wall' };
  }
  if (!item) return { status: 'filtered-out', reason: 'incomplete_evidence' };
  if (item.outcome.statusClass === 'timeout') return { status: 'filtered-out', reason: 'timeout' };
  if (item.outcome.statusClass === 'network_error') return { status: 'filtered-out', reason: 'network_error' };
  if (['local_failure', '5xx'].includes(item.outcome.statusClass) ||
      item.observation.verdict === 'error' ||
      item.observation.redirectChain.some(hop => hop.valid === false || hop.sameOrigin === false)) {
    return { status: 'filtered-out', reason: 'error' };
  }
  if ([404, 410].includes(item.observation.response.statusCode) &&
      item.observation.reasonCodes.includes('engine_ambiguous_absence')) {
    return { status: 'inconclusive', reason: 'claimed-absent' };
  }
  if (item.observation.verdict === 'found' && item.outcome.statusClass === '2xx') {
    return { status: 'pivot-no', reason: 'profile-found' };
  }
  return { status: 'filtered-out', reason: item.observation.verdict || 'unknown' };
}

function finalizePivotResult({ host, decision, evidence, store }) {
  const item = evidence[0];
  let pivotFields = [];
  let pivotFieldNames = [];
  let status = decision.status;
  let reason = decision.reason;
  if (decision.status === 'pivot-no' && item) {
    const body = store.read(item.attempt.attemptId);
    const extracted = inspectPivotFields(body, host.usernameClaimed);
    pivotFields = extracted.fields;
    pivotFieldNames = extracted.fieldNames;
    if (pivotFields.length) {
      status = 'pivot-yes';
      reason = 'usable-pivot';
    } else {
      reason = 'no-usable-pivot';
    }
  }
  return {
    status, reason, pivotFields, pivotFieldNames,
    statusCode: item?.observation.response.statusCode ?? null,
    verdict: item?.observation.verdict ?? null,
  };
}

function loadPivotSetup(batchName, manifestPath, env = process.env, { offline = false } = {}) {
  if (batchName !== 'pivot') throw new Error('Pivot batch must be pivot');
  return createProbeSetup({
    manifestPath, env, offline, batch: BATCH,
    resultsEnv: 'PROBE_ENGINE_PIVOT_RESULTS_PATH', lockEnv: 'PROBE_ENGINE_PIVOT_LOCK_PATH',
    validateManifest: validatePivotManifest,
    step: 'PIVOT', operation: 'claimed',
    handlesFor: host => [host.usernameClaimed],
    resultStatuses: RESULT_STATUSES,
    recordForHost: (host, status, reason, now) => ({
      ...baseRecord(host, status, reason, now), engine: host.engine,
    }),
    verdictForHost: verdictForPivot,
    decorateResult: finalizePivotResult,
    retrySkips: true, maxInstances: 80, offset: 0, limit: 80,
  });
}

async function operatorRun(batch, manifest, env, confirm, options = {}) {
  const setup = loadPivotSetup(batch, manifest, env);
  return runWithConfirmation(setup, confirm, PHRASE, options);
}

function summarizePivotResults(results) {
  const counts = Object.create(null);
  for (const result of results) {
    if (!Array.isArray(result.pivotFields)) continue;
    for (const field of new Set(result.pivotFields)) counts[field] = (counts[field] || 0) + 1;
  }
  return counts;
}

module.exports = {
  BATCH, PHRASE, SEED, MAX_SAMPLE_PER_SET, RESULT_STATUSES, extractPivotFields,
  finalizePivotResult, loadPivotSetup, operatorRun, readResults, refreshHosts, runHosts,
  validatePivotManifest,
  runWithConfirmation, summarizePivotResults, verdictForPivot,
};
