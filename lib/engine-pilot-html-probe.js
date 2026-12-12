'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { loadEngineCatalog, toProbeSite } = require('./engine-catalog');
const { classifyHttpStatus, createLedger, opaqueHostKey, readLedger, reconcileLedger } = require('./engine-ledger');
const { createBatteryTransport } = require('./engine-battery-transport');
const { openCaptureStore } = require('./engine-pilot-capture-store');
const { createPilotRecorder, createRobotsRecorder, initializeObservationLog } = require('./engine-pilot-recorder');
const { loadRobotsCache, robotsAllows } = require('./engine-robots');
const { refreshRobotsCache } = require('./engine-robots-fetch');
const { isPrivateHost } = require('./net-guard');
const { probeEngineBattery } = require('./probe-engine');
const { validateHistory } = require('../scripts/engine-pilot-run');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const PARENT = path.dirname(ROOT);
const BATCH = Object.freeze({ id: 'phase4-html-json-probe', cap: 200, priorAttempts: 0 });
const PHRASE = 'GO HTML JSON PROBE 200';
const SEED = 20261209;
const SAMPLE_SIZE = 40;
const GAP_MS = 1050;

function batchFor(setup) { return setup.batch || BATCH; }
function operationFor(setup) { return setup.probeOperation || 'probe'; }
function stepFor(setup) { return setup.step || 'HTML-PROBE'; }

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

function privatePath(file, { exists = true } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Private paths must be absolute');
  const parent = fs.realpathSync(path.dirname(file));
  if ([ROOT, PARENT].some(root => isWithin(root, parent))) throw new Error('Private paths must be outside all worktrees');
  const result = path.join(parent, path.basename(file));
  if (fs.existsSync(result)) {
    const stat = fs.lstatSync(result);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Private files must be regular files with private permissions');
  } else if (exists) throw new Error('A required private file is missing');
  return result;
}

function privateDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Capture path must be absolute');
  const resolved = fs.realpathSync(directory);
  if ([ROOT, PARENT].some(root => isWithin(root, resolved))) throw new Error('Capture path must be outside all worktrees');
  return resolved;
}

function validateManifest(manifest) {
  const source = manifest && manifest.source;
  if (!manifest || manifest.schemaVersion !== 1 || manifest.batch !== BATCH.id ||
      !source || source.seed !== SEED || source.sampleSize !== SAMPLE_SIZE ||
      source.hostCount !== SAMPLE_SIZE || !/^[a-f0-9]{64}$/.test(source.maigretSha256 || '') ||
      !['maigretSiteCount', 'discourseRecords', 'discourseEnabled'].every(key =>
        Number.isSafeInteger(source[key]) && source[key] >= SAMPLE_SIZE) ||
      !Array.isArray(manifest.instances) || manifest.instances.length !== SAMPLE_SIZE) {
    throw new Error('Invalid fixed HTML probe manifest');
  }
  const seen = new Set();
  return manifest.instances.map((item, index) => {
    if (!item || item.id !== `html-json-${String(index + 1).padStart(4, '0')}` ||
        typeof item.baseUrl !== 'string' || typeof item.usernameClaimed !== 'string' ||
        !item.usernameClaimed || typeof item.usernameUnclaimed !== 'string' || !item.usernameUnclaimed ||
        !Array.isArray(item.protection) || item.protection.some(tag => typeof tag !== 'string')) {
      throw new Error('Invalid HTML probe manifest entry');
    }
    let url;
    try {
      url = new URL(item.baseUrl);
      encodeURIComponent(item.usernameClaimed);
      encodeURIComponent(item.usernameUnclaimed);
    } catch (_) { throw new Error('Invalid HTML probe manifest entry'); }
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const hostKey = opaqueHostKey(hostname);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
        url.pathname !== '/' || net.isIP(hostname) || isPrivateHost(hostname) || seen.has(hostKey)) {
      throw new Error('Manifest requires distinct public HTTPS origins');
    }
    seen.add(hostKey);
    return { ...item, engineId: 'discourse-json', hostKey };
  });
}

function readResults(setup) {
  const batch = batchFor(setup);
  const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  if (!data || data.schemaVersion !== 1 || data.batch !== batch.id || data.batchCap !== batch.cap ||
      data.manifestSha256 !== setup.manifestSha256 || !Array.isArray(data.results)) {
    throw new Error('HTML probe recovery results are invalid or belong to a different manifest');
  }
  const ids = new Set();
  for (const result of data.results) {
    const host = setup.instances.find(item => item.id === result.instanceId);
    if (!host || host.hostKey !== result.hostKey || ids.has(result.instanceId) ||
        !(setup.resultStatuses || ['pass', 'inconclusive', 'filtered-out', 'skip', 'review'])
          .includes(result.status) ||
        typeof result.reason !== 'string' || typeof result.robotsAllowed !== 'boolean' ||
        !Number.isFinite(Date.parse(result.checkedAt)) || !Array.isArray(result.statusCodes) ||
        !Array.isArray(result.verdicts) || !Array.isArray(result.bodySha256s) ||
        !Array.isArray(result.attemptIds) || result.attemptIds.some(id => typeof id !== 'string')) {
      throw new Error('HTML probe recovery result is invalid');
    }
    ids.add(result.instanceId);
  }
  return data;
}

function writeResults(setup, data) {
  const temporary = `${setup.resultsPath}.${crypto.randomUUID()}.new`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, setup.resultsPath); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function initializeResults(setup) {
  const batch = batchFor(setup);
  if (!fs.existsSync(setup.resultsPath)) {
    if (setup.ledger.read().some(event => event.eventType === 'attempt' && event.batchId === batch.id)) {
      throw new Error('HTML probe recovery results are missing; operator reconciliation is required');
    }
    const fd = fs.openSync(setup.resultsPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({
        schemaVersion: 1, batch: batch.id, batchCap: batch.cap,
        manifestSha256: setup.manifestSha256, results: [],
      }, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  return readResults(setup);
}

function appendResult(setup, record) {
  const batch = batchFor(setup);
  const data = readResults(setup);
  const previous = data.results.find(item => item.instanceId === record.instanceId);
  if (previous && !['filtered-out', 'skip'].includes(previous.status)) {
    throw new Error('A finalized HTML probe result cannot be overwritten');
  }
  data.results = data.results.filter(item => item.instanceId !== record.instanceId);
  const attemptIds = setup.ledger.read().filter(event => event.eventType === 'attempt' &&
    event.batchId === batch.id && event.instanceId === record.instanceId).map(event => event.attemptId);
  data.results.push({ ...record, attemptIds });
  data.results.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  writeResults(setup, data);
}

function loadHtmlProbeSetup(batch, manifestPath, env = process.env, { offline = false } = {}) {
  if (batch !== 'html-json-probe') throw new Error('Invalid HTML probe batch');
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== (offline ? '0' : '1') ||
      !['production', 'github-actions'].includes(env.PROBE_ENGINE_NETWORK_PATH)) {
    throw new Error('Invalid HTML probe egress or network path');
  }
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > 11000) throw new Error('Invalid daily cap');
  const ledgerPath = privatePath(env.PROBE_ENGINE_LEDGER_PATH);
  const robotsPath = privatePath(env.PROBE_ENGINE_ROBOTS_CACHE_PATH);
  const observationsPath = privatePath(env.PROBE_ENGINE_OBSERVATIONS_PATH, { exists: false });
  const resultsPath = privatePath(env.PROBE_ENGINE_HTML_PROBE_RESULTS_PATH, { exists: false });
  const lockPath = privatePath(env.PROBE_ENGINE_HTML_PROBE_LOCK_PATH, { exists: false });
  const pausePath = privatePath(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const captureDirectory = privateDirectory(env.PROBE_ENGINE_CAPTURE_DIR);
  const encoded = env.PROBE_ENGINE_CAPTURE_KEY_BASE64;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('Invalid capture key');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Invalid capture key');
  const resolvedManifestPath = privatePath(manifestPath);
  const historyPath = privatePath(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH);
  const privateFiles = [ledgerPath, robotsPath, observationsPath, resultsPath, lockPath, pausePath,
    resolvedManifestPath, historyPath];
  if (new Set(privateFiles).size !== privateFiles.length ||
      privateFiles.some(file => isWithin(captureDirectory, file))) {
    throw new Error('Private probe files must use distinct paths outside the capture directory');
  }
  const bytes = fs.readFileSync(resolvedManifestPath);
  const manifestSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const instances = Object.freeze(validateManifest(JSON.parse(bytes.toString('utf8')))
    .map(item => Object.freeze({ ...item, protection: Object.freeze([...item.protection]) })));
  const events = readLedger(ledgerPath);
  validateHistory(events, JSON.parse(fs.readFileSync(historyPath, 'utf8')));
  if (!reconcileLedger(events).reconciled) throw new Error('Shared ledger requires reconciliation');
  if (events.some(event => event.eventType === 'attempt' && event.batchId === BATCH.id) &&
      (!fs.existsSync(resultsPath) || !fs.existsSync(observationsPath))) {
    throw new Error('HTML probe recovery state is missing; operator reconciliation is required');
  }
  const ledger = createLedger(ledgerPath, {
    batch: BATCH, maxPerInstance: 100, maxPerHost: 100, minSpacingMs: GAP_MS, maxTotalPerDay: dailyCap,
  });
  ledger.filePath = ledgerPath;
  const template = loadEngineCatalog(ROOT).templates['discourse-json'];
  const lockDescriptor = fs.openSync(lockPath, 'wx', 0o600);
  return { instances, manifestSha256, ledger, ledgerPath, robotsPath, observationsPath, resultsPath,
    lockPath, lockDescriptor, pausePath, captureDirectory, privateFiles, key,
    expectedNetwork: env.PROBE_ENGINE_NETWORK_PATH,
    template };
}

function closeSetup(setup) {
  fs.closeSync(setup.lockDescriptor);
  fs.unlinkSync(setup.lockPath);
}

function isFinal(result) {
  return result && ['pass', 'inconclusive', 'review', 'pivot-yes', 'pivot-no'].includes(result.status);
}

function hasLedgerAttempts(setup, host, record) {
  if (!Array.isArray(record.attemptIds) || record.attemptIds.length === 0) return false;
  const attempts = new Set(setup.ledger.read().filter(event =>
    event.eventType === 'attempt' && event.batchId === batchFor(setup).id &&
    event.instanceId === host.id && event.hostKey === host.hostKey).map(event => event.attemptId));
  return record.attemptIds.every(id => attempts.has(id));
}

function requireFinalLedgerLinkage(setup, host, record) {
  if (!hasLedgerAttempts(setup, host, record)) {
    throw new Error('Final result does not match the shared ledger; operator reconciliation is required');
  }
}

function siteFor(setup, host) {
  const site = toProbeSite(host, setup.template);
  site.engineLedgerPath = setup.ledgerPath;
  return site;
}

function pathsFor(site, host, setup = null) {
  const handles = setup && setup.handlesFor
    ? setup.handlesFor(host) : [host.usernameClaimed, host.usernameUnclaimed];
  return handles.map(handle => {
    const target = new URL(site.apiUrl.replace('{}', encodeURIComponent(handle)));
    return { handle, path: `${target.pathname}${target.search}`, url: target.href };
  });
}

function baseRecord(host, status, reason, now) {
  return { instanceId: host.id, hostKey: host.hostKey, status, reason, statusCodes: [], verdicts: [],
    bodySha256s: [], robotsAllowed: false, attemptIds: [], checkedAt: new Date(now()).toISOString() };
}

function recordFor(setup, host, status, reason, now, details = {}) {
  const create = setup.recordFor || baseRecord;
  return { ...create(host, status, reason, now), ...details };
}

function stopRun(error) {
  return /daily attempt cap|total batch attempt cap|batch configuration changed|ledger.*(?:integrity|pending)|paused by operator/i
    .test(error && error.message || '');
}

function getStore(setup, now) {
  initializeObservationLog(setup.observationsPath, [ROOT, PARENT]);
  return openCaptureStore({ directory: setup.captureDirectory, key: setup.key, worktreeRoots: [ROOT, PARENT], now });
}

function getPolicy(setup, host, now) {
  const policy = loadRobotsCache(setup.robotsPath, [host], now()).get(host.id);
  if (!policy) throw new Error('Missing or invalid robots policy');
  return policy;
}

async function refreshHost(setup, host, { now = () => Date.now(), wait, requestImpl } = {}) {
  if (!setup.instances.includes(host)) throw new Error('Host is not in the private manifest');
  if (fs.existsSync(setup.pausePath)) throw new Error('HTML probe paused by operator');
  const site = siteFor(setup, host);
  const store = getStore(setup, now);
  const batch = batchFor(setup);
  const refreshed = await refreshRobotsCache([host], setup.robotsPath, {
    ledger: setup.ledger, runId: `${batch.id}-${host.id}-robots`, now,
    isPaused: () => fs.existsSync(setup.pausePath),
    allowedOrigins: setup.instances.map(item => new URL(item.baseUrl).origin),
    minSpacingMs: GAP_MS, fixedControlSlot: true,
    ...(wait ? { wait } : {}), ...(requestImpl ? { requestImpl } : {}),
    onAttempt: createRobotsRecorder({ logPath: setup.observationsPath, ledgerPath: setup.ledgerPath,
      roots: [ROOT, PARENT], store, site, step: stepFor(setup), networkPath: setup.expectedNetwork }),
  });
  if (refreshed.failed.length) throw new Error(refreshed.failed[0].reason);
}

function hasFreshBatchRobots(setup, host, now) {
  const batch = batchFor(setup);
  const events = setup.ledger.read();
  const last = events.filter(event => event.eventType === 'attempt' && event.batchId === batch.id &&
    event.instanceId === host.id && event.operation === 'robots').at(-1);
  if (!last) return false;
  const outcome = events.find(event => event.eventType === 'outcome' && event.attemptId === last.attemptId);
  if (!outcome || !(outcome.statusClass === '2xx' || [404, 410].includes(outcome.statusCode))) return false;
  try { return Date.parse(getPolicy(setup, host, now).checkedAt) >= Date.parse(last.timestamp); }
  catch (_) { return false; }
}

async function refreshHosts(setup, options = {}) {
  const now = options.now || (() => Date.now());
  const batch = batchFor(setup);
  const ready = [];
  for (const host of setup.runInstances || setup.instances) {
    const previous = readResults(setup).results.find(item => item.instanceId === host.id);
    if (isFinal(previous)) {
      requireFinalLedgerLinkage(setup, host, previous);
      continue;
    }
    try {
      if (previous || !hasFreshBatchRobots(setup, host, now)) await refreshHost(setup, host, options);
      const policy = getPolicy(setup, host, now);
      if (!pathsFor(siteFor(setup, host), host, setup).every(item => robotsAllows(policy, item.url, now()))) {
        appendResult(setup, recordFor(setup, host, 'skip', 'robots_disallowed', now));
      } else {
        const results = readResults(setup);
        if (results.results.some(item => item.instanceId === host.id && item.status === 'skip')) {
          results.results = results.results.filter(item => item.instanceId !== host.id);
          writeResults(setup, results);
        }
        ready.push(host);
      }
    } catch (error) {
      if (stopRun(error) || !reconcileLedger(setup.ledger.read()).reconciled) throw error;
      appendResult(setup, recordFor(setup, host, 'skip', 'robots_unavailable', now));
    }
  }
  return ready;
}

function verdictFor(evidence) {
  const [claimed, unclaimed] = evidence;
  const blocked = evidence.find(item => item && (
    item.observation.verdict === 'blocked' ||
    ['blocked', 'rate_limited', 'challenge'].includes(item.outcome.statusClass)));
  if (blocked) return { status: 'filtered-out',
    reason: ['blocked', 'rate_limited', 'challenge'].includes(blocked.outcome.statusClass)
      ? blocked.outcome.statusClass : 'blocked' };
  if (claimed && (claimed.observation.reasonCodes.includes('engine_login_wall') ||
      claimed.observation.classification?.type === 'login_wall')) {
    return { status: 'filtered-out', reason: 'login-wall' };
  }
  if (evidence.some(item => !item)) return { status: 'filtered-out', reason: 'incomplete_evidence' };
  if (evidence.some(item => item.outcome.statusClass === 'timeout')) {
    return { status: 'filtered-out', reason: 'timeout' };
  }
  if (evidence.some(item => item.outcome.statusClass === 'network_error')) {
    return { status: 'filtered-out', reason: 'network_error' };
  }
  if (evidence.some(item => ['local_failure', '5xx'].includes(item.outcome.statusClass) ||
      item.observation.verdict === 'error' ||
      item.observation.redirectChain.some(hop => hop.valid === false || hop.sameOrigin === false))) {
    return { status: 'filtered-out', reason: 'error' };
  }
  if (unclaimed.observation.verdict === 'found') return { status: 'review', reason: 'found-for-unclaimed' };
  if (evidence.every(item => item.observation.response.statusCode === 200) &&
      claimed.observation.response.body.sha256 === unclaimed.observation.response.body.sha256) {
    return { status: 'filtered-out', reason: 'wildcard' };
  }
  if ([404, 410].includes(claimed.observation.response.statusCode) &&
      claimed.observation.reasonCodes.includes('engine_ambiguous_absence')) {
    return { status: 'inconclusive', reason: 'claimed-absent' };
  }
  if (claimed.observation.verdict === 'found' &&
      ['unknown', 'not_found'].includes(unclaimed.observation.verdict) &&
      ['2xx', '3xx', '4xx'].includes(unclaimed.outcome.statusClass)) {
    if ([404, 410].includes(unclaimed.observation.response.statusCode) &&
        unclaimed.observation.reasonCodes.includes('engine_ambiguous_absence')) {
      return { status: 'pass', reason: 'json-answers' };
    }
    return { status: 'pass', reason: 'non-404' };
  }
  return { status: 'filtered-out', reason: 'error' };
}

function evidenceFor(setup, host, slot, store) {
  const batch = batchFor(setup);
  const operation = operationFor(setup);
  const events = setup.ledger.read();
  const attempts = events.filter(event => event.eventType === 'attempt' && event.batchId === batch.id &&
    event.instanceId === host.id && event.hostKey === host.hostKey && event.operation === operation &&
    event.round === 0 && event.controlSlot === slot);
  const attempt = attempts.at(-1);
  if (!attempt) return null;
  const outcome = events.find(event => event.eventType === 'outcome' && event.attemptId === attempt.attemptId);
  const observations = fs.readFileSync(setup.observationsPath, 'utf8').split(/\r?\n/)
    .filter(Boolean).map(line => JSON.parse(line));
  const observation = observations.find(item => item.attemptId === attempt.attemptId);
  if (!outcome || !observation || observation.operation !== operation ||
      observation.bodyComplete !== true || observation.response?.body?.complete !== true ||
      !Array.isArray(observation.reasonCodes) || !Array.isArray(observation.redirectChain) ||
      outcome.statusCode !== observation.response.statusCode) return null;
  try {
    const body = store.read(attempt.attemptId);
    if (!Buffer.isBuffer(body) ||
        crypto.createHash('sha256').update(body).digest('hex') !== observation.response.body.sha256) return null;
  }
  catch (error) {
    if (error.code === 'ENOENT' || error.message === 'Capture retention period expired') return null;
    throw error;
  }
  return { attempt, outcome, observation };
}

async function waitForHost(setup, host, now, wait) {
  if (fs.existsSync(setup.pausePath)) throw new Error('HTML probe paused by operator');
  const instancePrevious = setup.ledger.read().filter(event =>
    event.eventType === 'attempt' && event.instanceId === host.id)
    .reduce((latest, event) => Math.max(latest, Date.parse(event.timestamp)), 0);
  const previous = Math.max(setup.ledger.recentHostAttemptAt(host.hostKey), instancePrevious);
  if (previous && GAP_MS - (now() - previous) > 0) await wait(GAP_MS - (now() - previous));
  if (fs.existsSync(setup.pausePath)) throw new Error('HTML probe paused by operator');
}

async function probeHost(setup, host, {
  now = () => Date.now(), wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  transportFactory = createBatteryTransport, probe = probeEngineBattery,
} = {}) {
  if (!setup.instances.includes(host)) throw new Error('Host is not in the private manifest');
  const prior = readResults(setup).results.find(item => item.instanceId === host.id);
  if (isFinal(prior)) {
    requireFinalLedgerLinkage(setup, host, prior);
    return prior;
  }
  const site = siteFor(setup, host);
  let policy;
  try { policy = getPolicy(setup, host, now); }
  catch (_) {
    const record = recordFor(setup, host, 'skip', 'robots_unavailable', now);
    appendResult(setup, record);
    return record;
  }
  const controls = pathsFor(site, host, setup);
  if (!controls.every(control => robotsAllows(policy, control.url, now()))) {
    const record = recordFor(setup, host, 'skip', 'robots_disallowed', now);
    appendResult(setup, record);
    return record;
  }
  site.engineRobotsPolicy = policy;
  const store = getStore(setup, now);
  const recorder = createPilotRecorder({ logPath: setup.observationsPath, ledgerPath: setup.ledgerPath,
    roots: [ROOT, PARENT], store, site, step: stepFor(setup), networkPath: setup.expectedNetwork,
    pageKind: 'primary' });
  const transport = transportFactory(site, probe, recorder);
  const batch = batchFor(setup);
  const operation = operationFor(setup);
  const runId = `${batch.id}-${host.id}`;
  const evidence = [];
  const responses = [];
  for (let index = 0; index < controls.length; index++) {
    const slot = index + 1;
    const candidate = evidenceFor(setup, host, slot, store);
    const previous = candidate && (!prior || !prior.attemptIds.includes(candidate.attempt.attemptId))
      ? candidate : null;
    if (previous) {
      evidence.push(previous);
      responses.push({ statusCode: previous.observation.response.statusCode, status: previous.observation.verdict });
      if (previous.observation.verdict === 'blocked' ||
          ['blocked', 'rate_limited', 'challenge'].includes(previous.outcome.statusClass)) break;
      continue;
    }
    const lastAttempt = setup.ledger.read().filter(event => event.eventType === 'attempt' &&
      event.batchId === batch.id && event.instanceId === host.id && event.operation === operation &&
      event.controlSlot === slot).at(-1);
    if (!candidate && lastAttempt && (!prior || !prior.attemptIds.includes(lastAttempt.attemptId))) {
      const outcome = setup.ledger.read().find(event =>
        event.eventType === 'outcome' && event.attemptId === lastAttempt.attemptId);
      const observation = fs.readFileSync(setup.observationsPath, 'utf8').split(/\r?\n/).filter(Boolean)
        .map(line => JSON.parse(line)).find(item => item.attemptId === lastAttempt.attemptId);
      const record = { ...recordFor(setup, host, 'filtered-out', 'incomplete_evidence', now), robotsAllowed: true,
        statusCodes: [...responses.map(item => item.statusCode), outcome?.statusCode ?? null],
        verdicts: [...responses.map(item => item.status), observation?.verdict ?? null],
        bodySha256s: [...evidence.map(item => item.observation.response.body.sha256), null] };
      appendResult(setup, record);
      return record;
    }
    await waitForHost(setup, host, now, wait);
    const reservation = { runId, instanceId: host.id, engineId: setup.engineId || 'discourse-json',
      operation, round: 0, controlSlot: slot };
    reservation.attemptId = setup.ledger.startAttempt({ ...reservation, hostKey: host.hostKey });
    let response;
    try {
      response = await transport(controls[index], { role: 'probe', round: 0, controlSlot: slot,
        attemptId: reservation.attemptId, runId, allowRedirects: false, retryLimit: 0,
        credentials: false, egressPath: 'free', reservation });
    } catch (error) {
      if (error.code !== 'PILOT_CAPTURE_FAILED') {
        setup.ledger.finishAttempt({ ...reservation, hostKey: host.hostKey,
          statusClass: error.code === 'PILOT_LOCAL_FAILURE' ? 'local_failure' : 'network_error', statusCode: 0 });
      }
      throw error;
    }
    if (!response || !Number.isInteger(response.statusCode) || typeof response.status !== 'string') {
      throw new Error('Invalid probe transport response');
    }
    responses.push(response);
    const statusClass = response.status === 'blocked' || response.status === 'challenge' ? 'blocked'
      : response.status === 'timeout' ? 'timeout'
        : response.status === 'error' ? 'network_error' : classifyHttpStatus(response.statusCode);
    setup.ledger.finishAttempt({ ...reservation, statusClass, statusCode: response.statusCode, hostKey: host.hostKey });
    const captured = evidenceFor(setup, host, slot, store);
    evidence.push(captured);
    if (statusClass === 'blocked' || statusClass === 'rate_limited' || statusClass === 'challenge') {
      if (!captured) {
        const record = { ...recordFor(setup, host, 'filtered-out', statusClass, now), robotsAllowed: true,
          statusCodes: [response.statusCode], verdicts: [response.status], attemptIds: [reservation.attemptId] };
        appendResult(setup, record);
        return record;
      }
      break;
    }
  }
  const decision = (setup.verdictFor || verdictFor)(evidence);
  const record = { ...recordFor(setup, host, decision.status, decision.reason, now), robotsAllowed: true,
    statusCodes: responses.map(item => item.statusCode),
    verdicts: responses.map(item => item.status),
    bodySha256s: evidence.map(item => item?.observation.response.body.sha256 ?? null),
    attemptIds: evidence.map(item => item?.attempt.attemptId ?? null) };
  if (setup.decorateResult) Object.assign(record, setup.decorateResult({ host, decision, evidence, store, record }));
  appendResult(setup, record);
  return record;
}

async function runHosts(setup, options = {}) {
  const now = options.now || (() => Date.now());
  const batch = batchFor(setup);
  for (const host of setup.runInstances || setup.instances) {
    const previous = readResults(setup).results.find(item => item.instanceId === host.id);
    if (isFinal(previous)) {
      requireFinalLedgerLinkage(setup, host, previous);
      if (setup.validateResume) setup.validateResume(host, previous);
    }
    if (isFinal(previous) || (previous?.status === 'skip' && !setup.retrySkips)) continue;
    try { await probeHost(setup, host, options); }
    catch (error) {
      if (stopRun(error) || !reconcileLedger(setup.ledger.read()).reconciled) throw error;
      appendResult(setup, recordFor(setup, host, 'filtered-out',
        /repeated blocks/i.test(error.message || '') ? 'blocked' : 'incomplete_evidence', now));
    }
  }
  return { completed: readResults(setup).results.length, batch: batch.id, batchCap: batch.cap };
}

async function operatorRun(batch, manifest, env, confirm, options = {}) {
  if (typeof confirm !== 'function') throw new Error('Operator confirmation is required');
  const setup = loadHtmlProbeSetup(batch, manifest, env);
  try {
    if (await confirm(`Type ${PHRASE} to continue: `) !== PHRASE) {
      throw new Error('Operator confirmation did not match; no requests were sent');
    }
    initializeResults(setup);
    if (env.PROBE_ENGINE_NETWORK_PATH === 'production') await refreshHosts(setup, options);
    return await runHosts(setup, options);
  } finally { closeSetup(setup); }
}

module.exports = { BATCH, PHRASE, SAMPLE_SIZE, SEED, appendResult, baseRecord, closeSetup,
  getPolicy, getStore, hasLedgerAttempts, initializeResults, isFinal, loadHtmlProbeSetup, pathsFor, readResults,
  privateDirectory, privatePath, refreshHost, refreshHosts, siteFor, stopRun, validateManifest, verdictFor, probeHost, runHosts,
  operatorRun };
