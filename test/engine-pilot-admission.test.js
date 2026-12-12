'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { createLedger, initializeLedger, opaqueHostKey } = require('../lib/engine-ledger');
const { openCaptureStore } = require('../lib/engine-pilot-capture-store');
const { createPilotRecorder, initializeObservationLog } = require('../lib/engine-pilot-recorder');
const {
  BATCHES, appendResult, loadAdmissionSetup, runAdmissionCandidate, validateManifest,
} = require('../lib/engine-pilot-admission');
const { main: actionsC } = require('../scripts/engine-pilot-actions-c');

const ROOT = path.resolve(__dirname, '..');

function fixtureEvidence() {
  return {
    sourceDerivedSoft404: {
      sourceDerived: true, sanitized: true, sha256: 'a'.repeat(64),
      statusCode: 200, status: 'unknown', capturedAt: new Date().toISOString(),
    },
    blockedResponses: [
      { kind: 'http', statusCode: 403, status: 'blocked' },
      { kind: 'http', statusCode: 429, status: 'blocked' },
      { kind: 'http', statusCode: 500, status: 'unknown' },
      { kind: 'challenge', statusCode: 200, status: 'blocked' },
    ],
    redirect: { statusCode: 302, status: 'unknown', identityLost: true },
    identityMarkerByteOffset: 128,
    readLimitBytes: 32768,
  };
}

function createSetup(t, {
  identicalNegativeBodies = false, withRobotsAttempt = true, responseForRequest,
} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-admission-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const candidate = {
    id: 'candidate-one', engineId: 'discourse-json', baseUrl: 'https://candidate.invalid',
    state: 'candidate', approved: false, automatic: false, egressPath: 'free',
  };
  const controls = {
    positiveControls: Array.from({ length: 5 }, (_, i) => ({
      id: `positive-${i}`, handle: `positive-${i}`, path: `/u/positive-${i}.json`,
      independentlyVerified: i < 2,
    })),
    negativeControls: Array.from({ length: 3 }, (_, i) => ({
      id: `negative-${i}`, handle: `random-negative-${i}`, path: `/u/random-negative-${i}.json`,
      kind: 'high-entropy',
    })),
    edgeProbe: { id: 'edge', handle: 'edge-handle', path: '/u/edge-handle.json' },
    fixtureEvidence: fixtureEvidence(),
  };
  const robotsPath = path.join(directory, 'robots.json');
  const policyCheckedAt = Date.now() - 1000;
  fs.writeFileSync(robotsPath, JSON.stringify({
    schemaVersion: 1,
    policies: [{
      instanceId: candidate.id, origin: candidate.baseUrl, redirected: false,
      checkedAt: new Date(policyCheckedAt).toISOString(),
      expiresAt: new Date(policyCheckedAt + 24 * 60 * 60 * 1000).toISOString(),
      rules: [{ allow: true, path: '/' }],
    }],
  }));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  let time = Date.now();
  const ledger = createLedger(ledgerPath, {
    now: () => time, minSpacingMs: 1000, maxPerInstance: 100, maxPerHost: 100,
    batch: { id: BATCHES.small.id, cap: BATCHES.small.cap, priorAttempts: 0 },
  });
  ledger.filePath = ledgerPath;
  const hostKey = opaqueHostKey('candidate.invalid');
  if (withRobotsAttempt) {
    const robotRunId = `${BATCHES.small.id}-${candidate.id}-robots`;
    const robotAttempt = ledger.startAttempt({
      runId: robotRunId, instanceId: candidate.id, engineId: candidate.engineId,
      operation: 'robots', round: 0, controlSlot: 0, hostKey,
    });
    ledger.finishAttempt({
      attemptId: robotAttempt, runId: robotRunId, instanceId: candidate.id,
      engineId: candidate.engineId, operation: 'robots', round: 0, controlSlot: 0,
      statusClass: '2xx', statusCode: 200, hostKey,
    });
  }

  const observationsPath = path.join(directory, 'observations.jsonl');
  initializeObservationLog(observationsPath, [ROOT, path.dirname(ROOT)]);
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const key = crypto.randomBytes(32);
  const template = loadEngineCatalog(ROOT).templates[candidate.engineId];
  const site = {
    ...require('../lib/engine-catalog').toProbeSite(candidate, template),
    engineLedgerPath: ledgerPath,
    engineInstanceId: candidate.id,
    engineMode: 'found-only',
    engineRobotsPolicy: JSON.parse(fs.readFileSync(robotsPath, 'utf8')).policies[0],
  };
  const store = openCaptureStore({ directory: captureDirectory, key, worktreeRoots: [ROOT, path.dirname(ROOT)] });
  const recorder = createPilotRecorder({
    logPath: observationsPath, ledgerPath, roots: [ROOT, path.dirname(ROOT)],
    store, site, step: 'C', networkPath: 'production', pageKind: 'primary',
  });
  const transportFactory = (site, probe, activeRecorder = recorder) => async (control, options) => {
    const positive = ['positive', 'liveness'].includes(options.role);
    const negativeBody = identicalNegativeBodies ? '{"user":null}' :
      JSON.stringify({ user: { username: control.handle } });
    const configured = responseForRequest?.(control, options);
    const body = configured?.body || Buffer.from(
      positive ? JSON.stringify({ user: { username: control.handle } }) : negativeBody);
    const response = configured?.response || {
      status: positive ? 'found' : 'unknown', statusCode: 200, reasonCodes: [],
    };
    await activeRecorder({
      result: response,
      capture: {
        body, observedBytes: body.length, complete: true, truncated: false, statusCode: response.statusCode,
        contentType: 'application/json', headers: { 'content-type': 'application/json' },
        httpVersion: '1.1', request: { method: 'GET', headers: { 'user-agent': 'PROBE' } },
        timings: { totalMs: 1 }, errorCode: null,
      },
      control,
      options: {
        ...options,
        reservation: options.reservation,
      },
    });
    time += 1050;
    return response;
  };
  let robotsRequests = 0;
  const requestImpl = async () => {
    robotsRequests++;
    return {
      statusCode: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nAllow: /\n',
    };
  };
  const batch = BATCHES.small;
  const setup = {
    batch, candidate, candidates: [candidate], template, controls, ledger, ledgerPath,
    robotsPath, observationsPath, resultsPath: path.join(directory, 'results.json'),
    captureDirectory, key, pausePath: path.join(directory, 'pause'),
  };
  return {
    setup,
    dependencies: {
      now: () => time, wait: async delay => { time += delay; },
      transportFactory, requestImpl,
    },
    ledger,
    getRobotsRequests: () => robotsRequests,
    getTime: () => time,
    setTime: value => { time = value; },
  };
}

test('C caps are fixed and manifest rejects XenForo until found-only fallback is validated', () => {
  assert.deepEqual(BATCHES.small, { id: 'phase4-c-small', cap: 600, maxCandidates: 25 });
  assert.deepEqual(BATCHES.full, { id: 'phase4-c-full', cap: 1500, maxCandidates: 50 });
  const catalog = loadEngineCatalog(ROOT);
  const candidate = {
    id: 'candidate-one', engineId: 'discourse-json', baseUrl: 'https://candidate.invalid',
    state: 'candidate', approved: false, automatic: false, egressPath: 'free',
  };
  assert.equal(validateManifest({
    schemaVersion: 1, batch: BATCHES.small.id,
    candidates: [{ phase3aPassed: true, b1FixturesValidated: true, instance: candidate }],
  }, BATCHES.small, catalog).length, 1);
  assert.throws(() => validateManifest({
    schemaVersion: 1, batch: BATCHES.small.id,
    candidates: [{ phase3aPassed: true, b1FixturesValidated: true,
      instance: { ...candidate, engineId: 'xenforo' } }],
  }, BATCHES.small, catalog), /DiscourseJson found-only/);
});

function actionsFixture(t) {
  const { setup } = createSetup(t, { withRobotsAttempt: false });
  const directory = path.dirname(setup.ledgerPath);
  const file = name => path.join(directory, name);
  const instance = { ...setup.candidate, phase3aPassed: true };
  const manifest = {
    schemaVersion: 1, batch: BATCHES.small.id,
    candidates: [
      { phase3aPassed: true, b1FixturesValidated: true, instance },
      { phase3aPassed: true, b1FixturesValidated: false,
        instance: { ...instance, id: 'candidate-two', baseUrl: 'https://other.invalid' } },
    ],
  };
  fs.writeFileSync(file('manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(file('controls.json'), JSON.stringify({
    schemaVersion: 1, instances: { [instance.id]: setup.controls },
  }));
  const ids = Array.from({ length: 1906 }, (_, index) => `history-${index}`);
  const events = ids.flatMap(attemptId => {
    const common = { attemptId, runId: 'history', instanceId: 'history', engineId: 'discourse-json',
      egressPath: 'free', operation: 'positive', round: 1, controlSlot: 0,
      timestamp: '2020-01-01T00:00:00.000Z' };
    return [{ ...common, eventType: 'attempt', statusClass: 'pending' },
      { ...common, eventType: 'outcome', statusClass: '2xx', statusCode: 200 }];
  });
  fs.writeFileSync(setup.ledgerPath, `${events.map(event => JSON.stringify(event)).join('\n')}\n`);
  fs.writeFileSync(file('history.json'), JSON.stringify({
    schemaVersion: 1, priorB1Attempts: 11, attemptIds: ids,
    sourceDigests: [
      { name: 'phase-2b-final-request-log.json', records: 396 },
      { name: 'phase-2b-request-log.json', records: 650 },
      { name: 'phase-2b-rerun-request-log.json', records: 650 },
      { name: 'phase-3a-request-log.json', records: 199 },
    ],
  }));
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '0', PROBE_ENGINE_NETWORK_PATH: 'github-actions',
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '600', PROBE_ENGINE_LEDGER_PATH: setup.ledgerPath,
    PROBE_ENGINE_ROBOTS_CACHE_PATH: setup.robotsPath, PROBE_ENGINE_CONTROLS_PATH: file('controls.json'),
    PROBE_ENGINE_OBSERVATIONS_PATH: setup.observationsPath, PROBE_ENGINE_C_ATTESTATION_PATH: file('attestation.json'),
    PROBE_ENGINE_C_RESULTS_PATH: setup.resultsPath, PROBE_ENGINE_C_LOCK_PATH: file('lock'),
    PROBE_ENGINE_PAUSE_FILE: setup.pausePath, PROBE_ENGINE_CAPTURE_DIR: setup.captureDirectory,
    PROBE_ENGINE_CAPTURE_KEY_BASE64: setup.key.toString('base64'),
    PROBE_ENGINE_HISTORY_ATTESTATION_PATH: file('history.json'),
    ENGINE_MANIFEST_C: file('manifest.json'), ENGINE_CANDIDATE: instance.id,
    ENGINE_PREFLIGHT_MANIFEST: file('preflight.json'),
  };
  return { env, manifest, file, controls: setup.controls };
}

test('mixed C readiness is valid but the selected candidate requires its own current fixtures', t => {
  const { env, manifest, file, controls } = actionsFixture(t);
  const candidates = validateManifest(manifest, BATCHES.small, loadEngineCatalog(ROOT));
  assert.deepEqual(candidates.map(candidate => candidate.b1FixturesValidated), [true, false]);
  const invalid = structuredClone(manifest);
  invalid.candidates[1].b1FixturesValidated = 'false';
  assert.throws(() => validateManifest(invalid, BATCHES.small, loadEngineCatalog(ROOT)));
  assert.throws(() => loadAdmissionSetup('small', env.ENGINE_MANIFEST_C, 'candidate-two',
    env, Date.now(), { offline: true }), /validated B1 fixtures/);
  const withoutEvidence = { ...controls };
  delete withoutEvidence.fixtureEvidence;
  fs.writeFileSync(file('controls.json'), JSON.stringify({
    schemaVersion: 1, instances: { [env.ENGINE_CANDIDATE]: withoutEvidence },
  }));
  assert.throws(() => loadAdmissionSetup('small', env.ENGINE_MANIFEST_C, env.ENGINE_CANDIDATE,
    env, Date.now(), { offline: true }), /current reviewed B1 fixture evidence/);
});

test('C Actions preparation is offline and attests a stable candidate set across readiness updates', async t => {
  const { env, manifest } = actionsFixture(t);
  await actionsC('prepare', env);
  const preflight = JSON.parse(fs.readFileSync(env.ENGINE_PREFLIGHT_MANIFEST, 'utf8'));
  assert.equal(preflight.instances.length, 1);
  assert.equal(preflight.instances[0].paths.length, 9);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.PROBE_ENGINE_C_RESULTS_PATH, 'utf8')), []);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_C_LOCK_PATH), false);
  manifest.candidates[1].b1FixturesValidated = true;
  fs.writeFileSync(env.ENGINE_MANIFEST_C, JSON.stringify(manifest));
  await actionsC('prepare', env);
  manifest.candidates[1].instance.id = 'different-candidate';
  fs.writeFileSync(env.ENGINE_MANIFEST_C, JSON.stringify(manifest));
  await assert.rejects(actionsC('prepare', env), /different manifest or cap/);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_C_LOCK_PATH), false);
});

test('C Actions preparation fails closed when prior C recovery state is missing', async t => {
  const { env } = actionsFixture(t);
  const common = {
    attemptId: 'c-attempt', runId: 'c-robots', instanceId: 'candidate-one', engineId: 'discourse-json',
    egressPath: 'free', operation: 'robots', round: 0, controlSlot: 0,
    timestamp: new Date().toISOString(), batchId: BATCHES.small.id, batchCap: 600, batchPriorAttempts: 0,
  };
  fs.appendFileSync(env.PROBE_ENGINE_LEDGER_PATH, [
    { ...common, eventType: 'attempt', statusClass: 'pending' },
    { ...common, eventType: 'outcome', statusClass: '2xx', statusCode: 200 },
  ].map(event => JSON.stringify(event)).join('\n') + '\n');
  await assert.rejects(actionsC('prepare', env), /recovery state is missing/);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_C_ATTESTATION_PATH), false);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_C_RESULTS_PATH), false);
});

test('C Actions preparation permits held and failed results but keeps passed final', async t => {
  for (const status of ['held', 'failed', 'passed']) {
    const { env } = actionsFixture(t);
    fs.writeFileSync(env.PROBE_ENGINE_C_RESULTS_PATH, JSON.stringify([{
      schemaVersion: 1, batch: BATCHES.small.id, candidateId: env.ENGINE_CANDIDATE,
      engineId: 'discourse-json', status, attemptCount: 3,
    }]));
    if (status === 'passed') {
      await assert.rejects(actionsC('prepare', env), /Selected C candidate already has a result/);
    } else {
      await actionsC('prepare', env);
    }
  }
});

test('C retries held results, re-requests failed screening slots, and resumes passing slots', async t => {
  let slotTwoBlocked = true;
  const calls = [];
  const { setup, dependencies, ledger } = createSetup(t, {
    responseForRequest: (_control, options) => {
      if (options.runId.endsWith('-battery')) return undefined;
      const { controlSlot, role } = options;
      calls.push(controlSlot);
      if (role === 'liveness') {
        return { response: { status: 'found', statusCode: 200, reasonCodes: [] },
          body: Buffer.from('{"user":{"username":"positive"}}') };
      }
      if (controlSlot === 2 && slotTwoBlocked) {
        return { response: { status: 'blocked', statusCode: 403, reasonCodes: [] },
          body: Buffer.from('{"error":"blocked"}') };
      }
      return { response: { status: 'unknown', statusCode: 404, reasonCodes: [] },
        body: Buffer.from(`{"missing":${controlSlot}}`) };
    },
  });
  const first = await runAdmissionCandidate(setup, dependencies);
  assert.equal(first.status, 'held');
  assert.deepEqual(calls, [0, 1, 2]);
  assert.equal(JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'))[0].status, 'held');

  slotTwoBlocked = false;
  const second = await runAdmissionCandidate(setup, dependencies);
  assert.deepEqual(calls, [0, 1, 2, 2]);
  assert.ok(['round_complete', 'passed'].includes(second.status));
  const screenAttempts = ledger.read().filter(event => event.eventType === 'attempt' &&
    event.runId.endsWith('-screen'));
  assert.deepEqual(screenAttempts.map(event => event.controlSlot), [0, 1, 2, 2]);
  assert.ok(ledger.read().some(event => event.eventType === 'attempt' &&
    event.runId.endsWith('-battery')));
});

test('C retries a failed result and passed results return without new requests', async t => {
  const { setup, dependencies, ledger } = createSetup(t);
  fs.writeFileSync(setup.resultsPath, JSON.stringify([{
    schemaVersion: 1, batch: setup.batch.id, candidateId: setup.candidate.id,
    engineId: setup.candidate.engineId, status: 'failed', failureClass: 'other', attemptCount: 1,
  }]));
  const result = await runAdmissionCandidate(setup, dependencies);
  assert.ok(['round_complete', 'passed'].includes(result.status));
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt' &&
    event.runId.endsWith('-screen')).length, 3);
  assert.ok(ledger.read().some(event => event.eventType === 'attempt' &&
    event.runId.endsWith('-battery')));

  const passed = { schemaVersion: 1, batch: setup.batch.id, candidateId: setup.candidate.id,
    engineId: setup.candidate.engineId, status: 'passed', attemptCount: 1 };
  fs.writeFileSync(setup.resultsPath, JSON.stringify([passed]));
  const before = ledger.read().length;
  assert.deepEqual(await runAdmissionCandidate(setup, dependencies), {
    status: 'passed', checksRecorded: 0, complete: true, admissionUpdated: false,
  });
  assert.equal(ledger.read().length, before);
});

test('C result replacement preserves one record and passed conflicts remain final', t => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-c-results-')), 'results.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const prior = { schemaVersion: 1, batch: BATCHES.small.id, candidateId: 'candidate-one',
    engineId: 'discourse-json', status: 'held', failureClass: 'other', attemptCount: 3 };
  fs.writeFileSync(file, JSON.stringify([prior]));
  const retry = { ...prior, status: 'failed', failureClass: 'battery', attemptCount: 8 };
  appendResult(file, retry);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [retry]);
  const unchanged = fs.readFileSync(file, 'utf8');
  appendResult(file, retry);
  assert.equal(fs.readFileSync(file, 'utf8'), unchanged);
  const passed = { schemaVersion: 1, batch: BATCHES.small.id, candidateId: 'candidate-one',
    engineId: 'discourse-json', status: 'passed', attemptCount: retry.attemptCount };
  appendResult(file, passed);
  assert.throws(() => appendResult(file, retry), /Conflicting C result already exists/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [passed]);
});

test('C screening and all three separated battery rounds are restart-safe with mocks', async t => {
  const { setup, dependencies, ledger, getTime, setTime } = createSetup(t);
  setup.controls.fixtureEvidence = {
    sourceDerivedHard404: { sourceDerived: true, sanitized: true, sha256: 'b'.repeat(64),
      statusCode: 404, status: 'unknown', positiveStatusCode: 200, positiveStatus: 'found',
      capturedAt: new Date(getTime()).toISOString() },
    identityMarkerByteOffset: 128, readLimitBytes: 32768,
  };
  let result = await runAdmissionCandidate(setup, dependencies);
  assert.equal(result.status, 'round_complete');
  assert.equal(result.complete, false);
  for (let round = 2; round <= 3; round++) {
    setTime(getTime() + 60 * 60 * 1000);
    result = await runAdmissionCandidate(setup, dependencies);
  }
  assert.equal(result.status, 'passed');
  assert.equal(result.complete, true);
  assert.equal(result.admissionUpdated, false);
  const attempts = ledger.read().filter(event => event.eventType === 'attempt' &&
    event.batchId === setup.batch.id);
  assert.equal(attempts.length, 22);
  assert.ok(attempts.every(event => event.operation !== 'diagnostic'));
  assert.ok(fs.existsSync(setup.resultsPath));
});

test('C refreshes and captures robots within the selected batch ledger', async t => {
  const { setup, dependencies, ledger, getRobotsRequests } =
    createSetup(t, { withRobotsAttempt: false });
  setup.expectedNetwork = 'github-actions';
  const { runScreening } = require('../lib/engine-pilot-admission');
  const result = await runScreening(setup, dependencies);
  assert.equal(result.passed, true);
  assert.equal(getRobotsRequests(), 1);
  const robots = ledger.read().filter(event => event.eventType === 'attempt' &&
    event.batchId === setup.batch.id && event.operation === 'robots');
  assert.equal(robots.length, 1);
  assert.equal(robots[0].statusClass, 'pending');
  assert.equal(ledger.read().some(event => event.eventType === 'outcome' &&
    event.attemptId === robots[0].attemptId && event.statusCode === 200), true);
  const observations = fs.readFileSync(setup.observationsPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(observations.length > 0);
  assert.ok(observations.every(observation => observation.networkPath === 'github-actions'));
});

test('C holds identical-200 negative controls and does not start the battery', async t => {
  const { setup, dependencies, ledger } = createSetup(t, { identicalNegativeBodies: true });
  const result = await runAdmissionCandidate(setup, dependencies);
  assert.deepEqual(result, {
    status: 'held', reason: 'wildcard', checksRecorded: 3, complete: false,
  });
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt' &&
    event.runId.endsWith('-battery')).length, 0);
});
