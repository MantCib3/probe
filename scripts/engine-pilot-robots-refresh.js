'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { loadEngineCatalog, validateRegistry } = require('../lib/engine-catalog');
const { createBatteryPlan } = require('../lib/engine-battery');
const { createLedger, opaqueHostKey, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadControls } = require('../lib/engine-maintenance-runner');
const { refreshRobotsCache } = require('../lib/engine-robots-fetch');
const { validateHistory } = require('./engine-pilot-run');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const PARENT = path.dirname(ROOT);
const B1_BATCH = Object.freeze({ id: 'phase4-b1', cap: 60, priorAttempts: 12 });
const MAX_PER_HOST = 35;
const RETRY_BUFFER = 1;
const ROLLING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function isWithin(root, child) {
  const relative = path.relative(root, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

function privateFile(filePath, { exists = true } = {}) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new TypeError('Pilot paths must be absolute');
  }
  const parent = fs.realpathSync(path.dirname(filePath));
  if ([ROOT, PARENT].some(root => isWithin(fs.realpathSync(root), parent))) {
    throw new Error('Pilot files must be outside all worktrees');
  }
  const resolved = path.join(parent, path.basename(filePath));
  if (exists && (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isFile())) {
    throw new Error('A required private pilot file is missing');
  }
  if (!exists && fs.existsSync(resolved) && !fs.lstatSync(resolved).isFile()) {
    throw new Error('A private pilot path is not a file');
  }
  return resolved;
}

function refreshCapacity(events, instance, dailyCap, requiredHeadroom, now = Date.now()) {
  const cutoff = now - ROLLING_WINDOW_MS;
  const attempts = events.filter(event =>
    event.eventType === 'attempt' && Date.parse(event.timestamp) >= cutoff);
  const hostKey = opaqueHostKey(new URL(instance.baseUrl).hostname);
  const dayStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  const hostHeadroom = MAX_PER_HOST - attempts.filter(event => event.hostKey === hostKey).length;
  const instanceHeadroom = MAX_PER_HOST - attempts.filter(event => event.instanceId === instance.id).length;
  const batchAttempts = events.filter(event =>
    event.eventType === 'attempt' && event.batchId === B1_BATCH.id).length;
  const batchHeadroom = B1_BATCH.cap - B1_BATCH.priorAttempts - batchAttempts;
  const dailyHeadroom = dailyCap - attempts.filter(event => Date.parse(event.timestamp) >= dayStart).length;
  const headroom = { hostHeadroom, instanceHeadroom, batchHeadroom, dailyHeadroom };
  return {
    ...headroom,
    canRun: Object.values(headroom).every(value => value >= requiredHeadroom),
  };
}

function loadCandidate(manifestPath, historyPath, controlsPath, ledgerPath) {
  const manifest = JSON.parse(fs.readFileSync(privateFile(manifestPath), 'utf8'));
  if (!manifest || manifest.schemaVersion !== 1 || !manifest.instance ||
      Array.isArray(manifest.instance) ||
      Object.keys(manifest).some(key => !['schemaVersion', 'instance'].includes(key)) ||
      manifest.instance.phase3aPassed !== true) {
    throw new Error('B1 requires a Phase 3a-passed private manifest');
  }
  const { phase3aPassed, b1FixturesValidated, ...instance } = manifest.instance;
  const catalog = loadEngineCatalog(ROOT);
  validateRegistry(catalog.templates, [instance]);
  const controls = loadControls(controlsPath, [ROOT, PARENT])[instance.id];
  if (!controls) throw new Error('Private controls are missing for the selected instance');
  const plan = createBatteryPlan(controls.positiveControls, controls.negativeControls, controls.edgeProbe);
  if (!plan.rounds.length || !Array.isArray(plan.rounds[0].checks)) {
    throw new Error('B1 controls do not produce a valid battery round');
  }
  const ledgerEvents = readLedger(ledgerPath);
  if (!reconcileLedger(ledgerEvents).reconciled) {
    throw new Error('History ledger is pending or inconsistent');
  }
  validateHistory(ledgerEvents, JSON.parse(fs.readFileSync(historyPath, 'utf8')));
  return { instance, ledgerEvents, roundRequests: plan.rounds[0].checks.length + 1 };
}

function setup(env, manifestPath, now = Date.now()) {
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') {
    throw new Error('Set PROBE_ENGINE_EGRESS_ENABLED=1 to explicitly enable this refresh');
  }
  if (env.PROBE_ENGINE_NETWORK_PATH !== 'local') {
    throw new Error('B1 robots refresh requires PROBE_ENGINE_NETWORK_PATH=local');
  }
  const ledgerPath = privateFile(env.PROBE_ENGINE_LEDGER_PATH);
  const cachePath = privateFile(env.PROBE_ENGINE_ROBOTS_CACHE_PATH, { exists: false });
  const historyPath = privateFile(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH);
  const controlsPath = privateFile(env.PROBE_ENGINE_CONTROLS_PATH);
  const lockPath = privateFile(env.PROBE_ENGINE_PILOT_LOCK_PATH, { exists: false });
  const pausePath = privateFile(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > B1_BATCH.cap) {
    throw new Error('B1 daily attempt cap must be between 1 and 60');
  }
  const { instance, ledgerEvents, roundRequests } =
    loadCandidate(manifestPath, historyPath, controlsPath, ledgerPath);
  const requiredHeadroom = 1 + roundRequests + RETRY_BUFFER;
  const capacity = refreshCapacity(ledgerEvents, instance, dailyCap, requiredHeadroom, now);
  if (!capacity.canRun) {
    throw new Error(
      `B1 robots refresh withheld: need ${requiredHeadroom} available attempts ` +
      `(robots + one round + retry buffer); headroom is host ${capacity.hostHeadroom}, ` +
      `instance ${capacity.instanceHeadroom}, batch ${capacity.batchHeadroom}, ` +
      `daily ${capacity.dailyHeadroom}`,
    );
  }
  return {
    instance, ledgerPath, cachePath, dailyCap, capacity, requiredHeadroom,
    roundRequests, pausePath, lockPath,
  };
}

async function refreshB1Robots(env, manifestPath, confirm, {
  refresh = refreshRobotsCache,
  now = () => Date.now(),
} = {}) {
  if (typeof confirm !== 'function') throw new TypeError('Operator confirmation is required');
  const config = setup(env, manifestPath, now());
  const lockDescriptor = fs.openSync(config.lockPath, 'wx', 0o600);
  try {
    const confirmation = await confirm(
      'This sends guarded public GET requests for the B1 candidate robots policy. ' +
      'Type RUN B1 ROBOTS to continue: ',
    );
    if (confirmation !== 'RUN B1 ROBOTS') {
      throw new Error('Operator confirmation did not match; no requests were sent');
    }
    const ledger = createLedger(config.ledgerPath, {
      batch: B1_BATCH,
      maxPerInstance: MAX_PER_HOST,
      maxPerHost: MAX_PER_HOST,
      minSpacingMs: 1000,
      attemptCap: B1_BATCH.cap,
      maxTotalPerDay: config.dailyCap,
      now,
    });
    const result = await refresh([config.instance], config.cachePath, {
      ledger,
      runId: `phase4-b1-robots-${crypto.randomUUID()}`,
      isPaused: () => fs.existsSync(config.pausePath),
    });
    return { step: 'B1', status: 'robots_refreshed', policies: result.policies };
  } finally {
    fs.closeSync(lockDescriptor);
    fs.unlinkSync(config.lockPath);
  }
}

async function main(args = process.argv.slice(2), env = process.env) {
  if (args.length !== 2 || args[0] !== '--manifest' || !args[1]) {
    throw new Error('Usage: node scripts/engine-pilot-robots-refresh.js --manifest PRIVATE_PATH');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await refreshB1Robots(env, args[1], prompt => rl.question(prompt));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-robots-refresh] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, refreshB1Robots, refreshCapacity, setup };
