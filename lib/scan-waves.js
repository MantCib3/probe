'use strict';

const { planUsernameScan } = require('./probe-engine');
const { loadRobotsCache, robotsAllows } = require('./engine-robots');

function isEngineSource(site) {
  return Boolean(site && (site.engineId || site.engineProvenance));
}

function filterNormalSources(sites) {
  return sites.filter(site => !isEngineSource(site));
}

// The engine wave is subscription-only. Until billing exists to gate it,
// a UI search must not run it: the include-engines parameter is honoured
// only when the operator explicitly enables it for local testing
// (PROBE_ENGINE_UI_ENABLED=1, never set in production).
function engineWaveRequested(searchParams, env = process.env) {
  return env.PROBE_ENGINE_UI_ENABLED === '1'
    && searchParams.get('include-engines') === '1';
}

function planScanWaves(sites, username, includeEngines = false) {
  const normalSites = filterNormalSources(sites);
  const engineSites = includeEngines ? sites.filter(isEngineSource) : [];
  const normal = planUsernameScan(normalSites, username);
  const engine = planUsernameScan(engineSites, username);
  return {
    normal,
    engine,
    total: normal.total + engine.total,
    scheduled: normal.queue.length + engine.queue.length,
    skipped: normal.skipped.length + engine.skipped.length,
  };
}

async function runScanWaves(waves, options) {
  let done = 0;
  for (let waveIndex = 0; waveIndex < waves.length; waveIndex++) {
    let wave = waves[waveIndex];
    if (options.isCancelled()) break;
    if (options.resolveWave) wave = options.resolveWave(wave, waveIndex);
    options.onWaveStart(wave.phase, waveIndex);

    for (const result of wave.plan.skipped) {
      if (options.isCancelled()) break;
      done++;
      options.onResult(result, null, done);
    }

    let next = 0;
    const workerCount = Math.min(options.concurrency, wave.plan.queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!options.isCancelled()) {
        const index = next++;
        if (index >= wave.plan.queue.length) return;
        const site = wave.plan.queue[index];
        const result = await options.probe(site);
        if (options.isCancelled()) return;
        done++;
        options.onResult(result, site, done);
      }
    });
    await Promise.all(workers);
    if (options.isCancelled()) break;
  }
  return done;
}

function resolveEngineSites(sites, username, now = Date.now()) {
  const grouped = new Map();
  for (const site of sites) {
    if (!grouped.has(site.engineRobotsCachePath)) grouped.set(site.engineRobotsCachePath, []);
    grouped.get(site.engineRobotsCachePath).push(site);
  }
  const resolved = [];
  for (const [file, group] of grouped) {
    const instances = group.map(site => ({ id: site.engineInstanceId, baseUrl: site.urlMain }));
    const policies = loadRobotsCache(file, instances, now);
    for (const site of group) {
      const policy = policies.get(site.engineInstanceId);
      const url = (site.apiUrl || site.checkUrl || site.url).replace(/\{\}/g, encodeURIComponent(username));
      if (robotsAllows(policy, url, now)) resolved.push({ ...site, engineRobotsPolicy: policy });
    }
  }
  return resolved;
}

function foundOnlyDisclosure(site, result) {
  return site && site.engineMode === 'found-only' && result && result.status === 'found'
    ? 'not verified'
    : null;
}

module.exports = {
  engineWaveRequested,
  filterNormalSources,
  foundOnlyDisclosure,
  isEngineSource,
  planScanWaves,
  resolveEngineSites,
  runScanWaves,
};
