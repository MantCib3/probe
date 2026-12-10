'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBatteryPlan, evaluateBattery } = require('./engine-battery');
const { createBatteryTransport } = require('./engine-battery-transport');
const { loadEngineCatalog, toProbeSite, validFixtureEvidence, validateRegistry } = require('./engine-catalog');
const { classifyHttpStatus, createLedger, opaqueHostKey, readLedger, reconcileLedger } = require('./engine-ledger');
const { loadControls } = require('./engine-maintenance-runner');
const { openCaptureStore } = require('./engine-pilot-capture-store');
const { createPilotRecorder, createRobotsRecorder, initializeObservationLog } = require('./engine-pilot-recorder');
const { runPilotRound } = require('./engine-pilot-round');
const { loadRobotsCache, robotsAllows } = require('./engine-robots');
const { refreshRobotsCache } = require('./engine-robots-fetch');
const { probeEngineBattery } = require('./probe-engine');
const { validateHistory } = require('../scripts/engine-pilot-run');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const PARENT = path.dirname(ROOT);
const BATCHES = Object.freeze({
  small: { id: 'phase4-c-small', cap: 600, maxCandidates: 25 },
  full: { id: 'phase4-c-full', cap: 1500, maxCandidates: 50 },
});
const SCREENING = Object.freeze([
  { role: 'liveness', slot: 0, controlIndex: 0 },
  { role: 'negative', slot: 1, controlIndex: 0 },
  { role: 'negative', slot: 2, controlIndex: 1 },
]);

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

function privatePath(filePath, { exists = true } = {}) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Admission paths must be absolute');
  }
  const parent = fs.realpathSync(path.dirname(filePath));
  if ([ROOT, PARENT].some(root => isWithin(fs.realpathSync(root), parent))) {
    throw new Error('Admission files must be outside all worktrees');
  }
  const resolved = path.join(parent, path.basename(filePath));
  if (exists && (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isFile())) {
    throw new Error('A required private admission file is missing');
  }
  return resolved;
}

function privateDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new TypeError('Admission capture directory must be absolute');
  }
  const resolved = fs.realpathSync(directory);
  if ([ROOT, PARENT].some(root => isWithin(fs.realpathSync(root), resolved))) {
    throw new Error('Admission capture directory must be outside all worktrees');
  }
  return resolved;
}

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (_) { throw new Error('Private admission JSON is invalid'); }
}

function readResults(filePath) {
  const results = readJson(filePath);
  if (!Array.isArray(results)) throw new Error('Private C results file must contain a JSON array');
  return results;
}

function readJsonLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).flatMap(line => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch (_) { throw new Error('Private admission observations contain invalid JSON'); }
  });
}

function validateManifest(document, batch, catalog) {
  if (!document || document.schemaVersion !== 1 || document.batch !== batch.id ||
      !Array.isArray(document.candidates) || document.candidates.length < 1 ||
      document.candidates.length > batch.maxCandidates ||
      Object.keys(document).some(key => !['schemaVersion', 'batch', 'candidates'].includes(key))) {
    throw new TypeError('C manifest must match the selected fixed batch and candidate limit');
  }
  const candidates = document.candidates.map(item => {
    if (!item || item.phase3aPassed !== true || typeof item.b1FixturesValidated !== 'boolean' ||
        !item.instance || typeof item.instance !== 'object' ||
        Object.keys(item).some(key => !['phase3aPassed', 'b1FixturesValidated', 'instance'].includes(key))) {
      throw new TypeError('Each C candidate needs Phase 3a and a B1 fixture validation flag');
    }
    const { phase3aPassed, b1FixturesValidated, ...instance } = item.instance;
    if (instance.engineId !== 'discourse-json') {
      throw new Error('C currently admits only validated DiscourseJson found-only candidates');
    }
    if (typeof instance.id !== 'string' || instance.id.length > 55) {
      throw new TypeError('C candidate IDs must be at most 55 characters for safe ledger run IDs');
    }
    return { ...instance, phase3aPassed: item.phase3aPassed, b1FixturesValidated: item.b1FixturesValidated };
  });
  validateRegistry(catalog.templates, candidates.map(({ phase3aPassed, b1FixturesValidated, ...instance }) => instance));
  const ids = new Set(candidates.map(candidate => candidate.id));
  if (ids.size !== candidates.length) throw new TypeError('C manifest contains duplicate candidate IDs');
  return candidates;
}

function validateControlsAndPolicy(candidate, template, controls, policy, now) {
  if (!controls || !validFixtureEvidence(controls.fixtureEvidence, now)) {
    throw new Error('Candidate needs current reviewed B1 fixture evidence');
  }
  const plan = createBatteryPlan(controls.positiveControls, controls.negativeControls, controls.edgeProbe);
  const site = toProbeSite(candidate, template);
  site.engineRobotsPolicy = policy;
  const requestTemplate = site.apiUrl || site.checkUrl || site.url;
  for (const control of [...controls.positiveControls, ...controls.negativeControls, controls.edgeProbe]) {
    const target = new URL(requestTemplate.replace('{}', encodeURIComponent(control.handle)));
    if (target.protocol !== 'https:' || target.origin !== policy.origin ||
        `${target.pathname}${target.search}` !== control.path || !robotsAllows(policy, target.href, now)) {
      throw new Error('A private C control path is invalid or disallowed by robots');
    }
  }
  return { plan, site };
}

function loadAdmissionSetup(batchName, manifestPath, candidateId, env, now = Date.now(), { offline = false } = {}) {
  const batch = BATCHES[batchName];
  if (!batch) throw new Error('C batch must be small (600) or full (1500)');
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== (offline ? '0' : '1')) {
    throw new Error('Invalid C egress setting');
  }
  if (!['production', 'github-actions'].includes(env.PROBE_ENGINE_NETWORK_PATH)) {
    throw new Error('C requires a production or github-actions network path');
  }
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > batch.cap) {
    throw new Error(`Daily attempt cap must be between 1 and ${batch.cap}`);
  }
  const ledgerPath = privatePath(env.PROBE_ENGINE_LEDGER_PATH);
  const robotsPath = privatePath(env.PROBE_ENGINE_ROBOTS_CACHE_PATH);
  const controlsPath = privatePath(env.PROBE_ENGINE_CONTROLS_PATH);
  const observationsPath = privatePath(env.PROBE_ENGINE_OBSERVATIONS_PATH, { exists: false });
  const attestationPath = privatePath(env.PROBE_ENGINE_C_ATTESTATION_PATH, { exists: false });
  const resultsPath = privatePath(env.PROBE_ENGINE_C_RESULTS_PATH, { exists: false });
  const lockPath = privatePath(env.PROBE_ENGINE_C_LOCK_PATH, { exists: false });
  const pausePath = privatePath(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const captureDirectory = privateDirectory(env.PROBE_ENGINE_CAPTURE_DIR);
  const encodedKey = env.PROBE_ENGINE_CAPTURE_KEY_BASE64;
  if (typeof encodedKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) {
    throw new Error('A base64-encoded 32-byte private capture key is required');
  }
  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encodedKey) throw new Error('Capture key is invalid');

  const resolvedManifestPath = privatePath(manifestPath);
  const manifestBytes = fs.readFileSync(resolvedManifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const catalog = loadEngineCatalog(ROOT);
  const candidates = validateManifest(manifest, batch, catalog);
  const candidate = candidates.find(item => item.id === candidateId);
  if (!candidate) throw new Error('Selected candidate is not in the private C manifest');
  if (!candidate.b1FixturesValidated) throw new Error('Selected candidate needs validated B1 fixtures');
  const controls = loadControls(controlsPath, [ROOT, PARENT])[candidate.id];
  if (!controls) throw new Error('Private candidate controls are missing');
  if (!validFixtureEvidence(controls.fixtureEvidence, now)) {
    throw new Error('Candidate needs current reviewed B1 fixture evidence');
  }
  const template = catalog.templates[candidate.engineId];
  const site = toProbeSite(candidate, template);
  const plan = createBatteryPlan(controls.positiveControls, controls.negativeControls, controls.edgeProbe);
  const paths = [...controls.positiveControls, ...controls.negativeControls, controls.edgeProbe].map(control => {
    const target = new URL((site.apiUrl || site.checkUrl || site.url).replace('{}', encodeURIComponent(control.handle)));
    if (target.protocol !== 'https:' || target.origin !== new URL(candidate.baseUrl).origin ||
        `${target.pathname}${target.search}` !== control.path) {
      throw new Error('A private C control path is invalid');
    }
    return control.path;
  });
  const ledgerEvents = readLedger(ledgerPath);
  const attestation = readJson(privatePath(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH));
  validateHistory(ledgerEvents, attestation);
  if (ledgerEvents.some(event => event.batchId && event.batchId.startsWith('phase4-c-') &&
      event.batchId !== batch.id)) {
    throw new Error('A different C batch already exists in this ledger');
  }
  if (ledgerEvents.some(event => event.eventType === 'attempt' && event.batchId === batch.id) &&
      (!fs.existsSync(attestationPath) ||
       (env.PROBE_ENGINE_NETWORK_PATH === 'github-actions' && !fs.existsSync(resultsPath)))) {
    throw new Error('C recovery state is missing');
  }
  const ledger = createLedger(ledgerPath, {
    batch: { id: batch.id, cap: batch.cap, priorAttempts: 0 },
    maxPerInstance: 100, maxPerHost: 100, minSpacingMs: 1000, maxTotalPerDay: dailyCap,
  });
  ledger.filePath = ledgerPath;
  const lockDescriptor = fs.openSync(lockPath, 'wx', 0o600);
  const identity = {
    schemaVersion: manifest.schemaVersion, batch: manifest.batch,
    candidates: manifest.candidates.map(({ b1FixturesValidated, ...item }) => item),
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return {
    batch, candidate, candidates, catalog, controls, template, site, plan, paths, ledger, ledgerPath,
    robotsPath, observationsPath, attestationPath, resultsPath, lockPath, lockDescriptor,
    pausePath, captureDirectory, key, digest, manifestBytes, expectedNetwork: env.PROBE_ENGINE_NETWORK_PATH,
    now,
  };
}

function persistManifestAttestation(setup) {
  const record = {
    schemaVersion: 2, batch: setup.batch.id, cap: setup.batch.cap,
    manifestSha256: setup.digest, candidateCount: setup.candidates.length,
  };
  if (fs.existsSync(setup.attestationPath)) {
    const prior = readJson(setup.attestationPath);
    if (prior.schemaVersion === 1) {
      const legacy = { ...record, schemaVersion: 1,
        manifestSha256: crypto.createHash('sha256').update(setup.manifestBytes).digest('hex') };
      if (JSON.stringify(prior) === JSON.stringify(legacy)) return;
    }
    if (JSON.stringify(prior) !== JSON.stringify(record)) {
      throw new Error('C attestation already exists for a different manifest or cap');
    }
    return;
  }
  fs.writeFileSync(setup.attestationPath, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
}

function appendResult(filePath, record) {
  const lockPath = `${filePath}.lock`;
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  try {
    const existing = fs.existsSync(filePath) ? readResults(filePath) : [];
    const matching = existing.filter(item => item.candidateId === record.candidateId &&
      item.batch === record.batch);
    const prior = matching[0];
    if (prior) {
      const identical = prior.status === record.status && prior.failureClass === record.failureClass &&
        prior.engineId === record.engineId && prior.attemptCount === record.attemptCount;
      if (identical) return;
      if (matching.some(item => item.status === 'passed') ||
          !['held', 'failed'].includes(prior.status)) {
        throw new Error('Conflicting C result already exists');
      }
    }
    const temporary = `${filePath}.${crypto.randomUUID()}.new`;
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      const updated = prior
        ? [...existing.filter(item => item.candidateId !== record.candidateId || item.batch !== record.batch), record]
        : [...existing, record];
      fs.writeFileSync(descriptor, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    try { fs.renameSync(temporary, filePath); }
    finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

function operationStatusClass(response) {
  if (response.status === 'blocked' || response.status === 'challenge') return 'blocked';
  if (response.status === 'timeout') return 'timeout';
  if (response.status === 'error') return 'network_error';
  return classifyHttpStatus(response.statusCode);
}

async function waitForHost(ledger, hostKey, now, wait, isPaused) {
  if (isPaused()) throw new Error('C run paused by operator');
  const previous = ledger.recentHostAttemptAt(hostKey);
  if (previous) {
    const delay = 1050 - (now() - previous);
    if (delay > 0) await wait(delay);
  }
  if (isPaused()) throw new Error('C run paused by operator');
}

async function runScreening(setup, {
  now = () => Date.now(), wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  requestImpl, transportFactory = createBatteryTransport, probe = probeEngineBattery,
  isPaused = () => false,
} = {}) {
  const { candidate, template, controls, ledger, batch, robotsPath, observationsPath,
    captureDirectory, key } = setup;
  const store = openCaptureStore({ directory: captureDirectory, key, worktreeRoots: [ROOT, PARENT], now });
  initializeObservationLog(observationsPath, [ROOT, PARENT]);
  const site = toProbeSite(candidate, template);
  site.engineLedgerPath = ledger.filePath;
  site.engineInstanceId = candidate.id;
  site.engineMode = template.mode;
  const runBase = `${batch.id}-${candidate.id}`;
  const screenRunId = `${runBase}-screen`;
  await refreshAdmissionRobots(setup, { now, wait, requestImpl, isPaused, store, site });
  const policy = loadRobotsCache(robotsPath, [{ id: candidate.id, baseUrl: candidate.baseUrl }], now()).get(candidate.id);
  if (!policy) throw new Error('Missing or invalid robots policy');
  const { plan } = validateControlsAndPolicy(candidate, template, controls, policy, now());
  site.engineRobotsPolicy = policy;
  const recorder = createPilotRecorder({
    logPath: observationsPath, ledgerPath: ledger.filePath, roots: [ROOT, PARENT],
    store, site, step: 'C', networkPath: setup.expectedNetwork || 'production', pageKind: 'primary',
  });
  const transport = transportFactory(site, probe, recorder);
  const hostKey = opaqueHostKey(new URL(candidate.baseUrl).hostname);
  const observations = () => readJsonLines(observationsPath);
  const ledgerEvents = ledger.read();
  const prior = ledgerEvents.filter(event => event.eventType === 'attempt' &&
    event.runId === screenRunId && event.instanceId === candidate.id);
  const latestBySlot = new Map(prior.map(attempt => [attempt.controlSlot, attempt]));
  const outcomesByAttempt = new Map(ledgerEvents.filter(event => event.eventType === 'outcome')
    .map(event => [event.attemptId, event]));
  const observationsByAttempt = new Map(observations().map(item => [item.attemptId, item]));
  const readEvidence = (task, attempt) => {
    const outcome = outcomesByAttempt.get(attempt.attemptId);
    const observation = observationsByAttempt.get(attempt.attemptId);
    if (!outcome || !observation || observation.operation !== task.role ||
        observation.bodyComplete !== true || observation.response?.body?.complete !== true ||
        outcome.statusCode !== observation.response.statusCode) return null;
    try {
      if (!Buffer.isBuffer(store.read(attempt.attemptId))) return null;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.message === 'Capture retention period expired')) return null;
      throw error;
    }
    return { attempt, outcome, observation };
  };
  const passesSlot = (task, evidence) => {
    if (!evidence) return false;
    const { outcome, observation } = evidence;
    if (task.role === 'liveness') {
      return observation.verdict === 'found' && outcome.statusClass === '2xx';
    }
    return ['unknown', 'not_found'].includes(observation.verdict) &&
      ['2xx', '3xx', '4xx'].includes(outcome.statusClass);
  };
  const reusableBySlot = new Map();
  for (const task of SCREENING) {
    const attempt = latestBySlot.get(task.slot);
    if (attempt) {
      const evidence = readEvidence(task, attempt);
      if (passesSlot(task, evidence)) reusableBySlot.set(task.slot, evidence);
    }
  }
  const firstNegative = reusableBySlot.get(1)?.observation;
  const secondNegative = reusableBySlot.get(2)?.observation;
  if (firstNegative?.response.statusCode === 200 && secondNegative?.response.statusCode === 200 &&
      firstNegative.response.body.sha256 === secondNegative.response.body.sha256) {
    reusableBySlot.delete(1);
    reusableBySlot.delete(2);
  }
  const selectedBySlot = new Map();
  for (const task of SCREENING) {
    if (isPaused()) throw new Error('C run paused by operator');
    const reusable = reusableBySlot.get(task.slot);
    if (reusable) {
      selectedBySlot.set(task.slot, reusable.attempt);
      continue;
    }
    const control = task.role === 'liveness'
      ? controls.positiveControls[task.controlIndex]
      : controls.negativeControls[task.controlIndex];
    if (!control || !robotsAllows(policy, new URL((site.apiUrl || site.checkUrl || site.url)
      .replace('{}', encodeURIComponent(control.handle))).href, now())) {
      throw new Error('C screening control is missing or robots-disallowed');
    }
    await waitForHost(ledger, hostKey, now, wait, isPaused);
    const attemptId = ledger.startAttempt({
      runId: screenRunId, instanceId: candidate.id, engineId: candidate.engineId,
      egressPath: 'free', operation: task.role, round: 0, controlSlot: task.slot, hostKey,
    });
    const reservation = {
      attemptId, runId: screenRunId, instanceId: candidate.id, engineId: candidate.engineId,
      operation: task.role, round: 0, controlSlot: task.slot,
    };
    let response;
    try {
      response = await transport(control, {
        role: task.role, round: 0, controlSlot: task.slot, attemptId, runId: screenRunId,
        allowRedirects: false, retryLimit: 0, credentials: false, egressPath: 'free',
        reservation,
      });
    } catch (error) {
      if (error && error.code === 'PILOT_LOCAL_FAILURE') {
        ledger.finishAttempt({
          ...reservation, statusClass: 'local_failure', statusCode: 0, hostKey,
        });
      } else if (!error || error.code !== 'PILOT_CAPTURE_FAILED') {
        ledger.finishAttempt({
          ...reservation, statusClass: 'network_error', statusCode: 0, hostKey,
        });
      }
      throw error;
    }
    if (!response || !Number.isInteger(response.statusCode) || typeof response.status !== 'string') {
      throw new Error('C screening transport returned an invalid response');
    }
    ledger.finishAttempt({
      ...reservation, statusClass: operationStatusClass(response),
      statusCode: response.statusCode, hostKey,
    });
    const outcome = ledger.read().find(event =>
      event.eventType === 'outcome' && event.attemptId === attemptId);
    const observation = observations().find(item => item.attemptId === attemptId);
    if (outcome) outcomesByAttempt.set(attemptId, outcome);
    if (observation) observationsByAttempt.set(attemptId, observation);
    selectedBySlot.set(task.slot, { attemptId, ...reservation });
  }
  const screenEvidence = SCREENING.map(task =>
    readEvidence(task, selectedBySlot.get(task.slot)));
  if (screenEvidence.some(item => !item)) {
    throw new Error('C screening evidence is incomplete');
  }
  const screenOutcomes = screenEvidence.map(item => item.outcome);
  const screenObservations = screenEvidence.map(item => item.observation);
  const positive = screenObservations.find(item => item.operation === 'liveness');
  const negatives = screenObservations.filter(item => item.operation === 'negative')
    .sort((a, b) => a.round - b.round || a.controlSlot - b.controlSlot);
  const wildcard = negatives.length === 2 &&
    negatives.every(item => item.response.statusCode === 200) &&
    negatives[0].response.body.sha256 === negatives[1].response.body.sha256;
  const blockedCount = screenOutcomes.filter(item =>
    ['blocked', 'rate_limited', 'challenge'].includes(item.statusClass)).length;
  const reason = wildcard ? 'wildcard' : blockedCount >= 2 ? 'blocked' :
    positive.verdict !== 'found' ? 'dead' :
      negatives.some(item => !['unknown', 'not_found'].includes(item.verdict)) ? 'other' : null;
  return {
    plan, policy, site, store, recorder, transport,
    passed: positive.verdict === 'found' &&
      negatives.every(item => ['unknown', 'not_found'].includes(item.verdict)) &&
      !wildcard && blockedCount < 2,
    reason,
  };
}

async function refreshAdmissionRobots(setup, {
  now = () => Date.now(), wait, requestImpl,
  isPaused = () => fs.existsSync(setup.pausePath), store, site, force = false,
} = {}) {
  const { candidate, template, ledger, batch, robotsPath, observationsPath, captureDirectory, key } = setup;
  store ||= openCaptureStore({ directory: captureDirectory, key, worktreeRoots: [ROOT, PARENT], now });
  initializeObservationLog(observationsPath, [ROOT, PARENT]);
  site ||= toProbeSite(candidate, template);
  const robotsRunId = `${batch.id}-${candidate.id}-robots`;
  const robotsEvents = ledger.read().filter(event => event.runId === robotsRunId);
  if (!robotsEvents.length || force) {
    const refreshed = await refreshRobotsCache([candidate], robotsPath, {
      ledger, runId: robotsRunId, now, wait, isPaused,
      ...(requestImpl ? { requestImpl } : {}),
      onAttempt: createRobotsRecorder({
        logPath: observationsPath, ledgerPath: ledger.filePath, roots: [ROOT, PARENT],
        store, site, step: 'C', networkPath: setup.expectedNetwork || 'production',
      }),
    });
    if (refreshed.failed.length) throw new Error(refreshed.failed[0].reason);
  } else {
    const completed = robotsEvents.filter(event => event.eventType === 'outcome');
    if (!completed.length || completed[completed.length - 1].statusCode !== 200 &&
        ![404, 410].includes(completed[completed.length - 1].statusCode)) {
      throw new Error('Previously reserved C robots attempts did not produce a usable policy');
    }
  }
}

async function runAdmissionCandidate(setup, {
  now = () => Date.now(), wait, isPaused = () => fs.existsSync(setup.pausePath),
  requestImpl, transportFactory = createBatteryTransport, probe = probeEngineBattery,
} = {}) {
  const priorResult = fs.existsSync(setup.resultsPath)
    ? readResults(setup.resultsPath).find(item =>
      item.candidateId === setup.candidate.id && item.batch === setup.batch.id)
    : null;
  if (priorResult?.status === 'passed') {
    return {
      status: priorResult.status, checksRecorded: 0, complete: true, admissionUpdated: false,
    };
  }
  const screen = await runScreening(setup, {
    now, wait, isPaused, requestImpl, transportFactory, probe,
  });
  if (!screen.passed) {
    const record = {
      schemaVersion: 1, batch: setup.batch.id, candidateId: setup.candidate.id,
      engineId: setup.candidate.engineId, status: 'held', failureClass: screen.reason,
      attemptCount: setup.ledger.read().filter(event => event.eventType === 'attempt' &&
        event.batchId === setup.batch.id).length,
      completedAt: new Date(now()).toISOString(),
    };
    appendResult(setup.resultsPath, record);
    return { status: 'held', reason: screen.reason, checksRecorded: 3, complete: false };
  }
  const runId = `${setup.batch.id}-${setup.candidate.id}-battery`;
  const result = await runPilotRound({
    instanceId: setup.candidate.id, engineId: setup.candidate.engineId, mode: 'found-only',
    runId, plan: screen.plan, robotsPolicy: screen.policy, ledger: setup.ledger,
    attemptCap: 100, transport: screen.transport, readObservations: () => readJsonLines(setup.observationsPath),
    captureStore: screen.store, now, ...(wait ? { wait } : {}), isPaused,
  });
  if (!result.complete) {
    return {
      status: result.status, ...(result.reason ? { reason: result.reason } : {}),
      checksRecorded: result.results.length, complete: false,
    };
  }
  const roundsAt = [1, 2, 3].map(round => {
    const final = result.results.find(item => item.round === round && item.role === 'positive' && item.final);
    return final && final.checkedAt;
  });
  const evaluation = evaluateBattery({
    mode: 'found-only', positiveControls: setup.controls.positiveControls,
    negativeControls: setup.controls.negativeControls, plan: screen.plan,
    results: result.results, roundsAt, fixtureEvidence: setup.controls.fixtureEvidence, now: now(),
  });
  const record = {
    schemaVersion: 1, batch: setup.batch.id, candidateId: setup.candidate.id,
    engineId: setup.candidate.engineId, status: evaluation.passed ? 'passed' : 'failed',
    ...(evaluation.passed ? {} : { failureClass: evaluation.failures[0] || 'other' }),
    attemptCount: setup.ledger.read().filter(event => event.eventType === 'attempt' &&
      event.batchId === setup.batch.id).length,
    completedAt: new Date(now()).toISOString(),
  };
  appendResult(setup.resultsPath, record);
  return {
    status: record.status, checksRecorded: result.results.length, complete: true,
    admissionUpdated: false,
  };
}

async function operatorRun(batchName, manifestPath, candidateId, env = process.env, confirm) {
  if (typeof confirm !== 'function') throw new TypeError('Operator confirmation is required');
  const setup = loadAdmissionSetup(batchName, manifestPath, candidateId, env);
  try {
    const phrase = `GO C ${batchName.toUpperCase()} (${setup.batch.cap})`;
    const confirmation = await confirm(
      `This runs guarded public GET requests on the free ${setup.expectedNetwork} path. Type ${phrase} to continue: `
    );
    if (confirmation !== phrase) throw new Error('Operator confirmation did not match; no requests were sent');
    persistManifestAttestation(setup);
    return await runAdmissionCandidate(setup);
  } finally {
    fs.closeSync(setup.lockDescriptor);
    fs.unlinkSync(setup.lockPath);
  }
}

module.exports = {
  BATCHES, SCREENING, loadAdmissionSetup, operatorRun, runAdmissionCandidate,
  runScreening, validateManifest, persistManifestAttestation, refreshAdmissionRobots, appendResult,
};
