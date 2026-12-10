'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const {
  BATTERY_SCRIPT_SHA256,
  BATTERY_SPEC_SHA256,
  countableInstances,
  enabledProbeSites,
  enabledPromotedSites,
  engineSiteIsCurrent,
  FULL_BATTERY_MAX_AGE_MS,
  loadEngineCatalog,
  toProbeSite,
  validFixtureEvidence,
  validateAdmission,
  validateBulkAdmission,
  validateRegistry,
} = require('../lib/engine-catalog');

const root = path.join(__dirname, '..');
const catalog = loadEngineCatalog(root);
const now = Date.parse('2026-12-06T12:00:00.000Z');

function admittedInstance(overrides = {}) {
  return {
    id: 'forum-one',
    engineId: 'xenforo',
    baseUrl: 'https://forum.example.test',
    state: 'admitted',
    approved: true,
    automatic: true,
    egressPath: 'free',
    admission: {
      status: 'passed',
      batteryVersion: 'v1.0',
      batterySpecSha256: BATTERY_SPEC_SHA256,
      batteryScriptSha256: BATTERY_SCRIPT_SHA256,
      mode: 'full',
      knownPositiveCount: 5,
      independentlyVerifiedPositiveCount: 2,
      negativeCount: 3,
      finalPositiveRechecks: 3,
      roundsAt: [
        '2026-12-06T09:00:00.000Z',
        '2026-12-06T10:00:00.000Z',
        '2026-12-06T11:00:00.000Z',
      ],
      lastFullPassedAt: '2026-12-06T11:00:00.000Z',
      lastLightPassedAt: '2026-12-06T12:00:00.000Z',
      fixtureEvidence: {
        sourceDerivedSoft404: {
          sourceDerived: true, sanitized: true, sha256: 'a'.repeat(64),
          statusCode: 200, status: 'unknown', capturedAt: '2026-12-06T10:00:00.000Z',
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
      },
    },
    ...overrides,
  };
}

test('fixture evidence accepts legacy soft-404 and source-derived hard-404 contrast', () => {
  const legacy = admittedInstance().admission.fixtureEvidence;
  const hard = {
    sourceDerivedHard404: {
      sourceDerived: true, sanitized: true, sha256: 'b'.repeat(64),
      statusCode: 404, status: 'unknown', positiveStatusCode: 200, positiveStatus: 'found',
      capturedAt: new Date(now - FULL_BATTERY_MAX_AGE_MS).toISOString(),
    },
    identityMarkerByteOffset: 0, readLimitBytes: 32768,
  };
  assert.equal(validFixtureEvidence(legacy, now), true);
  assert.equal(validFixtureEvidence(hard, now), true);
  assert.equal(validFixtureEvidence({ ...hard, sourceDerivedSoft404: legacy.sourceDerivedSoft404,
    blockedResponses: legacy.blockedResponses, redirect: legacy.redirect }, now), true);
  assert.equal(validFixtureEvidence({ ...hard, sourceDerivedHard404: {
    ...hard.sourceDerivedHard404, status: 'not_found',
  } }, now), true);

  for (const change of [
    { sourceDerived: false }, { sanitized: false }, { sha256: 'bad' },
    { capturedAt: new Date(now - FULL_BATTERY_MAX_AGE_MS - 1).toISOString() },
    { capturedAt: new Date(now + 1).toISOString() }, { capturedAt: 'invalid' },
    { statusCode: 200 }, { status: 'found' }, { positiveStatusCode: 404 },
    { positiveStatus: 'unknown' }, { extra: true },
  ]) {
    assert.equal(validFixtureEvidence({ ...hard,
      sourceDerivedHard404: { ...hard.sourceDerivedHard404, ...change } }, now), false);
  }
  for (const change of [
    { sourceDerivedHard404: undefined }, { sourceDerivedSoft404: null },
    { blockedResponses: [] }, { blockedResponses: null }, { redirect: null },
    { blockedResponses: [legacy.blockedResponses[0], legacy.blockedResponses[0],
      ...legacy.blockedResponses.slice(2)] },
    { blockedResponses: legacy.blockedResponses.map(item => ({ ...item, status: 'not_found' })) },
    { redirect: { ...legacy.redirect, identityLost: false } },
    { redirect: { ...legacy.redirect, statusCode: 200 } },
    { redirect: { ...legacy.redirect, extra: true } },
    { identityMarkerByteOffset: -1 }, { identityMarkerByteOffset: 32768 },
    { identityMarkerByteOffset: 1.5 }, { readLimitBytes: 32767 }, { extra: true },
  ]) assert.equal(validFixtureEvidence({ ...hard, ...change }, now), false);
  assert.equal(validFixtureEvidence({ ...legacy,
    sourceDerivedSoft404: { ...legacy.sourceDerivedSoft404, sourceDerived: false } }, now), false);
  assert.equal(validFixtureEvidence({ identityMarkerByteOffset: 0, readLimitBytes: 32768 }, now), false);
});

test('discourse bulk registry is enabled and each entry is bulk-admitted', () => {
  assert.equal(catalog.templates['discourse-json'].enabled, true);
  assert.equal(catalog.templates.xenforo.enabled, false);
  assert.equal(catalog.instances.length, 2659);
  assert.equal(countableInstances(catalog, now).length, 2659);
  for (const instance of catalog.instances) {
    assert.equal(validateBulkAdmission(instance, catalog.templates[instance.engineId], now), true);
    assert.equal(engineSiteIsCurrent(toProbeSite(instance, catalog.templates[instance.engineId]), catalog, now), true);
  }
});

test('bulk admission is separate from the battery and requires valid provenance', () => {
  const instance = {
    id: 'bulk-discourse-0001', engineId: 'discourse-json',
    baseUrl: 'https://forum.example.test', state: 'admitted', approved: true,
    automatic: true, egressPath: 'free',
    admission: {
      admissionKind: 'bulk', status: 'passed', batch: 'phase4-bulk-discourse',
      bulkResultsSha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64),
      passedAt: '2026-01-01T00:00:00.000Z', lastLightPassedAt: '2026-01-01T00:00:00.000Z',
      reason: 'expected-absence', engine: 'discourse-html',
    },
  };
  const template = { ...catalog.templates['discourse-json'], enabled: true };
  const localCatalog = { templates: { 'discourse-json': template }, instances: [instance] };
  const site = toProbeSite(instance, template);
  assert.equal(site.name, `${template.name} — forum.example.test`);
  assert.equal(validateBulkAdmission(instance, template, now), true);
  assert.equal(validateAdmission(instance, template, now), false);
  assert.equal(countableInstances(localCatalog, now).length, 1);
  assert.equal(engineSiteIsCurrent(site, localCatalog, now), true);
  const disabled = { ...localCatalog, templates: { 'discourse-json': { ...template, enabled: false } } };
  assert.equal(countableInstances(disabled, now).length, 0);
  assert.equal(engineSiteIsCurrent(site, disabled, now), false);
  for (const change of [
    { state: 'held' }, { approved: false }, { automatic: false }, { egressPath: 'paid' },
    { unsupportedOverrideKeys: ['bad'] },
  ]) assert.equal(validateBulkAdmission({ ...instance, ...change }, template, now), false);
  for (const change of [
    { admissionKind: 'battery' }, { status: 'held' }, { batch: 'other' },
    { bulkResultsSha256: 'bad' }, { manifestSha256: 'A'.repeat(64) },
    { passedAt: 'bad' }, { passedAt: 123 },
    { lastLightPassedAt: undefined }, { lastLightPassedAt: 'bad' },
    { lastLightPassedAt: '2026-01-02T00:00:00.000Z' },
    { reason: 'other' }, { engine: 'xenforo' },
  ]) {
    assert.equal(validateBulkAdmission({
      ...instance, admission: { ...instance.admission, ...change },
    }, template, now), false);
  }
});

test('only approved automatic instances with a fresh full battery and weekly light check count', () => {
  const instance = admittedInstance();
  const enabledTemplates = {
    ...catalog.templates,
    xenforo: { ...catalog.templates.xenforo, enabled: true },
  };
  assert.equal(countableInstances({ templates: enabledTemplates, instances: [instance] }, now).length, 1);
  const runtimeSite = toProbeSite(instance, enabledTemplates.xenforo);
  assert.equal(engineSiteIsCurrent(runtimeSite, {
    templates: enabledTemplates,
    instances: [instance],
  }, now), true);
  assert.deepEqual(enabledProbeSites({
    templates: enabledTemplates,
    instances: [instance],
  }, now, { PROBE_ENGINE_EGRESS_ENABLED: '0' }), []);
  for (const change of [
    { automatic: false },
    { approved: false },
    { state: 'held' },
    { egressPath: 'paid' },
    { admission: { ...instance.admission, knownPositiveCount: 5.5 } },
    { admission: { ...instance.admission, independentlyVerifiedPositiveCount: '2' } },
    { admission: { ...instance.admission, independentlyVerifiedPositiveCount: 1 } },
    { admission: { ...instance.admission, roundsAt: [
      '2026-12-06T09:00:00.000Z', '2026-12-06T09:30:00.000Z', '2026-12-06T11:00:00.000Z',
    ] } },
    { admission: { ...instance.admission, lastLightPassedAt: '2026-11-28T12:00:00.000Z' } },
  ]) {
    assert.equal(countableInstances({
      templates: enabledTemplates,
      instances: [{ ...instance, ...change }],
    }, now).length, 0);
  }
  const staleInstance = {
    ...instance,
    admission: {
      ...instance.admission,
      lastLightPassedAt: '2026-11-28T12:00:00.000Z',
    },
  };
  assert.equal(engineSiteIsCurrent(runtimeSite, {
    templates: enabledTemplates,
    instances: [staleInstance],
  }, now), false);
  const stalePromoted = {
    ...runtimeSite,
    engineProvenance: {
      ...instance.admission,
      engineId: 'xenforo',
      instanceId: 'forum-one',
      lastFullPassedAt: '2026-10-01T11:00:00.000Z',
    },
  };
  assert.deepEqual(enabledPromotedSites([stalePromoted], now, {
    PROBE_ENGINE_EGRESS_ENABLED: '1',
  }), []);
});

test('resolver uses the selected engine template and combines a safe instance subpath', () => {
  const instance = {
    id: 'forum-one',
    engineId: 'xenforo',
    baseUrl: 'https://forum.example.test',
    urlSubpath: '/community',
    overrides: {},
  };
  const site = toProbeSite(instance, catalog.templates.xenforo);
  assert.equal(site.category, 'forum');
  assert.equal(site.engineMode, 'full');
  assert.equal(site.url, 'https://forum.example.test/community/members/?username={}');
  assert.equal(site.checkUrl, site.url);
  assert.equal(site.enginePolicy.identity, 'xenforo-member-link');
});

test('registry rejects cross-engine duplicate hosts and unsupported per-site overrides', () => {
  const first = {
    id: 'forum-one', engineId: 'xenforo', baseUrl: 'https://forum.example.test',
    state: 'candidate', approved: false, automatic: true, egressPath: 'free', overrides: {},
  };
  const second = {
    id: 'forum-two', engineId: 'discourse-json', baseUrl: 'https://forum.example.test',
    state: 'candidate', approved: false, automatic: true, egressPath: 'free', overrides: {},
  };
  assert.throws(() => validateRegistry(catalog.templates, [first, second]), /duplicate host/);
  const unsupported = validateRegistry(catalog.templates, [{
    ...first,
    engineId: 'discourse-json',
    overrides: { loginWallMarkers: ['sign in'] },
  }]);
  assert.deepEqual(unsupported.get('forum-one'), ['loginWallMarkers']);
  assert.throws(() => validateRegistry(catalog.templates, [{ ...first, overrides: null }]), /overrides must be an object/);
  const enabledTemplates = {
    ...catalog.templates,
    xenforo: { ...catalog.templates.xenforo, enabled: true },
  };
  assert.equal(countableInstances({
    templates: enabledTemplates,
    instances: [admittedInstance({ unsupportedOverrideKeys: ['unknownField'] })],
  }, now).length, 0);
});
