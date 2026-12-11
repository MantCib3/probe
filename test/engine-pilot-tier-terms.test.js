'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { createLedger, initializeLedger, opaqueHostKey } = require('../lib/engine-ledger');
const { writeRobotsCache } = require('../lib/engine-robots-fetch');
const { BATCH, runTermsReview } = require('../lib/engine-pilot-tier-terms');
const { offlineEnv } = require('./helpers/engine-pilot-offline');

test('Actions preparation selects exactly the top 100 from complete measurements', t => {
  const manifest = { schemaVersion: 1, batch: 'phase4-tier-classify',
    instances: Array.from({ length: 2659 }, (_, i) => ({
      id: `forum-${String(i).padStart(4, '0')}`, baseUrl: `https://forum-${i}.example`,
    })) };
  const env = offlineEnv(t, manifest, 'TIER_CLASSIFY');
  const manifestBytes = fs.readFileSync(env.ENGINE_TIER_CLASSIFY_MANIFEST);
  const hash = require('node:crypto').createHash('sha256').update(manifestBytes).digest('hex');
  const results = manifest.instances.map((host, i) => ({
    instanceId: host.id, checkedAt: new Date().toISOString(), outcome: 'measured',
    httpStatus: 200, robotsAllowed: true, usersCount: i, activeUsers30d: i, users30d: i,
    posts30d: i, topics30d: i,
  }));
  fs.writeFileSync(env.PROBE_ENGINE_TIER_CLASSIFY_RESULTS_PATH, JSON.stringify({
    schemaVersion: 1, batch: 'phase4-tier-classify', manifestSha256: hash, results,
  }), { mode: 0o600 });
  const dir = path.dirname(env.PROBE_ENGINE_TIER_CLASSIFY_RESULTS_PATH);
  env.PROBE_ENGINE_TIER_TERMS_RESULTS_PATH = path.join(dir, 'terms');
  env.PROBE_ENGINE_TIER_TERMS_EVIDENCE_DIR = path.join(dir, 'evidence');
  fs.mkdirSync(env.PROBE_ENGINE_TIER_TERMS_EVIDENCE_DIR, { mode: 0o700 });
  const result = spawnSync(process.execPath, ['scripts/engine-pilot-actions-tier-terms.js', 'prepare'], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const review = JSON.parse(fs.readFileSync(env.PROBE_ENGINE_TIER_TERMS_RESULTS_PATH));
  assert.equal(review.candidateIds.length, 100);
  assert.equal(review.candidateIds[0], 'forum-2658');
  assert.equal(review.candidateIds[99], 'forum-2559');
  assert.deepEqual(review.results, []);
});

function fixture(t, rules = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-terms-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  const host = { id: 'bulk-discourse-0001', baseUrl: 'https://forum.example',
    hostKey: opaqueHostKey('forum.example'), engineId: 'discourse-json',
    activeUsers30d: 1000, measurementRobotsAllowed: true };
  const robotsPath = path.join(dir, 'robots.json');
  writeRobotsCache(robotsPath, [{ instanceId: host.id, origin: host.baseUrl, redirected: false,
    checkedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(), rules }]);
  const evidenceDir = path.join(dir, 'evidence');
  fs.mkdirSync(evidenceDir, { mode: 0o700 });
  const setup = { candidates: [host], ledgerPath, robotsPath, evidenceDir,
    termsPath: path.join(dir, 'terms.json'), preflightPath: path.join(dir, 'preflight.json'),
    pausePath: path.join(dir, 'pause'), dailyCap: 11000, manifestSha256: 'a'.repeat(64),
    termsLedger: createLedger(ledgerPath, {
      batch: BATCH, maxPerInstance: 100, maxPerHost: 100, attemptCap: 1,
      minSpacingMs: 1050, maxTotalPerDay: 11000,
    }) };
  return { setup, host };
}

test('terms request is ledgered, preflighted and never grants eligibility', async t => {
  const { setup } = fixture(t);
  const calls = [];
  const data = await runTermsReview(setup, { request: async url => {
    calls.push(url);
    return { statusCode: 200, body: '<html><title>Terms</title></html>' };
  } });
  assert.deepEqual(calls, ['https://forum.example/tos']);
  assert.equal(setup.termsLedger.read().filter(e => e.eventType === 'attempt').length, 1);
  assert.equal(data.results[0].outcome, 'review');
  assert.equal(data.results[0].freePoolEligible, false);
  assert.match(data.results[0].evidenceSha256, /^[a-f0-9]{64}$/);
  await runTermsReview(setup, { request: async () => { throw Error('unexpected retry'); } });
  assert.equal(setup.termsLedger.read().filter(e => e.eventType === 'attempt').length, 1);
});

test('robots disallow and redirects fail closed without following them', async t => {
  const blocked = fixture(t, [{ allow: false, path: '/tos' }]);
  let calls = 0;
  const first = await runTermsReview(blocked.setup, { request: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal(first.results[0].outcome, 'robots-disallowed');
  const redirected = fixture(t);
  const second = await runTermsReview(redirected.setup, { request: async () => {
    calls++;
    return { statusCode: 302, headers: { location: 'https://other.example/tos' }, body: '' };
  } });
  assert.equal(calls, 1);
  assert.equal(second.results[0].reason, 'redirect-not-followed');
  assert.equal(second.results[0].freePoolEligible, false);
});

test('an interrupted ledger attempt is not retried', async t => {
  const { setup, host } = fixture(t);
  const common = { runId: `${BATCH.id}-${host.id}`, instanceId: host.id, engineId: host.engineId,
    operation: 'probe', round: 0, controlSlot: 0, hostKey: host.hostKey };
  const attemptId = setup.termsLedger.startAttempt(common);
  setup.termsLedger.finishAttempt({ ...common, attemptId, statusCode: 200, statusClass: '2xx' });
  let calls = 0;
  const data = await runTermsReview(setup, { request: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal(data.results[0].reason, 'interrupted-attempt');
  assert.equal(data.results[0].freePoolEligible, false);
});

test('missing robots policy prevents a terms request', async t => {
  const { setup } = fixture(t);
  writeRobotsCache(setup.robotsPath, []);
  let calls = 0;
  const data = await runTermsReview(setup, { request: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.equal(data.results[0].reason, 'missing-or-stale-robots-policy');
  assert.equal(data.results[0].freePoolEligible, false);
});
