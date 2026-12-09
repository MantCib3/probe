'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createLedger, opaqueHostKey, readLedger, reconcileLedger } = require('./engine-ledger');
const { loadEngineCatalog } = require('./engine-catalog');
const {
  appendResult, baseRecord, closeSetup, getPolicy, getStore, initializeResults,
  isFinal, pathsFor, privateDirectory, privatePath, readResults, refreshHost, refreshHosts,
  runHosts, siteFor, stopRun, probeHost,
} = require('./engine-pilot-html-probe');
const { validateHistory } = require('../scripts/engine-pilot-run');

const BATCH = Object.freeze({ id: 'phase4-bulk-discourse', cap: 11000, priorAttempts: 0 });
const PHRASE = 'GO BULK DISCOURSE 11000';
const MAX_SLICE_SIZE = 200;
const GAP_MS = 1050;
const RESULT_STATUSES = Object.freeze(['pass', 'filtered-out', 'skip', 'review']);

function validPublicOrigin(value) {
  let url;
  try { url = new URL(value); } catch (_) { return null; }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      url.pathname !== '/' || !host || net.isIP(host) || host === 'localhost' ||
      host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      host.endsWith('.home.arpa')) return null;
  return url;
}

function validateBulkManifest(manifest) {
  const source = manifest && manifest.source;
  const sourceCounts = ['maigretSiteCount', 'discourseJsonRecords', 'discourseJsonEnabled',
    'discourseRecords', 'discourseEnabled', 'excludedCandidates', 'alreadyCatalogued', 'hostCount'];
  if (!manifest || manifest.schemaVersion !== 1 || manifest.batch !== BATCH.id ||
      !source || !/^[a-f0-9]{64}$/.test(source.maigretSha256 || '') ||
      sourceCounts.some(key => !Number.isSafeInteger(source[key]) || source[key] < 0) ||
      source.hostCount < 1 || source.hostCount !== manifest.instances?.length ||
      source.discourseJsonHosts !== manifest.instances?.filter(item => item.engine === 'discourse-json').length ||
      source.discourseHtmlHosts !== manifest.instances?.filter(item => item.engine === 'discourse-html').length ||
      !Number.isSafeInteger(source.rejectedRecords) || source.rejectedRecords < 0 ||
      !Array.isArray(manifest.negativeUsernames) || manifest.negativeUsernames.length !== 2 ||
      manifest.negativeUsernames.some(value => typeof value !== 'string' || !/^[a-z0-9]{32}$/.test(value)) ||
      manifest.negativeUsernames[0] === manifest.negativeUsernames[1] ||
      !Array.isArray(manifest.instances)) {
    throw new TypeError('Invalid bulk Discourse manifest');
  }
  const seen = new Set();
  let catalogued = 0;
  const instances = manifest.instances.map((item, index) => {
    if (!item || item.id !== `bulk-discourse-${String(index + 1).padStart(4, '0')}` ||
        !['discourse-json', 'discourse-html'].includes(item.engine) ||
        typeof item.alreadyCatalogued !== 'boolean') {
      throw new TypeError('Invalid bulk Discourse manifest entry');
    }
    const url = validPublicOrigin(item.baseUrl);
    if (!url) throw new TypeError('Bulk manifests require public HTTPS origins');
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    const hostKey = opaqueHostKey(hostname);
    if (seen.has(hostKey)) throw new TypeError('Bulk manifest contains duplicate hosts');
    seen.add(hostKey);
    if (item.alreadyCatalogued) catalogued++;
    return {
      ...item,
      baseUrl: url.origin,
      engineId: 'discourse-json',
      usernameClaimed: manifest.negativeUsernames[0],
      usernameUnclaimed: manifest.negativeUsernames[1],
      hostKey,
    };
  });
  if (catalogued !== source.alreadyCatalogued) {
    throw new TypeError('Bulk manifest catalogued-host count does not match its source block');
  }
  return instances;
}

function validatePivotManifest(manifest) {
  const source = manifest && manifest.source;
  const required = ['jsonPassHosts', 'htmlPassHosts', 'jsonSampled', 'htmlSampled',
    'jsonShortfall', 'htmlShortfall', 'skippedNoClaimed'];
  if (!manifest || manifest.schemaVersion !== 1 || manifest.batch !== 'phase4-pivot-discourse' ||
      !source || !/^[a-f0-9]{64}$/.test(source.maigretSha256 || '') ||
      !/^[a-f0-9]{64}$/.test(source.bulkResultsSha256 || '') ||
      source.seed !== 20261209 ||
      required.some(key => !Number.isSafeInteger(source[key]) || source[key] < 0) ||
      !Array.isArray(manifest.instances) || manifest.instances.length < 1 ||
      manifest.instances.length > 80 || source.jsonSampled + source.htmlSampled !== manifest.instances.length) {
    throw new TypeError('Invalid pivot Discourse manifest');
  }
  const seen = new Set();
  let htmlStarted = false;
  const instances = manifest.instances.map((item, index) => {
    if (!item || item.id !== `pivot-discourse-${String(index + 1).padStart(4, '0')}` ||
        !['discourse-json', 'discourse-html'].includes(item.engine) ||
        typeof item.usernameClaimed !== 'string' || !item.usernameClaimed.trim()) {
      throw new TypeError('Invalid pivot Discourse manifest entry');
    }
    if (item.engine === 'discourse-html') htmlStarted = true;
    if (item.engine === 'discourse-json' && htmlStarted) {
      throw new TypeError('Pivot manifest must list Json hosts before HTML hosts');
    }
    const url = validPublicOrigin(item.baseUrl);
    if (!url) throw new TypeError('Pivot manifests require public HTTPS origins');
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    const hostKey = opaqueHostKey(hostname);
    if (seen.has(hostKey)) throw new TypeError('Pivot manifest contains duplicate hosts');
    seen.add(hostKey);
    return { ...item, baseUrl: url.origin, engineId: 'discourse-json', hostKey };
  });
  if (instances.filter(item => item.engine === 'discourse-json').length !== source.jsonSampled ||
      instances.filter(item => item.engine === 'discourse-html').length !== source.htmlSampled ||
      source.jsonSampled > 40 || source.htmlSampled > 40 ||
      source.jsonShortfall !== 40 - source.jsonSampled ||
      source.htmlShortfall !== 40 - source.htmlSampled) {
    throw new TypeError('Pivot manifest sample counts do not match its source block');
  }
  return instances;
}

function validatePivotFullManifest(manifest) {
  const source = manifest && manifest.source;
  const counts = ['jsonPassHosts', 'htmlPassHosts', 'hostCount', 'skippedNoClaimed'];
  if (!manifest || manifest.schemaVersion !== 1 || manifest.batch !== 'phase4-pivot-full' ||
      !source || !/^[a-f0-9]{64}$/.test(source.maigretSha256 || '') ||
      !/^[a-f0-9]{64}$/.test(source.bulkResultsSha256 || '') ||
      counts.some(key => !Number.isSafeInteger(source[key]) || source[key] < 0) ||
      source.skippedNoClaimed !== 0 || !Array.isArray(manifest.instances) ||
      manifest.instances.length < 1 || manifest.instances.length > 2662 ||
      source.hostCount !== manifest.instances.length) {
    throw new TypeError('Invalid pivot-full Discourse manifest');
  }
  const seen = new Set();
  let htmlStarted = false;
  const instances = manifest.instances.map((item, index) => {
    if (!item || item.id !== `pivot-full-discourse-${String(index + 1).padStart(4, '0')}` ||
        !['discourse-json', 'discourse-html'].includes(item.engine) ||
        typeof item.usernameClaimed !== 'string' || !item.usernameClaimed.trim()) {
      throw new TypeError('Invalid pivot-full Discourse manifest entry');
    }
    if (item.engine === 'discourse-html') htmlStarted = true;
    if (item.engine === 'discourse-json' && htmlStarted) {
      throw new TypeError('Pivot-full manifest must list Json hosts before HTML hosts');
    }
    const url = validPublicOrigin(item.baseUrl);
    if (!url) throw new TypeError('Pivot-full manifests require public HTTPS origins');
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    const hostKey = opaqueHostKey(hostname);
    if (seen.has(hostKey)) throw new TypeError('Pivot-full manifest contains duplicate hosts');
    seen.add(hostKey);
    return { ...item, baseUrl: url.origin, engineId: 'discourse-json', hostKey };
  });
  if (instances.filter(item => item.engine === 'discourse-json').length !== source.jsonPassHosts ||
      instances.filter(item => item.engine === 'discourse-html').length !== source.htmlPassHosts) {
    throw new TypeError('Pivot-full manifest counts do not match its source block');
  }
  return instances;
}

function validateRecordedAttempts(setup, host, record) {
  const attempts = setup.ledger.read().filter(event => event.eventType === 'attempt' &&
    event.batchId === setup.batch.id && event.instanceId === host.id && event.hostKey === host.hostKey);
  const attemptIds = new Set(attempts.map(event => event.attemptId));
  if (!attempts.length || !Array.isArray(record.attemptIds) || !record.attemptIds.length ||
      record.attemptIds.some(id => !attemptIds.has(id))) {
    throw new Error('Final result does not match the shared ledger; operator reconciliation is required');
  }
}

function sliceHosts(instances, offset, limit, maxSize) {
  if (!Array.isArray(instances) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > maxSize || offset >= instances.length) {
    throw new Error('Invalid host slice or slice starts past the manifest end');
  }
  return instances.slice(offset, offset + limit);
}

function createProbeSetup({
  manifestPath, env = process.env, offline = false, batch, resultsEnv, lockEnv,
  validateManifest, step, operation, handlesFor, resultStatuses, recordForHost,
  verdictForHost, decorateResult, maxInstances = 200, offset = 0, limit = maxInstances,
  retrySkips = true,
}) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== (offline ? '0' : '1') ||
      !['production', 'github-actions'].includes(env.PROBE_ENGINE_NETWORK_PATH)) {
    throw new Error('Invalid bulk/pivot egress or network path');
  }
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > 11000) {
    throw new Error('Daily attempt cap must be between 1 and 11000');
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > maxInstances) throw new Error('Invalid host slice');
  const ledgerPath = privatePath(env.PROBE_ENGINE_LEDGER_PATH);
  const robotsPath = privatePath(env.PROBE_ENGINE_ROBOTS_CACHE_PATH);
  const observationsPath = privatePath(env.PROBE_ENGINE_OBSERVATIONS_PATH, { exists: false });
  const resultsPath = privatePath(env[resultsEnv], { exists: false });
  const lockPath = privatePath(env[lockEnv], { exists: false });
  const pausePath = privatePath(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const captureDirectory = privateDirectory(env.PROBE_ENGINE_CAPTURE_DIR);
  const encoded = env.PROBE_ENGINE_CAPTURE_KEY_BASE64;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('Invalid capture key');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Invalid capture key');
  const resolvedManifestPath = privatePath(manifestPath);
  const historyPath = privatePath(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH);
  const privateFiles = [ledgerPath, robotsPath, observationsPath, resultsPath, lockPath, pausePath,
    resolvedManifestPath, historyPath];
  if (new Set(privateFiles).size !== privateFiles.length ||
      privateFiles.some(file => {
        const relative = path.relative(captureDirectory, file);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative));
      })) {
    throw new Error('Private probe files must use distinct paths outside the capture directory');
  }
  const bytes = fs.readFileSync(resolvedManifestPath);
  const manifestSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const manifest = JSON.parse(bytes.toString('utf8'));
  const instances = Object.freeze(validateManifest(manifest)
    .map(item => Object.freeze({ ...item })));
  const runInstances = Object.freeze(sliceHosts(instances, offset, limit, maxInstances));
  const events = readLedger(ledgerPath);
  validateHistory(events, JSON.parse(fs.readFileSync(historyPath, 'utf8')));
  if (!reconcileLedger(events).reconciled) throw new Error('Shared ledger requires reconciliation');
  if (events.some(event => event.eventType === 'attempt' && event.batchId === batch.id) &&
      (!fs.existsSync(resultsPath) || !fs.existsSync(observationsPath))) {
    throw new Error('Probe recovery state is missing; operator reconciliation is required');
  }
  const ledger = createLedger(ledgerPath, {
    batch, maxPerInstance: 100, maxPerHost: 100, attemptCap: 100,
    minSpacingMs: GAP_MS, maxTotalPerDay: dailyCap,
  });
  ledger.filePath = ledgerPath;
  const template = loadEngineCatalog(path.resolve(__dirname, '..')).templates['discourse-json'];
  let selectedInstances = runInstances;
  if (!offline && env.PROBE_ENGINE_NETWORK_PATH === 'github-actions') {
    const preflightPath = privatePath(env.ENGINE_PREFLIGHT_MANIFEST);
    if (privateFiles.includes(preflightPath)) {
      throw new Error('Preflight manifest must not overlap private probe state');
    }
    const relative = path.relative(captureDirectory, preflightPath);
    if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative))) {
      throw new Error('Preflight manifest must be outside the capture directory');
    }
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    if (!preflight || preflight.schemaVersion !== 1 || !Array.isArray(preflight.instances)) {
      throw new Error('Current robots preflight manifest is invalid');
    }
    const expected = new Map(runInstances.map(host => [host.id, host]));
    const ready = [];
    const seen = new Set();
    const preflightSetup = { template, ledgerPath, handlesFor };
    for (const entry of preflight.instances) {
      const host = expected.get(entry && entry.id);
      if (!host || seen.has(host.id) || entry.baseUrl !== host.baseUrl ||
          !Array.isArray(entry.paths) ||
          JSON.stringify(entry.paths) !== JSON.stringify(pathsFor(siteFor(preflightSetup, host), host,
            preflightSetup).map(item => item.path))) {
        throw new Error('Current robots preflight does not match the selected manifest slice');
      }
      seen.add(host.id);
      ready.push(host);
    }
    selectedInstances = ready;
  }
  const lockDescriptor = fs.openSync(lockPath, 'wx', 0o600);
  return {
    batch, instances, runInstances: Object.freeze(selectedInstances), manifest, manifestSha256, ledger, ledgerPath,
    robotsPath, observationsPath, resultsPath, lockPath, lockDescriptor, pausePath,
    captureDirectory, privateFiles, key, expectedNetwork: env.PROBE_ENGINE_NETWORK_PATH,
    template, step, probeOperation: operation, handlesFor, resultStatuses,
    recordFor: recordForHost, verdictFor: verdictForHost, decorateResult, retrySkips,
    validateResume(host, record) { return validateRecordedAttempts(this, host, record); },
  };
}

function loadBulkSetup(batchName, manifestPath, env = process.env, {
  offline = false, offset = 0, limit = MAX_SLICE_SIZE,
} = {}) {
  if (batchName !== 'bulk') throw new Error('Bulk batch must be bulk');
  return createProbeSetup({
    manifestPath, env, offline, batch: BATCH,
    resultsEnv: 'PROBE_ENGINE_BULK_RESULTS_PATH', lockEnv: 'PROBE_ENGINE_BULK_LOCK_PATH',
    validateManifest: validateBulkManifest, step: 'BULK', operation: 'negative',
    handlesFor: host => [host.usernameClaimed, host.usernameUnclaimed],
    resultStatuses: RESULT_STATUSES,
    recordForHost: (host, status, reason, now) => ({
      ...baseRecord(host, status, reason, now), engine: host.engine,
    }),
    verdictForHost: verdictForBulk, offset, limit, maxInstances: MAX_SLICE_SIZE,
  });
}

function verdictForBulk(evidence) {
  const blocked = evidence.find(item => item && (
    item.observation.verdict === 'blocked' ||
    item.observation.response.statusCode === 429 ||
    ['blocked', 'rate_limited', 'challenge'].includes(item.outcome.statusClass)));
  if (blocked) return { status: 'filtered-out',
    reason: ['blocked', 'rate_limited', 'challenge'].includes(blocked.outcome.statusClass)
      ? blocked.outcome.statusClass : 'blocked' };
  if (evidence.some(item => item?.observation.verdict === 'found')) {
    return { status: 'review', reason: 'found-for-nonexistent' };
  }
  if (evidence.some(item => !item)) return { status: 'filtered-out', reason: 'incomplete_evidence' };
  if (evidence.some(item => item.observation.reasonCodes.includes('engine_login_wall') ||
      item.observation.classification?.type === 'login_wall')) {
    return { status: 'filtered-out', reason: 'login-wall' };
  }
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
  if (evidence.every(item => item.observation.response.statusCode === 200) &&
      evidence[0].observation.response.body.sha256 === evidence[1].observation.response.body.sha256) {
    return { status: 'filtered-out', reason: 'wildcard' };
  }
  if (evidence.every(item => [404, 410].includes(item.observation.response.statusCode))) {
    return { status: 'pass', reason: 'expected-absence' };
  }
  if (evidence.every(item => ['unknown', 'not_found'].includes(item.observation.verdict) &&
      ['2xx', '3xx', '4xx'].includes(item.outcome.statusClass))) {
    return { status: 'pass', reason: 'non-404' };
  }
  return { status: 'filtered-out', reason: 'error' };
}

async function runWithConfirmation(setup, confirm, phrase = PHRASE, options = {}) {
  if (typeof confirm !== 'function') throw new Error('Operator confirmation is required');
  try {
    if (await confirm(`Type ${phrase} to continue: `) !== phrase) {
      throw new Error('Operator confirmation did not match; no requests were sent');
    }
    initializeResults(setup);
    if (setup.expectedNetwork === 'production') setup.runInstances = await refreshHosts(setup, options);
    return await runHosts(setup, options);
  } finally { closeSetup(setup); }
}

async function operatorRun(batch, manifest, env, confirm, options = {}) {
  const setup = loadBulkSetup(batch, manifest, env, options);
  return runWithConfirmation(setup, confirm, PHRASE, options);
}

module.exports = {
  BATCH, GAP_MS, MAX_SLICE_SIZE, PHRASE, RESULT_STATUSES, appendResult,
  closeSetup, createProbeSetup, getPolicy, getStore, initializeResults, isFinal,
  loadBulkSetup, operatorRun, pathsFor, privateDirectory, privatePath, probeHost,
  readResults, refreshHost, refreshHosts, runHosts, runWithConfirmation, siteFor, stopRun,
  sliceHosts, validateBulkManifest, validatePivotManifest, validatePivotFullManifest,
  validateRecordedAttempts, verdictForBulk,
};
