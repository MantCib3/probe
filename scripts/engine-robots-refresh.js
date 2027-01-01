'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { createLedger } = require('../lib/engine-ledger');
const { refreshRobotsCache } = require('../lib/engine-robots-fetch');

const ROOT_DIR = path.resolve(__dirname, '..');

function refreshTargets(root = ROOT_DIR) {
  const catalog = loadEngineCatalog(root);
  const byId = new Map();
  for (const instance of catalog.instances) {
    const template = catalog.templates[instance.engineId];
    if (template.enabled && instance.state === 'admitted' &&
        instance.approved === true && instance.automatic === true) {
      byId.set(instance.id, {
        id: instance.id,
        engineId: instance.engineId,
        baseUrl: instance.baseUrl,
      });
    }
  }
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  for (const site of sites) {
    const provenance = site.engineProvenance;
    if (!provenance || !site.enginePolicy || !site.enginePolicy.enabled ||
        !catalog.templates[provenance.engineId]?.enabled) continue;
    byId.set(provenance.instanceId, {
      id: provenance.instanceId,
      engineId: provenance.engineId,
      baseUrl: site.urlMain,
    });
  }
  return [...byId.values()];
}

async function main(env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') {
    throw new Error('Engine egress is disabled; robots refresh did not run');
  }
  const ledgerPath = env.PROBE_ENGINE_LEDGER_PATH;
  const cachePath = env.PROBE_ENGINE_ROBOTS_CACHE_PATH;
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (typeof ledgerPath !== 'string' || !path.isAbsolute(ledgerPath) ||
      typeof cachePath !== 'string' || !path.isAbsolute(cachePath) ||
      !Number.isSafeInteger(dailyCap) || dailyCap < 1) {
    throw new TypeError('Robots refresh requires absolute ledger/cache paths and a positive daily attempt cap');
  }
  const targets = refreshTargets();
  if (!targets.length) {
    console.log('No enabled, admitted engine sources need a robots refresh.');
    return;
  }
  const ledger = createLedger(ledgerPath, {
    maxPerInstance: 100,
    minSpacingMs: 1000,
    attemptCap: 100,
    maxTotalPerDay: dailyCap,
  });
  const result = await refreshRobotsCache(targets, cachePath, {
    ledger,
    runId: `robots-${crypto.randomUUID()}`,
  });
  if (result.failed.length) console.error(`[engine-robots-refresh] ${result.failed.length} refresh(es) failed; details withheld.`);
  console.log(`Robots refresh complete: ${result.refreshed} instance(s), ${result.policies} cached policy(s).`);
  return result;
}

if (require.main === module) {
  main().then(result => {
    if (result?.failed.length) process.exitCode = 1;
  }).catch(error => {
    console.error('[engine-robots-refresh] failed; details withheld.');
    process.exitCode = 1;
  });
}

function startScheduledRefresh(env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') return null;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await main(env); }
    catch (error) { console.error('[engine-robots-refresh] failed; details withheld.'); }
    finally { running = false; }
  };
  void run();
  const timer = setInterval(run, 12 * 60 * 60 * 1000);
  timer.unref();
  return timer;
}

module.exports = { main, refreshTargets, startScheduledRefresh };
