'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { offlineEnv } = require('./helpers/engine-pilot-offline');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { createLedger, initializeLedger, opaqueHostKey } = require('../lib/engine-ledger');
const { classifyObservation } = require('../lib/engine-pilot-observation');
const { BATCH, appendResult, baseRecord, initializeResults, operatorRun, probeHost, readResults, refreshHosts, runHosts,
  validateManifest, verdictFor } = require('../lib/engine-pilot-html-probe');
const { main: actionsHtmlProbe } = require('../scripts/engine-pilot-actions-html-probe');

const ROOT = path.resolve(__dirname, '..');

function evidence(statusCode, verdict, { reason = '', body = 'a', statusClass, classification, redirectChain = [] } = {}) {
  return {
    outcome: { statusClass: statusClass || (statusCode === 200 ? '2xx' : statusCode < 400 ? '3xx' :
      statusCode < 500 ? '4xx' : '5xx') },
    observation: { verdict, reasonCodes: reason ? [reason] : [], classification: { type: classification },
      redirectChain, response: { statusCode, body: { sha256: body } } },
  };
}

test('HTML probe verdict table preserves distinct and undecided outcomes', () => {
  const found = evidence(200, 'found', { body: 'positive' });
  const absent = evidence(404, 'unknown', { reason: 'engine_ambiguous_absence' });
  const cases = [
    [[found, absent], 'pass', 'json-answers'],
    [[found, evidence(200, 'unknown', { body: 'negative' })], 'pass', 'non-404'],
    [[found, evidence(302, 'unknown')], 'pass', 'non-404'],
    [[evidence(200, 'unknown'), evidence(200, 'unknown')], 'filtered-out', 'wildcard'],
    [[absent, evidence(404, 'unknown')], 'inconclusive', 'claimed-absent'],
    [[evidence(200, 'unknown', { classification: 'login_wall' }), absent], 'filtered-out', 'login-wall'],
    [[evidence(429, 'blocked', { statusClass: 'rate_limited' }), null], 'filtered-out', 'rate_limited'],
    [[found, evidence(503, 'unknown')], 'filtered-out', 'error'],
    [[found, null], 'filtered-out', 'incomplete_evidence'],
    [[found, evidence(200, 'found', { body: 'other' })], 'review', 'found-for-unclaimed'],
    [[found, evidence(302, 'unknown', { redirectChain: [{ valid: true, sameOrigin: false }] })],
      'filtered-out', 'error'],
  ];
  for (const [responses, status, reason] of cases) assert.deepEqual(verdictFor(responses), { status, reason });
});

function manifest() {
  return {
    schemaVersion: 1, batch: BATCH.id,
    source: { seed: 20261209, sampleSize: 40, hostCount: 40, maigretSha256: 'a'.repeat(64),
      maigretSiteCount: 16668, discourseRecords: 2161, discourseEnabled: 2146 },
    instances: Array.from({ length: 40 }, (_, index) => ({
      id: `html-json-${String(index + 1).padStart(4, '0')}`,
      baseUrl: `https://sample-${index}.invalid`, usernameClaimed: 'known', usernameUnclaimed: 'unknown',
      protection: [],
    })),
  };
}

test('HTML probe offline prepare accepts 11000 and rejects 11001 daily attempts', async t => {
  const env = offlineEnv(t, manifest(), 'HTML_PROBE');
  await actionsHtmlProbe('prepare', env);
  env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '11001';
  await assert.rejects(actionsHtmlProbe('prepare', env), /Invalid daily cap/);
});

test('manifest rejects invalid hosts, duplicate hosts, missing pairs, schemas and seeds', () => {
  assert.equal(validateManifest(manifest()).length, 40);
  for (const mutate of [
    value => { value.instances[0].baseUrl = 'http://example.invalid'; },
    value => { value.instances[0].baseUrl = 'https://127.0.0.1'; },
    value => { value.instances[0].baseUrl = 'https://localhost'; },
    value => { value.instances[1].baseUrl = value.instances[0].baseUrl; },
    value => { delete value.instances[0].usernameClaimed; },
    value => { value.schemaVersion = 2; },
    value => { value.source.seed++; },
  ]) {
    const value = manifest();
    mutate(value);
    assert.throws(() => validateManifest(value));
  }
});

test('probe-only login-wall signal uses the existing observation classifier', () => {
  const classification = classifyObservation({ statusCode: 200, headers: {},
    body: Buffer.from('Please log in to view this profile'), verdict: 'unknown',
    reasonCodes: ['engine_json_invalid'] });
  assert.equal(classification.type, 'login_wall');
  assert.equal(verdictFor([evidence(200, 'unknown', { classification: classification.type }),
    evidence(404, 'unknown')]).reason, 'login-wall');
});

function fixture(t, { dailyCap = 600, disallowed = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'html-probe-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hosts = validateManifest(manifest()).slice(0, 2);
  const ledgerPath = path.join(directory, 'ledger');
  initializeLedger(ledgerPath);
  let time = Date.now();
  const ledger = createLedger(ledgerPath, { batch: BATCH, minSpacingMs: 1050,
    maxPerInstance: 100, maxPerHost: 100, maxTotalPerDay: dailyCap, now: () => time });
  ledger.filePath = ledgerPath;
  const robotsPath = path.join(directory, 'robots');
  fs.writeFileSync(robotsPath, JSON.stringify({ schemaVersion: 1, policies: hosts.map(host => ({
    instanceId: host.id, origin: host.baseUrl, redirected: false,
    checkedAt: new Date(time - 1000).toISOString(), expiresAt: new Date(time + 600000).toISOString(),
    rules: [{ allow: !disallowed, path: '/' }],
  })) }));
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const setup = { instances: hosts, manifestSha256: 'a'.repeat(64), ledger, ledgerPath, robotsPath,
    observationsPath: path.join(directory, 'observations'), resultsPath: path.join(directory, 'results'),
    captureDirectory, key: crypto.randomBytes(32), expectedNetwork: 'production',
    template: loadEngineCatalog(ROOT).templates['discourse-json'], pausePath: path.join(directory, 'pause') };
  initializeResults(setup);
  const calls = [];
  const options = {
    now: () => time, wait: async delay => { time += delay; },
    transportFactory: (site, _probe, recorder) => async (control, options) => {
      calls.push({ host: site.engineInstanceId, slot: options.controlSlot, time });
      if (options.allowRedirects !== false || options.retryLimit !== 0 ||
          options.credentials !== false || options.egressPath !== 'free') throw new Error('Unsafe request');
      const positive = options.controlSlot === 1;
      const response = { status: positive ? 'found' : 'unknown', statusCode: positive ? 200 : 404,
        reasonCodes: [positive ? 'engine_json_identity_match' : 'engine_ambiguous_absence'] };
      const body = Buffer.from(positive ? '{"user":{"username":"known"}}' : '{}');
      await recorder({ result: response, control, options,
        capture: { body, observedBytes: body.length, complete: true, truncated: false,
          statusCode: response.statusCode, contentType: 'application/json',
          headers: { 'content-type': 'application/json' }, httpVersion: '1.1',
          request: { method: 'GET', headers: {} }, timings: { totalMs: 1 }, errorCode: null } });
      return response;
    },
  };
  return { setup, hosts, options, calls, ledger, advance: delay => { time += delay; } };
}

test('robots disallow prevents probes', async t => {
  const { setup, hosts, options, calls } = fixture(t, { disallowed: true });
  assert.equal((await probeHost(setup, hosts[0], options)).reason, 'robots_disallowed');
  assert.equal(calls.length, 0);
});

test('final results skip robots and probes only when their attempts are ledger-backed', async t => {
  const { setup, hosts, options, calls } = fixture(t);
  const final = await probeHost(setup, hosts[0], options);
  assert.equal(final.status, 'pass');
  setup.runInstances = [hosts[0]];
  const count = calls.length;
  assert.deepEqual(await refreshHosts(setup, {
    ...options, requestImpl: () => { throw new Error('unexpected robots request'); },
  }), []);
  assert.equal((await probeHost(setup, hosts[0], options)).status, 'pass');
  await runHosts(setup, options);
  assert.equal(calls.length, count);
});

test('unlinked final results fail closed in refresh, probe, and run even with another batch on the host', async t => {
  const { setup, hosts, options, calls, ledger } = fixture(t);
  const host = hosts[0];
  const otherLedger = createLedger(setup.ledgerPath, {
    batch: { id: 'other-batch', cap: 200, priorAttempts: 0 }, now: options.now,
  });
  const reservation = { runId: 'other', instanceId: host.id, engineId: 'discourse-json',
    operation: 'claimed', round: 0, controlSlot: 1, hostKey: host.hostKey };
  const attemptId = otherLedger.startAttempt(reservation);
  otherLedger.finishAttempt({ ...reservation, attemptId, statusClass: '2xx', statusCode: 200 });
  appendResult(setup, baseRecord(host, 'pass', 'json-answers', options.now));
  assert.ok(ledger.read().some(event => event.eventType === 'attempt' && event.hostKey === host.hostKey));
  setup.runInstances = [host];
  await assert.rejects(refreshHosts(setup, options), /operator reconciliation/);
  await assert.rejects(probeHost(setup, host, options), /operator reconciliation/);
  await assert.rejects(runHosts(setup, options), /operator reconciliation/);
  assert.equal(calls.length, 0);
});

test('final result attempt IDs must match their batch, instance and host', async t => {
  const { setup, hosts, options, calls } = fixture(t);
  await probeHost(setup, hosts[0], options);
  const data = readResults(setup);
  data.results[0].attemptIds.push('missing-attempt');
  fs.writeFileSync(setup.resultsPath, JSON.stringify(data));
  setup.runInstances = [hosts[0]];
  const count = calls.length;
  await assert.rejects(refreshHosts(setup, options), /operator reconciliation/);
  await assert.rejects(probeHost(setup, hosts[0], options), /operator reconciliation/);
  await assert.rejects(runHosts(setup, options), /operator reconciliation/);
  assert.equal(calls.length, count);
});

test('probe spacing includes prior robots attempts on a redirected manifest host', async t => {
  const { setup, hosts, options, calls, ledger } = fixture(t);
  const reservation = { runId: 'robots-redirect', instanceId: hosts[0].id, engineId: 'discourse-json',
    operation: 'robots', round: 0, controlSlot: 0, hostKey: hosts[1].hostKey };
  const started = options.now();
  const attemptId = ledger.startAttempt(reservation);
  ledger.finishAttempt({ ...reservation, attemptId, statusClass: '2xx', statusCode: 200 });
  assert.equal((await probeHost(setup, hosts[0], options)).reason, 'json-answers');
  assert.ok(calls[0].time - started >= 1050);
});

test('isolates a poisoned host, continues, and enforces host spacing', async t => {
  const { setup, options, calls, ledger } = fixture(t);
  const transport = options.transportFactory;
  options.transportFactory = (site, probe, recorder) => {
    if (site.engineInstanceId === setup.instances[0].id) throw new Error('fixture failure');
    return transport(site, probe, recorder);
  };
  await runHosts(setup, options);
  const results = readResults(setup).results;
  assert.equal(results[0].status, 'filtered-out');
  assert.equal(results[1].reason, 'json-answers');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].time - calls[0].time >= 1050);
  assert.equal(ledger.read().filter(item => item.eventType === 'attempt').length, 2);
});

test('a failed robots refresh is skipped even if an old cached policy exists', async t => {
  const { setup, options, calls, ledger } = fixture(t);
  const firstOrigin = setup.instances[0].baseUrl;
  const ready = await refreshHosts(setup, {
    now: options.now, wait: options.wait,
    requestImpl: async url => {
      if (new URL(url).origin === firstOrigin) throw Object.assign(new Error('fixture'), { code: 'ECONNRESET' });
      return { statusCode: 404, headers: {}, body: '' };
    },
  });
  assert.equal(ready.length, 1);
  await runHosts(setup, options);
  const results = readResults(setup).results;
  assert.equal(results[0].reason, 'robots_unavailable');
  assert.equal(results[1].reason, 'json-answers');
  assert.ok(calls.every(call => call.host === setup.instances[1].id));
  assert.equal(ledger.read().filter(item => item.eventType === 'attempt' && item.operation === 'robots').length, 3);
});

test('daily cap halts further hosts without exceeding it', async t => {
  const { setup, options, calls, ledger } = fixture(t, { dailyCap: 1 });
  await assert.rejects(runHosts(setup, options), /daily attempt cap/);
  assert.equal(calls.length, 1);
  assert.equal(ledger.read().filter(item => item.eventType === 'attempt').length, 1);
});

test('robots refresh resumes after the daily cap without repeating fresh policies', async t => {
  const { setup, options, advance } = fixture(t, { dailyCap: 1 });
  const origins = [];
  const refreshOptions = { now: options.now, wait: options.wait, requestImpl: async url => {
    origins.push(new URL(url).origin);
    return { statusCode: 404, headers: {}, body: '' };
  } };
  await assert.rejects(refreshHosts(setup, refreshOptions), /daily attempt cap/);
  const date = new Date(options.now());
  const nextDay = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  advance(nextDay - options.now() + 1);
  assert.equal((await refreshHosts(setup, refreshOptions)).length, 2);
  assert.deepEqual(origins, setup.instances.map(host => host.baseUrl));
});

test('resume reuses a complete prior probe instead of sending it again', async t => {
  const { setup, options, calls, advance } = fixture(t, { dailyCap: 1 });
  appendResult(setup, baseRecord(setup.instances[0], 'filtered-out', 'error', options.now));
  await assert.rejects(runHosts(setup, options), /daily attempt cap/);
  advance(24 * 60 * 60 * 1000);
  const cache = JSON.parse(fs.readFileSync(setup.robotsPath, 'utf8'));
  for (const policy of cache.policies) {
    policy.checkedAt = new Date(options.now() - 1000).toISOString();
    policy.expiresAt = new Date(options.now() + 600000).toISOString();
  }
  fs.writeFileSync(setup.robotsPath, JSON.stringify(cache));
  await assert.rejects(runHosts(setup, options), /daily attempt cap/);
  assert.deepEqual(calls.map(call => call.slot), [1, 2]);
  assert.equal(readResults(setup).results[0].reason, 'json-answers');
});

test('resume holds incomplete prior evidence without sending a replacement probe', async t => {
  const { setup, hosts, options, calls, ledger } = fixture(t, { dailyCap: 1 });
  await assert.rejects(runHosts(setup, options), /daily attempt cap/);
  const attempt = ledger.read().find(item => item.eventType === 'attempt' && item.operation === 'probe');
  fs.unlinkSync(path.join(setup.captureDirectory, `capture-${attempt.attemptId}.json`));
  const result = await probeHost(setup, hosts[0], options);
  assert.equal(result.reason, 'incomplete_evidence');
  assert.equal(calls.length, 1);
});

test('resume does not send an unclaimed probe after a recorded block', async t => {
  const { setup, hosts, options } = fixture(t);
  let calls = 0;
  options.transportFactory = (_site, _probe, recorder) => async (control, requestOptions) => {
    calls++;
    const response = { status: 'blocked', statusCode: 429, reasonCodes: ['engine_response_blocked'] };
    const body = Buffer.from('blocked');
    await recorder({ result: response, control, options: requestOptions, capture: {
      body, observedBytes: body.length, complete: true, truncated: false, statusCode: 429,
      contentType: 'text/plain', headers: {}, httpVersion: '1.1',
      request: { method: 'GET', headers: {} }, timings: { totalMs: 1 }, errorCode: null,
    } });
    return response;
  };
  assert.equal((await probeHost(setup, hosts[0], options)).reason, 'blocked');
  const results = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  results.results = [];
  fs.writeFileSync(setup.resultsPath, JSON.stringify(results));
  assert.equal((await probeHost(setup, hosts[0], options)).reason, 'blocked');
  assert.equal(calls, 1);
});

test('probe refuses a host outside the validated manifest', async t => {
  const { setup, options, calls } = fixture(t);
  const other = { ...setup.instances[0], hostKey: opaqueHostKey('outside.invalid') };
  await assert.rejects(probeHost(setup, other, options), /not in the private manifest/);
  assert.equal(calls.length, 0);
});

test('wrong confirmation sends no requests and releases the private lock', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'html-probe-gate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = (name, value) => {
    const target = path.join(directory, name);
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return target;
  };
  const events = [];
  const ids = [];
  for (let index = 0; index < 1906; index++) {
    const attemptId = `history-${index}`;
    ids.push(attemptId);
    const common = { attemptId, runId: 'history', instanceId: 'history', engineId: 'discourse-json',
      egressPath: 'free', operation: 'probe', round: 0, controlSlot: 0, timestamp: '2020-01-01T00:00:00.000Z' };
    events.push({ ...common, eventType: 'attempt', statusClass: 'pending' },
      { ...common, eventType: 'outcome', statusClass: '2xx', statusCode: 200 });
  }
  const captures = path.join(directory, 'captures');
  fs.mkdirSync(captures);
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '1', PROBE_ENGINE_NETWORK_PATH: 'production',
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '600',
    PROBE_ENGINE_LEDGER_PATH: file('ledger', events.map(event => JSON.stringify(event)).join('\n') + '\n'),
    PROBE_ENGINE_ROBOTS_CACHE_PATH: file('robots', { schemaVersion: 1, policies: [] }),
    PROBE_ENGINE_HISTORY_ATTESTATION_PATH: file('history', {
      schemaVersion: 1, priorB1Attempts: 11, attemptIds: ids,
      sourceDigests: [
        { name: 'phase-2b-final-request-log.json', records: 396 },
        { name: 'phase-2b-request-log.json', records: 650 },
        { name: 'phase-2b-rerun-request-log.json', records: 650 },
        { name: 'phase-3a-request-log.json', records: 199 },
      ],
    }),
    PROBE_ENGINE_OBSERVATIONS_PATH: path.join(directory, 'observations'),
    PROBE_ENGINE_HTML_PROBE_RESULTS_PATH: path.join(directory, 'results'),
    PROBE_ENGINE_HTML_PROBE_LOCK_PATH: path.join(directory, 'lock'),
    PROBE_ENGINE_PAUSE_FILE: path.join(directory, 'pause'),
    PROBE_ENGINE_CAPTURE_DIR: captures, PROBE_ENGINE_CAPTURE_KEY_BASE64: crypto.randomBytes(32).toString('base64'),
  };
  const manifestPath = file('manifest', manifest());
  let requests = 0;
  await assert.rejects(operatorRun('html-json-probe', manifestPath, env, async () => 'no',
    { requestImpl: () => { requests++; } }), /confirmation did not match/);
  assert.equal(requests, 0);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_HTML_PROBE_LOCK_PATH), false);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_HTML_PROBE_RESULTS_PATH), false);
  env.PROBE_ENGINE_EGRESS_ENABLED = '0';
  env.PROBE_ENGINE_NETWORK_PATH = 'github-actions';
  env.ENGINE_HTML_PROBE_MANIFEST = manifestPath;
  env.ENGINE_PREFLIGHT_MANIFEST = path.join(directory, 'preflight');
  await actionsHtmlProbe('prepare', env);
  assert.equal(JSON.parse(fs.readFileSync(env.ENGINE_PREFLIGHT_MANIFEST, 'utf8')).instances.length, 40);
  assert.equal(fs.existsSync(env.PROBE_ENGINE_HTML_PROBE_LOCK_PATH), false);
  assert.equal(requests, 0);
});
