'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createLedger, initializeLedger, opaqueHostKey, readLedger, reconcileLedger } = require('./engine-ledger');
const { loadEngineCatalog } = require('./engine-catalog');
const { validateCachedPolicy } = require('./engine-robots');
const { MAX_ROBOTS_BYTES, requestPublic, statusRules, writeRobotsCache } = require('./engine-robots-fetch');
const { preflight } = require('../scripts/engine-pilot-preflight');
const { validateHistory } = require('../scripts/engine-pilot-run');
const { privateDirectory, privatePath } = require('./engine-pilot-bulk');

const BATCH = Object.freeze({ id: 'phase4-tier-classify', cap: 11000, priorAttempts: 0 });
const MAX_SLICE_SIZE = 200;
const GAP_MS = 1050;
const STALE_LOCK_MS = 2 * 60 * 60 * 1000;
const OUTCOMES = Object.freeze(['measured', 'stats-unavailable', 'robots-disallowed', 'error', 'timeout', 'blocked']);

function validateTierManifest(manifest) {
  if (!manifest || manifest.schemaVersion !== 1 || manifest.batch !== BATCH.id ||
      Object.keys(manifest).some(key => !['schemaVersion', 'batch', 'instances'].includes(key)) ||
      Object.keys(manifest).length !== 3 ||
      !Array.isArray(manifest.instances) || manifest.instances.length !== 2659) {
    throw new Error('Tier classification manifest must contain exactly 2659 instances');
  }
  const seenIds = new Set();
  const seenHosts = new Set();
  return manifest.instances.map((item, index) => {
    if (!item || Object.keys(item).length !== 2 ||
        Object.keys(item).some(key => !['id', 'baseUrl'].includes(key)) ||
        typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(item.id) ||
        seenIds.has(item.id)) throw new Error('Invalid tier classification manifest entry');
    let url;
    try { url = new URL(item.baseUrl); } catch (_) { throw new Error('Invalid tier classification manifest entry'); }
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search ||
        url.hash || url.pathname !== '/' || net.isIP(host) || host === 'localhost' ||
        host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
        host.endsWith('.home.arpa') || seenHosts.has(host)) {
      throw new Error('Tier classification manifests require distinct public HTTPS origins');
    }
    seenIds.add(item.id);
    seenHosts.add(host);
    return Object.freeze({ id: item.id, baseUrl: url.origin, engineId: 'discourse-json',
      hostKey: opaqueHostKey(host) });
  });
}

function sliceHosts(instances, offset, limit) {
  if (!Array.isArray(instances) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SLICE_SIZE ||
      offset >= instances.length) throw new Error('Invalid tier classification slice');
  return instances.slice(offset, offset + limit);
}

function acquireLock(lockPath, now = Date.now) {
  try { return fs.openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let remove = false;
    try {
      const stat = fs.statSync(lockPath);
      remove = now() - stat.mtimeMs > STALE_LOCK_MS;
      if (!remove) {
        const owner = fs.readFileSync(lockPath, 'utf8').trim();
        if (/^\d+$/.test(owner)) {
          try { process.kill(Number(owner), 0); } catch (ownerError) {
            if (ownerError.code === 'ESRCH') remove = true;
          }
        }
      }
    } catch (statError) {
      if (statError.code !== 'ENOENT') throw statError;
    }
    if (remove) {
      fs.unlinkSync(lockPath);
      try { return fs.openSync(lockPath, 'wx', 0o600); }
      catch (retryError) { if (retryError.code !== 'EEXIST') throw retryError; }
    }
  }
  throw new Error('Tier classification lock is held by a concurrent run');
}

function initializeResults(setup) {
  if (fs.existsSync(setup.resultsPath)) {
    const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
    if (!data || data.schemaVersion !== 1 || data.batch !== BATCH.id ||
        Object.keys(data).some(key => !['schemaVersion', 'batch', 'manifestSha256', 'results'].includes(key)) ||
        Object.keys(data).length !== 4 ||
        data.manifestSha256 !== setup.manifestSha256 || !Array.isArray(data.results)) {
      throw new Error('Tier classification recovery results are invalid');
    }
    const hosts = new Map(setup.instances.map(host => [host.id, host]));
    const seen = new Set();
    const allowedKeys = new Set(['instanceId', 'checkedAt', 'outcome', 'httpStatus', 'robotsAllowed',
      'usersCount', 'activeUsers30d', 'users30d', 'posts30d', 'topics30d']);
    for (const result of data.results) {
      const host = result && hosts.get(result.instanceId);
      if (!host || seen.has(result.instanceId) || !OUTCOMES.includes(result.outcome) ||
          Object.keys(result).some(key => !allowedKeys.has(key)) ||
          [...allowedKeys].some(key => !Object.hasOwn(result, key)) ||
          !Number.isFinite(Date.parse(result.checkedAt)) || typeof result.robotsAllowed !== 'boolean' ||
          !(result.httpStatus === null ||
            (Number.isSafeInteger(result.httpStatus) && result.httpStatus >= 100 && result.httpStatus <= 599)) ||
          !['usersCount', 'activeUsers30d', 'users30d', 'posts30d', 'topics30d']
            .every(key => result[key] === null || (Number.isSafeInteger(result[key]) && result[key] >= 0))) {
        throw new Error('Tier classification recovery result is invalid');
      }
      seen.add(result.instanceId);
    }
    return data;
  }
  const data = { schemaVersion: 1, batch: BATCH.id, manifestSha256: setup.manifestSha256, results: [] };
  fs.writeFileSync(setup.resultsPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(setup.resultsPath, 0o600);
  return data;
}

function writeResults(setup, data) {
  const temporary = `${setup.resultsPath}.${crypto.randomUUID()}.new`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeSync(descriptor, `${JSON.stringify(data, null, 2)}\n`); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  try { fs.renameSync(temporary, setup.resultsPath); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function loadTierClassifySetup(manifestPath, env = process.env, { offline = false, offset = 0, limit = 200 } = {}) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== (offline ? '0' : '1') ||
      !['production', 'github-actions'].includes(env.PROBE_ENGINE_NETWORK_PATH)) {
    throw new Error('Invalid tier classification egress or network path');
  }
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > 11000) {
    throw new Error('Tier classification daily attempt cap must be between 1 and 11000');
  }
  const ledgerPath = privatePath(env.PROBE_ENGINE_LEDGER_PATH);
  const robotsPath = privatePath(env.PROBE_ENGINE_ROBOTS_CACHE_PATH);
  const resultsPath = privatePath(env.PROBE_ENGINE_TIER_CLASSIFY_RESULTS_PATH, { exists: false });
  const lockPath = privatePath(env.PROBE_ENGINE_TIER_CLASSIFY_LOCK_PATH, { exists: false });
  const preflightPath = privatePath(env.ENGINE_PREFLIGHT_MANIFEST, { exists: false });
  const pausePath = privatePath(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const captureDirectory = privateDirectory(env.PROBE_ENGINE_CAPTURE_DIR);
  const historyPath = privatePath(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH);
  const resolvedManifest = privatePath(manifestPath);
  const privateFiles = [ledgerPath, robotsPath, resultsPath, lockPath, preflightPath, pausePath,
    resolvedManifest, historyPath];
  if (new Set(privateFiles).size !== privateFiles.length ||
      privateFiles.some(file => {
        const relative = path.relative(captureDirectory, file);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative));
      })) {
    throw new Error('Private tier files must be distinct and outside the capture directory');
  }
  const bytes = fs.readFileSync(resolvedManifest);
  const manifestSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const manifest = JSON.parse(bytes.toString('utf8'));
  const instances = Object.freeze(validateTierManifest(manifest).map(item => Object.freeze(item)));
  const runInstances = Object.freeze(sliceHosts(instances, offset, limit));
  initializeLedger(ledgerPath);
  const events = readLedger(ledgerPath);
  validateHistory(events, JSON.parse(fs.readFileSync(historyPath, 'utf8')));
  if (!reconcileLedger(events).reconciled) throw new Error('Shared ledger requires reconciliation');
  const ledger = createLedger(ledgerPath, {
    batch: BATCH, maxPerInstance: 100, maxPerHost: 100, attemptCap: 100,
    minSpacingMs: GAP_MS, maxTotalPerDay: dailyCap,
  });
  const template = loadEngineCatalog(path.resolve(__dirname, '..')).templates['discourse-json'];
  const lockDescriptor = acquireLock(lockPath);
  fs.writeSync(lockDescriptor, `${process.pid}\n`);
  fs.fsyncSync(lockDescriptor);
  return { batch: BATCH, instances, runInstances, manifestSha256, ledger, ledgerPath, robotsPath,
    resultsPath, lockPath, preflightPath, lockDescriptor, pausePath, captureDirectory, template,
    dailyCap, expectedNetwork: env.PROBE_ENGINE_NETWORK_PATH };
}

function closeSetup(setup) {
  fs.closeSync(setup.lockDescriptor);
  fs.unlinkSync(setup.lockPath);
}

function baseRecord(host, checkedAt, outcome) {
  return {
    instanceId: host.id, checkedAt,
    outcome, httpStatus: null, robotsAllowed: false,
    usersCount: null, activeUsers30d: null, users30d: null, posts30d: null, topics30d: null,
  };
}

function writeTierPreflight(setup, host, now = Date.now) {
  const document = {
    schemaVersion: 1,
    instances: [{ id: host.id, baseUrl: host.baseUrl, paths: ['/about.json'] }],
  };
  fs.writeFileSync(setup.preflightPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(setup.preflightPath, 0o600);
  return preflight(setup.preflightPath, {
    PROBE_ENGINE_EGRESS_ENABLED: '0',
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: String(setup.dailyCap),
    PROBE_ENGINE_LEDGER_PATH: setup.ledgerPath,
    PROBE_ENGINE_ROBOTS_CACHE_PATH: setup.robotsPath,
  }, now());
}

function storeRobotsPolicy(setup, policy) {
  let policies = [];
  if (fs.existsSync(setup.robotsPath)) {
    const existing = JSON.parse(fs.readFileSync(setup.robotsPath, 'utf8'));
    if (!existing || existing.schemaVersion !== 1 || !Array.isArray(existing.policies) ||
        new Set(existing.policies.map(item => item && item.instanceId)).size !== existing.policies.length) {
      throw new Error('Existing engine robots cache is invalid');
    }
    policies = existing.policies.filter(item => item.instanceId !== policy.instanceId);
  }
  writeRobotsCache(setup.robotsPath, [...policies, policy]);
}

async function waitForHost(setup, host, now, wait) {
  while (true) {
    const previous = setup.ledger.recentHostAttemptAt(host.hostKey);
    const delay = previous ? GAP_MS - (now() - previous) : 0;
    if (delay <= 0) return;
    await wait(delay);
  }
}

async function runTierClassification(setup, {
  now = () => Date.now(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  requestImpl = requestPublic,
} = {}) {
  const data = initializeResults(setup);
  const previous = new Map(data.results.map(result => [result.instanceId, result]));
  const attempted = new Set(readLedger(setup.ledgerPath)
    .filter(event => event.eventType === 'attempt' && event.batchId === BATCH.id)
    .map(event => event.instanceId));
  for (const host of setup.runInstances) {
    if (previous.has(host.id)) continue;
    if (fs.existsSync(setup.pausePath)) throw new Error('Tier classification paused by operator');
    const checkedAt = new Date(now()).toISOString();
    const record = baseRecord(host, checkedAt, 'error');
    if (attempted.has(host.id)) {
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    const origin = new URL(host.baseUrl).origin;
    const robotsUrl = new URL('/robots.txt', origin).href;
    await waitForHost(setup, host, now, wait);
    const robotsAttempt = setup.ledger.startAttempt({
      runId: `${BATCH.id}-${host.id}-robots`, instanceId: host.id, engineId: host.engineId,
      egressPath: 'free', operation: 'robots', round: 0, controlSlot: 0, hostKey: host.hostKey,
    });
    let response;
    try {
      response = await requestImpl(robotsUrl, { timeoutMs: 10000, maxBytes: 512 * 1024 });
    } catch (error) {
      setup.ledger.finishAttempt({
        attemptId: robotsAttempt, runId: `${BATCH.id}-${host.id}-robots`, instanceId: host.id,
        engineId: host.engineId, operation: 'robots', round: 0, controlSlot: 0,
        statusClass: error.code === 'ETIMEDOUT' ? 'timeout' : 'network_error', statusCode: 0,
        hostKey: host.hostKey,
      });
      record.outcome = error.code === 'ETIMEDOUT' ? 'timeout' : 'error';
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    if (!response || !Number.isSafeInteger(response.statusCode)) {
      setup.ledger.finishAttempt({
        attemptId: robotsAttempt, runId: `${BATCH.id}-${host.id}-robots`, instanceId: host.id,
        engineId: host.engineId, operation: 'robots', round: 0, controlSlot: 0,
        statusClass: 'network_error', statusCode: 0, hostKey: host.hostKey,
      });
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    const statusClass = response.statusCode === 429 ? 'rate_limited'
      : [401, 403].includes(response.statusCode) ? 'blocked'
        : response.statusCode >= 200 && response.statusCode < 300 ? '2xx'
          : response.statusCode >= 400 && response.statusCode < 500 ? '4xx'
            : response.statusCode >= 500 ? '5xx' : 'network_error';
    setup.ledger.finishAttempt({
      attemptId: robotsAttempt, runId: `${BATCH.id}-${host.id}-robots`, instanceId: host.id,
      engineId: host.engineId, operation: 'robots', round: 0, controlSlot: 0,
      statusClass, statusCode: response.statusCode, hostKey: host.hostKey,
    });
    record.httpStatus = response.statusCode;
    let policy;
    try {
      const checked = new Date(now()).toISOString();
      const parsed = statusRules(response, checked);
      policy = {
        instanceId: host.id, origin, redirected: false,
        checkedAt: parsed.checkedAt,
        expiresAt: parsed.expiresAt,
        rules: parsed.rules,
      };
      if (!validateCachedPolicy(policy, host.id, origin, now())) {
        throw new Error('Robots policy failed cache validation');
      }
    } catch (error) {
      record.outcome = [401, 403, 429].includes(response.statusCode) ||
        /challenge|HTML|captcha/i.test(error.message) ? 'blocked' : 'error';
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    storeRobotsPolicy(setup, policy);
    try { writeTierPreflight(setup, host, now); }
    catch (error) {
      if (!/A planned path is invalid or disallowed by robots/.test(error.message)) throw error;
      record.outcome = 'robots-disallowed';
      record.robotsAllowed = false;
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    record.robotsAllowed = true;
    const aboutUrl = new URL('/about.json', origin).href;
    await waitForHost(setup, host, now, wait);
    const probeAttempt = setup.ledger.startAttempt({
      runId: `${BATCH.id}-${host.id}-probe`, instanceId: host.id, engineId: host.engineId,
      egressPath: 'free', operation: 'probe', round: 0, controlSlot: 0, hostKey: host.hostKey,
    });
    let about;
    try { about = await requestImpl(aboutUrl, { timeoutMs: 10000, maxBytes: MAX_ROBOTS_BYTES }); }
    catch (error) {
      setup.ledger.finishAttempt({
        attemptId: probeAttempt, runId: `${BATCH.id}-${host.id}-probe`, instanceId: host.id,
        engineId: host.engineId, operation: 'probe', round: 0, controlSlot: 0,
        statusClass: error.code === 'ETIMEDOUT' ? 'timeout' : 'network_error', statusCode: 0,
        hostKey: host.hostKey,
      });
      record.outcome = error.code === 'ETIMEDOUT' ? 'timeout' : 'error';
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    if (!about || !Number.isSafeInteger(about.statusCode)) {
      setup.ledger.finishAttempt({
        attemptId: probeAttempt, runId: `${BATCH.id}-${host.id}-probe`, instanceId: host.id,
        engineId: host.engineId, operation: 'probe', round: 0, controlSlot: 0,
        statusClass: 'network_error', statusCode: 0, hostKey: host.hostKey,
      });
      data.results.push(record);
      writeResults(setup, data);
      continue;
    }
    const aboutStatusClass = about.statusCode === 429 ? 'rate_limited'
      : [401, 403].includes(about.statusCode) ? 'blocked'
        : about.statusCode >= 200 && about.statusCode < 300 ? '2xx'
          : about.statusCode >= 400 && about.statusCode < 500 ? '4xx'
            : about.statusCode >= 500 ? '5xx' : 'network_error';
    setup.ledger.finishAttempt({
      attemptId: probeAttempt, runId: `${BATCH.id}-${host.id}-probe`, instanceId: host.id,
      engineId: host.engineId, operation: 'probe', round: 0, controlSlot: 0,
      statusClass: aboutStatusClass, statusCode: about.statusCode, hostKey: host.hostKey,
    });
    record.httpStatus = about.statusCode;
    if (about.statusCode === 429 || [401, 403].includes(about.statusCode)) {
      record.outcome = 'blocked';
    } else if (about.statusCode >= 500) {
      record.outcome = 'error';
    } else if (about.statusCode < 200 || about.statusCode >= 300) {
      record.outcome = 'stats-unavailable';
    } else {
      try {
        const stats = JSON.parse(String(about.body || '')).about?.stats;
        if (!stats || !['users_count', 'active_users_30_days', 'users_30_days', 'posts_30_days',
          'topics_30_days'].every(key => Number.isSafeInteger(stats[key]) && stats[key] >= 0)) {
          throw new Error('Missing stats');
        }
        record.usersCount = stats.users_count;
        record.activeUsers30d = stats.active_users_30_days;
        record.users30d = stats.users_30_days;
        record.posts30d = stats.posts_30_days;
        record.topics30d = stats.topics_30_days;
        record.outcome = 'measured';
      } catch (_) {
        record.outcome = 'stats-unavailable';
      }
    }
    data.results.push(record);
    writeResults(setup, data);
  }
  return { completed: data.results.length, batch: BATCH.id, batchCap: BATCH.cap };
}

module.exports = {
  BATCH, MAX_SLICE_SIZE, STALE_LOCK_MS, OUTCOMES, acquireLock, baseRecord, closeSetup,
  initializeResults, loadTierClassifySetup, runTierClassification, sliceHosts,
  validateTierManifest, waitForHost, writeResults,
};
