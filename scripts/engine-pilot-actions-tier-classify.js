'use strict';

const fs = require('node:fs');
const {
  closeSetup, initializeResults, loadTierClassifySetup, runTierClassification,
} = require('../lib/engine-pilot-tier-classify');

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'run'].includes(phase) || env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') {
    throw new Error('Invalid TIER-CLASSIFY Actions phase');
  }
  const offset = Number(env.ENGINE_BULK_OFFSET || 0);
  const limit = Number(env.ENGINE_BULK_LIMIT || 200);
  const setup = loadTierClassifySetup(env.ENGINE_TIER_CLASSIFY_MANIFEST, env,
    { offline: phase === 'prepare', offset, limit });
  try {
    if (phase === 'prepare') {
      initializeResults(setup);
      console.log('Offline TIER-CLASSIFY preparation completed.');
      return;
    }
    const fsState = await runTierClassification(setup);
    fs.appendFileSync(env.GITHUB_ENV, `ENGINE_TIER_CLASSIFY_READY=${fsState.completed}\n`);
    console.log(`TIER-CLASSIFY completed ${fsState.completed} eligible hosts.`);
  } finally {
    closeSetup(setup);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-actions-tier-classify] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
