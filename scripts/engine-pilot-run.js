'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { createBatteryPlan } = require('../lib/engine-battery');
const { createBatteryTransport } = require('../lib/engine-battery-transport');
const {
  loadEngineCatalog, toProbeSite, validFixtureEvidence, validateRegistry,
} = require('../lib/engine-catalog');
const { createLedger, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadControls } = require('../lib/engine-maintenance-runner');
const { openCaptureStore } = require('../lib/engine-pilot-capture-store');
const { createPilotRecorder, initializeObservationLog } = require('../lib/engine-pilot-recorder');
const { runPilotRound } = require('../lib/engine-pilot-round');
const { loadRobotsCache } = require('../lib/engine-robots');
const { probeEngineBattery } = require('../lib/probe-engine');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));
const PARENT = path.dirname(ROOT);
const EXPECTED_HISTORY = new Map([
  ['phase-2b-final-request-log.json', 396],
  ['phase-2b-request-log.json', 650],
  ['phase-2b-rerun-request-log.json', 650],
  ['phase-3a-request-log.json', 199],
]);
const CAPS = Object.freeze({ B1: 120, B2: 300 });
const PRIOR = Object.freeze({ B1: 12, B2: 0 });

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
  return resolved;
}

function loadJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (_) { throw new Error('A private pilot JSON file is invalid'); }
}

function readJsonLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).flatMap(line => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch (_) { throw new Error('Private observation log contains invalid JSON'); }
  });
}

function validateHistory(ledgerEvents, attestation) {
  if (!attestation || attestation.schemaVersion !== 1 ||
      !Array.isArray(attestation.sourceDigests) || !Array.isArray(attestation.attemptIds) ||
      attestation.priorB1Attempts !== 11) {
    throw new Error('Import all audited Phase 2b, Phase 3a, and prior B1 history before running');
  }
  const sourceNames = new Set(attestation.sourceDigests.map(item =>
    item && item.name && item.records === EXPECTED_HISTORY.get(item.name) ? item.name : ''));
  if (sourceNames.size !== EXPECTED_HISTORY.size ||
      [...EXPECTED_HISTORY.keys()].some(name => !sourceNames.has(name)) ||
      attestation.attemptIds.length !== 1895 + 11) {
    throw new Error('Historical attempt attestation is incomplete');
  }
  const attempts = new Map(ledgerEvents.filter(event => event.eventType === 'attempt')
    .map(event => [event.attemptId, event]));
  if (attestation.attemptIds.some(id => typeof id !== 'string' || !attempts.has(id)) ||
      !reconcileLedger(ledgerEvents).reconciled) {
    throw new Error('Historical attempts are missing or unreconciled in the shared ledger');
  }
}

function loadPrivateSetup(step, manifestPath, env, now = Date.now()) {
  if (!Object.hasOwn(CAPS, step)) throw new Error('Only B1 and B2 can be launched; Block C needs fresh authorization');
  if (env.PROBE_ENGINE_EGRESS_ENABLED !== '1') throw new Error('Set PROBE_ENGINE_EGRESS_ENABLED=1 to explicitly enable this operator run');
  const expectedNetwork = env.PROBE_ENGINE_NETWORK_PATH;
  const allowedNetworks = step === 'B1' ? ['local', 'github-actions'] : ['production', 'github-actions'];
  if (!allowedNetworks.includes(expectedNetwork)) {
    throw new Error(`This step requires PROBE_ENGINE_NETWORK_PATH to be ${allowedNetworks.join(' or ')}`);
  }
  const ledgerPath = privateFile(env.PROBE_ENGINE_LEDGER_PATH);
  const robotsPath = privateFile(env.PROBE_ENGINE_ROBOTS_CACHE_PATH);
  const controlsPath = privateFile(env.PROBE_ENGINE_CONTROLS_PATH);
  const observationsPath = privateFile(env.PROBE_ENGINE_OBSERVATIONS_PATH, { exists: false });
  if (typeof env.PROBE_ENGINE_CAPTURE_DIR !== 'string' || !path.isAbsolute(env.PROBE_ENGINE_CAPTURE_DIR)) {
    throw new Error('Capture store path must be absolute');
  }
  const captureDirectory = fs.realpathSync(env.PROBE_ENGINE_CAPTURE_DIR);
  if ([ROOT, PARENT].some(root => isWithin(fs.realpathSync(root), captureDirectory))) {
    throw new Error('Capture store must be outside all worktrees');
  }
  const lockPath = privateFile(env.PROBE_ENGINE_PILOT_LOCK_PATH, { exists: false });
  const pausePath = privateFile(env.PROBE_ENGINE_PAUSE_FILE, { exists: false });
  const attestationPath = privateFile(env.PROBE_ENGINE_HISTORY_ATTESTATION_PATH);
  const dailyCap = Number(env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS);
  if (!Number.isSafeInteger(dailyCap) || dailyCap < 1 || dailyCap > CAPS[step]) {
    throw new Error(`Daily attempt cap must be between 1 and ${CAPS[step]}`);
  }
  const encodedKey = env.PROBE_ENGINE_CAPTURE_KEY_BASE64;
  if (typeof encodedKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) {
    throw new Error('A base64-encoded 32-byte private capture key is required');
  }
  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encodedKey) {
    throw new Error('Capture key is invalid');
  }
  const manifest = loadJson(privateFile(manifestPath));
  const instance = manifest && manifest.instance;
  if (!manifest || manifest.schemaVersion !== 1 || !instance || Array.isArray(instance) ||
      Object.keys(manifest).some(keyName => !['schemaVersion', 'instance'].includes(keyName)) ||
      instance.phase3aPassed !== true || (step === 'B2' && instance.b1FixturesValidated !== true)) {
    throw new Error('Private manifest needs a Phase 3a-passed instance and required step evidence');
  }
  const { phase3aPassed, b1FixturesValidated, ...catalogInstance } = instance;
  const catalog = loadEngineCatalog(ROOT);
  validateRegistry(catalog.templates, [catalogInstance]);
  const template = catalog.templates[catalogInstance.engineId];
  const controlsMap = loadControls(controlsPath, [ROOT, PARENT]);
  const controls = controlsMap[catalogInstance.id];
  if (!controls) throw new Error('Private controls are missing for the selected instance');
  if (!template || (step === 'B2' && !validFixtureEvidence(controls.fixtureEvidence, now))) {
    throw new Error('B2 requires reviewed, current B1 fixture evidence');
  }
  const plan = createBatteryPlan(controls.positiveControls, controls.negativeControls, controls.edgeProbe);
  const site = toProbeSite(catalogInstance, template);
  const robotsPolicy = loadRobotsCache(env.PROBE_ENGINE_ROBOTS_CACHE_PATH, [{
    id: catalogInstance.id, baseUrl: catalogInstance.baseUrl,
  }], now).get(catalogInstance.id);
  if (!robotsPolicy) throw new Error('Missing or invalid robots policy');
  const requestTemplate = site.apiUrl || site.checkUrl || site.url;
  for (const control of [...controls.positiveControls, ...controls.negativeControls, controls.edgeProbe]) {
    const target = new URL(requestTemplate.replace('{}', encodeURIComponent(control.handle)));
    if (target.protocol !== 'https:' || target.origin !== robotsPolicy.origin ||
        `${target.pathname}${target.search}` !== control.path) {
      throw new Error('Private control paths do not match the enabled engine template');
    }
  }
  const ledgerEvents = readLedger(ledgerPath);
  validateHistory(ledgerEvents, loadJson(attestationPath));
  const batch = {
    id: step === 'B1' ? 'phase4-b1' : 'phase4-b2',
    cap: CAPS[step],
    priorAttempts: PRIOR[step],
    ...(step === 'B2' ? { diagnosticReserve: 30 } : {}),
  };
  const ledger = createLedger(ledgerPath, {
    batch, maxPerInstance: 100, maxPerHost: 100, minSpacingMs: 1000,
    maxTotalPerDay: dailyCap,
  });
  ledger.filePath = ledgerPath;
  site.engineRobotsPolicy = robotsPolicy;
  site.engineLedgerPath = ledgerPath;
  site.engineInstanceId = catalogInstance.id;
  site.engineMode = template.mode;
  const lockDescriptor = fs.openSync(lockPath, 'wx', 0o600);
  return {
    step, batch, catalogInstance, site, controls, plan, robotsPolicy, ledger,
    observationsPath, captureDirectory, key, lockPath, lockDescriptor, expectedNetwork,
    pausePath,
  };
}

async function runStep(setup, {
  transportFactory = null, now = () => Date.now(), wait, isPaused = () => false,
} = {}) {
  const { site, controls, ledger, step, expectedNetwork, observationsPath, captureDirectory, key } = setup;
  const store = require('../lib/engine-pilot-capture-store').openCaptureStore({
    directory: captureDirectory, key, worktreeRoots: [ROOT, PARENT], now,
  });
  initializeObservationLog(observationsPath, [ROOT, PARENT]);
  const pageKind = 'primary';
  const recorder = createPilotRecorder({
    logPath: observationsPath,
    ledgerPath: ledger.filePath || process.env.PROBE_ENGINE_LEDGER_PATH,
    roots: [ROOT, PARENT],
    store,
    site,
    step,
    networkPath: expectedNetwork,
    pageKind,
  });
  const runId = `${setup.batch.id}-${setup.catalogInstance.id}`;
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(runId)) throw new Error('Invalid private pilot run ID');
  const batteryTransport = transportFactory
    ? transportFactory({ site, recorder })
    : createBatteryTransport(site, probeEngineBattery, recorder);
  const result = await runPilotRound({
    instanceId: setup.catalogInstance.id,
    engineId: setup.catalogInstance.engineId,
    mode: site.engineMode,
    runId,
    plan: setup.plan,
    robotsPolicy: setup.robotsPolicy,
    ledger,
    attemptCap: setup.batch.cap,
    transport: batteryTransport,
    readObservations: () => readJsonLines(observationsPath),
    captureStore: store,
    now,
    wait,
    isPaused: () => isPaused() || fs.existsSync(setup.pausePath),
  });
  return {
    step,
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    checksRecorded: result.results.length,
    complete: result.complete,
    networkPath: expectedNetwork,
    egressPath: 'free',
  };
}

async function main(args = process.argv.slice(2), env = process.env) {
  const stepIndex = args.indexOf('--step');
  const manifestIndex = args.indexOf('--manifest');
  if (args.length !== 4 || stepIndex < 0 || manifestIndex < 0) {
    throw new Error('Usage: node scripts/engine-pilot-run.js --step B1|B2 --manifest PRIVATE_PATH');
  }
  const step = args[stepIndex + 1];
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const result = await operatorRun(step, args[manifestIndex + 1], env, prompt => rl.question(prompt));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    rl.close();
  }
}

async function operatorRun(step, manifestPath, env = process.env, confirm) {
  if (typeof confirm !== 'function') throw new TypeError('Operator confirmation is required');
  const setup = loadPrivateSetup(step, manifestPath, env);
  try {
    const confirmation = await confirm(
      `This sends guarded public GET requests on the free ${setup.expectedNetwork} path. Type RUN ${step} to continue: `
    );
    if (confirmation !== `RUN ${step}`) throw new Error('Operator confirmation did not match; no requests were sent');
    return await runStep(setup, { isPaused: () => fs.existsSync(setup.pausePath) });
  } finally {
    fs.closeSync(setup.lockDescriptor);
    fs.unlinkSync(setup.lockPath);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[engine-pilot-run] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { loadPrivateSetup, main, operatorRun, runStep, validateHistory };
