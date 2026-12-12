'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { openMaintenance, runMaintenance } = require('../lib/engine-maintenance-runner');

async function main(env = process.env) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') {
    console.log('Engine maintenance disabled.');
    return;
  }
  const statePath = env.PROBE_ENGINE_MAINTENANCE_STATE_PATH;
  if (typeof statePath !== 'string' || !path.isAbsolute(statePath)) throw new Error('Absolute maintenance state path required');
  const lockPath = `${statePath}.lock`;
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  try {
    const root = path.resolve(__dirname, '..');
    const roots = [root];
    if (env.PROBE_ENGINE_LAB_ROOT) {
      if (!path.isAbsolute(env.PROBE_ENGINE_LAB_ROOT)) throw new Error('Lab root must be absolute');
      roots.push(env.PROBE_ENGINE_LAB_ROOT);
    }
    const options = openMaintenance({ catalog: loadEngineCatalog(root), env, roots });
    if (!options) {
      console.log('No enabled, admitted engine sources need maintenance.');
      return;
    }
    const result = await runMaintenance(options);
    const failures = result.results.filter(item => item.status === 'failed');
    console.log(JSON.stringify({ lightDue: result.due.light.length, fullDue: result.due.full.length,
      passed: result.results.length - failures.length, failures }));
    if (failures.length) process.exitCode = 1;
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
  }
}

if (require.main === module) main().catch(error => {
  console.error(`[engine-maintenance] ${error.message}`);
  process.exitCode = 1;
});

module.exports = { main };
