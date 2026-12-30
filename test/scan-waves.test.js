'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ENGINE_CATALOG, getScanSites } = require('../lib/config');
const { BATTERY_SCRIPT_SHA256, BATTERY_SPEC_SHA256, toProbeSite } = require('../lib/engine-catalog');
const {
  engineWaveRequested,
  filterNormalSources,
  foundOnlyDisclosure,
  planScanWaves,
  resolveEngineSites,
  runScanWaves,
  selectMeasuredEngineSites,
} = require('../lib/scan-waves');

function source(name, overrides = {}) {
  return { name, category: 'forum', url: `https://example.test/${name}/{}`, ...overrides };
}

test('default scan plan excludes engine sources but keeps regular forum sources', () => {
  const regularForum = source('community');
  const engine = source('engine', { engineId: 'discourse-json', engineMode: 'found-only' });
  const promotedEngine = source('promoted', { engineProvenance: { engineId: 'xenforo' } });
  const sites = [regularForum, engine, promotedEngine];

  assert.deepEqual(filterNormalSources(sites), [regularForum]);
  const plan = planScanWaves(sites, 'alice');
  assert.equal(plan.total, 1);
  assert.equal(plan.scheduled, 1);
  assert.equal(plan.engine.total, 0);
  assert.deepEqual(plan.normal.queue, [regularForum]);
});

test('engine wave requires staging, both flags, and an explicit request', () => {
  const on = new URLSearchParams('include-engines=1');
  const off = new URLSearchParams('');
  const staging = { PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging',
    PROBE_ENGINE_UI_ENABLED: '1', PROBE_ENGINE_EGRESS_ENABLED: '1' };
  assert.equal(engineWaveRequested(on, {}), false);
  assert.equal(engineWaveRequested(on, { ...staging, PROBE_STAGING: '0' }), false);
  assert.equal(engineWaveRequested(on, { ...staging, PROBE_SERVICE_NAME: 'probe' }), false);
  assert.equal(engineWaveRequested(on, { ...staging, PROBE_ENGINE_UI_ENABLED: '0' }), false);
  assert.equal(engineWaveRequested(on, { ...staging, PROBE_ENGINE_EGRESS_ENABLED: '0' }), false);
  assert.equal(engineWaveRequested(off, staging), false);
  assert.equal(engineWaveRequested(on, staging), true);
});

test('selected engine sites require current full battery evidence, not bulk admission', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const instance = {
    id: 'measured', engineId: 'xenforo', state: 'admitted', approved: true, automatic: true,
    egressPath: 'free', admission: {
      status: 'passed', batteryVersion: 'v1.0', batterySpecSha256: BATTERY_SPEC_SHA256,
      batteryScriptSha256: BATTERY_SCRIPT_SHA256, mode: 'full', knownPositiveCount: 5,
      independentlyVerifiedPositiveCount: 2, negativeCount: 3, finalPositiveRechecks: 3,
      roundsAt: ['2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z', '2026-12-06T11:00:00Z'],
      lastFullPassedAt: '2026-12-06T11:00:00Z', lastLightPassedAt: '2026-12-06T12:00:00Z',
      fixtureEvidence: {
        sourceDerivedSoft404: { sourceDerived: true, sanitized: true, sha256: 'a'.repeat(64),
          statusCode: 200, status: 'unknown', capturedAt: '2026-12-06T10:00:00Z' },
        identityMarkerByteOffset: 128, readLimitBytes: 32768,
      },
    },
  };
  const catalog = { templates: { xenforo: { enabled: true, mode: 'full' } }, instances: [instance] };
  const site = source('measured', { engineId: 'xenforo', engineInstanceId: 'measured' });
  assert.deepEqual(selectMeasuredEngineSites([site], catalog, [], now), []);
  assert.deepEqual(selectMeasuredEngineSites([site], catalog, ['measured'], now), [site]);
  assert.deepEqual(selectMeasuredEngineSites([site], catalog, ['measured'], now + 8 * 86400000), []);
  assert.deepEqual(selectMeasuredEngineSites([{ ...site, engineProvenance: {} }], catalog, ['measured'], now), []);
  const bulk = ENGINE_CATALOG.instances[0];
  const bulkSite = toProbeSite(bulk, ENGINE_CATALOG.templates[bulk.engineId]);
  assert.deepEqual(selectMeasuredEngineSites([bulkSite], ENGINE_CATALOG, [bulk.id], now), []);
  assert.deepEqual(selectMeasuredEngineSites([bulkSite], ENGINE_CATALOG), []);
});

test('engine wave resolves fresh policies by id each time without a restart', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-wave-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'robots.json');
  const now = Date.parse('2026-12-10T12:00:00Z');
  const engine = id => ({
    ...source(id), url: `https://${id}.example.test/u/{}`,
    apiUrl: `https://${id}.example.test/u/{}.json`,
    urlMain: `https://${id}.example.test`, engineId: 'discourse-json',
    engineInstanceId: id, engineRobotsCachePath: cache,
  });
  const sites = [engine('first'), engine('second')];
  assert.deepEqual(resolveEngineSites(sites, 'alice', now), []);
  fs.writeFileSync(cache, '{');
  assert.throws(() => resolveEngineSites(sites, 'alice', now), SyntaxError);
  const policy = id => ({ instanceId: id, origin: `https://${id}.example.test`,
    checkedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
    redirected: false, rules: [] });
  fs.writeFileSync(cache, JSON.stringify({ schemaVersion: 1, policies: [policy('second')] }));
  assert.deepEqual(resolveEngineSites(sites, 'alice', now).map(site => site.engineInstanceId), ['second']);
  fs.writeFileSync(cache, JSON.stringify({ schemaVersion: 1, policies: [policy('second'), policy('first')] }));
  assert.deepEqual(resolveEngineSites(sites, 'alice', now).map(site => site.engineInstanceId), ['first', 'second']);
  assert.deepEqual(resolveEngineSites(sites, 'alice', now + 60000), []);
});

test('opt-in runs the engine wave only after normal work and reports bounded aggregate totals', async () => {
  const regularSites = Array.from({ length: 4 }, (_, i) => source(`regular-${i}`));
  const engineSites = Array.from({ length: 3 }, (_, i) => source(`engine-${i}`, {
    engineId: 'discourse-json',
    engineMode: 'found-only',
  }));
  const plan = planScanWaves([...regularSites, ...engineSites], 'alice', true);
  assert.equal(plan.total, 7);
  assert.equal(plan.scheduled, 7);

  const normalCompleted = new Set();
  const resultEvents = [];
  const phaseEvents = [];
  await runScanWaves([
    { phase: 'normal', plan: plan.normal },
    { phase: 'engine', plan: plan.engine },
  ], {
    concurrency: 2,
    isCancelled: () => false,
    onWaveStart(phase) {
      phaseEvents.push(phase);
      if (phase === 'engine') assert.equal(normalCompleted.size, regularSites.length);
    },
    async probe(site) {
      await new Promise(resolve => setTimeout(resolve, 3));
      if (!site.engineId) normalCompleted.add(site.name);
      return { name: site.name, status: 'found' };
    },
    onResult(result, site, done) {
      resultEvents.push({ name: result.name, site, done });
    },
  });

  assert.deepEqual(phaseEvents, ['normal', 'engine']);
  assert.equal(resultEvents.length, plan.total);
  assert.deepEqual(resultEvents.map(event => event.done), [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(resultEvents.slice(4).every(event => event.site.engineId));
});

test('opt-in plan totals remain capped by the source list at 250 and 950 engines', () => {
  const regularSites = getScanSites();
  assert.equal(regularSites.length, 424);
  for (const engineCount of [250, 950]) {
    const engineSites = Array.from({ length: engineCount }, (_, i) => source(`engine-${i}`, {
      engineId: 'xenforo',
      engineMode: 'full',
    }));
    const plan = planScanWaves([...regularSites, ...engineSites], 'alice', true);
    assert.equal(plan.total, regularSites.length + engineCount);
    assert.equal(plan.total, plan.normal.total + plan.engine.total);
    assert.equal(plan.scheduled + plan.skipped, plan.total);
    assert.ok(plan.total <= regularSites.length + engineSites.length);
  }
});

test('found-only positive engine results carry the not verified disclosure', () => {
  const foundOnly = source('found-only', { engineMode: 'found-only' });
  const full = source('full', { engineMode: 'full' });
  assert.equal(foundOnlyDisclosure(foundOnly, { status: 'found' }), 'not verified');
  assert.equal(foundOnlyDisclosure(foundOnly, { status: 'unknown' }), null);
  assert.equal(foundOnlyDisclosure(full, { status: 'found' }), null);
  assert.equal(foundOnlyDisclosure(source('regular'), { status: 'found' }), null);
});
