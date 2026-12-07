'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  BATTERY_SCRIPT_SHA256,
  BATTERY_SPEC_SHA256,
  loadEngineCatalog,
} = require('../lib/engine-catalog');
const { promoteEngineInstance } = require('../lib/engine-promotion');
const { activeSourceCounts } = require('../lib/source-counts');

const now = Date.parse('2026-12-06T12:00:00.000Z');
const instance = {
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
  overrides: {},
};

test('promotion preserves admission provenance and removes the dynamic entry without double counting', () => {
  const current = loadEngineCatalog();
  const catalog = {
    ...current,
    templates: { ...current.templates, xenforo: { ...current.templates.xenforo, enabled: true } },
    instances: [instance],
  };
  const dynamicSites = require('../lib/engine-catalog').countableInstances(catalog, now);
  const promoted = promoteEngineInstance('forum-one', [], [instance], catalog, now);
  assert.equal(promoted.instances.length, 0);
  assert.equal(promoted.sites[0].engineProvenance.instanceId, 'forum-one');
  const countsWhileBothPresent = activeSourceCounts(promoted.sites, dynamicSites, now);
  assert.equal(countsWhileBothPresent.total, 1);
  assert.equal(countsWhileBothPresent.automatic, 1);
  for (const change of [
    { knownPositiveCount: undefined },
    { independentlyVerifiedPositiveCount: 1.5 },
  ]) {
    const invalid = {
      ...promoted.sites[0],
      engineProvenance: { ...promoted.sites[0].engineProvenance, ...change },
    };
    assert.equal(activeSourceCounts([invalid], [], now).total, 0);
  }
});
