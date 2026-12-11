'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertUnusedAttempts } = require('../tools/guard-census-attempt');

const env = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_ID: '42',
  GITHUB_REPOSITORY: 'owner/repo', GH_TOKEN: 'fixture' };
const skipped = attempt => ({ run_id: 42, run_attempt: attempt, status: 'completed',
  conclusion: 'skipped', steps: [] });
const response = payload => ({ ok: true, json: async () => payload });

test('approval rerun is allowed only after empty or entirely skipped attempts', async () => {
  const urls = [];
  await assertUnusedAttempts({ env: { ...env, GITHUB_RUN_ATTEMPT: '3' },
    fetchImpl: async url => {
      urls.push(url);
      return response(url.includes('/attempts/1/') ? { total_count: 0, jobs: [] }
        : { total_count: 1, jobs: [skipped(2)] });
    } });
  assert.equal(urls.length, 2);
});

test('prior execution or uncertain job metadata refuses reruns', async () => {
  for (const changes of [
    { steps: [{ name: 'Checkout', status: 'completed' }] }, { conclusion: 'success' },
    { status: 'in_progress' }, { steps: undefined }, { run_attempt: 2 }, { run_id: 99 },
  ]) {
    await assert.rejects(assertUnusedAttempts({ env,
      fetchImpl: async () => response({ total_count: 1, jobs: [{ ...skipped(1), ...changes }] }) }),
    /never retry/);
  }
});

test('missing permissions and incomplete responses fail closed', async () => {
  await assert.rejects(assertUnusedAttempts({ env: { ...env, GH_TOKEN: '' } }), /Cannot verify/);
  await assert.rejects(assertUnusedAttempts({ env, fetchImpl: async () => ({ ok: false }) }), /unavailable/);
  await assert.rejects(assertUnusedAttempts({ env, fetchImpl: async () => response({ total_count: 1, jobs: [] }) }),
    /Incomplete/);
  await assert.rejects(assertUnusedAttempts({ env, fetchImpl: async () => response({ jobs: [] }) }), /Invalid/);
});

test('all pages of all attempts are checked before permitting approval', async () => {
  let calls = 0;
  await assert.rejects(assertUnusedAttempts({ env, fetchImpl: async () => {
    calls++;
    return response(calls === 1 ? { total_count: 101, jobs: Array.from({ length: 100 }, () => skipped(1)) }
      : { total_count: 101, jobs: [{ ...skipped(1), steps: [{ name: 'Run census' }] }] });
  } }), /never retry/);
  assert.equal(calls, 2);
});

test('first attempts require no history, but invalid or missing Actions identity is refused', async () => {
  await assertUnusedAttempts({ env: { ...env, GITHUB_RUN_ATTEMPT: '1' },
    fetchImpl: async () => assert.fail('must not fetch') });
  await assert.rejects(assertUnusedAttempts({ env: { ...env, GITHUB_RUN_ATTEMPT: 'invalid' } }), /Invalid/);
  await assert.rejects(assertUnusedAttempts({ env: { ...env, GITHUB_RUN_ATTEMPT: '' } }), /Missing/);
});
