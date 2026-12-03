'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runPaidPilot, PILOT_ID, PILOT_SOURCES, CONFIRMATION } = require('../lib/billing/paid-pilot');

const sites = [...PILOT_SOURCES.map(name => ({ name, url: `https://${name.replace(/[^a-z]/gi, '').toLowerCase()}.example/{}`, undetectable: true })),
  { name: 'Other', url: 'https://other.example/{}', undetectable: true }];
function attempts() {
  const list = [];
  for (let i = 0; i < 15; i++) list.push({ label: `row-${i + 2}`, source: PILOT_SOURCES[i % 13], username: `user${i}`, expected: 'found' });
  for (let i = 0; i < 5; i++) list.push({ label: `control-${i + 1}`, source: PILOT_SOURCES[i], username: `Zq${i}x7Lm2Pw9Rt4Vb`, expected: 'not_found' });
  return list;
}
function fixture() {
  let guest = false;
  const jobs = [];
  const client = { async query(sql, values) {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql === 'SELECT id FROM probe_billing.guests WHERE id=$1') return { rowCount: guest ? 1 : 0, rows: [] };
    if (sql.includes('INSERT INTO probe_billing.guests')) { assert.equal(values[0], PILOT_ID); assert.match(sql, /,0\)/); guest = true; }
    if (sql.includes('INSERT INTO probe_billing.jobs')) {
      assert.match(sql, /'cancelled'/);
      jobs.push({ id: values[0], source: values[2], username: values[3], target_url: values[4], rate: JSON.parse(values[5]) });
    }
    if (sql.includes('INSERT INTO probe_billing.attempts')) jobs.at(-1).attempt = { id: values[0], state: 'started' };
    if (sql.includes("AND a.state='started'")) {
      return { rows: jobs.filter(job => job.attempt.state === 'started').slice(0, values[2])
        .map(job => ({ ...job, attempt_id: job.attempt.id })) };
    }
    if (sql.includes("SET state='dispatched'")) {
      const job = jobs.find(item => item.attempt.id === values[0]);
      if (job.attempt.state !== 'started') return { rowCount: 0, rows: [] };
      job.attempt.state = 'dispatched';
      return { rowCount: 1, rows: [{ id: values[0] }] };
    }
    if (sql.includes('SET state=$2,provider_status')) jobs.find(item => item.attempt.id === values[0]).attempt.state = values[1];
    if (sql.includes('SELECT j.source,j.rate')) {
      return { rows: jobs.map(job => ({ source: job.source, rate: job.rate, attempt_state: job.attempt.state, username: job.username })) };
    }
    return { rows: [], rowCount: 1 };
  }, release() {} };
  return { pool: { connect: async () => client, query: (sql, values) => client.query(sql, values) }, jobs };
}
const start = limit => ({ action: 'start', confirmation: CONFIRMATION, limit, attempts: attempts() });

test('paid pilot dispatches at most 20 HTTP attempts in steps, once, without retries or handles in status', async () => {
  const { pool, jobs } = fixture();
  let calls = 0;
  const execute = async (job, site, key, fetchImpl, dns, authorize) => {
    await authorize();
    await assert.rejects(authorize(), /already_dispatched/);
    calls++;
    assert.equal(job.rate.mode, 'http');
    assert.deepEqual(job.rate.hosts, [new URL(job.target_url).hostname]);
    return { state: 'response', providerStatus: 200, targetStatus: 200, result: { status: 'found', reasonCodes: [] } };
  };
  const first = await runPaidPilot(pool, sites, 'fixture', start(1), execute);
  assert.equal(calls, 1);
  assert.equal(jobs.length, 20);
  assert.equal(JSON.stringify(first).includes('user0'), false);
  await assert.rejects(runPaidPilot(pool, sites, 'fixture', start(20), execute), /already_started_no_retries/);
  await runPaidPilot(pool, sites, 'fixture', { action: 'continue', confirmation: CONFIRMATION, limit: 20 }, execute);
  assert.equal(calls, 20);
  await runPaidPilot(pool, sites, 'fixture', { action: 'continue', confirmation: CONFIRMATION, limit: 20 }, execute);
  assert.equal(calls, 20);
});
test('paid pilot stops on provider account failures', async () => {
  const { pool } = fixture();
  let calls = 0;
  const execute = async (job, site, key, fetchImpl, dns, authorize) => {
    await authorize(); calls++;
    return { state: 'provider_error', providerStatus: 401, result: { status: 'unknown' } };
  };
  await assert.rejects(runPaidPilot(pool, sites, 'fixture', start(20), execute), /provider_stopped/);
  assert.equal(calls, 1);
});
test('paid pilot admits only the pilot sources and the fixed 15+5 plan', async () => {
  const { pool } = fixture();
  const reject = (input, pattern) => assert.rejects(runPaidPilot(pool, sites, 'fixture', input, async () => assert.fail()), pattern);
  const variant = change => { const input = start(20); change(input.attempts); return input; };
  await reject(variant(list => { list[0].source = 'Other'; }), /plan_invalid/);
  await reject(variant(list => { list.pop(); }), /plan_invalid/);
  await reject(variant(list => { list[19].username = 'short'; }), /plan_invalid/);
  await reject(variant(list => { list[0].label = 'alice'; }), /plan_invalid/);
  await reject(variant(list => { list[1].source = list[0].source; list[2].source = list[0].source; list[3].source = list[0].source; }), /plan_invalid/);
  await reject(variant(list => { list[0].url = 'https://evil.example'; }), /plan_invalid/);
  for (const input of [{ ...start(20), limit: 21 }, { ...start(20), confirmation: 'x' }, { ...start(20), mode: 'browser' }]) {
    await reject(input, /confirmation_required/);
  }
  await reject({ action: 'continue', confirmation: CONFIRMATION, limit: 1 }, /not_started/);
});
