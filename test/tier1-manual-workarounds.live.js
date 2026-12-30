'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { openBudget } = require('../tools/guarded-census-budget');
const { NAMES, MAX_REQUESTS, validateEntry, createEvaluator } = require('../tools/tier1-manual-workarounds');

test('opt-in eight-source controls from Render staging egress only', {
  skip: process.env.PROBE_TIER1_LIVE !== '1',
}, async t => {
  // Reuse an existing private durable campaign budget; never reset it on reruns.
  const budget = openBudget(process.env.PROBE_TIER1_BUDGET);
  const run = createEvaluator({ budget });
  const manifest = JSON.parse(fs.readFileSync(process.env.PROBE_TIER1_MANIFEST, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.sources.length, 8);
  assert.equal(new Set(manifest.sources.map(entry => entry.source)).size, 8);
  assert.ok(manifest.sources.every(entry => NAMES.includes(entry.source)));
  manifest.sources.forEach(validateEntry);
  t.diagnostic(`Hard cap ${MAX_REQUESTS} requests including robots. 26 missing, not in scope, denominator incomplete.`);
  for (const entry of manifest.sources) {
    const result = await run(entry);
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.decision, 'stays manual');
  }
});
