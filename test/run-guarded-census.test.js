'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runtimeCodeSha256 } = require('../lib/runtime-fingerprint');
const { assertCampaign, censusCsv, runCensus } = require('../tools/run-guarded-census');

test('runner rejects restarted staging processes and regressing or excessive counts', () => {
  const identity = { instanceId: 'original-instance', campaignId: 'original-campaign' };
  const snapshot = { ...identity, requestLimit: 1500, used: 10, remaining: 1490, state: 'active' };
  assert.doesNotThrow(() => assertCampaign(snapshot, identity, 9));
  for (const change of [
    { instanceId: 'restarted-instance' }, { campaignId: 'new-campaign' },
    { used: 8, remaining: 1492 }, { used: 1501, remaining: -1 }, { remaining: 1500 }, { state: 'aborted' },
  ]) {
    assert.throws(() => assertCampaign({ ...snapshot, ...change }, identity, 9), /mismatch/);
  }
});

test('census output keeps held requests separate from observed blocks and requires repeated block evidence', () => {
  const rows = [
    { source: 'Repeated', status: 'blocked', statusCode: 403, reasons: ['blocked_http_403'] },
    { source: 'Repeated', status: 'blocked', statusCode: 403, reasons: ['blocked_http_403'] },
    { source: 'Intermittent', status: 'blocked', statusCode: 403, reasons: ['blocked_http_403'] },
    { source: 'Intermittent', status: 'not_found', statusCode: 404, reasons: ['http_404'] },
    { source: 'Held', status: 'unknown', statusCode: 0, reasons: ['staging_guard_robots_disallowed'] },
    { source: 'Once', status: 'blocked', statusCode: 200, reasons: ['title_blocked_pattern'] },
  ];
  const csv = censusCsv(rows);
  assert.match(csv, /"Repeated","403;403".*"hard: all observed requests blocked","staging egress"/);
  assert.match(csv, /"Intermittent".*"intermittent","staging egress"/);
  assert.match(csv, /"Held".*"held or unmeasured","staging egress"/);
  assert.match(csv, /"Once".*"blocked: repeatability unconfirmed","staging egress"/);
});

function runnerFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'census-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'server.js'), '');
  const files = {
    sourceRequestAdapterSha256: 'source-request-adapter.js', catalogSha256: 'sites.json',
    usernameRulesSha256: 'username-rules.js', profileMetadataSha256: 'profile-metadata.js',
    metadataHintsSha256: 'metadata-hints.json', stagingHandlerSha256: 'staging-probe.js',
    guardedCensusSha256: 'tools/guarded-staging-probe.js',
    guardedCensusBudgetSha256: 'tools/guarded-census-budget.js',
    guardedCensusCampaignSha256: 'tools/guarded-census-campaign.js',
  };
  for (const file of Object.values(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  fs.writeFileSync(path.join(root, 'sites.json'), JSON.stringify(Array.from({ length: 380 }, (_, i) =>
    ({ name: `Fixture ${i}`, url: `https://fixture${i}.example/{}` }))));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm',
    'test fixture\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>'], { cwd: root });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const runtimeFingerprint = {
    classifierSha256: runtimeCodeSha256(root), nodeVersion: process.version,
    ...Object.fromEntries(Object.entries(files).map(([key, file]) =>
      [key, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')])),
  };
  return { root, outputDir: path.join(dir, 'output'), commit, runtimeFingerprint };
}

async function withWorkflowRerunAttempt(callback) {
  const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ATTEMPT = '2';
  try {
    return await callback();
  } finally {
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
}

test('runner stops on a changed process identity without retrying start or sending a profile', async t => {
  const fixture = runnerFixture(t);
  const calls = [];
  let identity;
  await withWorkflowRerunAttempt(() => assert.rejects(
    runCensus({ ...fixture, secret: 's'.repeat(64), wait: async () => {},
      fetchImpl: async (_url, options) => {
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push(body);
        if (!body) return { ok: true, json: async () => ({ ok: true, runtimeFingerprint: fixture.runtimeFingerprint,
          deployment: { commit: fixture.commit }, guardedCampaign: { instanceId: 'original', state: 'not_started' } }) };
        identity = body.guardedCampaign;
        return { ok: true, json: async () => ({ ok: true, runtimeFingerprint: fixture.runtimeFingerprint,
          guardedCampaign: { ...identity, instanceId: identity.action === 'status' ? 'restarted' : 'original',
            requestLimit: 1500, used: 0, remaining: 1500, state: 'active' } }) };
      },
    }), /mismatch/
  ));
  assert.equal(calls.filter(body => body?.guardedCampaign?.action === 'start').length, 1);
  assert.equal(calls.filter(body => body?.site).length, 0);
  const report = JSON.parse(fs.readFileSync(path.join(fixture.outputDir, 'campaign.json')));
  assert.equal(report.complete, false);
  assert.match(report.failure, /mismatch/);
});

test('runner never retries an uncertain start response', async t => {
  const fixture = runnerFixture(t);
  let starts = 0;
  await withWorkflowRerunAttempt(() => assert.rejects(
    runCensus({ ...fixture, secret: 's'.repeat(64), wait: async () => {},
      fetchImpl: async (_url, options) => {
        if (!options.body) return { ok: true, json: async () => ({ ok: true, runtimeFingerprint: fixture.runtimeFingerprint,
          deployment: { commit: fixture.commit }, guardedCampaign: { instanceId: 'original', state: 'not_started' } }) };
        starts++;
        throw new Error('lost connection after send');
      },
    }), /outcome uncertain/
  ));
  assert.equal(starts, 1);
});
