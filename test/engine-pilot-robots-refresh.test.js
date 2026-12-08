'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { opaqueHostKey } = require('../lib/engine-ledger');
const { refreshCapacity } = require('../scripts/engine-pilot-robots-refresh');

test('B1 robots refresh preserves the request budget for refresh, round, and one retry', () => {
  const now = Date.parse('2026-12-07T00:00:00.000Z');
  const instance = { id: 'candidate-one', baseUrl: 'https://forum.invalid' };
  const hostKey = opaqueHostKey('forum.invalid');
  const makeAttempts = count => Array.from({ length: count }, (_, index) => ({
    eventType: 'attempt',
    instanceId: instance.id,
    hostKey,
    batchId: index < 3 ? 'phase4-b1' : undefined,
    timestamp: new Date(now - 1000 * (count - index)).toISOString(),
  }));

  const insufficient = refreshCapacity(makeAttempts(29), instance, 60, 9, now);
  assert.equal(insufficient.hostHeadroom, 6);
  assert.equal(insufficient.canRun, false);

  const sufficient = refreshCapacity(makeAttempts(26), instance, 60, 9, now);
  assert.equal(sufficient.hostHeadroom, 9);
  assert.equal(sufficient.canRun, true);
});
