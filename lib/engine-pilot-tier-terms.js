'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createLedger, readLedger } = require('./engine-ledger');
const { loadRobotsCache, robotsAllows } = require('./engine-robots');
const { MAX_ROBOTS_BYTES, requestPublic } = require('./engine-robots-fetch');
const { privateDirectory, privatePath } = require('./engine-pilot-bulk');
const { initializeResults, loadTierClassifySetup, closeSetup } = require('./engine-pilot-tier-classify');
const { preflight } = require('../scripts/engine-pilot-preflight');

const BATCH = Object.freeze({ id: 'phase4-tier-terms', cap: 100, priorAttempts: 0 });
const CANDIDATE_COUNT = 100;
const GAP_MS = 1050;

function selectCandidates(setup) {
  const measurements = initializeResults(setup);
  if (measurements.results.length !== setup.instances.length) {
    throw new Error('Terms review requires all classification records');
  }
  const byId = new Map(setup.instances.map(host => [host.id, host]));
  const ranked = measurements.results.filter(record => record.outcome === 'measured')
    .sort((a, b) => b.activeUsers30d - a.activeUsers30d ||
      (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
  if (ranked.length < CANDIDATE_COUNT) throw new Error('Insufficient measured candidates');
  if (ranked.slice(0, CANDIDATE_COUNT).some(record =>
    !Number.isSafeInteger(record.activeUsers30d) || record.activeUsers30d < 0 ||
    `${BATCH.id}-${record.instanceId}`.length > 80)) {
    throw new Error('Invalid candidate activity or identifier');
  }
  return ranked.slice(0, CANDIDATE_COUNT).map(record => ({
    ...byId.get(record.instanceId), activeUsers30d: record.activeUsers30d,
    measurementRobotsAllowed: record.robotsAllowed,
  }));
}

function loadTermsSetup(env, offline) {
  if (env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') {
    throw new Error('Terms review requires the GitHub Actions network path');
  }
  const setup = loadTierClassifySetup(env.ENGINE_TIER_CLASSIFY_MANIFEST, env, { offline });
  try {
    setup.candidates = selectCandidates(setup);
    setup.termsPath = privatePath(env.PROBE_ENGINE_TIER_TERMS_RESULTS_PATH, { exists: false });
    setup.evidenceDir = privateDirectory(env.PROBE_ENGINE_TIER_TERMS_EVIDENCE_DIR);
    const files = [setup.ledgerPath, setup.robotsPath, setup.resultsPath, setup.lockPath,
      setup.preflightPath, setup.pausePath, setup.termsPath, env.ENGINE_TIER_CLASSIFY_MANIFEST,
      env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH];
    const within = (parent, child) => {
      const rel = path.relative(parent, child);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    };
    if (new Set(files).size !== files.length || files.some(file => {
      const rel = path.relative(setup.evidenceDir, file);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    }) || within(setup.evidenceDir, setup.captureDirectory) ||
        within(setup.captureDirectory, setup.evidenceDir)) {
      throw new Error('Terms evidence and private files must be distinct');
    }
    setup.termsLedger = createLedger(setup.ledgerPath, {
      batch: BATCH, maxPerInstance: 100, maxPerHost: 100, attemptCap: 1,
      minSpacingMs: GAP_MS, maxTotalPerDay: setup.dailyCap,
    });
    initializeTerms(setup);
    return setup;
  } catch (error) {
    closeSetup(setup);
    throw error;
  }
}

function initializeTerms(setup) {
  const candidateIds = setup.candidates.map(item => item.id);
  if (fs.existsSync(setup.termsPath)) {
    const data = JSON.parse(fs.readFileSync(setup.termsPath, 'utf8'));
    const hosts = new Map(setup.candidates.map(host => [host.id, host]));
    if (!data || data.schemaVersion !== 1 || data.manifestSha256 !== setup.manifestSha256 ||
        JSON.stringify(data.candidateIds) !== JSON.stringify(candidateIds) ||
        !Array.isArray(data.results) ||
        new Set(data.results.map(item => item.instanceId)).size !== data.results.length ||
        data.results.some(item => !item || !hosts.has(item.instanceId) ||
          !['review', 'unavailable', 'robots-disallowed'].includes(item.outcome) ||
          item.freePoolEligible !== false ||
          item.activeUsers30d !== hosts.get(item.instanceId).activeUsers30d ||
          item.termsUrl !== new URL('/tos', hosts.get(item.instanceId).baseUrl).href ||
          !Number.isFinite(Date.parse(item.checkedAt)) ||
          (item.outcome === 'review' && !/^[a-f0-9]{64}$/.test(item.evidenceSha256 || '')))) {
      throw new Error('Invalid terms review recovery state');
    }
    for (const result of data.results.filter(item => item.outcome === 'review')) {
      const file = path.join(setup.evidenceDir, `${result.instanceId}.html`);
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() ||
          crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== result.evidenceSha256) {
        throw new Error('Terms review evidence is missing or changed');
      }
    }
    return data;
  }
  const data = { schemaVersion: 1, manifestSha256: setup.manifestSha256, candidateIds, results: [] };
  fs.writeFileSync(setup.termsPath, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return data;
}

function saveTerms(setup, data) {
  const tmp = `${setup.termsPath}.${crypto.randomUUID()}.new`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, setup.termsPath); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

async function runTermsReview(setup, {
  now = () => Date.now(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  request = requestPublic,
} = {}) {
  const data = initializeTerms(setup);
  const done = new Set(data.results.map(result => result.instanceId));
  const attempted = new Set(readLedger(setup.ledgerPath)
    .filter(event => event.eventType === 'attempt' && event.batchId === BATCH.id)
    .map(event => event.instanceId));
  for (const host of setup.candidates) {
    if (done.has(host.id)) continue;
    if (fs.existsSync(setup.pausePath)) throw new Error('Terms review paused by operator');
    const record = {
      instanceId: host.id, checkedAt: new Date(now()).toISOString(),
      activeUsers30d: host.activeUsers30d, measurementRobotsAllowed: host.measurementRobotsAllowed,
      robots: null, termsUrl: new URL('/tos', host.baseUrl).href,
      httpStatus: null, outcome: 'unavailable', reason: null, evidenceSha256: null,
      freePoolEligible: false,
    };
    const save = () => { data.results.push(record); saveTerms(setup, data); };
    if (attempted.has(host.id)) {
      record.reason = 'interrupted-attempt';
      save();
      continue;
    }
    const policy = loadRobotsCache(setup.robotsPath, [host], now()).get(host.id);
    if (!policy) {
      record.reason = 'missing-or-stale-robots-policy';
      save();
      continue;
    }
    record.robots = { checkedAt: policy.checkedAt, expiresAt: policy.expiresAt, rules: policy.rules };
    if (!host.measurementRobotsAllowed || !robotsAllows(policy, record.termsUrl, now())) {
      record.outcome = 'robots-disallowed';
      record.reason = 'robots-disallows-planned-path';
      save();
      continue;
    }
    fs.writeFileSync(setup.preflightPath, JSON.stringify({
      schemaVersion: 1, instances: [{ id: host.id, baseUrl: host.baseUrl, paths: ['/tos'] }],
    }), { mode: 0o600 });
    const preflightEnv = {
      PROBE_ENGINE_EGRESS_ENABLED: '0',
      PROBE_ENGINE_MAX_DAILY_ATTEMPTS: String(setup.dailyCap),
      PROBE_ENGINE_LEDGER_PATH: setup.ledgerPath,
      PROBE_ENGINE_ROBOTS_CACHE_PATH: setup.robotsPath,
    };
    preflight(setup.preflightPath, preflightEnv, now());
    while (true) {
      const last = setup.termsLedger.recentHostAttemptAt(host.hostKey);
      const remaining = last ? GAP_MS - (now() - last) : 0;
      if (remaining <= 0) break;
      await wait(remaining);
    }
    if (fs.existsSync(setup.pausePath)) throw new Error('Terms review paused by operator');
    preflight(setup.preflightPath, preflightEnv, now());
    const runId = `${BATCH.id}-${host.id}`;
    const common = { runId, instanceId: host.id, engineId: host.engineId, operation: 'probe',
      round: 0, controlSlot: 0, hostKey: host.hostKey };
    const attemptId = setup.termsLedger.startAttempt(common);
    let response;
    try { response = await request(record.termsUrl, { timeoutMs: 10000, maxBytes: MAX_ROBOTS_BYTES }); }
    catch (error) {
      setup.termsLedger.finishAttempt({ ...common, attemptId, statusCode: 0,
        statusClass: error.code === 'ETIMEDOUT' ? 'timeout' : 'network_error' });
      record.reason = error.code === 'ETIMEDOUT' ? 'timeout' : 'network-error';
      save();
      continue;
    }
    const status = response && response.statusCode;
    if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
      setup.termsLedger.finishAttempt({ ...common, attemptId, statusCode: 0, statusClass: 'network_error' });
      record.reason = 'invalid-response';
      save();
      continue;
    }
    const statusClass = status === 429 ? 'rate_limited' : [401, 403].includes(status) ? 'blocked' :
      status < 200 ? 'network_error' : status < 300 ? '2xx' : status < 400 ? '3xx' :
        status < 500 ? '4xx' : '5xx';
    setup.termsLedger.finishAttempt({ ...common, attemptId, statusCode: status, statusClass });
    record.httpStatus = status;
    if (status >= 200 && status < 300 && typeof response.body === 'string' &&
        Buffer.byteLength(response.body) <= MAX_ROBOTS_BYTES && response.body.length > 0) {
      const file = path.join(setup.evidenceDir, `${host.id}.html`);
      fs.writeFileSync(file, response.body, { flag: 'wx', mode: 0o600 });
      record.evidenceSha256 = crypto.createHash('sha256').update(response.body).digest('hex');
      record.outcome = 'review';
      record.reason = 'unreviewed-document';
    } else {
      record.reason = status >= 300 && status < 400 ? 'redirect-not-followed' : 'terms-unavailable';
    }
    save();
  }
  return data;
}

module.exports = { BATCH, CANDIDATE_COUNT, initializeTerms, loadTermsSetup, runTermsReview, selectCandidates };
