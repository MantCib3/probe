'use strict';

const WEIGHTS = Object.freeze({
  activity: 10,
  hitRate: 25,
  lightChecks: 20,
  reliability: 15,
  latency: 10,
  metadata: 10,
  cost: 10,
});

function object(value, name, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new TypeError(`Unexpected ${name}.${key}`);
  }
}

function count(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

function pair(value, name, first, second) {
  object(value, name, [first, second]);
  const a = count(value[first], `${name}.${first}`);
  const b = count(value[second], `${name}.${second}`);
  if (!Number.isSafeInteger(a + b)) throw new TypeError(`${name} total is too large`);
  return [a, b];
}

function optional(value) {
  return value !== undefined && value !== null;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

// Scores summarize supplied observations only; they make no source lifecycle decisions.
function scoreSource(input) {
  object(input, 'input', ['activityUserCount', 'realSearches', 'lightChecks', 'reliability', 'metadata', 'cost']);
  const components = Object.fromEntries(Object.keys(WEIGHTS).map((key) => [key, null]));
  const samples = {};

  if (optional(input.activityUserCount)) {
    const users = count(input.activityUserCount, 'activityUserCount');
    components.activity = 100 * Math.min(1, Math.log1p(users) / Math.log1p(100000));
  }
  if (optional(input.realSearches)) {
    const [hits, misses] = pair(input.realSearches, 'realSearches', 'hits', 'misses');
    samples.realSearches = hits + misses;
    if (samples.realSearches) components.hitRate = 100 * hits / samples.realSearches;
  }
  if (optional(input.lightChecks)) {
    const [passed, failed] = pair(input.lightChecks, 'lightChecks', 'passed', 'failed');
    samples.lightChecks = passed + failed;
    if (samples.lightChecks) components.lightChecks = 100 * passed / samples.lightChecks;
  }
  if (optional(input.reliability)) {
    object(input.reliability, 'reliability', ['successes', 'failures', 'p95LatencyMs']);
    const successes = count(input.reliability.successes, 'reliability.successes');
    const failures = count(input.reliability.failures, 'reliability.failures');
    const total = successes + failures;
    if (!Number.isSafeInteger(total)) throw new TypeError('reliability total is too large');
    samples.requests = total;
    samples.successfulRequests = successes;
    if (total) components.reliability = 100 * successes / total;
    if (optional(input.reliability.p95LatencyMs)) {
      const latency = input.reliability.p95LatencyMs;
      if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0 || !successes) {
        throw new TypeError('reliability.p95LatencyMs requires a nonnegative finite value and successful requests');
      }
      components.latency = 100 * Math.max(0, Math.min(1, (10000 - latency) / 9000));
    }
  }
  if (optional(input.metadata)) {
    object(input.metadata, 'metadata', ['availableFields', 'knownFields']);
    const available = count(input.metadata.availableFields, 'metadata.availableFields');
    const known = count(input.metadata.knownFields, 'metadata.knownFields');
    if (available > known) throw new TypeError('metadata.availableFields cannot exceed knownFields');
    samples.metadataFields = known;
    if (known) components.metadata = 100 * available / known;
  }
  if (optional(input.cost)) {
    object(input.cost, 'cost', ['kind', 'usd', 'searches']);
    if (input.cost.kind === 'free') {
      if (input.cost.usd !== undefined || input.cost.searches !== undefined) {
        throw new TypeError('free cost must not include paid usage');
      }
      components.cost = 100;
    } else if (input.cost.kind === 'paid') {
      const usd = input.cost.usd;
      const searches = count(input.cost.searches, 'cost.searches');
      if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0 || (!searches && usd !== 0)) {
        throw new TypeError('cost.usd must be nonnegative and finite with paid searches');
      }
      samples.paidSearches = searches;
      if (searches) components.cost = 100 * Math.max(0, 1 - usd / searches / 0.01);
    } else {
      throw new TypeError('cost.kind must be free or paid');
    }
  }

  let weighted = 0;
  let observedWeight = 0;
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    if (components[key] !== null) {
      weighted += components[key] * weight;
      observedWeight += weight;
      components[key] = round(components[key]);
    }
  }
  return {
    score: observedWeight ? round(weighted / observedWeight) : null,
    coverage: observedWeight,
    components,
    samples,
  };
}

module.exports = { scoreSource };
