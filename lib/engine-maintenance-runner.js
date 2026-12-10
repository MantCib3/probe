'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBatteryPlan, evaluateBattery, runBatteryRound } = require('./engine-battery');
const { createBatteryTransport } = require('./engine-battery-transport');
const { MIN_ROUND_GAP_MS, toProbeSite, validFixtureEvidence } = require('./engine-catalog');
const { createLedger, classifyHttpStatus, opaqueHostKey } = require('./engine-ledger');
const { dueJobs } = require('./engine-maintenance');
const { loadRobotsCache, robotsAllows } = require('./engine-robots');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function privateFile(filePath, roots) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Controls path must be absolute');
  const resolved = fs.realpathSync(filePath);
  if (!fs.statSync(resolved).isFile() || roots.some(root => {
    const relative = path.relative(fs.realpathSync(root), resolved);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  })) throw new Error('Controls file must be private and outside the worktrees');
  return resolved;
}

function loadControls(filePath, roots) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(privateFile(filePath, roots), 'utf8')); }
  catch (_) { throw new Error('Private controls file is missing, inaccessible, or invalid'); }
  if (!doc || doc.schemaVersion !== 1 || !doc.instances || typeof doc.instances !== 'object' ||
      Array.isArray(doc.instances)) throw new Error('Invalid private controls file');
  return doc.instances;
}

function readState(filePath, now) {
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, instances: {} };
  const state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!state || state.schemaVersion !== 1 || !state.instances || typeof state.instances !== 'object' ||
      Array.isArray(state.instances)) throw new Error('Invalid maintenance state');
  for (const [id, value] of Object.entries(state.instances)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id) || !value || typeof value !== 'object' ||
        Array.isArray(value) || Object.keys(value).some(key => !['lastLightPassedAt', 'lastFullPassedAt'].includes(key)) ||
        Object.values(value).some(date => typeof date !== 'string' || !Number.isFinite(Date.parse(date)) || Date.parse(date) > now)) {
      throw new Error('Invalid maintenance state recency');
    }
  }
  return state;
}

function saveState(filePath, state) {
  const next = `${filePath}.${crypto.randomUUID()}.new`;
  try {
    fs.writeFileSync(next, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(next, filePath);
  } finally {
    if (fs.existsSync(next)) fs.unlinkSync(next);
  }
}

function validateControlPaths(site, controls, now) {
  if (!controls || typeof controls !== 'object' || Array.isArray(controls)) {
    throw new Error('Invalid private controls');
  }
  const plan = createBatteryPlan(controls.positiveControls, controls.negativeControls, controls.edgeProbe);
  if (!validFixtureEvidence(controls.fixtureEvidence, now)) throw new Error('Invalid or stale private fixture evidence');
  for (const control of [...controls.positiveControls, ...controls.negativeControls, controls.edgeProbe]) {
    let target;
    try { target = new URL((site.apiUrl || site.checkUrl || site.url).replace(/\{\}/g, encodeURIComponent(control.handle))); }
    catch (_) { throw new Error('Invalid private control path'); }
    if (target.protocol !== 'https:' || target.origin !== site.engineRobotsPolicy.origin ||
        `${target.pathname}${target.search}` !== control.path) {
      throw new Error('Invalid private control path');
    }
    if (!robotsAllows(site.engineRobotsPolicy, target.href, now)) {
      throw new Error('Private control path is not allowed by the cached robots policy');
    }
  }
  return plan;
}

async function runMaintenance({ catalog, controls, ledger, policies, state, persist = () => {},
  now = () => Date.now(), wait = sleep, transportFactory = createBatteryTransport, attemptCap }) {
  if (!Number.isSafeInteger(attemptCap) || attemptCap < 1) throw new Error('A positive attempt cap is required');
  const eligible = catalog.instances.filter(instance => catalog.templates[instance.engineId]?.enabled &&
    instance.state === 'admitted' && instance.approved === true && instance.automatic === true &&
    instance.egressPath === 'free' && !(instance.unsupportedOverrideKeys || []).length);
  const scheduled = eligible.map(instance => {
    const saved = state.instances[instance.id] || {};
    const admission = { ...instance.admission };
    for (const field of ['lastLightPassedAt', 'lastFullPassedAt']) {
      if (saved[field] && (!Number.isFinite(Date.parse(admission[field])) ||
          Date.parse(saved[field]) > Date.parse(admission[field]))) admission[field] = saved[field];
    }
    return { ...instance, admission };
  });
  const due = dueJobs(scheduled, new Date(now()));
  const full = new Set(due.full);
  const jobs = [...due.full.map(id => ({ id, kind: 'full' })),
    ...due.light.filter(id => !full.has(id)).map(id => ({ id, kind: 'light' }))];
  const prepared = jobs.map(job => {
    const instance = eligible.find(item => item.id === job.id);
    const policy = policies instanceof Map ? policies.get(job.id) : policies.find(item => item.instanceId === job.id);
    const bulk = job.kind === 'light' && instance.admission?.admissionKind === 'bulk';
    if (bulk && !policy) return { ...job, instance, failure: 'missing robots policy' };
    if ((!bulk && !controls[job.id]) || !policy) throw new Error('Missing private controls or robots policy');
    const site = { ...toProbeSite(instance, catalog.templates[instance.engineId]), engineRobotsPolicy: policy,
      engineLedgerPath: ledger.filePath };
    if (bulk) return { ...job, instance, policy, site, bulk };
    const plan = validateControlPaths(site, controls[job.id], now());
    return { ...job, instance, policy, site, plan, controls: controls[job.id] };
  });
  const results = [];
  const fullRuns = prepared.filter(job => job.kind === 'full').map(job => ({
    job,
    runId: `maintenance-${crypto.randomUUID()}`,
    transport: transportFactory(job.site),
    roundsAt: [],
    rows: [],
  }));
  for (let round = 1; round <= 3; round++) {
    if (round > 1) {
      const requiredGap = Math.max(...fullRuns.map(run =>
        Date.parse(run.roundsAt[round - 2]) + MIN_ROUND_GAP_MS - now()), 0);
      if (requiredGap > 0) await wait(requiredGap);
    }
    for (const run of fullRuns) {
      const { job } = run;
      run.roundsAt.push(new Date(now()).toISOString());
      const result = await runBatteryRound({ instanceId: job.id, engineId: job.instance.engineId,
        mode: catalog.templates[job.instance.engineId].mode, round, plan: job.plan,
        robotsPolicy: job.policy, previousRoundAt: run.roundsAt[round - 2], ledger, runId: run.runId,
        attemptCap, transport: run.transport, now, wait });
      if (result.status !== 'complete') throw new Error(`Battery held for ${job.id}: ${result.reason}`);
      run.rows.push(...result.results);
    }
  }
  for (const run of fullRuns) {
    const { job } = run;
    const evaluation = evaluateBattery({ mode: catalog.templates[job.instance.engineId].mode,
      positiveControls: job.controls.positiveControls, negativeControls: job.controls.negativeControls,
      plan: job.plan, results: run.rows, roundsAt: run.roundsAt,
      fixtureEvidence: job.controls.fixtureEvidence, now: now() });
    if (!evaluation.passed) throw new Error(`Battery held for ${job.id}: ${evaluation.failures.join(', ')}`);
    state.instances[job.id] = { ...state.instances[job.id], lastFullPassedAt: run.roundsAt[2],
      lastLightPassedAt: new Date(now()).toISOString() };
    persist(state);
    results.push({ instanceId: job.id, kind: 'full', status: 'passed' });
  }
  for (const job of prepared.filter(item => item.kind === 'light')) {
    let failure = job.failure;
    try {
      if (!failure) {
        const runId = `maintenance-${crypto.randomUUID()}`;
        const transport = transportFactory(job.site);
        const hostKey = opaqueHostKey(new URL(job.policy.origin).hostname);
        const count = job.bulk ? 2 : 1;
        for (let slot = 0; slot < count; slot++) {
          const handle = job.bulk ? Array.from({ length: 32 }, () =>
            'abcdefghijklmnopqrstuvwxyz0123456789'[crypto.randomInt(36)]).join('') : null;
          const control = job.bulk
            ? { handle, path: new URL((job.site.apiUrl || job.site.checkUrl).replace('{}', handle)).pathname }
            : job.controls.positiveControls[0];
          const target = new URL(control.path, job.policy.origin).href;
          if (!robotsAllows(job.policy, target, now())) { failure = 'robots policy does not allow light check'; break; }
          if (typeof ledger.recentHostAttemptAt === 'function') {
            const lastHostAttemptAt = ledger.recentHostAttemptAt(hostKey);
            const delay = lastHostAttemptAt ? 1050 - (now() - lastHostAttemptAt) : 0;
            if (delay > 0) await wait(delay);
          }
          if (!robotsAllows(job.policy, target, now())) { failure = 'robots policy does not allow light check'; break; }
          const fields = { runId, instanceId: job.id, engineId: job.instance.engineId,
            operation: 'light', round: 0, controlSlot: slot, hostKey };
          const attemptId = ledger.startAttempt(fields);
          let response;
          try {
            response = await transport(control, { role: 'light', round: 0, controlSlot: slot, attemptId, runId,
              reservation: { attemptId, ...fields }, hostKey,
              allowRedirects: false, retryLimit: 0, credentials: false, egressPath: 'free' });
          } catch (error) {
            ledger.finishAttempt({ ...fields, attemptId, statusClass: 'network_error', statusCode: 0 });
            failure = 'light transport failed';
            break;
          }
          if (!response || typeof response.status !== 'string' || !Number.isInteger(response.statusCode)) {
            ledger.finishAttempt({ ...fields, attemptId, statusClass: 'network_error', statusCode: 0 });
            failure = 'invalid light transport response';
            break;
          }
          ledger.finishAttempt({ ...fields, attemptId,
            statusClass: response.status === 'blocked' ? 'blocked' : classifyHttpStatus(response.statusCode),
            statusCode: response.statusCode });
          const passed = job.bulk
            ? ['unknown', 'not_found'].includes(response.status) && [404, 410].includes(response.statusCode)
            : response.status === 'found';
          if (!passed) {
            const verdict = ['found', 'not_found', 'unknown', 'blocked', 'error', 'timeout'].includes(response.status)
              ? response.status : 'invalid';
            failure = `light verdict ${verdict}`;
            break;
          }
        }
      }
    } catch (error) {
      failure = 'light check refused or failed';
    }
    if (failure) {
      results.push({ instanceId: job.id, kind: 'light', status: 'failed', reason: failure });
      continue;
    }
    state.instances[job.id] = { ...state.instances[job.id], lastLightPassedAt: new Date(now()).toISOString() };
    persist(state);
    results.push({ instanceId: job.id, kind: 'light', status: 'passed' });
  }
  return { due, results };
}

function openMaintenance({ catalog, env, roots, now = () => Date.now() }) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') return null;
  const { PROBE_ENGINE_CONTROLS_PATH: controlsPath, PROBE_ENGINE_LEDGER_PATH: ledgerPath,
    PROBE_ENGINE_ROBOTS_CACHE_PATH: robotsPath, PROBE_ENGINE_MAINTENANCE_STATE_PATH: statePath } = env;
  const cap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (![ledgerPath, robotsPath, statePath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
      !Number.isSafeInteger(cap) || cap < 1) throw new Error('Maintenance requires absolute ledger, robots, state paths and a positive daily cap');
  const targets = catalog.instances.filter(item => catalog.templates[item.engineId]?.enabled &&
    item.state === 'admitted' && item.approved === true && item.automatic === true &&
    item.egressPath === 'free' && !(item.unsupportedOverrideKeys || []).length);
  if (!targets.length) return null;
  const needsControls = targets.some(instance => instance.admission?.admissionKind !== 'bulk');
  let controls = {};
  if (needsControls) {
    controls = loadControls(controlsPath, roots);
  } else if (controlsPath) {
    if (!path.isAbsolute(controlsPath)) throw new Error('Controls path must be absolute');
    let missing = false;
    try { fs.statSync(controlsPath); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing = true;
    }
    if (!missing) controls = loadControls(controlsPath, roots);
  }
  const state = readState(statePath, now());
  const policies = loadRobotsCache(robotsPath, targets, now());
  const ledger = createLedger(ledgerPath, { maxPerInstance: 100, attemptCap: cap, maxTotalPerDay: cap, now });
  ledger.filePath = ledgerPath;
  ledger.read();
  return { catalog, controls, ledger, policies, state, attemptCap: cap, now,
    persist: next => saveState(statePath, next), statePath };
}

module.exports = { loadControls, openMaintenance, readState, runMaintenance };
