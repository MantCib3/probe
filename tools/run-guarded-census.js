'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { incompatibleReason } = require('../username-rules');
const { runtimeCodeSha256 } = require('../lib/runtime-fingerprint');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'https://probe-staging.onrender.com';
const INTERVAL_MS = 15000;
const FINGERPRINT_FILES = {
  sourceRequestAdapterSha256: 'source-request-adapter.js',
  catalogSha256: 'sites.json',
  usernameRulesSha256: 'username-rules.js',
  profileMetadataSha256: 'profile-metadata.js',
  metadataHintsSha256: 'metadata-hints.json',
  stagingHandlerSha256: 'staging-probe.js',
  guardedCensusSha256: 'tools/guarded-staging-probe.js',
  guardedCensusBudgetSha256: 'tools/guarded-census-budget.js',
  guardedCensusCampaignSha256: 'tools/guarded-census-campaign.js',
};

function assertCampaign(actual, expected, previousUsed, expectedState = 'active') {
  if (!actual || actual.instanceId !== expected.instanceId || actual.campaignId !== expected.campaignId ||
      actual.requestLimit !== 1500 || !Number.isSafeInteger(actual.used) || actual.used < previousUsed ||
      actual.used > 1500 || actual.remaining !== 1500 - actual.used || actual.state !== expectedState) {
    throw new Error('Campaign identity, lifecycle or budget mismatch; stop without resuming.');
  }
}

function censusCsv(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.source)) grouped.set(row.source, []);
    grouped.get(row.source).push(row);
  }
  const output = [['source', 'observed_http_status', 'observed_classifier_reason', 'block_type', 'scope']];
  for (const [source, observations] of grouped) {
    const blocked = observations.filter(row => row.status === 'blocked');
    const type = blocked.length === observations.length && observations.length >= 2 ? 'hard: all observed requests blocked'
      : blocked.length && observations.some(row => row.statusCode > 0 && row.status !== 'blocked') ? 'intermittent'
      : blocked.length ? 'blocked: repeatability unconfirmed'
      : observations.every(row => !row.statusCode) ? 'held or unmeasured' : 'not observed blocked';
    output.push([source, observations.map(row => row.statusCode || '').join(';'),
      observations.map(row => row.reasons.join('|')).join(';'), type, 'staging egress']);
  }
  return output.map(row => row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}

async function runCensus({ outputDir, secret = process.env.STAGING_PROBE_KEY, fetchImpl = fetch,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), root = ROOT } = {}) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new Error('STAGING_PROBE_KEY is required.');
  fs.mkdirSync(outputDir, { mode: 0o700 });
  const reportFile = path.join(outputDir, 'campaign.json');
  const csvFile = path.join(outputDir, 'blocked-staging-census.csv');
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'))
    .filter(site => !site.defunct && !site.undetectable);
  if (sites.length !== 380) throw new Error('Automatic source count changed; re-pin before running.');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()) {
    throw new Error('A clean checkout is required.');
  }
  const expectedFingerprint = {
    classifierSha256: runtimeCodeSha256(root),
    ...Object.fromEntries(Object.entries(FINGERPRINT_FILES).map(([key, file]) =>
      [key, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')])),
    nodeVersion: process.version,
  };
  const assertFingerprint = actual => {
    for (const [key, value] of Object.entries(expectedFingerprint)) {
      if (actual?.[key] !== value) throw new Error(`Deployed runtime mismatch: ${key}`);
    }
  };
  const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const call = async body => {
    let response;
    try {
      response = await fetchImpl(`${ORIGIN}${body ? '/api/staging-probe' : '/api/staging-health'}`, {
        method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error', signal: AbortSignal.timeout(180000),
      });
    } catch (_) {
      throw new Error('Staging transport failed; outcome uncertain. Stop without retrying.');
    }
    if (!response.ok) throw new Error(`Staging HTTP ${response.status}; stop without retrying.`);
    const payload = await response.json();
    if (!payload.ok) throw new Error('Invalid staging response.');
    assertFingerprint(payload.runtimeFingerprint);
    return payload;
  };
  const report = { scope: 'staging egress', commit, startedAt: new Date().toISOString(),
    requestLimit: 1500, used: 0, countScope: 'last confirmed reservations; an interrupted request may consume more',
    complete: false, rows: [] };
  const save = () => {
    const fd = fs.openSync(reportFile, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(report, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.writeFileSync(csvFile, censusCsv(report.rows), { mode: 0o600 });
  };
  let started = false;
  let identity;
  const monitor = payload => {
    const snapshot = payload.guardedCampaign;
    assertCampaign(snapshot, identity, report.used, snapshot?.state);
    report.used = payload.guardedCampaign.used;
    save();
    console.log(`Census budget: ${report.used}/1500; sources recorded: ${new Set(report.rows.map(row => row.source)).size}/380`);
    if (snapshot.state !== 'active') throw new Error('Campaign stopped; do not resume with a replacement budget.');
  };
  try {
    const health = await call();
    if (health.deployment?.commit !== commit || !health.guardedCampaign?.instanceId ||
        health.guardedCampaign.state !== 'not_started') {
      throw new Error('Staging deployment differs or a campaign was already attempted.');
    }
    identity = { instanceId: health.guardedCampaign.instanceId, campaignId: crypto.randomUUID() };
    report.identity = identity;
    report.runtimeFingerprint = health.runtimeFingerprint;
    save();
    // Exactly one start request. A lost response must never initialize a replacement.
    const start = await call({ guardedCampaign: { action: 'start', ...identity } });
    started = true;
    monitor(start);
    save();
    const observe = async (site, pass) => {
      await wait(INTERVAL_MS);
      monitor(await call({ guardedCampaign: { action: 'status', ...identity } }));
      const username = ['probecensus2026', 'probeaudit', '123456789'].find(value => !incompatibleReason(site, value));
      const held = site.credential || site.requiresAuth || site.engineId || !username;
      if (held) {
        report.rows.push({ source: site.name, pass, status: 'held', statusCode: 0,
          reasons: [!username ? 'username_format_incompatible' : 'guarded_census_ineligible_source'] });
      } else {
        const payload = await call({ site: site.name, username, guardedCensus: true, ...identity });
        monitor(payload);
        const result = payload.result;
        if (!result || !Array.isArray(result.reasonCodes) || typeof result.status !== 'string') {
          throw new Error('Invalid production classifier observation.');
        }
        report.rows.push({ source: site.name, pass, status: result.status,
          statusCode: result.statusCode || 0, reasons: result.reasonCodes });
      }
      save();
    };
    for (const site of sites) await observe(site, 1);
    const blockedNames = new Set(report.rows.filter(row => row.status === 'blocked').map(row => row.source));
    for (const site of sites.filter(site => blockedNames.has(site.name))) await observe(site, 2);
    monitor(await call({ guardedCampaign: { action: 'status', ...identity } }));
    const finish = await call({ guardedCampaign: { action: 'finish', ...identity } });
    if (finish.guardedCampaign?.state !== 'finished' || finish.guardedCampaign.used !== report.used ||
        finish.guardedCampaign.instanceId !== identity.instanceId || finish.guardedCampaign.campaignId !== identity.campaignId) {
      throw new Error('Campaign finish acknowledgement mismatched.');
    }
    report.complete = true;
  } catch (error) {
    report.failure = error.message;
    if (started && identity) {
      try {
        await call({ guardedCampaign: { action: 'stop', ...identity } });
        report.stopAcknowledged = true;
      }
      catch (_) { report.stopAcknowledged = false; }
    }
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    save();
  }
  return report;
}

if (require.main === module) {
  if (process.env.GITHUB_RUN_ATTEMPT && process.env.GITHUB_RUN_ATTEMPT !== '1') {
    console.error('Workflow reruns are forbidden; never restart an ephemeral campaign.');
    process.exitCode = 1;
  } else {
    runCensus({ outputDir: process.argv[2] }).catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = { assertCampaign, censusCsv, runCensus };
