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
const { BATCHES, runAdmissionCandidate, validateManifest } = require('../lib/engine-pilot-admission');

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

function createSetup(t, { identicalNegativeBodies = false, withRobotsAttempt = true } = {}) {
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
  const transportFactory = () => async (control, options) => {
    const positive = ['positive', 'liveness'].includes(options.role);
    const negativeBody = identicalNegativeBodies ? '{"user":null}' :
      JSON.stringify({ user: { username: control.handle } });
    const body = Buffer.from(positive ? JSON.stringify({ user: { username: control.handle } }) : negativeBody);
    const response = { status: positive ? 'found' : 'unknown', statusCode: 200, reasonCodes: [] };
    await recorder({
      result: response,
      capture: {
        body, observedBytes: body.length, complete: true, truncated: false, statusCode: 200,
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
