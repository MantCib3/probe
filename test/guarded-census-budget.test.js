'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { initializeBudget, openBudget } = require('../tools/guarded-census-budget');

function fixture(t, limit = 1000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'census-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'budget.sqlite');
  initializeBudget(file, limit);
  return file;
}

function fixedClock() {
  return {
    wall: Date.now(),
    monotonic: Number(process.hrtime.bigint() / 1000000n),
  };
}

function reserveInChild(file, host, clock) {
  const modulePath = path.resolve(__dirname, '../tools/guarded-census-budget.js');
  const code = `try {
    const clock = process.argv[4] ? {
      now: () => Number(process.argv[4]),
      tick: () => Number(process.argv[5]),
      bootId: () => 'concurrency-test-boot',
    } : undefined;
    require(process.argv[1]).openBudget(process.argv[2], clock).reserve(process.argv[3]);
    process.stdout.write(JSON.stringify({ result: 'reserved' }));
  } catch (error) {
    const causes = [];
    for (let current = error; current && causes.length < 6; current = current.cause) {
      causes.push({ name: current.name, code: current.code || null, message: current.message });
    }
    process.stdout.write(JSON.stringify({ result: error.code || 'error', causes }));
  }`;
  return new Promise((resolve, reject) => {
    const args = ['-e', code, modulePath, file, host];
    if (clock) args.push(String(clock.wall), String(clock.monotonic));
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let stderr = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code !== 0) return reject(new Error(`Child closed with code ${code} (signal ${signal}); stdout=${output}; stderr=${stderr}`));
      try { resolve(JSON.parse(output)); }
      catch (error) { reject(new Error(`Child returned invalid result; stdout=${output}; stderr=${stderr}`, { cause: error })); }
    });
  });
}

test('campaign reservations survive reopening and cannot be reinitialized', t => {
  const file = fixture(t, 2);
  openBudget(file).reserve('a.example');
  openBudget(file).reserve('b.example');
  assert.throws(() => openBudget(file).reserve('c.example'), { code: 'staging_guard_request_cap' });
  assert.throws(() => initializeBudget(file, 1000), { code: 'EEXIST' });
});

test('hourly host and total limits use a rolling window and clock rollback fails closed', t => {
  const file = fixture(t);
  let time = 10_000_000;
  let monotonic = 100_000;
  const budget = openBudget(file, { now: () => time, tick: () => monotonic, bootId: () => 'boot-a' });
  for (let i = 0; i < 6; i++) budget.reserve('a.example');
  assert.throws(() => budget.reserve('a.example'), { code: 'staging_guard_request_cap' });
  for (let i = 0; i < 794; i++) budget.reserve(`host${i}.example`);
  assert.throws(() => budget.reserve('other.example'), { code: 'staging_guard_request_cap' });
  time--;
  assert.throws(() => budget.reserve('other.example'), { code: 'staging_guard_budget_unavailable' });
  time += 3_609_002;
  monotonic += 3_609_001;
  budget.reserve('a.example');
});

test('clock jumps and a changed boot identity hold reservations', t => {
  const file = fixture(t);
  let time = 10_000_000;
  let monotonic = 100_000;
  let boot = 'boot-a';
  const budget = openBudget(file, { now: () => time, tick: () => monotonic, bootId: () => boot });
  budget.reserve('a.example');
  time += 3_600_000;
  monotonic += 1_000;
  assert.throws(() => budget.reserve('a.example'), { code: 'staging_guard_budget_unavailable' });
  time -= 3_599_000;
  boot = 'boot-b';
  assert.throws(() => budget.reserve('a.example'), { code: 'staging_guard_budget_unavailable' });
});

test('missing, replaced, corrupt or unsafe budget files fail closed', t => {
  const file = fixture(t);
  const budget = openBudget(file);
  fs.renameSync(file, `${file}.old`);
  assert.throws(() => budget.reserve('a.example'), { code: 'staging_guard_budget_unavailable' });
  fs.writeFileSync(file, 'invalid', { mode: 0o600 });
  assert.throws(() => budget.reserve('a.example'), { code: 'staging_guard_budget_unavailable' });
  assert.throws(() => openBudget(file).reserve('a.example'), { code: 'staging_guard_budget_unavailable' });
  fs.chmodSync(file, 0o644);
  assert.throws(() => openBudget(file), /private/);
});

test('concurrent processes atomically share the same host cap', async t => {
  const file = fixture(t);
  const clock = fixedClock();
  const results = await Promise.all(Array.from({ length: 12 }, () => reserveInChild(file, 'shared.example', clock)));
  const outcomes = results.map(result => result.result);
  const unexpected = results.map((result, index) => ({ index, ...result }))
    .filter(result => !['reserved', 'staging_guard_request_cap'].includes(result.result));
  t.diagnostic(`host-cap child outcomes: ${JSON.stringify(outcomes)}`);
  if (unexpected.length) t.diagnostic(`unexpected child details: ${JSON.stringify(unexpected)}`);
  assert.equal(outcomes.filter(result => result === 'reserved').length, 6);
  assert.equal(outcomes.filter(result => result === 'staging_guard_request_cap').length, 6);
  assert.deepEqual(unexpected, []);
  assert.throws(() => openBudget(file, {
    now: () => clock.wall,
    tick: () => clock.monotonic,
    bootId: () => 'concurrency-test-boot',
  }).reserve('shared.example'), { code: 'staging_guard_request_cap' });
});

test('concurrent processes atomically share the lifetime campaign cap across hosts', async t => {
  const file = fixture(t, 3);
  const clock = fixedClock();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => reserveInChild(file, `host${i}.example`, clock)));
  const outcomes = results.map(result => result.result);
  assert.equal(outcomes.filter(result => result === 'reserved').length, 3);
  assert.equal(outcomes.filter(result => result === 'staging_guard_request_cap').length, 7);
  assert.deepEqual(results.filter(result => !['reserved', 'staging_guard_request_cap'].includes(result.result)), []);
});

test('the 1500-request campaign stops exactly at its limit under concurrent final reservations', async t => {
  const file = fixture(t, 1500);
  const clock = fixedClock();
  openBudget(file, {
    now: () => clock.wall,
    tick: () => clock.monotonic,
    bootId: () => 'concurrency-test-boot',
  }).reserve('initial.example');
  const db = new DatabaseSync(file);
  try {
    db.prepare(`WITH RECURSIVE prior(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM prior WHERE n < 1498)
      INSERT INTO reservations (host, reserved_at) SELECT 'previous.example', ? FROM prior`)
      .run(clock.wall - 7_200_000);
  } finally { db.close(); }
  assert.equal(openBudget(file).status().used, 1499);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveInChild(file, `final${i}.example`, clock)));
  const outcomes = results.map(result => result.result);
  assert.equal(outcomes.filter(result => result === 'reserved').length, 1);
  assert.equal(outcomes.filter(result => result === 'staging_guard_request_cap').length, 7);
  assert.deepEqual(results.filter(result => !['reserved', 'staging_guard_request_cap'].includes(result.result)), []);
  assert.deepEqual(openBudget(file).status(), { requestLimit: 1500, used: 1500, remaining: 0 });
});

test('a committed reservation remains spent after the reserving process is killed', async t => {
  const file = fixture(t, 1);
  const modulePath = path.resolve(__dirname, '../tools/guarded-census-budget.js');
  const code = `require(process.argv[1]).openBudget(process.argv[2]).reserve('a.example');
    process.stdout.write('committed');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', code, modulePath, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', resolve);
    child.once('exit', (code, signal) => reject(new Error(`Child exited early: ${code || signal}`)));
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  assert.throws(() => openBudget(file).reserve('b.example'), { code: 'staging_guard_request_cap' });
});
