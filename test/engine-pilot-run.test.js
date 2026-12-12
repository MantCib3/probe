'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLedger, initializeLedger, opaqueHostKey } = require('../lib/engine-ledger');
const { importHistory } = require('../lib/engine-pilot-history');
const { loadPrivateSetup, runStep } = require('../scripts/engine-pilot-run');
const { refreshB1Robots } = require('../scripts/engine-pilot-robots-refresh');

const ROOT = path.resolve(__dirname, '..');

function makeHistory(t, directory) {
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  const oldLedger = path.join(directory, 'b1-history.jsonl');
  const attestationPath = path.join(directory, 'history-attestation.json');
  initializeLedger(ledgerPath);
  initializeLedger(oldLedger);
  const { createLedger, opaqueHostKey } = require('../lib/engine-ledger');
  const previous = createLedger(oldLedger, { minSpacingMs: 0 });
  for (let i = 0; i < 11; i++) {
    const request = { runId: `old-${i}`, instanceId: `old-instance-${i}`,
      engineId: 'discourse-json', operation: 'positive', round: 1, controlSlot: 0,
      hostKey: opaqueHostKey(`old-${i}.invalid`) };
    const attemptId = previous.startAttempt(request);
    previous.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  }
  const logs = [];
  for (const [name, count] of [['phase-2b-final-request-log.json', 396],
    ['phase-2b-request-log.json', 650], ['phase-2b-rerun-request-log.json', 650],
    ['phase-3a-request-log.json', 199]]) {
    const requests = Array.from({ length: count }, (_, i) => {
      const timestamp = new Date(Date.UTC(2026, 11, 6, 1, 0, i)).toISOString();
      const networkError = !name.includes('final') && !name.includes('phase-3a');
      return { timestamp, timestampCompleted: timestamp, host: 'history.invalid',
        url: `https://history.invalid/${i}`, method: 'GET', instanceId: `old-${i}`,
        outcome: networkError ? 'network_error' : 'http_200',
        purpose: 'positive_verification', status: networkError ? null : 200 };
    });
    const file = path.join(directory, name);
    fs.writeFileSync(file, JSON.stringify({ requests }));
    logs.push(file);
  }
  importHistory({ files: logs, pilotLedgerPath: oldLedger, ledgerPath,
    attestationPath, roots: [ROOT, path.dirname(ROOT)] });
  return { ledgerPath, attestationPath };
}

function fixtureEvidence() {
  return {
    sourceDerivedSoft404: { sourceDerived: true, sanitized: true, sha256: 'a'.repeat(64),
      statusCode: 200, status: 'unknown', capturedAt: new Date().toISOString() },
    blockedResponses: [
      { kind: 'http', statusCode: 403, status: 'blocked' },
      { kind: 'http', statusCode: 429, status: 'blocked' },
      { kind: 'http', statusCode: 500, status: 'unknown' },
      { kind: 'challenge', statusCode: 200, status: 'blocked' },
    ],
    redirect: { statusCode: 302, status: 'unknown', identityLost: true },
    identityMarkerByteOffset: 128, readLimitBytes: 32768,
  };
}

test('operator launcher requires explicit B1 consent and complete private prerequisites', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-run-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const history = makeHistory(t, directory);
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const now = Date.now();
  const instance = {
    id: 'pilot-one', engineId: 'discourse-json', baseUrl: 'https://pilot.invalid',
    state: 'candidate', approved: false, automatic: false, egressPath: 'free',
    phase3aPassed: true,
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
  const controlsPath = path.join(directory, 'controls.json');
  fs.writeFileSync(controlsPath, JSON.stringify({ schemaVersion: 1, instances: { 'pilot-one': controls } }));
  const manifestPath = path.join(directory, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1,
    instance: { ...instance, phase3aPassed: true } }));
  const robotsPath = path.join(directory, 'robots.json');
  fs.writeFileSync(robotsPath, JSON.stringify({ schemaVersion: 1, policies: [{
    instanceId: instance.id, origin: 'https://pilot.invalid', redirected: false,
    checkedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
    rules: [{ allow: true, path: '/' }],
  }] }));
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '1', PROBE_ENGINE_NETWORK_PATH: 'local',
    PROBE_ENGINE_LEDGER_PATH: history.ledgerPath, PROBE_ENGINE_ROBOTS_CACHE_PATH: robotsPath,
    PROBE_ENGINE_CONTROLS_PATH: controlsPath, PROBE_ENGINE_OBSERVATIONS_PATH: path.join(directory, 'observations.jsonl'),
    PROBE_ENGINE_CAPTURE_DIR: captureDirectory,
    PROBE_ENGINE_CAPTURE_KEY_BASE64: crypto.randomBytes(32).toString('base64'),
    PROBE_ENGINE_PILOT_LOCK_PATH: path.join(directory, 'pilot.lock'),
    PROBE_ENGINE_PAUSE_FILE: path.join(directory, 'pause'),
    PROBE_ENGINE_HISTORY_ATTESTATION_PATH: history.attestationPath,
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '60',
  };
  const setup = loadPrivateSetup('B1', manifestPath, env, now);
  assert.equal(setup.batch.cap, 120);
  assert.equal(setup.batch.priorAttempts, 12);
  assert.equal(setup.expectedNetwork, 'local');
  fs.closeSync(setup.lockDescriptor);
  fs.unlinkSync(setup.lockPath);
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1,
    instance: { ...instance, b1FixturesValidated: true } }));
  controls.fixtureEvidence = {
    sourceDerivedHard404: { sourceDerived: true, sanitized: true, sha256: 'b'.repeat(64),
      statusCode: 404, status: 'unknown', positiveStatusCode: 200, positiveStatus: 'found',
      capturedAt: new Date(now).toISOString() },
    identityMarkerByteOffset: 128, readLimitBytes: 32768,
  };
  fs.writeFileSync(controlsPath, JSON.stringify({ schemaVersion: 1, instances: { 'pilot-one': controls } }));
  const b2 = loadPrivateSetup('B2', manifestPath, { ...env, PROBE_ENGINE_NETWORK_PATH: 'production' }, now);
  assert.equal(b2.step, 'B2');
  fs.closeSync(b2.lockDescriptor);
  fs.unlinkSync(b2.lockPath);
  delete controls.fixtureEvidence.sourceDerivedHard404;
  fs.writeFileSync(controlsPath, JSON.stringify({ schemaVersion: 1, instances: { 'pilot-one': controls } }));
  assert.throws(() => loadPrivateSetup('B2', manifestPath,
    { ...env, PROBE_ENGINE_NETWORK_PATH: 'production' }, now), /fixture evidence/);
  assert.throws(() => loadPrivateSetup('C', manifestPath, env, now), /fresh authorization/);
  assert.throws(() => loadPrivateSetup('B1', manifestPath,
    { ...env, PROBE_ENGINE_EGRESS_ENABLED: '0' }, now), /explicitly enable/);
});

test('local robots refresh has no headroom gate but enforces the rolling 100-attempt limits', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-robots-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const history = makeHistory(t, directory);
  const now = Date.UTC(2026, 11, 8);
  const instance = {
    id: 'pilot-one', engineId: 'discourse-json', baseUrl: 'https://pilot.invalid',
    state: 'candidate', approved: false, automatic: false, egressPath: 'free', phase3aPassed: true,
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
  };
  const manifestPath = path.join(directory, 'manifest.json');
  const controlsPath = path.join(directory, 'controls.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, instance }));
  fs.writeFileSync(controlsPath, JSON.stringify({ schemaVersion: 1, instances: { [instance.id]: controls } }));
  const hostKey = opaqueHostKey('pilot.invalid');
  const request = { runId: 'previous', instanceId: instance.id, engineId: instance.engineId,
    operation: 'robots', round: 0, controlSlot: 0, hostKey };
  const previous = createLedger(history.ledgerPath, { minSpacingMs: 0, now: () => now - 86400000 });
  for (let i = 0; i < 99; i++) {
    const attemptId = previous.startAttempt(request);
    previous.finishAttempt({ ...request, attemptId, statusClass: '2xx', statusCode: 200 });
  }
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '1', PROBE_ENGINE_NETWORK_PATH: 'local',
    PROBE_ENGINE_LEDGER_PATH: history.ledgerPath, PROBE_ENGINE_ROBOTS_CACHE_PATH: path.join(directory, 'robots.json'),
    PROBE_ENGINE_CONTROLS_PATH: controlsPath, PROBE_ENGINE_PILOT_LOCK_PATH: path.join(directory, 'pilot.lock'),
    PROBE_ENGINE_PAUSE_FILE: path.join(directory, 'pause'), PROBE_ENGINE_HISTORY_ATTESTATION_PATH: history.attestationPath,
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '60',
  };
  let mockCalls = 0;
  const result = await refreshB1Robots(env, manifestPath, async () => 'RUN B1 ROBOTS', {
    now: () => now,
    refresh: async (_instances, _cachePath, { ledger, runId }) => {
      mockCalls++;
      const current = { ...request, runId };
      const attemptId = ledger.startAttempt(current);
      ledger.finishAttempt({ ...current, attemptId, statusClass: '2xx', statusCode: 200 });
      assert.throws(() => ledger.startAttempt(current), /host request limit \(100\)/);
      assert.throws(() => ledger.startAttempt({ ...current, instanceId: 'other' }), /hostname request limit \(100\)/);
      return { policies: 1 };
    },
  });
  assert.equal(mockCalls, 1);
  assert.equal(result.status, 'robots_refreshed');
  assert.equal(result.policies, 1);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_PILOT_LOCK_PATH), false);
});

test('operator launcher records one battery round through injected mocks only', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-run-mock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const history = makeHistory(t, directory);
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const now = Date.now();
  const instance = {
    id: 'pilot-one', engineId: 'discourse-json', baseUrl: 'https://pilot.invalid',
    state: 'candidate', approved: false, automatic: false, egressPath: 'free', phase3aPassed: true,
  };
  const positives = Array.from({ length: 5 }, (_, i) => ({
    id: `positive-${i}`, handle: `positive-${i}`, path: `/u/positive-${i}.json`,
    independentlyVerified: i < 2,
  }));
  const negatives = Array.from({ length: 3 }, (_, i) => ({
    id: `negative-${i}`, handle: `random-negative-${i}`, path: `/u/random-negative-${i}.json`,
    kind: 'high-entropy',
  }));
  const controlsPath = path.join(directory, 'controls.json');
  fs.writeFileSync(controlsPath, JSON.stringify({ schemaVersion: 1, instances: {
    'pilot-one': { positiveControls: positives, negativeControls: negatives,
      edgeProbe: { id: 'edge', handle: 'edge-handle', path: '/u/edge-handle.json' } },
  } }));
  const manifestPath = path.join(directory, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, instance }));
  const robotsPath = path.join(directory, 'robots.json');
  fs.writeFileSync(robotsPath, JSON.stringify({ schemaVersion: 1, policies: [{
    instanceId: 'pilot-one', origin: 'https://pilot.invalid', redirected: false,
    checkedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
    rules: [{ allow: true, path: '/' }],
  }] }));
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '1', PROBE_ENGINE_NETWORK_PATH: 'github-actions',
    PROBE_ENGINE_LEDGER_PATH: history.ledgerPath, PROBE_ENGINE_ROBOTS_CACHE_PATH: robotsPath,
    PROBE_ENGINE_CONTROLS_PATH: controlsPath, PROBE_ENGINE_OBSERVATIONS_PATH: path.join(directory, 'observations.jsonl'),
    PROBE_ENGINE_CAPTURE_DIR: captureDirectory, PROBE_ENGINE_CAPTURE_KEY_BASE64: crypto.randomBytes(32).toString('base64'),
    PROBE_ENGINE_PILOT_LOCK_PATH: path.join(directory, 'pilot.lock'), PROBE_ENGINE_PAUSE_FILE: path.join(directory, 'pause'),
    PROBE_ENGINE_HISTORY_ATTESTATION_PATH: history.attestationPath, PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '60',
  };
  const setup = loadPrivateSetup('B1', manifestPath, env, now);
  let mockRequests = 0;
  try {
    const result = await runStep(setup, {
      transportFactory: ({ recorder }) => async (control, options) => {
        mockRequests++;
        const status = options.role === 'positive' ? 'found' : 'unknown';
        const response = { status, statusCode: 200, reasonCodes: [] };
        const body = Buffer.from(JSON.stringify({ user: { username: control.handle } }));
        await recorder({ result: response, capture: {
          body, observedBytes: body.length, complete: true, truncated: false, statusCode: 200,
          contentType: 'application/json', headers: { 'content-type': 'application/json' },
          httpVersion: '1.1', request: { method: 'GET', headers: { 'user-agent': 'PROBE' } },
          timings: { totalMs: 1 }, errorCode: null,
        }, control, options });
        return response;
      },
    });
    assert.equal(result.status, 'round_complete');
    assert.equal(result.checksRecorded, 7);
    assert.equal(result.complete, false);
    assert.equal(result.networkPath, 'github-actions');
    const observations = fs.readFileSync(env.PROBE_ENGINE_OBSERVATIONS_PATH, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(observations.every(item => item.networkPath === 'github-actions'));
    assert.equal(mockRequests, 7);
    assert.equal(JSON.stringify(result).includes('pilot.invalid'), false);
  } finally {
    fs.closeSync(setup.lockDescriptor);
    fs.unlinkSync(setup.lockPath);
  }
});
