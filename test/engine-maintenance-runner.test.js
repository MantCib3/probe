'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { loadEngineCatalog, toProbeSite } = require('../lib/engine-catalog');
const { createLedger, initializeLedger, opaqueHostKey, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadControls, openMaintenance, runMaintenance } = require('../lib/engine-maintenance-runner');
const { createBatteryTransport } = require('../lib/engine-battery-transport');
const { publicLookup } = require('../lib/net-guard');

function fixture(t, cap = 35) {
  const dir = fs.mkdtempSync(path.join(__dirname, 'maintenance-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger');
  initializeLedger(file);
  let time = Date.parse('2026-12-06T09:00:00Z');
  const now = () => time;
  const wait = async ms => { time += ms; };
  const ledger = createLedger(file, { maxPerInstance: 100, attemptCap: cap, maxTotalPerDay: cap, now });
  ledger.filePath = file;
  const catalog = loadEngineCatalog();
  catalog.templates['discourse-json'].enabled = true;
  const instance = { id: 'forum-one', engineId: 'discourse-json', baseUrl: 'https://forum.example.test',
    state: 'admitted', approved: true, automatic: true, egressPath: 'free',
    admission: { lastLightPassedAt: '2026-11-01T00:00:00Z', lastFullPassedAt: '2026-11-01T00:00:00Z' } };
  catalog.instances = [instance];
  const positiveControls = Array.from({ length: 5 }, (_, i) => ({
    id: `p${i}`, handle: `positive${i}`, path: `/u/positive${i}.json`, independentlyVerified: i < 2,
  }));
  const negativeControls = Array.from({ length: 3 }, (_, i) => ({
    id: `n${i}`, handle: `negative${i}`, path: `/u/negative${i}.json`, kind: 'high-entropy',
  }));
  const controls = { 'forum-one': { positiveControls, negativeControls,
    edgeProbe: { id: 'edge', handle: 'edge', path: '/u/edge.json' },
    fixtureEvidence: {
      sourceDerivedSoft404: { sourceDerived: true, sanitized: true, sha256: 'a'.repeat(64),
        statusCode: 200, status: 'unknown', capturedAt: '2026-12-06T08:00:00Z' },
      blockedResponses: [403, 429, 500].map(statusCode => ({ kind: 'http', statusCode, status: 'unknown' }))
        .concat([{ kind: 'challenge', statusCode: 200, status: 'blocked' }]),
      redirect: { statusCode: 302, status: 'unknown', identityLost: true },
      identityMarkerByteOffset: 128, readLimitBytes: 32768,
    } } };
  const policies = [{ instanceId: instance.id, origin: instance.baseUrl,
    checkedAt: '2026-12-06T08:00:00Z', expiresAt: '2026-12-07T08:00:00Z', redirected: false, rules: [] }];
  return { dir, file, ledger, catalog, controls, policies, instance, now, wait,
    setTime: value => { time = value; }, state: { schemaVersion: 1, instances: {} }, attemptCap: cap };
}

function stubFactory(f) {
  return () => async (_control, options) => {
    const events = readLedger(f.file);
    assert.ok(events.some(event => event.eventType === 'attempt' && event.attemptId === options.attemptId));
    assert.equal(options.allowRedirects, false);
    return { status: options.role === 'positive' || options.role === 'light' ? 'found' : 'unknown',
      statusCode: options.role === 'negative' ? 404 : 200 };
  };
}

test('scheduler completes three spaced rounds with one ledger entry per request and respects recency', async t => {
  const f = fixture(t);
  let saves = 0;
  const options = { ...f, transportFactory: stubFactory(f), persist: () => { saves++; } };
  const result = await runMaintenance(options);
  assert.deepEqual(result.results.map(item => item.kind), ['full']);
  assert.equal(saves, 1);
  assert.equal(readLedger(f.file).filter(event => event.eventType === 'attempt').length, 18);
  assert.equal(reconcileLedger(readLedger(f.file)).reconciled, true);
  assert.deepEqual((await runMaintenance(options)).results, []);
  f.setTime(f.now() + 8 * 86400000);
  f.policies[0].checkedAt = new Date(f.now() - 1000).toISOString();
  f.policies[0].expiresAt = new Date(f.now() + 86399000).toISOString();
  f.controls['forum-one'].fixtureEvidence.sourceDerivedSoft404.capturedAt = new Date(f.now() - 1000).toISOString();
  assert.deepEqual((await runMaintenance(options)).results.map(item => item.kind), ['light']);
  assert.equal(readLedger(f.file).filter(event => event.eventType === 'attempt').length, 19);
  f.setTime(f.now() + 23 * 86400000);
  f.policies[0].checkedAt = new Date(f.now() - 1000).toISOString();
  f.policies[0].expiresAt = new Date(f.now() + 86399000).toISOString();
  f.controls['forum-one'].fixtureEvidence.sourceDerivedSoft404.capturedAt = new Date(f.now() - 1000).toISOString();
  assert.deepEqual((await runMaintenance(options)).results.map(item => item.kind), ['full']);
  assert.equal(readLedger(f.file).filter(event => event.eventType === 'attempt').length, 37);
});

test('scheduler interleaves complete batteries across instances rather than serializing two-hour runs', async t => {
  const f = fixture(t, 100);
  const second = { ...f.instance, id: 'forum-two', baseUrl: 'https://other.example.test',
    admission: { lastLightPassedAt: '2026-11-01T00:00:00Z', lastFullPassedAt: '2026-11-01T00:00:00Z' } };
  f.catalog.instances.push(second);
  f.controls['forum-two'] = structuredClone(f.controls['forum-one']);
  f.policies.push({ ...structuredClone(f.policies[0]), instanceId: second.id, origin: second.baseUrl });
  const start = f.now();

  const result = await runMaintenance({ ...f, transportFactory: stubFactory(f) });

  assert.equal(result.results.length, 2);
  assert.ok(f.now() - start < 3 * 60 * 60 * 1000);
  const attempts = readLedger(f.file).filter(event => event.eventType === 'attempt');
  assert.equal(attempts.length, 36);
  for (const id of ['forum-one', 'forum-two']) {
    const roundOne = attempts.filter(event => event.instanceId === id && event.round === 1);
    const roundTwo = attempts.filter(event => event.instanceId === id && event.round === 2);
    assert.ok(Date.parse(roundTwo[0].timestamp) - Date.parse(roundOne[0].timestamp) >=
      60 * 60 * 1000);
  }
});

test('scheduler fails closed on ledger cap and does not advance recency', async t => {
  const f = fixture(t, 3);
  await assert.rejects(runMaintenance({ ...f, transportFactory: stubFactory(f) }), /cap/);
  assert.deepEqual(f.state.instances, {});
  assert.equal(readLedger(f.file).filter(event => event.eventType === 'attempt').length, 3);
  assert.equal(reconcileLedger(readLedger(f.file)).reconciled, true);
});

test('scheduler stops after repeated blocks and does not advance recency', async t => {
  const f = fixture(t);
  await assert.rejects(runMaintenance({ ...f, transportFactory: () => async () =>
    ({ status: 'blocked', statusCode: 429 }) }), /repeated_blocks/);
  assert.deepEqual(f.state.instances, {});
  assert.equal(readLedger(f.file).filter(event => event.eventType === 'attempt').length, 2);
  assert.equal(reconcileLedger(readLedger(f.file)).reconciled, true);
});

test('missing, malformed, in-worktree, or stale controls fail before egress', async t => {
  const f = fixture(t);
  assert.throws(() => loadControls('relative.json', [f.dir]), /invalid/);
  const controlsPath = path.join(f.dir, 'controls.json');
  fs.writeFileSync(controlsPath, '{}');
  assert.throws(() => loadControls(controlsPath, [f.dir]), /invalid/);
  assert.equal(openMaintenance({ catalog: f.catalog, env: {}, roots: [f.dir] }), null);
  const options = { ...f, controls: {}, transportFactory: () => { throw new Error('must not send'); } };
  await assert.rejects(runMaintenance(options), /Missing private controls/);
  f.controls['forum-one'].fixtureEvidence.sourceDerivedSoft404.capturedAt = '2026-01-01T00:00:00Z';
  await assert.rejects(runMaintenance({ ...options, controls: f.controls }), /stale private fixture/);
  assert.equal(readLedger(f.file).length, 0);
});

test('bulk light checks continue after missing policy, failed verdict, and ledger refusal', async t => {
  const f = fixture(t);
  f.controls = {};
  f.catalog.instances = ['missing', 'bad', 'refused', 'good'].map(id => ({
    ...f.instance, id, baseUrl: `https://${id}.example.test`,
    admission: { admissionKind: 'bulk', lastLightPassedAt: '2026-11-01T00:00:00Z' },
  }));
  f.policies = f.catalog.instances.slice(1).map(instance => ({
    ...f.policies[0], instanceId: instance.id, origin: instance.baseUrl,
  }));
  const ledger = f.ledger;
  f.ledger = {
    filePath: f.file,
    recentHostAttemptAt: key => ledger.recentHostAttemptAt(key),
    startAttempt: fields => {
      if (fields.instanceId === 'refused') throw new Error('test refusal');
      return ledger.startAttempt(fields);
    },
    finishAttempt: fields => ledger.finishAttempt(fields),
  };
  const handles = [];
  const result = await runMaintenance({ ...f, transportFactory: site => async control => {
    assert.match(control.handle, /^[a-z0-9]{32}$/);
    handles.push(control.handle);
    return site.engineInstanceId === 'bad'
      ? { status: 'found', statusCode: 200 }
      : { status: 'unknown', statusCode: 404 };
  } });
  assert.deepEqual(result.results.map(item => [item.instanceId, item.status]), [
    ['missing', 'failed'], ['bad', 'failed'], ['refused', 'failed'], ['good', 'passed'],
  ]);
  assert.equal(new Set(handles).size, handles.length);
  assert.deepEqual(Object.keys(f.state.instances), ['good']);
  assert.equal(handles.some(handle => JSON.stringify(result).includes(handle) ||
    JSON.stringify(f.state).includes(handle)), false);
  assert.equal(reconcileLedger(readLedger(f.file)).reconciled, true);
});

test('enabled maintenance is a no-op when no engine instances are admitted', () => {
  const catalog = loadEngineCatalog();
  catalog.instances = [];
  const options = openMaintenance({
    catalog,
    env: {
      PROBE_ENGINE_EGRESS_ENABLED: '1',
      PROBE_ENGINE_LEDGER_PATH: path.join(os.tmpdir(), 'ledger.jsonl'),
      PROBE_ENGINE_ROBOTS_CACHE_PATH: path.join(os.tmpdir(), 'robots.json'),
      PROBE_ENGINE_MAINTENANCE_STATE_PATH: path.join(os.tmpdir(), 'state.json'),
      PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '100',
    },
    roots: [],
  });
  assert.equal(options, null);
});

test('production transport uses guarded PROBE request without duplicate ledger or redirect', async t => {
  const f = fixture(t);
  const realNow = Date.now();
  f.setTime(realNow);
  f.policies[0].checkedAt = new Date(realNow - 1000).toISOString();
  f.policies[0].expiresAt = new Date(realNow + 60000).toISOString();
  const site = { ...toProbeSite(f.instance, f.catalog.templates['discourse-json']),
    engineRobotsPolicy: f.policies[0], engineLedgerPath: f.file };
  const hostKey = opaqueHostKey(new URL(f.instance.baseUrl).hostname);
  const attemptId = f.ledger.startAttempt({ runId: 'transport-test', instanceId: f.instance.id,
    engineId: f.instance.engineId, operation: 'positive', round: 1, controlSlot: 0, hostKey });
  let requests = 0;
  const original = https.request;
  t.after(() => { https.request = original; });
  https.request = (options, callback) => {
    requests++;
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.agent, false);
    assert.equal(options.headers['User-Agent'], 'PROBE');
    assert.equal(options.path, '/u/positive0.json');
    const req = new EventEmitter();
    req.method = options.method;
    req.getHeaders = () => options.headers;
    req.end = () => process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = 302;
      response.headers = { location: '/elsewhere' };
      callback(response);
      response.end('redirect body');
    });
    return req;
  };
  let captured;
  const result = await createBatteryTransport(site, undefined, value => { captured = value; })(f.controls['forum-one'].positiveControls[0], {
    role: 'positive', round: 1, controlSlot: 0, attemptId, runId: 'transport-test',
    reservation: { attemptId, runId: 'transport-test', instanceId: f.instance.id,
      engineId: f.instance.engineId, operation: 'positive', round: 1, controlSlot: 0 },
    allowRedirects: false, retryLimit: 0, credentials: false, egressPath: 'free',
  });
  assert.equal(result.status, 'unknown');
  assert.equal(requests, 1);
  assert.equal(captured.capture.statusCode, 302);
  assert.equal(captured.capture.body.toString(), 'redirect body');
  assert.equal(captured.capture.request.headers['User-Agent'], 'PROBE');
  assert.equal(readLedger(f.file).length, 1);
  f.ledger.finishAttempt({ attemptId, runId: 'transport-test', instanceId: f.instance.id,
    engineId: f.instance.engineId, operation: 'positive', round: 1, controlSlot: 0,
    statusClass: '3xx', statusCode: 302, hostKey });
  assert.equal(reconcileLedger(readLedger(f.file)).reconciled, true);
});
