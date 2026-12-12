'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { offlineEnv } = require('./helpers/engine-pilot-offline');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { createLedger, initializeLedger } = require('../lib/engine-ledger');
const {
  BATCH, PHRASE, finalizePivotResult, extractPivotFields,
  runWithConfirmation, validatePivotManifest, verdictForPivot,
} = require('../lib/engine-pilot-pivot');
const { initializeResults, probeHost, readResults } = require('../lib/engine-pilot-bulk');
const { main: actionsPivot } = require('../scripts/engine-pilot-actions-pivot');

const ROOT = path.resolve(__dirname, '..');

function evidence(statusCode, verdict, {
  reason, body = 'profile', statusClass, classification, redirectChain = [],
} = {}) {
  return {
    attempt: { attemptId: 'attempt-1' },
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

function sampleManifest() {
  return {
    schemaVersion: 1,
    batch: BATCH.id,
    source: {
      maigretSha256: 'a'.repeat(64), bulkResultsSha256: 'b'.repeat(64), seed: 20261209,
      jsonPassHosts: 1, htmlPassHosts: 1, jsonSampled: 1, htmlSampled: 1,
      jsonShortfall: 39, htmlShortfall: 39, skippedNoClaimed: 0,
    },
    instances: [
      { id: 'pivot-discourse-0001', baseUrl: 'https://json.example',
        engine: 'discourse-json', usernameClaimed: 'known-user' },
      { id: 'pivot-discourse-0002', baseUrl: 'https://html.example',
        engine: 'discourse-html', usernameClaimed: 'known-user' },
    ],
  };
}

test('pivot offline prepare accepts 11000 and rejects 11001 daily attempts', async t => {
  const env = offlineEnv(t, sampleManifest(), 'PIVOT');
  await actionsPivot('prepare', env);
  env.PROBE_ENGINE_MAX_DAILY_ATTEMPTS = '11001';
  await assert.rejects(actionsPivot('prepare', env), /Daily attempt cap must be between 1 and 11000/);
});

test('pivot extraction records only present field names, including join-date-only profiles', () => {
  const allFields = Buffer.from(JSON.stringify({ user: {
    username: 'known-user', bio_raw: 'Follow @second_handle', bio_cooked: '',
    website: 'https://example.invalid/profile', location: 'Somewhere',
    created_at: '2021-06-07T08:09:10Z', user_fields: { social: '@another_user' },
  } }));
  assert.deepEqual(extractPivotFields(allFields, 'known-user'),
    ['bio', 'website', 'location', 'join_date', 'another_handle']);
  const joinOnly = Buffer.from(JSON.stringify({ user: {
    username: 'known-user', created_at: '2020-01-02T03:04:05Z',
  } }));
  assert.deepEqual(extractPivotFields(joinOnly, 'known-user'), ['join_date']);
  const bioAndLink = Buffer.from(JSON.stringify({ user: {
    username: 'known-user', bio_cooked: 'Message @other_user', website: 'https://site.invalid',
  } }));
  assert.deepEqual(extractPivotFields(bioAndLink, 'known-user'), ['bio', 'website', 'another_handle']);
  assert.deepEqual(extractPivotFields(Buffer.from(JSON.stringify({ user: {
    username: 'known-user', bio_raw: 'My handle is @known-user',
  } })), 'known-user'), ['bio']);
  assert.deepEqual(extractPivotFields(Buffer.from('{"user":{"username":"known-user"}}'), 'known-user'), []);
  assert.deepEqual(extractPivotFields(Buffer.from(JSON.stringify({ user: {
    bio_raw: '   ', website: false, location: '', created_at: 'not-a-date',
  } })), 'known-user'), []);
  const renamedFields = Buffer.from(JSON.stringify({ user: {
    biography: 'A bio', web_url: 'https://link.invalid', city_location: 'Somewhere',
    joined_on: '2022-03-04T00:00:00Z', user_fields: { profile: 'https://profile.invalid' },
  } }));
  assert.deepEqual(extractPivotFields(renamedFields, 'known-user'),
    ['bio', 'website', 'location', 'join_date']);
  const found = evidence(200, 'found');
  assert.deepEqual(finalizePivotResult({
    host: { usernameClaimed: 'known-user' }, decision: verdictForPivot([found]),
    evidence: [found], store: { read: () => renamedFields },
  }).pivotFieldNames, ['biography', 'web_url', 'city_location', 'joined_on', 'user_fields']);
});

test('pivot verdicts distinguish found, claimed-absent, blocked, login wall and other outcomes', () => {
  const cases = [
    [evidence(429, 'blocked', { statusClass: 'rate_limited' }), 'filtered-out', 'rate_limited'],
    [evidence(200, 'found'), 'pivot-no', 'profile-found'],
    [evidence(404, 'unknown', { reason: 'engine_ambiguous_absence' }),
      'inconclusive', 'claimed-absent'],
    [evidence(200, 'unknown', { classification: 'login_wall' }),
      'filtered-out', 'login-wall'],
    [null, 'filtered-out', 'incomplete_evidence'],
    [evidence(504, 'unknown', { statusClass: 'timeout' }), 'filtered-out', 'timeout'],
    [evidence(0, 'error', { statusClass: 'network_error' }), 'filtered-out', 'network_error'],
    [evidence(503, 'unknown'), 'filtered-out', 'error'],
    [evidence(302, 'unknown', { redirectChain: [{ valid: true, sameOrigin: false }] }),
      'filtered-out', 'error'],
    [evidence(200, 'unknown'), 'filtered-out', 'unknown'],
  ];
  for (const [item, status, reason] of cases) {
    assert.deepEqual(verdictForPivot([item]), { status, reason });
  }
  const host = { usernameClaimed: 'known-user' };
  const found = evidence(200, 'found');
  const bodyStore = Buffer.from(JSON.stringify({ user: {
    username: 'known-user', bio_raw: 'A short profile',
  } }));
  assert.deepEqual(finalizePivotResult({
    host, decision: verdictForPivot([found]), evidence: [found],
    store: { read: () => bodyStore },
  }), {
    status: 'pivot-yes', reason: 'usable-pivot', pivotFields: ['bio'],
    pivotFieldNames: ['bio_raw'],
    statusCode: 200, verdict: 'found',
  });
  const noPivots = Buffer.from(JSON.stringify({ user: { username: 'known-user' } }));
  assert.equal(finalizePivotResult({
    host, decision: verdictForPivot([found]), evidence: [found],
    store: { read: () => noPivots },
  }).status, 'pivot-no');
});

test('pivot manifest validates claimed handles, duplicate hosts, sample counts and batch', () => {
  assert.equal(validatePivotManifest(sampleManifest()).length, 2);
  for (const mutate of [
    value => { delete value.instances[0].usernameClaimed; },
    value => { value.instances[1].baseUrl = value.instances[0].baseUrl; },
    value => { value.batch = 'wrong-batch'; },
    value => { value.instances[1].engine = 'xenforo'; },
    value => { value.source.seed++; },
  ]) {
    const value = sampleManifest();
    mutate(value);
    assert.throws(() => validatePivotManifest(value));
  }
});

function robotsSkipFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-robots-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifest = validatePivotManifest(sampleManifest());
  const host = manifest[0];
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  let now = Date.now();
  const ledger = createLedger(ledgerPath, {
    batch: BATCH, minSpacingMs: 1050, maxPerInstance: 100, maxPerHost: 100,
    maxTotalPerDay: 600, now: () => now,
  });
  ledger.filePath = ledgerPath;
  const robotsPath = path.join(directory, 'robots.json');
  fs.writeFileSync(robotsPath, JSON.stringify({
    schemaVersion: 1,
    policies: [{
      instanceId: host.id, origin: host.baseUrl, redirected: false,
      checkedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 600000).toISOString(), rules: [{ allow: false, path: '/' }],
    }],
  }));
  const captureDirectory = path.join(directory, 'captures');
  fs.mkdirSync(captureDirectory);
  const setup = {
    batch: BATCH, instances: manifest, runInstances: [host], manifestSha256: 'd'.repeat(64),
    ledger, ledgerPath, robotsPath, observationsPath: path.join(directory, 'observations.jsonl'),
    resultsPath: path.join(directory, 'results.json'), captureDirectory,
    key: crypto.randomBytes(32), expectedNetwork: 'production',
    template: loadEngineCatalog(ROOT).templates['discourse-json'],
    pausePath: path.join(directory, 'pause'), step: 'PIVOT', probeOperation: 'claimed',
    handlesFor: instance => [instance.usernameClaimed],
    resultStatuses: ['pivot-yes', 'pivot-no', 'inconclusive', 'filtered-out', 'skip'],
    recordFor: (instance, status, reason, clock) => ({
      instanceId: instance.id, hostKey: instance.hostKey, engine: instance.engine, status, reason,
      statusCodes: [], verdicts: [], bodySha256s: [], robotsAllowed: false,
      attemptIds: [], checkedAt: new Date(clock()).toISOString(),
    }),
    verdictFor: verdictForPivot, decorateResult: finalizePivotResult, retrySkips: true,
  };
  initializeResults(setup);
  return { setup, host, now: () => now, calls: 0 };
}

test('robots-disallowed pivot host is skipped without a profile request', async t => {
  const fixture = robotsSkipFixture(t);
  const result = await probeHost(fixture.setup, fixture.host, {
    now: fixture.now,
    transportFactory: () => async () => { fixture.calls++; throw new Error('must not request'); },
  });
  assert.equal(result.status, 'skip');
  assert.equal(result.reason, 'robots_disallowed');
  assert.equal(fixture.calls, 0);
  assert.equal(readResults(fixture.setup).results[0].status, 'skip');
});

test('wrong pivot confirmation sends no requests and releases the private lock', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-confirm-test-'));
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
