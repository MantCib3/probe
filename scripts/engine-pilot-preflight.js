'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadRobotsCache, robotsAllows } = require('../lib/engine-robots');
const { isPrivateHost } = require('../lib/net-guard');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));

function privateFile(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Preflight paths must be absolute');
  }
  const resolved = fs.realpathSync(filePath);
  const relative = path.relative(ROOT, resolved);
  if (!fs.statSync(resolved).isFile() ||
      relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    throw new Error('Preflight inputs must be files outside the worktree');
  }
  return resolved;
}

function preflight(manifestPath, env = process.env, now = Date.now()) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '0' && env.PROBE_ENGINE_EGRESS_ENABLED !== undefined) {
    throw new Error('Preflight requires PROBE_ENGINE_EGRESS_ENABLED to be 0 or unset');
  }
  if (!/^[1-9]\d*$/.test(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS || '') ||
      !Number.isSafeInteger(Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS))) {
    throw new Error('Preflight requires a positive daily attempt limit');
  }
  const ledger = readLedger(privateFile(env.PROBE_ENGINE_LEDGER_PATH));
  const reconciliation = reconcileLedger(ledger);
  if (!reconciliation.reconciled) throw new Error('Ledger has pending or inconsistent entries');
  const manifest = JSON.parse(fs.readFileSync(privateFile(manifestPath), 'utf8'));
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.instances) ||
      manifest.instances.length === 0 || manifest.instances.some(instance =>
        !instance || typeof instance.id !== 'string' ||
        !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(instance.id) ||
        typeof instance.baseUrl !== 'string' ||
        !Array.isArray(instance.paths) || !instance.paths.length ||
        instance.paths.some(value => typeof value !== 'string' || !value.startsWith('/') ||
          value.startsWith('//') || value.includes('\\'))) ||
      new Set(manifest.instances.map(instance => instance.id)).size !== manifest.instances.length) {
    throw new TypeError('Invalid private preflight manifest');
  }
  const policies = loadRobotsCache(privateFile(env.PROBE_ENGINE_ROBOTS_CACHE_PATH), manifest.instances, now);
  if (policies.size !== manifest.instances.length) throw new Error('Missing, stale, or invalid robots policy');
  let pathsChecked = 0;
  for (let index = 0; index < manifest.instances.length; index++) {
    const instance = manifest.instances[index];
    const base = new URL(instance.baseUrl);
    const host = base.hostname.replace(/^\[|\]$/g, '');
    if (base.protocol !== 'https:' || base.username || base.password || base.port || base.search || base.hash ||
        net.isIP(host) || isPrivateHost(host)) {
      throw new Error('Preflight requires HTTPS hostnames without credentials or ports');
    }
    for (const requestPath of instance.paths) {
      const target = new URL(requestPath, base.origin);
      if (target.origin !== base.origin || target.hash || !robotsAllows(policies.get(instance.id), target.href, now)) {
        throw new Error('A planned path is invalid or disallowed by robots');
      }
      pathsChecked++;
    }
  }
  return {
    status: 'passed',
    networkRequests: 0,
    ledgerReconciled: true,
    cachedPoliciesChecked: policies.size,
    plannedPathsAllowed: pathsChecked,
    historicalCompletenessVerified: false,
    supportedLiveSteps: ['B1', 'B2', 'C', 'HTML-PROBE', 'BULK', 'PIVOT', 'PIVOT-FULL'],
  };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Pass the absolute private manifest path');
    console.log(JSON.stringify(preflight(process.argv[2]), null, 2));
  } catch (error) {
    console.error(`[engine-pilot-preflight] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { preflight };
