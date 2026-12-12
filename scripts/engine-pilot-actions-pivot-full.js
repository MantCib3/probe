'use strict';

const fs = require('node:fs');
const readline = require('node:readline/promises');
const { closeSetup, getStore, initializeResults } = require('../lib/engine-pilot-bulk');
const { PHRASE, loadPivotFullSetup, refreshHosts } = require('../lib/engine-pilot-pivot-full');
const { writePreflight } = require('./engine-pilot-actions-pivot');

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'refresh'].includes(phase) || env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') {
    throw new Error('Invalid PIVOT-FULL Actions phase');
  }
  const offset = Number(env.ENGINE_BULK_OFFSET || 0);
  const limit = Number(env.ENGINE_BULK_LIMIT || 200);
  const setup = loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: phase === 'prepare', offset, limit });
  try {
    if (phase === 'prepare') {
      getStore(setup, () => Date.now());
      initializeResults(setup);
      writePreflight(setup, setup.runInstances, env.ENGINE_PREFLIGHT_MANIFEST);
      console.log('Offline PIVOT-FULL preparation completed.');
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let confirmation;
    try { confirmation = await rl.question(`Type ${PHRASE} to refresh robots policies: `); }
    finally { rl.close(); }
    if (confirmation !== PHRASE) throw new Error('Confirmation did not match; no requests were sent');
    const hosts = await refreshHosts(setup);
    writePreflight(setup, hosts, env.ENGINE_PREFLIGHT_MANIFEST);
    fs.appendFileSync(env.GITHUB_ENV, `ENGINE_PIVOT_FULL_READY=${hosts.length}\n`);
    console.log(`PIVOT-FULL robots refresh completed for ${hosts.length} eligible hosts.`);
  } finally { closeSetup(setup); }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-actions-pivot-full] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
