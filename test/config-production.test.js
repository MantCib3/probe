'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isProductionEnv, isStagingDeployment } = require('../lib/config');

test('production detection fails closed with no platform env vars', () => {
  assert.equal(isProductionEnv({}), true);
  assert.equal(isProductionEnv({ RAILWAY_ENVIRONMENT: 'production' }), true);
  assert.equal(isProductionEnv({ NODE_ENV: 'production' }), true);
  assert.equal(isProductionEnv({ RENDER: 'true' }), true);
});

test('dev behaviour requires an explicit opt-in', () => {
  assert.equal(isProductionEnv({ PROBE_DEV: '1' }), false);
  assert.equal(isProductionEnv({ NODE_ENV: 'development' }), false);
  assert.equal(isProductionEnv({ NODE_ENV: 'test' }), false);
  assert.equal(isProductionEnv({ PROBE_DEV: '0' }), true);
});

test('staging detection requires the flag and rejects conflicting identities', () => {
  assert.equal(isStagingDeployment({ NODE_ENV: 'development' }), false);
  assert.equal(isStagingDeployment({ NODE_ENV: 'development', PROBE_STAGING: '0' }), false);
  assert.equal(isStagingDeployment({ NODE_ENV: 'development', PROBE_STAGING: '1' }), true);
  assert.equal(isStagingDeployment({ PROBE_DEV: '1', PROBE_STAGING: '1' }), true);
  assert.equal(isStagingDeployment({ NODE_ENV: 'production', PROBE_STAGING: '1' }), false);
  assert.equal(isStagingDeployment({ PROBE_STAGING: '1' }), false);
  assert.equal(isStagingDeployment({ NODE_ENV: 'production', PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-staging' }), true);
  assert.equal(isStagingDeployment({ NODE_ENV: 'production', PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' }), true);
  assert.equal(isStagingDeployment({ NODE_ENV: 'production', PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-staging', PROBE_SERVICE_NAME: 'probe-staging' }), true);
  assert.equal(isStagingDeployment({ NODE_ENV: 'development', PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'production' }), false);
  assert.equal(isStagingDeployment({ NODE_ENV: 'development', PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'production' }), false);
  assert.equal(isStagingDeployment({ PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'probe-staging', PROBE_SERVICE_NAME: 'production' }), false);
  assert.equal(isStagingDeployment({ PROBE_STAGING: '1', RENDER_SERVICE_NAME: 'production', PROBE_SERVICE_NAME: 'probe-staging' }), false);
});
