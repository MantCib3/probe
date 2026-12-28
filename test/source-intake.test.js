'use strict';

// Gate tests for tools/source-intake. Every test runs on a temporary copy of
// sites.json and the published count files, never the real catalog, and
// drives the real probe engine against a local fixture server.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, before, after } = require('node:test');
const netGuard = require('../lib/net-guard');
const intake = require('../tools/source-intake/intake');

const REPO = path.join(__dirname, '..');
const COPIED = ['sites.json', 'index.html', 'script.js', 'script.min.js', 'llms.txt', 'package.json', 'roadmap.html',
  'blog/index.html', 'blog/maintaining-a-source-catalog.html', 'engine-sites.json', 'engine-templates.json',
  'lib/engine-battery.js', 'lib/engine-catalog.js', 'lib/engine-robots.js', 'lib/source-counts.js',
  'docs/testing/battery-v1.md'];
const HOUR = 60 * 60 * 1000;
const PROFILE = '<p data-fixture-profile="1">Profile</p>';
const EXISTING = new Set(['alice', 'bobby']);

let server; let base; let flakyRun = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const [, kind, user] = req.url.split('/');
    const exists = EXISTING.has(user);
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'text/html' }); res.end(body); };
    if (kind === 'soft404') return send(200, '<html><title>Member</title><p>Welcome to the site</p></html>');
    if (kind === 'flaky') return exists || flakyRun >= 2 ? send(200, PROFILE) : send(404, 'gone');
    if (kind === 'blocked') return exists ? send(200, PROFILE) : send(403, '<title>Just a moment...</title>');
    if (kind === 'happy') return exists ? send(200, PROFILE) : send(404, 'gone');
    return send(404, 'gone');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  netGuard.setTestHostAllowlist(['127.0.0.1']);
});

after(() => {
  netGuard.setTestHostAllowlist([]);
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  return new Promise(resolve => server.close(resolve));
});

const roots = [];
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-intake-'));
  roots.push(root);
  for (const file of COPIED) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(REPO, file), path.join(root, file));
  }
  return root;
}

function clock() {
  let t = Date.parse('2026-12-03T00:00:00Z');
  return { now: () => t, advance: ms => { t += ms; } };
}

const fixture = (kind, signal = { expectedStatus: 200, positiveMsg: 'data-fixture-profile="1"' }) => ({
  proposedBy: 'gate-test',
  positiveControls: ['alice', 'bobby'],
  fields: { name: `Fixture ${kind}`, url: `${base}/${kind}/{}`, urlMain: base, category: 'test', checkMethod: 'message', ...signal },
});

async function runAll(root, id, c, runs = 3) {
  const out = [];
  for (let i = 0; i < runs; i++) {
    if (i) c.advance(HOUR);
    out.push(await intake.test({ root, id, now: c.now, sleep: async () => {}, egress: 'gate-test' }));
  }
  return out;
}

const refusal = pattern => error => error instanceof intake.IntakeError && pattern.test(error.message);

test('gate 1: add with no approval is refused', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('happy'), now: c.now });
  assert.throws(() => intake.add({ root, id: candidate.id, now: c.now }), refusal(/not approved/));
  await runAll(root, candidate.id, c);
  assert.equal(intake.status(intake.loadQueue(intake.paths(root)).candidates[0]), 'passed_awaiting_approval');
  assert.throws(() => intake.add({ root, id: candidate.id, now: c.now }), refusal(/not approved/));
  t.diagnostic('add before approval: REFUSED (twice: untested, and tested-but-unapproved)');
});

test('gate 2: approval with no (or incomplete) test evidence is refused', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('happy'), now: c.now });
  const confirm = candidate.hash.slice(0, 12);
  assert.throws(() => intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm, now: c.now }),
    refusal(/no test evidence/));
  await runAll(root, candidate.id, c, 1);
  assert.throws(() => intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm, now: c.now }),
    refusal(/in_progress \(1\/3 runs\)/));
  c.advance(HOUR - 60000);
  await assert.rejects(intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} }), refusal(/at least 1 hour/));
  t.diagnostic('approve with 0 runs: REFUSED; with 1/3 runs: REFUSED; run 2 inside the hour: REFUSED');
});

test('gate 3: editing after testing voids the evidence; approve and add are refused', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('happy'), now: c.now });
  await runAll(root, candidate.id, c);
  const approved = intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm: candidate.hash.slice(0, 12), now: c.now });
  assert.equal(approved.decision.decision, 'approved');

  // Edit through the intake: the decision is voided and approval needs new evidence.
  const edited = intake.edit({ root, id: candidate.id, fields: { positiveMsg: 'Profile' }, now: c.now });
  assert.notEqual(edited.hash, candidate.hash);
  assert.equal(intake.status(edited), 'proposed');
  assert.throws(() => intake.add({ root, id: candidate.id, now: c.now }), refusal(/not approved/));
  assert.throws(() => intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm: edited.hash.slice(0, 12), now: c.now }),
    refusal(/no test evidence/));

  // Edit behind the intake's back after approval: add recomputes the hash and refuses.
  const root2 = tempRoot(); const c2 = clock();
  const second = intake.propose({ root: root2, input: fixture('happy'), now: c2.now });
  await runAll(root2, second.id, c2);
  intake.decide({ root: root2, id: second.id, decision: 'approved', approver: 'No', confirm: second.hash.slice(0, 12), now: c2.now });
  const file = intake.paths(root2).candidates;
  const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
  queue.candidates[0].fields.positiveMsg = 'Profile';
  fs.writeFileSync(file, JSON.stringify(queue));
  assert.throws(() => intake.add({ root: root2, id: second.id, now: c2.now }), refusal(/hash does not match/));
  assert.equal(fs.readFileSync(path.join(root2, 'sites.json'), 'utf8'), fs.readFileSync(path.join(REPO, 'sites.json'), 'utf8'));
  t.diagnostic('edit via intake: approval voided, approve REFUSED, add REFUSED; hand-edit after approval: add REFUSED (hash mismatch), catalog untouched');
});

test('gate 4: soft-404 fixture fails the negative control and can only go manual-only', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('soft404', { checkMethod: 'status_code' }), now: c.now });
  const { run, attempt } = await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  const negatives = run.checks.filter(check => check.role === 'negative');
  assert.equal(run.pass, false);
  assert.ok(negatives.every(check => check.verdict === 'found' && !check.pass), JSON.stringify(negatives));
  assert.equal(attempt.result, 'failed');
  t.diagnostic(`soft-404 fixture: ${run.checks.length} checks, ${negatives.length} negative controls misclassified as found`);

  c.advance(HOUR);
  await assert.rejects(intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} }), refusal(/already failed; no retries/));
  assert.throws(() => intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm: candidate.hash.slice(0, 12), now: c.now }),
    refusal(/signal failed/));
  const manual = intake.markManualOnly({ root, id: candidate.id, reason: 'every username returns 200 (soft 404)', now: c.now });
  assert.equal(manual.fields.undetectable, true);
  assert.equal(intake.status(manual), 'manual_only_awaiting_approval');
  t.diagnostic('soft-404: signal FAILED (negatives read as found); retry REFUSED; approve REFUSED; only manual-only remains');
});

test('gate 5: flaky fixture fails repeatability', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('flaky'), now: c.now });
  flakyRun = 0;
  const first = await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  flakyRun = 1; c.advance(HOUR);
  const second = await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  flakyRun = 2; c.advance(HOUR);
  const third = await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  assert.deepEqual([first.run.pass, second.run.pass, third.run.pass], [true, true, false]);
  assert.equal(third.attempt.result, 'failed');
  t.diagnostic(`runs: ${[first, second, third].map(r => (r.run.pass ? 'pass' : 'FAIL')).join(', ')} -> signal ${third.attempt.result}`);
});

test('gate 6: blocked negative control is recorded as blocked, never not_found, and fails the signal', async t => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('blocked'), now: c.now });
  const { run, attempt } = await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  const negatives = run.checks.filter(check => check.role === 'negative');
  assert.ok(negatives.every(check => check.verdict === 'blocked' && check.httpStatus === 403 && !check.pass));
  assert.equal(attempt.result, 'failed');
  t.diagnostic(`blocked fixture: ${negatives.length} negative controls blocked (HTTP 403)`);
});

test('gate 7: happy path propose -> test x3 -> approve -> add on a temp catalog', async t => {
  const root = tempRoot(); const c = clock();
  const original = fs.readFileSync(path.join(root, 'sites.json'), 'utf8');
  const candidate = intake.propose({ root, input: fixture('happy'), now: c.now });
  const runs = await runAll(root, candidate.id, c);
  assert.deepEqual(runs.map(r => r.run.pass), [true, true, true]);
  const screen = intake.approvalScreen(intake.loadQueue(intake.paths(root)).candidates[0]);
  assert.match(screen.productionReachability, /UNVERIFIED/);
  intake.decide({ root, id: candidate.id, decision: 'approved', approver: 'No', confirm: candidate.hash.slice(0, 12), now: c.now });
  const { entry, counts } = intake.add({ root, id: candidate.id, now: c.now });

  const after = fs.readFileSync(path.join(root, 'sites.json'), 'utf8');
  const catalog = JSON.parse(after);
  const before = JSON.parse(original);
  assert.ok(after.startsWith(original.replace(/\n\]\n$/, '')), 'existing bytes are an untouched prefix');
  assert.deepEqual(catalog.slice(0, before.length), before);
  assert.deepEqual(catalog[catalog.length - 1], entry);
  assert.ok(!entry.defunct && !entry.undetectable);
  const active = catalog.filter(site => !site.defunct).length;
  const manual = before.filter(site => !site.defunct && site.undetectable).length;
  assert.equal(active, before.filter(site => !site.defunct).length + 1);
  assert.ok(fs.readFileSync(path.join(root, 'index.html'), 'utf8').includes(`<span id="siteCount">${active - manual}</span>`));
  const controls = JSON.parse(fs.readFileSync(intake.paths(root).controls, 'utf8'));
  assert.deepEqual(controls.sources[candidate.id].controls.positive, ['alice', 'bobby']);
  const publicQueue = fs.readFileSync(intake.paths(root).candidates, 'utf8');
  assert.doesNotMatch(publicQueue, /\b(?:alice|bobby)\b/i);
  assert.equal(fs.statSync(intake.paths(root).controls).mode & 0o077, 0);
  assert.throws(() => intake.propose({ root, input: fixture('happy'), now: c.now }), refusal(/active_duplicate/));

  // The unmodified repo count test, run against the temp catalog.
  fs.mkdirSync(path.join(root, 'test'));
  fs.copyFileSync(path.join(__dirname, 'source-count.test.js'), path.join(root, 'test', 'source-count.test.js'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'sync-counts.js'), path.join(root, 'scripts', 'sync-counts.js'));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const counted = spawnSync(process.execPath, ['--test', path.join(root, 'test', 'source-count.test.js')], { encoding: 'utf8', env });
  assert.equal(counted.status, 0, counted.stdout + counted.stderr);
  assert.match(counted.stdout, new RegExp(`${active} total, ${active - manual} automatic, ${manual} manual`));
  t.diagnostic(`source-count.test.js on the temp catalog: exit ${counted.status}, ${(counted.stdout.match(/ℹ pass \d+/) || [''])[0]}`);
  t.diagnostic(`added "${entry.name}" as entry ${catalog.length}; active ${active}; ${counts}`);
});

test('legacy migration removes controls from public state and requires control rotation', async () => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('happy'), now: c.now });
  await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {}, probe: async (_site, username) => ({
    status: ['alice', 'bobby'].includes(username) ? 'found' : 'not_found',
    statusCode: ['alice', 'bobby'].includes(username) ? 200 : 404,
  }) });
  const p = intake.paths(root);
  const legacy = intake.loadQueue(p);
  fs.writeFileSync(p.legacyCandidates, JSON.stringify(legacy));
  fs.rmSync(p.candidates);
  fs.rmSync(p.controls);

  const migrated = intake.migratePrivateControls({ root, now: c.now });
  assert.deepEqual(migrated, { candidates: 1, positiveCount: 2, negativeCount: 2, attemptCount: 1, runCount: 1, checkCount: 4 });
  assert.equal(fs.existsSync(p.legacyCandidates), false);
  const publicQueue = fs.readFileSync(p.candidates, 'utf8');
  assert.doesNotMatch(publicQueue, /\b(?:alice|bobby)\b/i);
  const migratedCandidate = intake.loadQueue(p).candidates[0];
  assert.equal(migratedCandidate.controlsExposure, 'previously_public');
  await assert.rejects(intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} }),
    refusal(/previously public; rotate/));
  assert.throws(() => intake.markManualOnly({ root, id: candidate.id, reason: 'failed signal', now: c.now }),
    refusal(/previously public; rotate/));

  intake.rotateControls({ root, id: candidate.id, positiveControls: ['carol', 'david'], now: c.now });
  const rotated = intake.loadQueue(p).candidates[0];
  assert.equal(rotated.controlsExposure, 'private_local');
  assert.deepEqual(rotated.controls.positive, ['carol', 'david']);
  const rotatedPublic = fs.readFileSync(p.candidates, 'utf8');
  assert.doesNotMatch(rotatedPublic, /\b(?:alice|bobby|carol|david)\b/i);
});

test('CLI only accepts private control inputs and never prints control values', () => {
  const root = tempRoot();
  const privateDirectory = path.join(root, '.local', 'source-intake');
  fs.mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
  const inputPath = path.join(privateDirectory, 'candidate.json');
  fs.writeFileSync(inputPath, JSON.stringify(fixture('happy')), { mode: 0o600 });
  const cli = path.join(REPO, 'tools/source-intake/cli.js');
  const result = spawnSync(process.execPath, [cli, 'propose', '--root', root, '--file', inputPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\b(?:alice|bobby)\b/i);
  assert.match(result.stdout, /positiveCount/);

  const publicInputPath = path.join(root, 'public-candidate.json');
  fs.writeFileSync(publicInputPath, JSON.stringify(fixture('happy')));
  const refused = spawnSync(process.execPath, [cli, 'propose', '--root', root, '--file', publicInputPath], { encoding: 'utf8' });
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.stderr, /\b(?:alice|bobby)\b/i);
});

test('duplicate rule matches on domain + path, reports inactive entries as possible revival', () => {
  const root = tempRoot();
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  const dead = catalog.find(site => site.defunct);
  const live = catalog.find(site => !site.defunct);
  const variant = url => url.replace(/^https:\/\/(www\.)?/, 'http://WWW.').replace(/\{\}$/, '{}/');
  const input = url => ({ positiveControls: ['alice', 'bobby'],
    fields: { name: 'Fresh name', url: variant(url), urlMain: 'https://example.com', category: 'test', checkMethod: 'status_code' } });
  assert.throws(() => intake.propose({ root, input: input(dead.url) }), refusal(/possible_revival/));
  assert.throws(() => intake.propose({ root, input: input(live.url) }), refusal(/active_duplicate/));
});

test('signal attempts are capped at three, then only manual-only remains', async () => {
  const root = tempRoot(); const c = clock();
  const candidate = intake.propose({ root, input: fixture('soft404', { checkMethod: 'status_code' }), now: c.now });
  await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  for (const marker of ['Welcome', 'Member']) {
    intake.edit({ root, id: candidate.id, fields: { usernameInBody: true, abstainOn200: undefined, positiveMsg: marker }, now: c.now });
    await intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} });
  }
  intake.edit({ root, id: candidate.id, fields: { positiveMsg: 'Fourth' }, now: c.now });
  await assert.rejects(intake.test({ root, id: candidate.id, now: c.now, sleep: async () => {} }), refusal(/3 signal attempts already used/));
});
