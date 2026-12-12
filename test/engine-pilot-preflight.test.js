'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLedger, initializeLedger } = require('../lib/engine-ledger');
const { preflight } = require('../scripts/engine-pilot-preflight');

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-preflight-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledger = path.join(directory, 'ledger.jsonl');
  const cache = path.join(directory, 'robots.json');
  const manifest = path.join(directory, 'manifest.json');
  const now = Date.parse('2026-12-06T09:00:00.000Z');
  initializeLedger(ledger);
  fs.writeFileSync(manifest, JSON.stringify({
    schemaVersion: 1,
    instances: [{ id: 'private-instance', baseUrl: 'https://private-host.invalid',
      paths: ['/u/private-handle.json'] }],
  }));
  const policy = { instanceId: 'private-instance', origin: 'https://private-host.invalid',
    checkedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
    redirected: false, rules: [] };
  fs.writeFileSync(cache, JSON.stringify({ schemaVersion: 1, policies: [policy] }));
  const env = {
    PROBE_ENGINE_EGRESS_ENABLED: '0',
    PROBE_ENGINE_LEDGER_PATH: ledger,
    PROBE_ENGINE_ROBOTS_CACHE_PATH: cache,
    PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '300',
  };
  return { ledger, cache, manifest, now, policy, env };
}

test('preflight checks private ledger and cached policy without exposing identifiers', t => {
  const f = setup(t);
  const result = preflight(f.manifest, f.env, f.now);
  assert.equal(result.ledgerReconciled, true);
  assert.equal(result.cachedPoliciesChecked, 1);
  assert.equal(result.plannedPathsAllowed, 1);
  assert.equal(result.historicalCompletenessVerified, false);
  assert.deepEqual(result.supportedLiveSteps, ['B1', 'B2', 'C', 'HTML-PROBE', 'BULK', 'PIVOT', 'PIVOT-FULL']);
  assert.doesNotMatch(JSON.stringify(result), /private-instance|private-host|private-handle/);
});

test('preflight rejects enabled egress, pending attempts, and missing daily limits', t => {
  const f = setup(t);
  assert.throws(() => preflight(f.manifest, { ...f.env, PROBE_ENGINE_EGRESS_ENABLED: '1' }, f.now), /requires/);
  assert.throws(() => preflight(f.manifest, { ...f.env, PROBE_ENGINE_MAX_DAILY_ATTEMPTS: '' }, f.now), /daily/);
  const ledger = createLedger(f.ledger, { now: () => f.now });
  ledger.startAttempt({ runId: 'run', instanceId: 'private-instance', engineId: 'discourse-json',
    operation: 'robots', round: 0, controlSlot: 0 });
  assert.throws(() => preflight(f.manifest, f.env, f.now), /pending or inconsistent/);
});

test('preflight rejects disallowed or expired cached policy', t => {
  const f = setup(t);
  f.policy.rules = [{ allow: false, path: '/u/' }];
  fs.writeFileSync(f.cache, JSON.stringify({ schemaVersion: 1, policies: [f.policy] }));
  assert.throws(() => preflight(f.manifest, f.env, f.now), /disallowed/);
  assert.throws(() => preflight(f.manifest, f.env, f.now + 60000), /stale/);
});
