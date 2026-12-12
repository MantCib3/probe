'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { scoreSource } = require('../lib/source-score');

test('scores all observed dimensions without changing input or making lifecycle decisions', () => {
  const input = {
    activityUserCount: 100000,
    realSearches: { hits: 30, misses: 70 },
    lightChecks: { passed: 8, failed: 2 },
    reliability: { successes: 90, failures: 10, p95LatencyMs: 5500 },
    metadata: { availableFields: 3, knownFields: 4 },
    cost: { kind: 'paid', usd: 0.5, searches: 100 },
  };
  const original = structuredClone(input);
  const result = scoreSource(input);
  assert.deepEqual(input, original);
  assert.deepEqual(result, {
    score: 64.5,
    coverage: 100,
    components: { activity: 100, hitRate: 30, lightChecks: 80, reliability: 90, latency: 50, metadata: 75, cost: 50 },
    samples: { realSearches: 100, lightChecks: 10, requests: 100, successfulRequests: 90, metadataFields: 4, paidSearches: 100 },
  });
});

test('missing and empty evidence is excluded, while observed zero is not', () => {
  assert.equal(scoreSource({}).score, null);
  assert.equal(scoreSource({}).coverage, 0);
  const result = scoreSource({
    activityUserCount: 0,
    realSearches: { hits: 0, misses: 0 },
    lightChecks: { passed: 0, failed: 0 },
    reliability: { successes: 0, failures: 0 },
    metadata: { availableFields: 0, knownFields: 0 },
    cost: { kind: 'paid', usd: 0, searches: 0 },
  });
  assert.equal(result.score, 0);
  assert.equal(result.coverage, 10);
  assert.equal(result.components.hitRate, null);
  assert.equal(result.components.cost, null);
  assert.equal(result.samples.realSearches, 0);
  assert.equal(scoreSource({ realSearches: { hits: 0, misses: 10 } }).score, 0);
  assert.equal(scoreSource({ cost: { kind: 'free' } }).score, 100);
});

test('latency, failure, cost and activity scores are bounded and respond to observations', () => {
  const fast = scoreSource({
    activityUserCount: 1000000,
    reliability: { successes: 10, failures: 0, p95LatencyMs: 0 },
    cost: { kind: 'paid', usd: 0, searches: 10 },
  });
  const slow = scoreSource({
    activityUserCount: 1,
    reliability: { successes: 1, failures: 9, p95LatencyMs: 20000 },
    cost: { kind: 'paid', usd: 20, searches: 10 },
  });
  assert.equal(fast.score, 100);
  assert.equal(slow.components.latency, 0);
  assert.equal(slow.components.reliability, 10);
  assert.equal(slow.components.cost, 0);
  assert.ok(slow.score < fast.score);
});

test('rejects malformed, inconsistent, and unrecognized observations', () => {
  for (const input of [
    null, [], { unexpected: 1 }, { activityUserCount: -1 }, { activityUserCount: 1.5 },
    { realSearches: { hits: 1, misses: '2' } },
    { realSearches: { hits: Number.MAX_SAFE_INTEGER, misses: 1 } },
    { lightChecks: { passed: 1, failed: 0, extra: 1 } },
    { reliability: { successes: 0, failures: 1, p95LatencyMs: 1 } },
    { reliability: { successes: 1, failures: 0, p95LatencyMs: Infinity } },
    { metadata: { availableFields: 2, knownFields: 1 } },
    { cost: { kind: 'paid', usd: -1, searches: 1 } },
    { cost: { kind: 'paid', usd: 1, searches: 0 } },
    { cost: { kind: 'free', usd: 0 } }, { cost: { kind: 'other' } },
  ]) {
    assert.throws(() => scoreSource(input), TypeError);
  }
});
