'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolvePaidIdentity } = require('../lib/deployment-identity');
const { loadConfig, loadPrepaidConfig } = require('../lib/billing/config');

const STAGING = {
  PROBE_ENVIRONMENT: 'staging',
  PROBE_STAGING: '1',
  NODE_ENV: 'test',
  PAID_ORIGIN: 'https://probe-staging.onrender.com',
};
const PRODUCTION = {
  PROBE_ENVIRONMENT: 'production',
  RENDER: '1',
  RENDER_SERVICE_NAME: 'probe',
  PAID_ORIGIN: 'https://usernameprobe.com',
};

test('paid identity is frozen, canonical, and mode-specific', () => {
  const staging = resolvePaidIdentity(STAGING);
  assert.deepEqual(staging, {
    environment: 'staging',
    serviceName: 'probe-staging',
    origin: 'https://probe-staging.onrender.com',
    stripeMode: 'test',
    expectedLivemode: false,
    sandbox: true,
  });
  assert.equal(Object.isFrozen(staging), true);
  assert.deepEqual(resolvePaidIdentity(PRODUCTION), {
    environment: 'production',
    serviceName: 'probe',
    origin: 'https://usernameprobe.com',
    stripeMode: 'live',
    expectedLivemode: true,
    sandbox: false,
  });
});

test('paid identity rejects mixed platforms, unpaired services and production staging secrets', () => {
  for (const env of [
    {},
    { ...STAGING, PROBE_ENVIRONMENT: undefined },
    { ...STAGING, PROBE_ENVIRONMENT: '' },
    { ...PRODUCTION, RENDER: undefined },
    { ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: '' },
    { ...STAGING, RAILWAY_SERVICE_NAME: '' },
    { ...STAGING, RENDER_SERVICE_NAME: 'probe-staging' },
    { ...STAGING, RAILWAY_ENVIRONMENT: 'production', RENDER: '1', RENDER_SERVICE_NAME: 'probe-staging' },
    { ...STAGING, PROBE_STAGING: '0' },
    { ...STAGING, RENDER: '1', RENDER_SERVICE_NAME: 'probe' },
    { ...STAGING, NODE_ENV: 'production' },
    { ...STAGING, PROBE_SERVICE_NAME: 'other' },
    { ...PRODUCTION, RENDER_SERVICE_NAME: 'probe-staging' },
    { ...PRODUCTION, PROBE_STAGING: '1' },
    { ...PRODUCTION, STAGING_PROBE_KEY: '' },
    { ...PRODUCTION, LAB_VIEW_PASSWORD: '' },
    { ...PRODUCTION, PROBE_ENVIRONMENT: 'testing' },
  ]) {
    assert.equal(resolvePaidIdentity(env), null);
    assert.equal(loadPrepaidConfig(env).enabled, false);
  }
});

test('prepaid identity and flat switches survive a disabled prepaid rollback', () => {
  const env = {
    ...PRODUCTION,
    PAID_ADMISSION_ENABLED: '1',
    PAID_CHECKOUT_ENABLED: 'true',
    PAID_CAPTURE_ENABLED: '1',
    PAID_ZYTE_ENABLED: '0',
    PAID_PREPAID_ENABLED: '0',
  };
  const config = loadConfig(env);
  assert.equal(config.staging, false);
  assert.equal(config.enabled, false, 'postpaid remains staging-only');
  assert.equal(config.reason, 'Postpaid billing is staging-only.');
  assert.deepEqual(config.identity, resolvePaidIdentity(env));
  assert.equal(config.prepaid.enabled, false);
  assert.deepEqual(config.prepaid.identity, config.identity);
  assert.deepEqual({
    admissionEnabled: config.prepaid.admissionEnabled,
    checkoutEnabled: config.prepaid.checkoutEnabled,
    captureEnabled: config.prepaid.captureEnabled,
    zyteEnabled: config.prepaid.zyteEnabled,
  }, {
    admissionEnabled: true,
    checkoutEnabled: false,
    captureEnabled: true,
    zyteEnabled: false,
  });
});

test('production beta configuration validates hashes, allowlist and caps without logging values', () => {
  const leaked = [];
  const original = console.error;
  console.error = message => leaked.push(String(message));
  try {
    const hash = 'a'.repeat(64);
    const env = {
      ...PRODUCTION,
      PAID_PREPAID_ENABLED: '1',
      PAID_BETA_ALLOWLIST_REQUIRED: '1',
      PAID_BETA_INVITE_HASHES: `${hash},${hash}`,
      PAID_BETA_MAX_PACKS_PER_GUEST: '6',
      PAID_BETA_MAX_PACKS_TOTAL: '201',
    };
    const config = loadPrepaidConfig(env, true);
    assert.equal(config.enabled, false);
    assert.deepEqual(config.identity, resolvePaidIdentity(env));
    assert.ok(config.failedPrerequisites.includes('PAID_BETA_INVITE_HASHES (unique lowercase SHA-256 hashes, maximum 200)'));
    assert.ok(config.failedPrerequisites.includes('PAID_BETA_MAX_PACKS_PER_GUEST'));
    assert.ok(config.failedPrerequisites.includes('PAID_BETA_MAX_PACKS_TOTAL'));
    assert.equal(JSON.stringify(config).includes(hash), false);
    assert.equal(leaked.join('\n').includes(hash), false);
  } finally {
    console.error = original;
  }
});

test('staging paid identity is independent from origin configuration but enablement is exact', () => {
  const env = { ...STAGING, PAID_ORIGIN: 'https://wrong.example.test',
    PAID_PREPAID_ENABLED: '1' };
  const identity = resolvePaidIdentity(env);
  assert.equal(identity.origin, 'https://probe-staging.onrender.com');
  const config = loadPrepaidConfig(env, true);
  assert.equal(config.enabled, false);
  assert.deepEqual(config.identity, identity);
  assert.ok(config.failedPrerequisites.includes('PAID_ORIGIN (must match deployment identity)'));
});

test('requested prepaid mode without a resolved identity fails closed with a names-only reason', () => {
  const config = loadPrepaidConfig({ PAID_PREPAID_ENABLED: '1' });
  assert.equal(config.enabled, false);
  assert.equal(config.identity, null);
  assert.deepEqual(config.failedPrerequisites, ['deployment identity']);
});
