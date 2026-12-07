'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { operatorRun: runAdmission } = require('../lib/engine-pilot-admission');
const { operatorRun: runBattery } = require('../scripts/engine-pilot-run');

const ENABLED = process.env.PROBE_ENGINE_RUN_LIVE_TESTS === '1' &&
  process.env.PROBE_ENGINE_LIVE_TEST_CONFIRMATION === 'I AUTHORIZE GUARDED PUBLIC GET TESTS';
const STEP = process.env.PROBE_ENGINE_LIVE_TEST_STEP;

function requiredValue(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in the private operator environment before opting into live tests`);
  return value;
}

async function confirmed(prompt, expected) {
  if (!prompt.includes(expected)) throw new Error('Live test confirmation prompt did not match');
  return expected;
}

test('LIVE B1 operator round uses the configured local free path', { skip: !ENABLED || STEP !== 'B1' }, async () => {
  const result = await runBattery('B1', requiredValue('PROBE_ENGINE_B1_LIVE_MANIFEST'),
    process.env, prompt => confirmed(prompt, 'RUN B1'));
  assert.ok(['round_complete', 'complete'].includes(result.status));
  assert.equal(result.networkPath, 'local');
  assert.equal(result.egressPath, 'free');
});

test('LIVE B2 operator round uses the configured production free path', { skip: !ENABLED || STEP !== 'B2' }, async () => {
  const result = await runBattery('B2', requiredValue('PROBE_ENGINE_B2_LIVE_MANIFEST'),
    process.env, prompt => confirmed(prompt, 'RUN B2'));
  assert.ok(['round_complete', 'complete'].includes(result.status));
  assert.equal(result.networkPath, 'production');
  assert.equal(result.egressPath, 'free');
});

test('LIVE C screens and runs one candidate step within its selected batch', { skip: !ENABLED || STEP !== 'C' }, async () => {
  const batch = requiredValue('PROBE_ENGINE_C_LIVE_BATCH');
  const cap = batch === 'small' ? 600 : batch === 'full' ? 1500 : 0;
  assert.ok(cap, 'C batch must be small or full');
  const result = await runAdmission(
    batch,
    requiredValue('PROBE_ENGINE_C_LIVE_MANIFEST'),
    requiredValue('PROBE_ENGINE_C_LIVE_CANDIDATE'),
    process.env,
    prompt => confirmed(prompt, `GO C ${batch.toUpperCase()} (${cap})`),
  );
  assert.ok(['round_complete', 'passed'].includes(result.status));
  assert.equal(result.admissionUpdated, false);
});
