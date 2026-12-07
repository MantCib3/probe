'use strict';

const { URL } = require('node:url');
const {
  BATTERY_SCRIPT_SHA256,
  BATTERY_SPEC_SHA256,
  MIN_ROUND_GAP_MS,
  validFixtureEvidence,
} = require('./engine-catalog');
const { robotsAllows } = require('./engine-robots');
const { opaqueHostKey } = require('./engine-ledger');

const REQUEST_GAP_MS = 1000;
const POSITIVE_ALLOCATION = [2, 2, 1];

function validateControls(positiveControls, negativeControls) {
  if (!Array.isArray(positiveControls) || positiveControls.length < 5 ||
      positiveControls.slice(0, 5).filter(control => control && control.independentlyVerified === true).length < 2) {
    throw new TypeError('Battery needs at least five known positives, including two independently verified');
  }
  if (!Array.isArray(negativeControls) || negativeControls.length !== 3 ||
      negativeControls.some(control => !control || control.kind !== 'high-entropy')) {
    throw new TypeError('Battery needs exactly three high-entropy negative controls');
  }
  const all = [...positiveControls, ...negativeControls];
  if (all.some(control => !control || typeof control.id !== 'string' || !control.id ||
      typeof control.handle !== 'string' || !control.handle ||
      typeof control.path !== 'string' || !control.path.startsWith('/')) ||
      new Set(all.map(control => control.id)).size !== all.length ||
      new Set(all.map(control => control.handle.toLowerCase())).size !== all.length) {
    throw new TypeError('Battery controls need unique ids, private handles, and absolute request paths');
  }
}

function createBatteryPlan(positiveControls, negativeControls, edgeProbe) {
  validateControls(positiveControls, negativeControls);
  if (!edgeProbe || typeof edgeProbe.id !== 'string' ||
      typeof edgeProbe.handle !== 'string' || typeof edgeProbe.path !== 'string' ||
      !edgeProbe.id || !edgeProbe.handle || !edgeProbe.path.startsWith('/') ||
      [...positiveControls, ...negativeControls].some(control =>
        control.id === edgeProbe.id || control.handle.toLowerCase() === edgeProbe.handle.toLowerCase())) {
    throw new TypeError('Battery needs a separate fourth-handle edge probe');
  }
  const rounds = POSITIVE_ALLOCATION.map((positiveCount, index) => {
    const positives = positiveControls.slice(POSITIVE_ALLOCATION.slice(0, index).reduce((a, b) => a + b, 0),
      POSITIVE_ALLOCATION.slice(0, index + 1).reduce((a, b) => a + b, 0));
    const checks = [];
    for (let slot = 0; slot < 3; slot++) {
      if (positives[slot]) checks.push({ role: 'positive', control: positives[slot], final: false });
      checks.push({ role: 'negative', control: negativeControls[slot], final: false });
    }
    const finalPositive = positives[0];
    checks.push({ role: 'positive', control: finalPositive, final: true });
    return {
      round: index + 1,
      checks: checks.map((check, slot) => ({ ...check, slot })),
    };
  });
  return {
    rounds,
    edgeProbe: { role: 'edge', control: edgeProbe, round: 1, slot: 9, final: false },
  };
}

function classifyStatusClass(result) {
  if (result && result.statusCode === 429) return 'rate_limited';
  if (result && [401, 403].includes(result.statusCode)) return 'blocked';
  if (result && result.status === 'blocked') return 'blocked';
  if (result && result.status === 'timeout') return 'timeout';
  if (result && result.status === 'error') return 'network_error';
  if (result && result.status === 'challenge') return 'challenge';
  if (result && result.statusCode >= 200 && result.statusCode < 300) return '2xx';
  if (result && result.statusCode >= 300 && result.statusCode < 400) return '3xx';
  if (result && result.statusCode >= 400 && result.statusCode < 500) return '4xx';
  if (result && result.statusCode >= 500) return '5xx';
  return 'unknown';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function policyAllowsPath(policy, requestPath, now) {
  try { return robotsAllows(policy, new URL(requestPath, policy.origin).href, now); }
  catch (_) { return false; }
}

async function runBatteryRound({
  instanceId,
  engineId,
  mode,
  round,
  plan,
  robotsPolicy,
  previousRoundAt = null,
  ledger,
  runId,
  attemptCap,
  transport,
  now = () => Date.now(),
  wait = sleep,
  isPaused = () => false,
  completedResults = [],
  verifyCompleted = null,
}) {
  if (!instanceId || !engineId || !['full', 'found-only'].includes(mode) ||
      !Number.isInteger(round) || round < 1 || round > 3 ||
      !plan || !Array.isArray(plan.rounds) || !ledger || !runId ||
      !Number.isInteger(attemptCap) || attemptCap < 1 ||
      typeof transport !== 'function' || typeof isPaused !== 'function' || !Array.isArray(completedResults)) {
    throw new TypeError('Battery round is missing required controls or limits');
  }
  if (!robotsPolicy || robotsPolicy.instanceId !== instanceId) {
    return { status: 'held', reason: 'robots_policy_missing_stale_or_blocking', results: [] };
  }
  if (round > 1 && (!Number.isFinite(Date.parse(previousRoundAt)) ||
      now() - Date.parse(previousRoundAt) < MIN_ROUND_GAP_MS)) {
    return { status: 'held', reason: 'battery_round_spacing_not_met', results: [] };
  }
  const roundPlan = plan.rounds[round - 1];
  const checks = [...roundPlan.checks, ...(round === 1 ? [plan.edgeProbe] : [])];
  if (completedResults.length > checks.length || completedResults.some((result, index) =>
    !result || result.round !== round || result.slot !== checks[index].slot ||
    result.role !== checks[index].role || result.final !== checks[index].final)) {
    throw new TypeError('Completed battery results must match a prefix of the round');
  }
  if (completedResults.length) {
    if (typeof ledger.read !== 'function' || typeof verifyCompleted !== 'function') {
      throw new TypeError('Resuming requires verified private evidence and the persistent ledger');
    }
    const saved = ledger.read();
    for (const result of completedResults) {
      const attempts = saved.filter(event => event.eventType === 'attempt' &&
        event.runId === runId && event.instanceId === instanceId && event.engineId === engineId &&
        event.round === round && event.controlSlot === result.slot && event.operation === result.role);
      if (attempts.length !== 1 || saved.filter(event => event.eventType === 'outcome' &&
          event.attemptId === attempts[0].attemptId && event.statusCode === result.statusCode).length !== 1 ||
          verifyCompleted(result, attempts[0]) !== true) {
        throw new Error('Completed battery result does not match the ledger');
      }
    }
  }
  if (checks.some(check => !policyAllowsPath(robotsPolicy, check.control.path, now()))) {
    return { status: 'held', reason: 'robots_disallows_profile_path', results: [] };
  }
  const results = [...completedResults];
  let lastRequestAt = null;
  const hostKey = opaqueHostKey(new URL(robotsPolicy.origin).hostname);
  let blockedResponses = typeof ledger.read === 'function'
    ? ledger.read().filter(event => event.eventType === 'outcome' && event.runId === runId &&
      event.hostKey === hostKey && ['blocked', 'rate_limited', 'challenge'].includes(event.statusClass)).length
    : 0;
  if (blockedResponses >= 2) return { status: 'held', reason: 'repeated_blocks', round, results };
  for (const check of checks.slice(completedResults.length)) {
    if (isPaused()) return { status: 'held', reason: 'operator_paused', results };
    if (ledger.recentAttemptCount(instanceId, runId) >= attemptCap) {
      return { status: 'held', reason: 'attempt_cap_reached', results };
    }
    if (lastRequestAt !== null) {
      const delay = REQUEST_GAP_MS + 50 - (now() - lastRequestAt);
      if (delay > 0) await wait(delay);
    }
    if (typeof ledger.recentHostAttemptAt === 'function') {
      const lastHostAttemptAt = ledger.recentHostAttemptAt(hostKey);
      if (lastHostAttemptAt) {
        const delay = REQUEST_GAP_MS + 50 - (now() - lastHostAttemptAt);
        if (delay > 0) await wait(delay);
      }
      if (isPaused()) return { status: 'held', reason: 'operator_paused', results };
    }
    if (!policyAllowsPath(robotsPolicy, check.control.path, now())) {
      return { status: 'held', reason: 'robots_policy_expired_or_disallowed', results };
    }
    const attemptId = ledger.startAttempt({
      runId, instanceId, engineId, egressPath: 'free',
      operation: check.role, round, controlSlot: check.slot,
      hostKey,
    });
    lastRequestAt = now();
    let response;
    try {
      response = await transport(check.control, {
        role: check.role,
        round,
        controlSlot: check.slot,
        attemptId,
        runId,
        allowRedirects: false,
        retryLimit: 0,
        credentials: false,
        egressPath: 'free',
        reservation: {
          attemptId,
          runId,
          instanceId,
          engineId,
          operation: check.role,
          round,
          controlSlot: check.slot,
        },
        hostKey,
      });
    } catch (error) {
      if (error && error.code === 'PILOT_CAPTURE_FAILED') throw error;
      if (error && error.code === 'PILOT_LOCAL_FAILURE') {
        ledger.finishAttempt({
          attemptId, runId, instanceId, engineId, operation: check.role, round,
          controlSlot: check.slot, statusClass: 'local_failure', statusCode: 0, hostKey,
        });
        throw error;
      }
      const status = error && (error.code === 'ETIMEDOUT' || error.message === 'timeout')
        ? 'timeout'
        : 'error';
      ledger.finishAttempt({
        attemptId, runId, instanceId, engineId, operation: check.role, round,
        controlSlot: check.slot, statusClass: status === 'timeout' ? 'timeout' : 'network_error',
        statusCode: 0, hostKey,
      });
      results.push({
        round,
        slot: check.slot,
        role: check.role,
        final: check.final,
        status,
        statusCode: 0,
        checkedAt: new Date(now()).toISOString(),
      });
      continue;
    }
    if (!response || typeof response.status !== 'string' || !Number.isInteger(response.statusCode)) {
      ledger.finishAttempt({
        attemptId, runId, instanceId, engineId, operation: check.role, round,
        controlSlot: check.slot, statusClass: 'network_error', statusCode: 0, hostKey,
      });
      throw new TypeError('Engine battery transport returned an invalid response');
    }
    const statusClass = classifyStatusClass(response);
    ledger.finishAttempt({
      attemptId, runId, instanceId, engineId, operation: check.role, round,
      controlSlot: check.slot, statusClass, statusCode: Number(response.statusCode) || 0, hostKey,
    });
    if (['blocked', 'rate_limited', 'challenge'].includes(statusClass)) {
      blockedResponses++;
      if (blockedResponses >= 2) return { status: 'held', reason: 'repeated_blocks', round, results };
    }
    results.push({
      round,
      slot: check.slot,
      role: check.role,
      final: check.final,
      status: response.status,
      statusCode: Number(response.statusCode) || 0,
      checkedAt: new Date(now()).toISOString(),
    });
  }
  return { status: 'complete', round, results };
}

function evaluateBattery({
  mode, positiveControls, negativeControls, plan, results, roundsAt, fixtureEvidence, now = Date.now(),
}) {
  if (!['full', 'found-only'].includes(mode)) throw new TypeError('Unsupported battery mode');
  validateControls(positiveControls, negativeControls);
  const failures = [];
  if (!plan || !Array.isArray(plan.rounds) || plan.rounds.length !== 3 ||
      !plan.edgeProbe || !Number.isInteger(plan.edgeProbe.round) ||
      !Number.isInteger(plan.edgeProbe.slot)) {
    throw new TypeError('Battery evaluation needs a three-round plan');
  }
  if (!Array.isArray(roundsAt) || roundsAt.length !== 3 ||
      roundsAt.some((value, index) => !Number.isFinite(Date.parse(value)) ||
        (index > 0 && Date.parse(value) - Date.parse(roundsAt[index - 1]) < MIN_ROUND_GAP_MS))) {
    failures.push('round_spacing');
  }
  const expected = plan.rounds.flatMap(item => item.checks);
  const expectedSequence = plan.rounds.flatMap(item => [
    ...item.checks.map(check => ({ round: item.round, ...check })),
    ...(item.round === 1 ? [{ round: 1, ...plan.edgeProbe }] : []),
  ]);
  const resultRows = Array.isArray(results) ? results : [];
  const actual = new Map();
  for (const result of resultRows) {
    const key = `${result.round}:${result.slot}`;
    if (actual.has(key)) failures.push('duplicate_result');
    else actual.set(key, result);
  }
  if (resultRows.length !== expected.length + 1) failures.push('result_count');
  if (expectedSequence.some((check, index) => {
    const result = resultRows[index];
    return !result || result.round !== check.round || result.slot !== check.slot ||
      result.role !== check.role || result.final !== check.final;
  })) failures.push('result_order_or_shape');
  for (const check of expected) {
    const round = plan.rounds.find(item => item.checks.includes(check)).round;
    const result = actual.get(`${round}:${check.slot}`);
    if (!result || result.role !== check.role || result.final !== check.final) {
      failures.push(`result_shape_slot_${check.slot}_round_${round}`);
      continue;
    }
    const expectedStatus = check.role === 'positive' ? 'found' : mode === 'full' ? 'not_found' : null;
    if (expectedStatus && result.status !== expectedStatus) {
      failures.push(`${check.role}_slot_${check.slot}_round_${round}`);
    }
  }
  const negativeKinds = resultRows.filter(result => result.role === 'negative').map(result => {
    if (result.status === 'unknown' || result.status === 'blocked') return result.status;
    if (['error', 'network_error', 'timeout'].includes(result.status)) return 'error';
    return 'invalid';
  });
  if (mode === 'found-only' &&
      (negativeKinds.some(kind => kind === 'invalid') || new Set(negativeKinds).size !== 1)) {
    failures.push('negative_kind_inconsistent');
  }
  const edgeProbe = resultRows.find(result => result.role === 'edge');
  if (!edgeProbe || edgeProbe.round !== plan.edgeProbe.round ||
      edgeProbe.slot !== plan.edgeProbe.slot || edgeProbe.status === 'found') {
    failures.push('edge_probe_invalid');
  }
  if (!validFixtureEvidence(fixtureEvidence, now)) failures.push('fixture_evidence_missing_or_invalid');
  if (resultRows.some(result =>
    [403, 429].includes(result.statusCode) && result.status === 'not_found' ||
    result.statusCode >= 500 && result.status === 'not_found')) {
    failures.push('blocked_response_not_found');
  }
  return {
    passed: failures.length === 0,
    failures: [...new Set(failures)],
    knownPositiveCount: 5,
    independentlyVerifiedPositiveCount: positiveControls.slice(0, 5)
      .filter(control => control.independentlyVerified === true).length,
    negativeCount: negativeControls.length,
    finalPositiveRechecks: expected.filter(check => check.role === 'positive' && check.final).length,
    mode,
    batterySpecSha256: BATTERY_SPEC_SHA256,
    batteryScriptSha256: BATTERY_SCRIPT_SHA256,
    fixtureEvidence: validFixtureEvidence(fixtureEvidence, now) ? fixtureEvidence : null,
  };
}

module.exports = {
  REQUEST_GAP_MS,
  createBatteryPlan,
  evaluateBattery,
  runBatteryRound,
};
