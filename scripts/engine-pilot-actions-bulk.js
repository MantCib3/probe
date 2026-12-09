'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const {
  PHRASE, closeSetup, getStore, initializeResults, loadBulkSetup, pathsFor,
  privatePath, refreshHosts, siteFor,
} = require('../lib/engine-pilot-bulk');

function writePreflight(setup, hosts, file) {
  const resolved = privatePath(file, { exists: false });
  const relative = path.relative(setup.captureDirectory, resolved);
  if (setup.privateFiles.includes(resolved) || relative === '' ||
      (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    throw new Error('Preflight manifest must not overlap private probe state');
  }
  fs.writeFileSync(resolved, `${JSON.stringify({
    schemaVersion: 1,
    instances: hosts.map(host => ({
      id: host.id, baseUrl: host.baseUrl,
      paths: pathsFor(siteFor(setup, host), host, setup).map(item => item.path),
    })),
  }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(resolved, 0o600);
}

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'refresh'].includes(phase) || env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') {
    throw new Error('Invalid BULK Actions phase');
  }
  const offset = Number(env.ENGINE_BULK_OFFSET || 0);
  const limit = Number(env.ENGINE_BULK_LIMIT || 200);
  const setup = loadBulkSetup('bulk', env.ENGINE_BULK_MANIFEST, env,
    { offline: phase === 'prepare', offset, limit });
  try {
    if (phase === 'prepare') {
      getStore(setup, () => Date.now());
      initializeResults(setup);
      writePreflight(setup, setup.runInstances, env.ENGINE_PREFLIGHT_MANIFEST);
      console.log('Offline BULK preparation completed.');
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let confirmation;
    try { confirmation = await rl.question(`Type ${PHRASE} to refresh robots policies: `); }
    finally { rl.close(); }
    if (confirmation !== PHRASE) throw new Error('Confirmation did not match; no requests were sent');
    const hosts = await refreshHosts(setup);
    writePreflight(setup, hosts, env.ENGINE_PREFLIGHT_MANIFEST);
    fs.appendFileSync(env.GITHUB_ENV, `ENGINE_BULK_READY=${hosts.length}\n`);
    console.log(`BULK robots refresh completed for ${hosts.length} eligible hosts.`);
  } finally { closeSetup(setup); }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-actions-bulk] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, writePreflight };
