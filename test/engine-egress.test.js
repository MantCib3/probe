'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compareFreeAndPaid } = require('../lib/engine-egress');

test('paid comparison is disabled by default and never calls either transport', async () => {
  let calls = 0;
  const result = await compareFreeAndPaid({
    controls: [{ id: 'control-1' }],
    freeTransport: async () => { calls++; },
    paidTransport: async () => { calls++; },
  });
  assert.deepEqual(result, { status: 'disabled', comparisons: [] });
  assert.equal(calls, 0);
});

test('enabled comparison is cap-bounded and only calls injected test transports', async () => {
  const calls = [];
  const result = await compareFreeAndPaid({
    enabled: true,
    approvedCap: 1,
    controls: [{ id: 'control-1' }, { id: 'control-2' }],
    freeTransport: async control => { calls.push(`free:${control.id}`); return { status: 'found' }; },
    paidTransport: async control => { calls.push(`paid:${control.id}`); return { status: 'unknown' }; },
  });
  assert.deepEqual(calls, ['free:control-1', 'paid:control-1']);
  assert.equal(result.comparisons.length, 1);
});
