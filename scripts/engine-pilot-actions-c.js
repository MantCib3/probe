'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { loadAdmissionSetup, persistManifestAttestation, refreshAdmissionRobots } =
  require('../lib/engine-pilot-admission');
const { openCaptureStore } = require('../lib/engine-pilot-capture-store');
const { initializeObservationLog } = require('../lib/engine-pilot-recorder');

async function main(phase = process.argv[2], env = process.env) {
  if (!['prepare', 'refresh'].includes(phase)) throw new Error('Invalid C Actions phase');
  if (env.PROBE_ENGINE_NETWORK_PATH !== 'github-actions') throw new Error('C Actions needs the github-actions path');
  const setup = loadAdmissionSetup('small', env.ENGINE_MANIFEST_C, env.ENGINE_CANDIDATE,
    env, Date.now(), { offline: phase === 'prepare' });
  try {
    if (phase === 'prepare') {
      const roots = [fs.realpathSync(path.resolve(__dirname, '..')), fs.realpathSync(path.resolve(__dirname, '../..'))];
      openCaptureStore({ directory: setup.captureDirectory, key: setup.key, worktreeRoots: roots });
      initializeObservationLog(setup.observationsPath, roots);
      if (!fs.existsSync(setup.resultsPath)) {
        fs.writeFileSync(setup.resultsPath, '[]\n', { flag: 'wx', mode: 0o600 });
      }
      const results = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
      if (!Array.isArray(results)) throw new Error('Invalid C recovery results');
      if (results.some(result => result.candidateId === setup.candidate.id &&
          result.batch === setup.batch.id && result.status === 'passed')) {
        throw new Error('Selected C candidate already has a result');
      }
      persistManifestAttestation(setup);
      fs.writeFileSync(env.ENGINE_PREFLIGHT_MANIFEST, `${JSON.stringify({
        schemaVersion: 1,
        instances: [{ id: setup.candidate.id, baseUrl: setup.candidate.baseUrl, paths: setup.paths }],
      }, null, 2)}\n`, { mode: 0o600 });
      console.log('Offline C preparation completed.');
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let confirmation;
    try { confirmation = await rl.question('Type GO C SMALL (600) to refresh the C robots policy: '); }
    finally { rl.close(); }
    if (confirmation !== 'GO C SMALL (600)') throw new Error('C confirmation did not match; no requests were sent');
    persistManifestAttestation(setup);
    await refreshAdmissionRobots(setup, { force: true });
    console.log('C robots refresh completed.');
  } finally {
    fs.closeSync(setup.lockDescriptor);
    fs.unlinkSync(setup.lockPath);
  }
}

if (require.main === module) {
  main().catch(error => { console.error(`[engine-pilot-actions-c] ${error.message}`); process.exitCode = 1; });
}

module.exports = { main };
