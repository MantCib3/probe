'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecursiveBudget, MAX_REQUESTS, MAX_REQUESTS_PER_HOST } = require('../lib/recursive-budget');

test('recursive request budget enforces global and normalized per-host limits', () => {
  const budget = createRecursiveBudget({ requests: 3, perHost: 2 });
  budget.reserve('https://Example.test/first');
  budget.reserve('https://example.test../redirect');
  assert.throws(() => budget.reserve('https://example.test/retry'), { code: 'host_budget_exhausted' });
  budget.reserve('https://other.test/');
  assert.throws(() => budget.reserve('https://third.test/'), { code: 'budget_exhausted' });
  assert.deepEqual(budget.snapshot(), { used: 3, requests: 3, perHost: 2,
    hosts: { 'example.test': 2, 'other.test': 1 } });
});

test('recursive request budget rejects invalid limits, unsafe URLs and cancelled requests', () => {
  for (const options of [{ requests: 0, perHost: 1 }, { requests: MAX_REQUESTS + 1, perHost: 1 },
    { requests: 1, perHost: MAX_REQUESTS_PER_HOST + 1 }, { requests: 1.5, perHost: 1 }]) {
    assert.throws(() => createRecursiveBudget(options), RangeError);
  }
  const budget = createRecursiveBudget({ requests: 2, perHost: 1 });
  for (const url of ['file:///tmp/x', 'http://127.0.0.1/', 'http://localhost../',
    'https://foo.local../', 'https://foo.internal../', '******example.test/']) {
    assert.throws(() => budget.reserve(url), TypeError);
  }
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => budget.reserve('https://example.test/', controller.signal), { code: 'cancelled' });
  assert.equal(budget.snapshot().used, 0);
});

test('scan request guard charges at send time, including cancellation while queued', () => {
  const budget = createRecursiveBudget({ requests: 1, perHost: 1 });
  const controller = new AbortController();
  const cancelled = budget.guard({ url: 'https://example.test/', signal: controller.signal });
  controller.abort();
  assert.throws(cancelled, { code: 'cancelled' });
  assert.equal(budget.snapshot().used, 0);
  const send = budget.guard({ url: 'https://example.test/' });
  send();
  assert.throws(send, { code: 'budget_exhausted' });
});
