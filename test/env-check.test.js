'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkEnvironment } = require('../scripts/env-check');
const { deploymentIdentity } = require('../lib/deployment-identity');
const { publicConfig } = require('../server');

test('environment checklist detects missing, typo and forbidden names only', () => {
  const names = ['NODE_ENV', 'NODE_VERSION', 'TRUST_PROXY', 'TURNSTILE_SECRET',
    'RESEND_API_KEY', 'RESEND_FROM', 'RESEND_TO'];
  assert.deepEqual(checkEnvironment('production', names), { missing: [], typos: [], forbidden: [] });
  const result = checkEnvironment('production', [...names, 'CF_FRONTEND', 'PAID_ENABLED', 'DATABASE_URL']);
  assert.deepEqual(result.typos, ['CF_FRONTEND']);
  assert.deepEqual(result.forbidden, ['DATABASE_URL', 'PAID_ENABLED']);
  assert.deepEqual(checkEnvironment('staging', names).missing,
    ['PROBE_STAGING', 'STAGING_PROBE_KEY', 'LAB_VIEW_PASSWORD']);
  assert.throws(() => checkEnvironment('unknown', names), /production or staging/);
});

test('deployment identity prefers Render and otherwise reports Railway or local', () => {
  assert.deepEqual(deploymentIdentity({}), { commit: null, provider: 'local' });
  assert.deepEqual(deploymentIdentity({ RAILWAY_SERVICE_NAME: 'service', RAILWAY_GIT_COMMIT_SHA: 'railway' }),
    { commit: 'railway', provider: 'railway' });
  assert.deepEqual(deploymentIdentity({ RENDER: '1', RENDER_GIT_COMMIT: 'render', RAILWAY_GIT_COMMIT_SHA: 'railway' }),
    { commit: 'render', provider: 'render' });
  assert.equal(deploymentIdentity({ RAILWAY_ENVIRONMENT_NAME: 'staging' }).provider, 'railway');
});

test('public config exposes only the configured sitekey or production fallback', () => {
  assert.deepEqual(publicConfig({ TURNSTILE_SITEKEY: 'test-sitekey', TURNSTILE_SECRET: 'not-public' }),
    { turnstileSitekey: 'test-sitekey', recursiveExpansionEnabled: false, authoredActivityEnabled: false });
  assert.deepEqual(publicConfig({}), { turnstileSitekey: '0x4AAAAAADFTcr011fUWBkXS',
    recursiveExpansionEnabled: false, authoredActivityEnabled: false });
  assert.equal(publicConfig({ PROBE_STAGING: '1' }).authoredActivityEnabled, true);
  assert.equal(publicConfig({ PROBE_STAGING: '1' }).archiveTraceEnabled, true);
  assert.equal(publicConfig({ PROBE_DEV: '1', PROBE_STAGING: '1' }).eliteAccessEnabled, false);
  assert.equal(publicConfig({ NODE_ENV: 'production', PROBE_STAGING: '1',
    DATABASE_URL: 'postgres://fixture', STAGING_PROBE_KEY: 's'.repeat(40) }).eliteAccessEnabled, undefined);
  assert.equal(publicConfig({ NODE_ENV: 'production', PROBE_STAGING: '1',
    PROBE_SERVICE_NAME: 'probe-staging', DATABASE_URL: 'postgres://fixture',
    STAGING_PROBE_KEY: 's'.repeat(40) }).eliteAccessEnabled, true);
});
