'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isProductionEnv } = require('../lib/config');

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
