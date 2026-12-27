'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { main: sweep } = require('../scripts/billing-pack-sweep');
const { main: allocate } = require('../scripts/billing-allocate');
const { main: reconcile } = require('../scripts/billing-reconcile');
const { runScrub } = require('../scripts/billing-scrub');

const production = {
  PROBE_ENVIRONMENT: 'production', RENDER: '1', RENDER_SERVICE_NAME: 'probe',
  RENDER_GIT_COMMIT: 'a'.repeat(40), PAID_INFRA_ENABLED: '0',
  PAID_WORKER_ENABLED: '0', PAID_ALLOCATION_ENABLED: '1', PAID_RECONCILIATION_ENABLED: '1',
};

test('operator commands fail closed before database work on wrong identities', async () => {
  await assert.rejects(sweep({ ...production, RENDER_SERVICE_NAME: 'probe-staging' }, []), /pack_sweep_identity_required/);
  await assert.rejects(allocate(production, []), /staging/);
  await assert.rejects(reconcile(production, []), /allocation_posting_disabled/);
  await assert.rejects(runScrub({ ...production, RENDER_SERVICE_NAME: 'probe-staging' }), /Paid identity required/);
  await assert.rejects(runScrub(production), /DATABASE_URL/);
  for (const identity of [production, { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' }]) {
    // Both recognized identities reach the database configuration check.
    await assert.rejects(sweep(identity, []), /DATABASE_URL/);
  }
});

test('migration preflight blocks activation without leaking environment values', () => {
  const result = spawnSync(process.execPath, ['scripts/billing-migrate.js'], {
    env: { ...process.env, ...production, PAID_CHECKOUT_ENABLED: '1',
      DATABASE_URL: 'secret-fixture-not-a-uri' }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /failed/);
  assert.doesNotMatch(result.stderr, /secret-fixture/);
});

test('Render paid switches default off and credentials are operator-supplied', () => {
  for (const [file, environment] of [['render.yaml', 'production'], ['render.staging.yaml', 'staging']]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`key: PROBE_ENVIRONMENT\\s+value: ${environment}`));
    for (const name of ['PAID_ADMISSION_ENABLED', 'PAID_CHECKOUT_ENABLED', 'PAID_CAPTURE_ENABLED', 'PAID_ZYTE_ENABLED']) {
      assert.match(text, new RegExp(`key: ${name}\\s+value: "0"`));
    }
    for (const name of ['PAID_PREPAID_ENABLED', 'PAID_BETA_ALLOWLIST_REQUIRED', 'PAID_BETA_INVITE_HASHES',
      'PAID_BETA_MAX_PACKS_PER_GUEST', 'PAID_BETA_MAX_PACKS_TOTAL', 'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET', 'ZYTE_API_KEY', 'DATABASE_URL', 'PAID_ORIGIN']) {
      assert.match(text, new RegExp(`key: ${name}\\s+sync: false`));
    }
  }
});
