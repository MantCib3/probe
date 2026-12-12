'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { planEviction, captureBytes, isExpired, CAPTURE_PER_ITEM_CAP_BYTES } =
  require('../lib/pin-persistence');

test('eviction picks oldest screenshots first and stops when it fits', () => {
  const records = [
    { url: 'a', screenshot: 'x'.repeat(100), metadata: {}, capturedAt: 1 },
    { url: 'b', screenshot: 'x'.repeat(100), metadata: {}, capturedAt: 2 },
    { url: 'c', screenshot: 'x'.repeat(100), metadata: {}, capturedAt: 3 },
  ].map(r => ({ ...r, bytes: captureBytes(r) }));
  assert.deepEqual(planEviction(records, 50, 320), ['a']);
  assert.deepEqual(planEviction(records, 0, 10000), []);
});
test('per-capture cap constant and expiry boundary', () => {
  assert.equal(CAPTURE_PER_ITEM_CAP_BYTES, 2 * 1024 * 1024);
  const now = Date.now();
  assert.equal(isExpired(now - 91 * 86400000, now), true);
  assert.equal(isExpired(now - 89 * 86400000, now), false);
});
