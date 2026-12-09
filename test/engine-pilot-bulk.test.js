'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { offlineEnv } = require('./helpers/engine-pilot-offline');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { createLedger, initializeLedger } = require('../lib/engine-ledger');
const {
  BATCH, PHRASE, initializeResults, probeHost, readResults, runHosts,
  runWithConfirmation, sliceHosts, validateBulkManifest, verdictForBulk,
} = require('../lib/engine-pilot-bulk');

const ROOT = path.resolve(__dirname, '..');

function source(hostCount = 2, alreadyCatalogued = 0) {
  return {
    maigretSha256: 'a'.repeat(64), maigretSiteCount: 16668,
    discourseJsonRecords: 1252, discourseJsonEnabled: 1238,
    discourseRecords: 2161, discourseEnabled: 2146,
    excludedCandidates: 6,
    discourseJsonHosts: Math.ceil(hostCount / 2),
    discourseHtmlHosts: Math.floor(hostCount / 2),
    rejectedRecords: 0, alreadyCatalogued, hostCount,
  };
}

function manifest(count = 2) {
  return {
    schemaVersion: 1,
    batch: BATCH.id,
    source: source(count),
    negativeUsernames: ['a'.repeat(32), 'b'.repeat(32)],
    instances: Array.from({ length: count }, (_, index) => ({
      id: `bulk-discourse-${String(index + 1).padStart(4, '0')}`,
      baseUrl: `https://bulk-${index}.example`,
      engine: index % 2 ? 'discourse-html' : 'discourse-json',
      alreadyCatalogued: false,
    })),
  };
}

function evidence(statusCode, verdict, {
  reason, body = 'same', statusClass, classification, redirectChain = [],
} = {}) {
  return {
    outcome: { statusClass: statusClass || (statusCode === 200 ? '2xx' : statusCode < 300 ? '2xx'
      : statusCode < 400 ? '3xx' : statusCode < 500 ? '4xx' : '5xx') },
    observation: {
      verdict, reasonCodes: reason ? [reason] : [],
      classification: classification ? { type: classification } : { type: 'none' },
      redirectChain,
      response: { statusCode, body: { sha256: body } },
    },
  };
}

test('bulk verdict table separates absence, non-404 passes, review and filtered outcomes', () => {
  const cases = [
    [[evidence(429, 'blocked', { statusClass: 'rate_limited' }), null], 'filtered-out', 'rate_limited'],
    [[evidence(200, 'unknown', { body: 'identical' }),
      evidence(200, 'unknown', { body: 'identical' })], 'filtered-out', 'wildcard'],
    [[evidence(200, 'unknown', { body: 'different-a' }),
      evidence(200, 'unknown', { body: 'different-b' })], 'pass', 'non-404'],
    [[evidence(404, 'unknown', { reason: 'engine_ambiguous_absence' }),
      evidence(410, 'unknown', { reason: 'engine_ambiguous_absence' })], 'pass', 'expected-absence'],
    [[evidence(200, 'unknown'), evidence(302, 'unknown')], 'pass', 'non-404'],
    [[evidence(200, 'found'), evidence(404, 'unknown')], 'review', 'found-for-nonexistent'],
    [[evidence(200, 'unknown', { classification: 'login_wall' }),
      evidence(404, 'unknown')], 'filtered-out', 'login-wall'],
    [[evidence(200, 'unknown'), null], 'filtered-out', 'incomplete_evidence'],
    [[evidence(504, 'unknown', { statusClass: 'timeout' }),
      evidence(404, 'unknown')], 'filtered-out', 'timeout'],
    [[evidence(0, 'error', { statusClass: 'network_error' }),
      evidence(404, 'unknown')], 'filtered-out', 'network_error'],
    [[evidence(503, 'unknown'), evidence(404, 'unknown')], 'filtered-out', 'error'],
    [[evidence(302, 'unknown', { redirectChain: [{ valid: true, sameOrigin: false }] }),
      evidence(404, 'unknown')], 'filtered-out', 'error'],
  ];
  for (const [responses, status, reason] of cases) {
    assert.deepEqual(verdictForBulk(responses), { status, reason });
  }
});

test('bulk manifest validates ids, origins, unique hosts, schema and random usernames', () => {
  assert.equal(validateBulkManifest(manifest()).length, 2);
  for (const mutate of [
    value => { value.instances[0].baseUrl = 'http://example.invalid'; },
    value => { value.instances[0].baseUrl = 'https://127.0.0.1'; },
    value => { value.instances[1].baseUrl = value.instances[0].baseUrl; },
    value => { value.negativeUsernames[0] = 'not-random'; },
    value => { value.schemaVersion = 2; },
    value => { value.batch = 'wrong-batch'; },
    value => { value.instances[0].alreadyCatalogued = true; },
  ]) {
    const value = manifest();
    mutate(value);
    assert.throws(() => validateBulkManifest(value));
  }
});

function fixture(t, { dailyCap = 600, disallowed = false, responsesByHost = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-discourse-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hosts = validateBulkManifest(manifest());
  let time = Date.now();
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  const ledger = createLedger(ledgerPath, {
    batch: BATCH, minSpacingMs: 1050, maxPerInstance: 100, maxPerHost: 100,
    maxTotalPerDay: dailyCap, now: () => time,
  });
  ledger.filePath = ledgerPath;
  const robotsPath = path.join(directory, 'robots.json');
  fs.writeFileSync(robotsPath, JSON.stringify({
    schemaVersion: 1,
    policies: hosts.map(host => ({
      instanceId: host.id, origin: host.baseUrl, redirected: false,
      checkedAt: new Date(time - 1000).toISOString(),
      expiresAt: new Date(time + 600000).toISOString(),
      rules: [{ allow: !disallowed, path: '/' }],
    })),
  }));
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const setup = {
    batch: BATCH, instances: hosts, runInstances: hosts,
    manifestSha256: 'c'.repeat(64), ledger, ledgerPath, robotsPath,
    observationsPath: path.join(directory, 'observations.jsonl'),
    resultsPath: path.join(directory, 'results.json'),
    captureDirectory, key: crypto.randomBytes(32), expectedNetwork: 'production',
    template: loadEngineCatalog(ROOT).templates['discourse-json'],
    pausePath: path.join(directory, 'pause'), step: 'BULK', probeOperation: 'negative',
    handlesFor: host => [host.usernameClaimed, host.usernameUnclaimed],
    resultStatuses: ['pass', 'filtered-out', 'skip', 'review'],
    recordFor: (host, status, reason, now) => ({
      instanceId: host.id, hostKey: host.hostKey, engine: host.engine,
      status, reason, statusCodes: [], verdicts: [], bodySha256s: [],
      robotsAllowed: false, attemptIds: [], checkedAt: new Date(now()).toISOString(),
    }),
    verdictFor: verdictForBulk, retrySkips: true, now: () => time,
  };
  initializeResults(setup);
  const calls = [];
  const options = {
    now: () => time,
    wait: async delay => { time += delay; },
    transportFactory: (site, _probe, recorder) => async (control, requestOptions) => {
      calls.push({ host: site.engineInstanceId, slot: requestOptions.controlSlot, time });
      assert.equal(requestOptions.allowRedirects, false);
      assert.equal(requestOptions.retryLimit, 0);
      assert.equal(requestOptions.credentials, false);
      assert.equal(requestOptions.egressPath, 'free');
      const responses = responsesByHost[site.engineInstanceId] || [
        { statusCode: 404, verdict: 'unknown', reason: 'engine_ambiguous_absence', body: '{}' },
        { statusCode: 404, verdict: 'unknown', reason: 'engine_ambiguous_absence', body: '{}' },
      ];
      const spec = responses[requestOptions.controlSlot - 1];
      const result = {
        statusCode: spec.statusCode,
        status: spec.verdict,
        reasonCodes: spec.reason ? [spec.reason] : [],
      };
      const body = Buffer.from(spec.body ?? '{}');
      await recorder({
        result, control, options: requestOptions,
        capture: {
          body, observedBytes: body.length, complete: true, truncated: false,
          statusCode: spec.statusCode, contentType: 'application/json',
          headers: { 'content-type': 'application/json', ...(spec.location ? { location: spec.location } : {}) },
          httpVersion: '1.1', request: { method: 'GET', headers: {} },
          timings: { totalMs: 1 }, errorCode: null,
        },
      });
      return result;
    },
  };
  return { setup, hosts, options, calls, ledger, advance: amount => { time += amount; } };
}

test('robots disallow records a skip without sending a probe request', async t => {
  const { setup, hosts, options, calls } = fixture(t, { disallowed: true });
  const result = await probeHost(setup, hosts[0], options);
  assert.equal(result.status, 'skip');
  assert.equal(result.reason, 'robots_disallowed');
  assert.equal(calls.length, 0);
});

test('per-host failures are isolated and same-host probes are spaced by 1050ms', async t => {
  const { setup, options, calls } = fixture(t);
  const transportFactory = options.transportFactory;
  options.transportFactory = (site, probe, recorder) => {
    if (site.engineInstanceId === setup.instances[0].id) throw new Error('injected host failure');
    return transportFactory(site, probe, recorder);
  };
  await runHosts(setup, options);
  const results = readResults(setup).results;
  assert.equal(results.find(item => item.instanceId === setup.instances[0].id).status, 'filtered-out');
  assert.equal(results.find(item => item.instanceId === setup.instances[1].id).reason, 'expected-absence');
  const hostCalls = calls.filter(item => item.host === setup.instances[1].id);
  assert.equal(hostCalls.length, 2);
  assert.ok(hostCalls[1].time - hostCalls[0].time >= 1050);
});

test('daily cap prevents additional attempts without exceeding the configured limit', async t => {
  const { setup, options, calls, ledger } = fixture(t, { dailyCap: 1 });
  await assert.rejects(runHosts(setup, options), /daily attempt cap/);
  assert.equal(calls.length, 1);
  assert.equal(ledger.read().filter(item => item.eventType === 'attempt').length, 1);
});

test('bulk offline prepare accepts 11000 and rejects 11001 daily attempts', t => {
  const env = offlineEnv(t, manifest(), 'BULK');
  const prepare = () => spawnSync(process.execPath, ['scripts/engine-pilot-actions-bulk.js', 'prepare'], {
    cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8',
  });
  const accepted = prepare();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Offline BULK preparation completed/);
  env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '11001';
  const rejected = prepare();
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Daily attempt cap must be between 1 and 11000/);
});

test('a completed host result resumes from its ledger record without another request', async t => {
  const { setup, hosts, options, calls, ledger } = fixture(t);
  await probeHost(setup, hosts[0], options);
  const before = calls.length;
  const result = readResults(setup).results.find(item => item.instanceId === hosts[0].id);
  setup.runInstances = [hosts[0]];
  setup.validateResume = (host, record) => {
    assert.equal(record.hostKey, host.hostKey);
    assert.ok(record.attemptIds.every(id => ledger.read().some(event =>
      event.eventType === 'attempt' && event.attemptId === id && event.batchId === BATCH.id)));
  };
  await runHosts(setup, options);
  assert.equal(calls.length, before);
  assert.equal(result.status, 'pass');
});

test('slice selection is ordered, capped, and rejects a slice past the manifest end', () => {
  const hosts = validateBulkManifest(manifest(5));
  assert.deepEqual(sliceHosts(hosts, 2, 2, 200).map(host => host.id),
    ['bulk-discourse-0003', 'bulk-discourse-0004']);
  assert.throws(() => sliceHosts(hosts, 5, 1, 200), /slice/);
  assert.throws(() => sliceHosts(hosts, 0, 201, 200), /slice/);
});

test('wrong operator phrase sends no requests and releases the private lock', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-confirm-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lockPath = path.join(directory, 'lock');
  const descriptor = fs.openSync(lockPath, 'wx', 0o600);
  let requests = 0;
  const setup = {
    lockDescriptor: descriptor, lockPath,
    instances: [], runInstances: [], batch: BATCH,
    resultsPath: path.join(directory, 'results.json'),
    ledger: { read: () => [] },
    expectedNetwork: 'github-actions',
  };
  await assert.rejects(runWithConfirmation(setup, async () => 'NO', PHRASE), /no requests were sent/);
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(lockPath), false);
});
