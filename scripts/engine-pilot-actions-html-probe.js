'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { PHRASE, closeSetup, getStore, initializeResults, loadHtmlProbeSetup, pathsFor, privatePath,
  refreshHosts, siteFor } = require('../lib/engine-pilot-html-probe');

function writePreflight(setup, hosts, file) {
  const resolved = privatePath(file, { exists: false });
  const captureRelative = path.relative(setup.captureDirectory, resolved);
  if (setup.privateFiles.includes(resolved) || captureRelative === '' ||
      (captureRelative !== '..' && !captureRelative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(captureRelative))) {
    throw new Error('Preflight manifest must not overlap private probe state');
  }
  fs.writeFileSync(resolved, `${JSON.stringify({
    schemaVersion: 1,
    instances: hosts.map(host => ({
      id: host.id, baseUrl: host.baseUrl,
      paths: pathsFor(siteFor(setup, host), host).map(item => item.path),
    })),
  }, null, 2)}\n`, { mode: 0o600 });
}

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'refresh'].includes(phase) || env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') {
    throw new Error('Invalid HTML probe Actions phase');
  }
  const setup = loadHtmlProbeSetup('html-json-probe', env.ENGINE_HTML_PROBE_MANIFEST, env,
    { offline: phase === 'prepare' });
  try {
    if (phase === 'prepare') {
      getStore(setup, () => Date.now());
      initializeResults(setup);
      writePreflight(setup, setup.instances, env.ENGINE_PREFLIGHT_MANIFEST);
      console.log('Offline HTML probe preparation completed.');
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let confirmation;
    try { confirmation = await rl.question(`Type ${PHRASE} to refresh robots policies: `); }
    finally { rl.close(); }
    if (confirmation !== PHRASE) throw new Error('Confirmation did not match; no requests were sent');
    const hosts = await refreshHosts(setup);
    writePreflight(setup, hosts, env.ENGINE_PREFLIGHT_MANIFEST);
    fs.appendFileSync(env.GITHUB_ENV, `ENGINE_HTML_PROBE_READY=${hosts.length}\n`);
    console.log(`HTML probe robots refresh completed for ${hosts.length} eligible hosts.`);
  } finally { closeSetup(setup); }
}

if (require.main === module) {
  main().catch(error => { console.error(`[engine-pilot-actions-html-probe] ${error.message}`); process.exitCode = 1; });
}

module.exports = { main, writePreflight };
