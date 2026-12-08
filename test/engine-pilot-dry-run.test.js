'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

test('engine dry run completes with mocked tests and egress disabled', t => {
  const env = { ...process.env, PROBE_ENGINE_EGRESS_ENABLED: '0' };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['scripts/engine-pilot-dry-run.js'], {
    encoding: 'utf8', env, timeout: 600000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || 'Dry run failed');
  assert.match(result.stdout, /"status": "passed"/);
  assert.match(result.stdout, /"networkRequests": 0/);
  const count = result.stdout.match(/(?:#|\u2139) tests (\d+)/);
  assert.ok(count && Number(count[1]) > 0, 'Dry run must report mock test totals');
  t.diagnostic(`Engine dry-run mock tests: ${count[1]}`);
});
