'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { offlineEnv } = require('./helpers/engine-pilot-offline');
const {
  appendResult, closeSetup, getStore, initializeResults, probeHost, refreshHosts, runHosts,
} = require('../lib/engine-pilot-bulk');
const {
  BATCH, loadPivotFullSetup, operatorRun, validatePivotFullManifest,
} = require('../lib/engine-pilot-pivot-full');
const { extractPivotFields, finalizePivotResult, verdictForPivot } = require('../lib/engine-pilot-pivot');
const { main: prepare } = require('../scripts/engine-pilot-actions-pivot-full');

function manifest() {
  return {
    schemaVersion: 1, batch: BATCH.id,
    source: {
      maigretSha256: 'a'.repeat(64), bulkResultsSha256: 'b'.repeat(64),
      jsonPassHosts: 2, htmlPassHosts: 1, hostCount: 3, skippedNoClaimed: 0,
    },
    instances: [
      { id: 'pivot-full-discourse-0001', baseUrl: 'https://one.example', engine: 'discourse-json', usernameClaimed: 'known' },
      { id: 'pivot-full-discourse-0002', baseUrl: 'https://two.example', engine: 'discourse-json', usernameClaimed: 'known' },
      { id: 'pivot-full-discourse-0003', baseUrl: 'https://three.example', engine: 'discourse-html', usernameClaimed: 'known' },
    ],
  };
}

function evidence(statusCode, verdict, reasonCodes = []) {
  return {
    attempt: { attemptId: 'attempt' },
    outcome: { statusClass: statusCode === 200 ? '2xx' : '4xx' },
    observation: { verdict, reasonCodes, redirectChain: [], response: { statusCode } },
  };
}

test('census manifest rejects mismatched counts, bad entries, ordering and duplicates', () => {
  assert.equal(validatePivotFullManifest(manifest()).length, 3);
  for (const mutate of [
    m => { m.batch = 'wrong'; },
    m => { m.source.hostCount++; },
    m => { m.source.jsonPassHosts--; },
    m => { m.instances[1].baseUrl = m.instances[0].baseUrl; },
    m => { m.instances[0].usernameClaimed = ' '; },
    m => { m.instances[0].engine = 'discourse-html'; },
    m => { m.source.skippedNoClaimed = 1; },
  ]) {
    const m = manifest();
    mutate(m);
    assert.throws(() => validatePivotFullManifest(m));
  }
});

test('census setup selects a bounded slice and rejects slices past the end', t => {
  const env = offlineEnv(t, manifest(), 'PIVOT_FULL');
  const setup = loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, offset: 1, limit: 1 });
  assert.deepEqual(setup.runInstances.map(host => host.id), ['pivot-full-discourse-0002']);
  closeSetup(setup);
  assert.throws(() => loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, offset: 3, limit: 1 }), /past the manifest end/);
  assert.throws(() => loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, limit: 201 }), /Invalid host slice/);
});

test('census reuses pivot classification and field extraction', () => {
  const found = evidence(200, 'found');
  const host = { usernameClaimed: 'known' };
  for (const [user, fields] of [
    [{ created_at: '2021-01-01T00:00:00Z' }, ['join_date']],
    [{ bio_raw: 'About me', website: 'https://example.invalid' }, ['bio', 'website']],
  ]) {
    const body = Buffer.from(JSON.stringify({ user }));
    assert.deepEqual(extractPivotFields(body, 'known'), fields);
    const result = finalizePivotResult({
      host, decision: verdictForPivot([found]), evidence: [found], store: { read: () => body },
    });
    assert.equal(result.status, 'pivot-yes');
    assert.deepEqual(result.pivotFields, fields);
  }
  assert.deepEqual(verdictForPivot([evidence(404, 'unknown', ['engine_ambiguous_absence'])]),
    { status: 'inconclusive', reason: 'claimed-absent' });
});

test('census records mocked robots and claimed probes with private field names only', async t => {
  const env = offlineEnv(t, manifest(), 'PIVOT_FULL');
  const setup = loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, limit: 1 });
  const now = () => Date.now();
  const wait = delay => new Promise(resolve => setTimeout(resolve, delay));
  getStore(setup, now);
  initializeResults(setup);
  const ready = await refreshHosts(setup, {
    now, wait, requestImpl: async () => ({ statusCode: 404, headers: {}, body: '' }),
  });
  assert.equal(ready.length, 1);
  let calls = 0;
  await probeHost(setup, ready[0], {
    now, wait,
    transportFactory: (_site, _probe, recorder) => async (control, options) => {
      calls++;
      const body = Buffer.from(JSON.stringify({ user: {
        username: 'known', bio_raw: 'private profile text', website: 'https://private.invalid',
      } }));
      const result = { statusCode: 200, status: 'found', reasonCodes: ['engine_json_identity_match'] };
      await recorder({
        result, control, options,
        capture: {
          body, observedBytes: body.length, complete: true, truncated: false, statusCode: 200,
          contentType: 'application/json', headers: { 'content-type': 'application/json' },
          httpVersion: '1.1', request: { method: 'GET', headers: {} },
          timings: { totalMs: 1 }, errorCode: null,
        },
      });
      return result;
    },
  });
  assert.equal(calls, 1);
  const record = JSON.parse(fs.readFileSync(setup.resultsPath)).results[0];
  assert.equal(record.status, 'pivot-yes');
  assert.deepEqual(record.pivotFields, ['bio', 'website']);
  const attempts = setup.ledger.read().filter(event => event.eventType === 'attempt' && event.batchId === BATCH.id);
  assert.deepEqual(attempts.map(event => [event.operation, event.controlSlot]), [['robots', 0], ['claimed', 1]]);
  const observations = fs.readFileSync(setup.observationsPath, 'utf8');
  assert.deepEqual(observations.trim().split('\n').map(line => JSON.parse(line).step), ['PIVOT-FULL', 'PIVOT-FULL']);
  assert.doesNotMatch(JSON.stringify(record) + observations, /private profile text|private\.invalid/);
  closeSetup(setup);
});

test('ledger-backed final result resumes without a request; unbacked result fails closed', async t => {
  const env = offlineEnv(t, manifest(), 'PIVOT_FULL');
  const setup = loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, limit: 1 });
  initializeResults(setup);
  const host = setup.runInstances[0];
  const reservation = { runId: 'test', instanceId: host.id, engineId: 'discourse-json',
    operation: 'claimed', round: 0, controlSlot: 1, hostKey: host.hostKey };
  const attemptId = setup.ledger.startAttempt(reservation);
  setup.ledger.finishAttempt({ ...reservation, attemptId, statusClass: '2xx', statusCode: 200 });
  appendResult(setup, {
    instanceId: host.id, hostKey: host.hostKey, engine: host.engine, status: 'pivot-yes',
    reason: 'usable-pivot', pivotFields: ['join_date'], robotsAllowed: true,
    statusCodes: [200], verdicts: ['found'], bodySha256s: [], attemptIds: [attemptId],
    checkedAt: new Date().toISOString(),
  });
  let requests = 0;
  await runHosts(setup, { transportFactory: () => { requests++; throw new Error('unexpected'); } });
  assert.equal(requests, 0);
  closeSetup(setup);
  fs.writeFileSync(env.PROBE_ENGINE_OBSERVATIONS_PATH, '', { mode: 0o600 });
  const data = JSON.parse(fs.readFileSync(env.PROBE_ENGINE_PIVOT_FULL_RESULTS_PATH));
  data.results[0].attemptIds = ['missing'];
  fs.writeFileSync(env.PROBE_ENGINE_PIVOT_FULL_RESULTS_PATH, JSON.stringify(data));
  const resumed = loadPivotFullSetup('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST, env,
    { offline: true, limit: 1 });
  await assert.rejects(refreshHosts(resumed), /operator reconciliation/);
  closeSetup(resumed);
});

test('wrong census confirmation performs no requests', async t => {
  const env = offlineEnv(t, manifest(), 'PIVOT_FULL');
  env.ENGINE_BULK_LIMIT = '1';
  await prepare('prepare', env);
  const before = fs.readFileSync(env.PROBE_ENGINE_LEDGER_PATH, 'utf8');
  let requests = 0;
  await assert.rejects(operatorRun('pivot-full', env.ENGINE_PIVOT_FULL_MANIFEST,
    { ...env, PROBE_ENGINE_EGRESS_ENABLED: '1' }, async () => 'NO',
    { limit: 1, transportFactory: () => { requests++; throw new Error('unexpected'); } }),
  /no requests were sent/);
  assert.equal(requests, 0);
  assert.equal(fs.readFileSync(env.PROBE_ENGINE_LEDGER_PATH, 'utf8'), before);
});
