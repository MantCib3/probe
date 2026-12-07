'use strict';

const { planUsernameScan } = require('./probe-engine');

function isEngineSource(site) {
  return Boolean(site && (site.engineId || site.engineProvenance));
}

function filterNormalSources(sites) {
  return sites.filter(site => !isEngineSource(site));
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
    const wave = waves[waveIndex];
    if (options.isCancelled()) break;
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

function foundOnlyDisclosure(site, result) {
  return site && site.engineMode === 'found-only' && result && result.status === 'found'
    ? 'not verified'
    : null;
}

module.exports = {
  filterNormalSources,
  foundOnlyDisclosure,
  isEngineSource,
  planScanWaves,
  runScanWaves,
};
