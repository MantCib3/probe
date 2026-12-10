'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { createLedger, initializeLedger } = require('../lib/engine-ledger');
const { offlineEnv } = require('./helpers/engine-pilot-offline');
const {
  BATCH, acquireLock, closeSetup, initializeResults,
  runTierClassification, validateTierManifest,
} = require('../lib/engine-pilot-tier-classify');

function manifest() {
  return {
    schemaVersion: 1,
    batch: BATCH.id,
    instances: Array.from({ length: 2659 }, (_, i) => ({
      id: `tier-forum-${String(i + 1).padStart(4, '0')}`,
      baseUrl: `https://forum-${i + 1}.example`,
    })),
  };
}

test('tier classification manifest validates ids and public origins', () => {
  assert.equal(validateTierManifest(manifest()).length, 2659);
  const bad = manifest();
  bad.instances[1].baseUrl = 'http://forum.example';
  assert.throws(() => validateTierManifest(bad));
  const duplicate = manifest();
  duplicate.instances[1].baseUrl = duplicate.instances[0].baseUrl;
  assert.throws(() => validateTierManifest(duplicate));
  const unexpected = manifest();
  unexpected.instances[0].username = 'must-not-be-present';
  assert.throws(() => validateTierManifest(unexpected));
});

test('Actions offline preparation validates the private state and selected slice', t => {
  const env = offlineEnv(t, manifest(), 'TIER_CLASSIFY');
  const result = spawnSync(process.execPath, ['scripts/engine-pilot-actions-tier-classify.js', 'prepare'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Offline TIER-CLASSIFY preparation completed/);
  const results = JSON.parse(fs.readFileSync(env.PROBE_ENGINE_TIER_CLASSIFY_RESULTS_PATH, 'utf8'));
  assert.equal(results.batch, BATCH.id);
  assert.equal(results.results.length, 0);
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-classify-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  let time = Date.now();
  const ledger = createLedger(ledgerPath, {
    batch: BATCH, maxPerInstance: 100, maxPerHost: 100, attemptCap: 100,
    minSpacingMs: 1050, maxTotalPerDay: 11000, now: () => time,
  });
  const lockPath = path.join(directory, 'tier.lock');
  const lockDescriptor = acquireLock(lockPath, () => time);
  fs.writeFileSync(lockPath, `${process.pid}\n`);
  const hosts = validateTierManifest(manifest());
  const setup = {
    batch: BATCH, instances: hosts, runInstances: hosts.slice(0, 2), ledger, ledgerPath,
    robotsPath: path.join(directory, 'robots.json'), resultsPath: path.join(directory, 'results.json'),
    preflightPath: path.join(directory, 'preflight.json'), dailyCap: 11000,
    lockPath, lockDescriptor, pausePath: path.join(directory, 'pause'),
    manifestSha256: 'a'.repeat(64),
  };
  initializeResults(setup);
  return {
    setup, hosts, directory, ledger,
    now: () => time,
    advance: amount => { time += amount; },
  };
}

test('measured hosts record public stats and consume exactly two attempts', async t => {
  const { setup, ledger, advance, now } = fixture(t);
  const calls = [];
  const callTimes = [];
  const result = await runTierClassification(setup, {
    now,
    wait: async delay => advance(delay),
    requestImpl: async url => {
      calls.push(url);
      callTimes.push(now());
      if (url.endsWith('/robots.txt')) {
        return { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' };
      }
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        about: { stats: {
          users_count: 1000, active_users_30_days: 100, users_30_days: 20,
          posts_30_days: 500, topics_30_days: 40,
        } },
      }) };
    },
  });
  assert.equal(result.completed, 2);
  assert.equal(calls.filter(url => url.endsWith('/robots.txt')).length, 2);
  assert.equal(calls.filter(url => url.endsWith('/about.json')).length, 2,
    JSON.stringify({ calls, results: JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8')).results }));
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt').length, 4);
  assert.ok(callTimes[1] - callTimes[0] >= 1050);
  assert.ok(callTimes[3] - callTimes[2] >= 1050);
  const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  assert.equal(data.results[0].outcome, 'measured');
  assert.equal(data.results[0].usersCount, 1000);
  assert.equal(data.results[0].baseUrl, undefined);
  assert.equal(data.results[0].hostKey, undefined);
  closeSetup(setup);
});

test('robots-disallowed hosts are skipped without an about.json attempt', async t => {
  const { setup, ledger } = fixture(t);
  setup.runInstances = setup.runInstances.slice(0, 1);
  const calls = [];
  await runTierClassification(setup, {
    now: () => Date.now(),
    wait: async () => {},
    requestImpl: async url => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) {
        return { statusCode: 200, headers: { 'content-type': 'text/plain' },
          body: 'User-agent: *\nDisallow: /about.json\n' };
      }
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt').length, 1);
  const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  assert.equal(data.results[0].outcome, 'robots-disallowed');
  closeSetup(setup);
});

test('invalid HTTP 400 robots response fails closed without an about.json request', async t => {
  const { setup, ledger } = fixture(t);
  setup.runInstances = setup.runInstances.slice(0, 1);
  const calls = [];
  await runTierClassification(setup, {
    now: () => Date.now(),
    wait: async () => {},
    requestImpl: async url => {
      calls.push(url);
      return { statusCode: 400, headers: { 'content-type': 'text/plain' }, body: 'invalid request' };
    },
  });
  assert.deepEqual(calls, ['https://forum-1.example/robots.txt']);
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt').length, 1);
  const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  assert.equal(data.results[0].outcome, 'error');
  assert.equal(data.results[0].robotsAllowed, false);
  closeSetup(setup);
});

test('host spacing rechecks after an early timer wakeup', async t => {
  const { setup, ledger, advance, now } = fixture(t);
  setup.runInstances = setup.runInstances.slice(0, 1);
  const callTimes = [];
  let firstWait = true;
  await runTierClassification(setup, {
    now,
    wait: async delay => {
      advance(firstWait ? delay - 1 : delay);
      firstWait = false;
    },
    requestImpl: async url => {
      callTimes.push(now());
      if (url.endsWith('/robots.txt')) {
        return { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' };
      }
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
    },
  });
  assert.equal(callTimes.length, 2);
  assert.ok(callTimes[1] - callTimes[0] >= 1050);
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt').length, 2);
  closeSetup(setup);
});

test('recovery skips a host with an earlier attempt but no result', async t => {
  const { setup, ledger, now } = fixture(t);
  const host = setup.runInstances[0];
  setup.runInstances = [host];
  const runId = `${BATCH.id}-${host.id}-robots`;
  const attemptId = ledger.startAttempt({
    runId, instanceId: host.id, engineId: host.engineId,
    operation: 'robots', round: 0, controlSlot: 0, hostKey: host.hostKey,
  });
  ledger.finishAttempt({
    attemptId, runId, instanceId: host.id, engineId: host.engineId,
    operation: 'robots', round: 0, controlSlot: 0, hostKey: host.hostKey,
    statusClass: '2xx', statusCode: 200,
  });
  await runTierClassification(setup, {
    now,
    requestImpl: async () => { throw new Error('Recovery must not make a request'); },
  });
  assert.equal(ledger.read().filter(event => event.eventType === 'attempt').length, 1);
  const data = JSON.parse(fs.readFileSync(setup.resultsPath, 'utf8'));
  assert.equal(data.results[0].outcome, 'error');
  assert.equal(data.results[0].robotsAllowed, false);
  closeSetup(setup);
});
