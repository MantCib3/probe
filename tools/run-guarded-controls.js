'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { incompatibleReason } = require('../username-rules');
const { isValidUsername } = require('../lib/validation');
const { runtimeCodeSha256 } = require('../lib/runtime-fingerprint');
const {
  isGuardedControlSource, isRecheckSource, isVerificationCandidate, isJsonIdentityCandidate,
} = require('./guarded-control-scope');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'https://probe-staging.onrender.com';
const LIMIT = 500;
const GAP = 65 * 60 * 1000;
const KEEPALIVE_INTERVAL = 10 * 60 * 1000;
const MAX_VERIFICATION_SOURCES = 20;
const POSITIVE_REASON_CODES = new Set(['site_positive_message', 'adapter_json_positive']);
const NEGATIVE_REASON_CODES = new Set([
  'site_specific_not_found_status', 'http_404', 'http_410', 'site_error_message', 'adapter_json_negative',
]);
const SAFE_STAGING_ERRORS = new Set([
  'Not found.', 'Authentication required.', 'GET required.', 'POST required.',
  'Staging probe limit reached.', 'Request body is too large.', 'Invalid JSON body.',
  'Guarded controls are disabled.', 'Conflicting campaign fields.',
  'Invalid guarded control request.', 'Invalid automatic source, variant or username.',
  'Source is not eligible for guarded controls.', 'Staging probe execution failed.',
  'staging_campaign_identity_mismatch', 'staging_campaign_not_active',
  'staging_campaign_invalid_command', 'staging_campaign_start_already_attempted',
  'staging_campaign_budget_init_failed', 'staging_campaign_busy',
  'staging_campaign_unavailable', 'staging_guard_budget_unavailable',
]);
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
  guardedControlsScopeSha256: 'tools/guarded-control-scope.js',
};

function validateManifest(manifest, sites) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.sources) ||
      manifest.sources.length < 1 || manifest.sources.length > 100 ||
      Object.keys(manifest).sort().join(',') !== 'schemaVersion,sources') {
    throw new Error('Invalid controls manifest.');
  }
  const seen = new Set();
  return manifest.sources.map(entry => {
    if (!entry || !['controls,source', 'controls,mode,source'].includes(Object.keys(entry).sort().join(',')) ||
        typeof entry.source !== 'string' || seen.has(entry.source) || entry.source === 'Figma') {
      throw new Error('Invalid or held control source.');
    }
    const site = sites.find(item => item.name === entry.source && isGuardedControlSource(item));
    const recheck = entry.mode === 'recheck' && isRecheckSource(entry.source);
    if (!site || (entry.mode !== undefined && !recheck) || !Array.isArray(entry.controls) ||
        entry.controls.length !== (recheck ? 1 : 4)) {
      throw new Error('Control source or control count is invalid.');
    }
    seen.add(entry.source);
    const ids = new Set();
    const names = new Set();
    for (const control of entry.controls) {
      if (!control || Object.keys(control).sort().join(',') !== 'expected,id,independentlyVerified,username' ||
          !['p1', 'p2', 'n1', 'n2'].includes(control.id) || ids.has(control.id) ||
          !['found', 'not_found'].includes(control.expected) || control.independentlyVerified !== true ||
          (control.id.startsWith('p') ? control.expected !== 'found' : control.expected !== 'not_found') ||
          typeof control.username !== 'string' || !isValidUsername(control.username) ||
          incompatibleReason(site, control.username) || names.has(control.username.toLowerCase())) {
        throw new Error('Invalid or non-independent controls.');
      }
      ids.add(control.id);
      names.add(control.username.toLowerCase());
    }
    if (recheck ? entry.controls[0].id !== 'n1' :
      entry.controls.filter(control => control.expected === 'found').length !== 2 ||
        entry.controls.filter(control => control.expected === 'not_found').length !== 2) {
      throw new Error('Each source requires two positive and two missing controls.');
    }
    return { site, controls: entry.controls };
  });
}

function validateVerificationManifest(manifest, sites) {
  if (!manifest || manifest.schemaVersion !== 1 ||
      Object.keys(manifest).sort().join(',') !== 'mode,schemaVersion,sources' ||
      !Array.isArray(manifest.sources) || manifest.sources.length < 1 ||
      manifest.sources.length > MAX_VERIFICATION_SOURCES) {
    throw new Error('Invalid verification manifest.');
  }
  const seenSources = new Set();
  return manifest.sources.map(entry => {
    if (!entry || Object.keys(entry).sort().join(',') !== 'controls,source' ||
        typeof entry.source !== 'string' || seenSources.has(entry.source) ||
        !Array.isArray(entry.controls) || entry.controls.length !== 4 ||
        !isVerificationCandidate(entry.source)) {
      throw new Error('Invalid verification source.');
    }
    const site = sites.find(item => item.name === entry.source && isGuardedControlSource(item));
    if (!site) throw new Error('Verification source is out of scope.');
    seenSources.add(entry.source);
    const ids = new Set();
    const usernames = new Set();
    for (const control of entry.controls) {
      if (!control || Object.keys(control).sort().join(',') !== 'expected,id,independentlyVerified,username' ||
          !['p1', 'p2', 'n1', 'n2'].includes(control.id) || ids.has(control.id) ||
          control.independentlyVerified !== true ||
          typeof control.username !== 'string' || !isValidUsername(control.username) ||
          usernames.has(control.username.toLowerCase()) ||
          incompatibleReason(site, control.username) ||
          (control.id.startsWith('p') ? control.expected !== 'found' : control.expected !== 'not_found')) {
        throw new Error('Invalid or non-independent verification control.');
      }
      ids.add(control.id);
      usernames.add(control.username.toLowerCase());
    }
    return { site, controls: entry.controls };
  });
}

function assertCampaign(actual, identity, previousUsed, state = 'active') {
  if (!actual || actual.instanceId !== identity.instanceId || actual.campaignId !== identity.campaignId ||
      actual.requestLimit !== LIMIT || !Number.isSafeInteger(actual.used) ||
      actual.used < previousUsed || actual.used > LIMIT || actual.remaining !== LIMIT - actual.used ||
      actual.state !== state) {
    throw new Error('Control campaign identity, state or budget mismatch; stop without resuming.');
  }
}

function csv(rows) {
  return [['source', 'status', 'statusCode', 'reasons', 'pass', 'controlId', 'expected', 'confirmed'],
    ...rows.map(row => [row.source, row.status, row.statusCode, row.reasons.join('|'),
      row.pass, row.controlId, row.expected, row.confirmed ?? ''])]
    .map(row => row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
}

function validJsonPointer(pointer) {
  return typeof pointer === 'string' && pointer.length <= 256 && pointer.startsWith('/') &&
    !pointer.slice(1).split('/').some(part => /~(?![01])/.test(part) ||
      ['__proto__', 'prototype', 'constructor'].includes(part.replace(/~1/g, '/').replace(/~0/g, '~')));
}

function markerEvidenceFrom(payload, usernames) {
  const evidence = payload?.controlMarkerEvidence;
  if (!evidence || Object.keys(evidence).sort().join(',') !== 'jsonIdentityPaths,positiveIdentityMarkers' ||
      !Array.isArray(evidence.positiveIdentityMarkers) || !Array.isArray(evidence.jsonIdentityPaths)) {
    return { positiveIdentityMarkers: [], jsonIdentityPaths: [] };
  }
  const handles = usernames.map(username => username.toLowerCase());
  const positiveIdentityMarkers = [...new Set(evidence.positiveIdentityMarkers.filter(marker =>
    typeof marker === 'string' && marker.length <= 256 && marker.split('{}').length === 2 &&
    marker.replace('{}', '').trim().length >= 8 &&
    !handles.some(handle => marker.toLowerCase().includes(handle))))].slice(0, 4);
  const jsonIdentityPaths = [...new Set(evidence.jsonIdentityPaths.filter(pointer =>
    validJsonPointer(pointer) && !handles.some(handle => pointer.toLowerCase().includes(handle))))].slice(0, 4);
  return { positiveIdentityMarkers, jsonIdentityPaths };
}

function identityEvidenceFor(site, positiveEvidence) {
  const first = positiveEvidence.get('p1');
  const second = positiveEvidence.get('p2');
  if (!first || !second) return null;
  if (isJsonIdentityCandidate(site.name)) {
    const sharedPath = first.jsonIdentityPaths.find(pointer => second.jsonIdentityPaths.includes(pointer));
    return sharedPath ? { jsonPositivePath: sharedPath } : null;
  }
  if (!first.positiveIdentityMarkers.length || !second.positiveIdentityMarkers.length) return null;
  const markers = [...new Set([
    ...first.positiveIdentityMarkers, ...second.positiveIdentityMarkers,
  ])];
  return markers.length ? { positiveIdentityMarkers: markers } : null;
}

function confirmedByEvidence(control, result) {
  const reasons = Array.isArray(result.reasonCodes) ? result.reasonCodes : [];
  if (control.expected === 'found') {
    return result.status === 'found' && reasons.some(reason => POSITIVE_REASON_CODES.has(reason));
  }
  return result.status === 'not_found' && reasons.some(reason => NEGATIVE_REASON_CODES.has(reason));
}

function repositoryIdentity(root) {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()) {
    throw new Error('A clean checkout is required.');
  }
  return { commit, fingerprint: {
    classifierSha256: runtimeCodeSha256(root),
    ...Object.fromEntries(Object.entries(FINGERPRINT_FILES).map(([key, file]) =>
      [key, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')])),
    nodeVersion: process.version,
  } };
}

function hostsFor(site) {
  return [...new Set(['url', 'apiUrl', 'checkUrl'].filter(key => typeof site[key] === 'string').map(key => {
    try { return new URL(site[key].replace(/\{\}/g, 'x')).hostname.toLowerCase(); }
    catch (_) { throw new Error('Invalid source URL.'); }
  }))];
}

async function runControls({ manifest, sites, outputDir, secret = process.env.STAGING_PROBE_KEY,
  root = ROOT, identityInfo, fetchImpl = fetch, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new Error('STAGING_PROBE_KEY is required.');
  const verification = manifest?.mode === 'verification';
  let entries;
  if (verification) {
    entries = validateVerificationManifest(manifest, sites);
  } else {
    entries = validateManifest(manifest, sites);
  }
  const { commit, fingerprint } = identityInfo || repositoryIdentity(root);
  fs.mkdirSync(outputDir, { mode: 0o700 });
  const reportFile = path.join(outputDir, 'campaign.json');
  const csvFile = path.join(outputDir, 'guarded-controls.csv');
  const report = { scope: 'staging egress', commit, startedAt: new Date(now()).toISOString(),
    requestLimit: LIMIT, used: 0, countScope: 'last confirmed reservations; interrupted requests may consume more',
    complete: false, rows: [] };
  const deadline = now() + 300 * 60 * 1000;
  const waitWithinDeadline = async ms => {
    if (now() + ms > deadline) throw new Error('Control job deadline reached; do not resume.');
    let remaining = ms;
    while (remaining > 0) {
      const interval = Math.min(remaining, KEEPALIVE_INTERVAL);
      await wait(interval);
      remaining -= interval;
      if (remaining > 0) {
        const payload = await call();
        const actual = payload.guardedControls;
        if (!actual || actual.instanceId !== identity.instanceId ||
            actual.campaignId !== identity.campaignId || actual.state !== 'active') {
          throw new Error('Control campaign identity, state or budget mismatch; stop without resuming.');
        }
      }
    }
  };
  const save = () => {
    const fd = fs.openSync(reportFile, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(report, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.writeFileSync(csvFile, csv(report.rows), { mode: 0o600 });
  };
  const call = async body => {
    let response;
    try {
      response = await fetchImpl(`${ORIGIN}${body ? '/api/staging-probe' : '/api/staging-health'}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(180000),
      });
    } catch (_) {
      throw new Error('Staging transport failed; outcome uncertain. Stop without retrying.');
    }
    if (!response.ok) {
      let detail = 'error detail unavailable or withheld';
      try {
        const payload = await response.json();
        if (typeof payload?.error === 'string' && SAFE_STAGING_ERRORS.has(payload.error)) {
          detail = payload.error.slice(0, 160);
        }
      } catch (_) {
        detail = 'error detail unavailable or withheld';
      }
      throw new Error(`Staging HTTP ${response.status}: ${detail}; stop without retrying.`);
    }
    const payload = await response.json();
    if (!payload.ok) throw new Error('Invalid staging response.');
    for (const [key, value] of Object.entries(fingerprint)) {
      if (payload.runtimeFingerprint?.[key] !== value) throw new Error(`Deployed runtime mismatch: ${key}`);
    }
    return payload;
  };
  let identity;
  let started = false;
  const lastHost = new Map();
  const stoppedSources = new Set();
  let fatalError = null;
  let observationTail = Promise.resolve();
  const monitor = payload => {
    assertCampaign(payload.guardedControls, identity, report.used, payload.guardedControls?.state);
    report.used = payload.guardedControls.used;
    save();
    if (payload.guardedControls.state !== 'active') throw new Error('Control campaign stopped; do not resume.');
  };
  const observeControl = async body => {
    const previous = observationTail;
    let release;
    observationTail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      if (fatalError) throw fatalError;
      await waitWithinDeadline(15000);
      monitor(await call({ controlCampaign: { action: 'status', ...identity } }));
      const payload = await call(body);
      monitor(payload);
      return payload;
    } catch (error) {
      fatalError ||= error;
      throw error;
    } finally { release(); }
  };
  const runSourceTasks = async tasks => {
    const results = await Promise.allSettled(tasks.map(async task => {
      try { return await task(); }
      catch (error) {
        fatalError ||= error;
        throw error;
      }
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  };
  const waitForHosts = async sourceEntries => {
    const delay = Math.max(0, ...sourceEntries.flatMap(({ site }) =>
      hostsFor(site).map(host => (lastHost.get(host) || 0) + GAP - now())));
    if (delay > 0) await waitWithinDeadline(delay);
  };
  try {
    const health = await call();
    if (health.deployment?.commit !== commit) {
      throw new Error(`Deployed runtime mismatch: health=${health.deployment?.commit || 'missing'} expected=${commit}`);
    }
    if (!health.guardedControls?.instanceId) {
      throw new Error('Guarded controls are disabled on staging.');
    }
    if (health.guardedControls.state !== 'not_started') {
      throw new Error(`Guarded controls campaign already attempted: ${health.guardedControls.state}`);
    }
    if (health.guardedCampaign) {
      throw new Error('Closed census campaign is configured on the staging process.');
    }
    identity = { instanceId: health.guardedControls.instanceId, campaignId: crypto.randomUUID() };
    report.identity = identity;
    report.runtimeFingerprint = health.runtimeFingerprint;
    save();
    const start = await call({ controlCampaign: { action: 'start', ...identity } });
    started = true;
    monitor(start);
    let verifiedEntries = entries;
    if (verification) {
      const verifiedBySource = new Map();
      await runSourceTasks(entries.map(({ site, controls }) => async () => {
        const hosts = hostsFor(site);
        const positives = [];
        const negatives = [];
        const positiveEvidence = new Map();
        let blocks = 0;
        let heldByBlocks = false;
        for (let index = 0; index < controls.length; index++) {
          const control = controls[index];
          const payload = await observeControl({ site: site.name, username: control.username,
            guardedControls: true, ...(control.id.startsWith('p') ? { captureControlMarkers: true } : {}),
            ...identity });
          const result = payload.result;
          if (!result || typeof result.status !== 'string' || !Number.isInteger(result.statusCode) ||
              !Array.isArray(result.reasonCodes)) throw new Error('Invalid verification response.');
          const row = { source: site.name, status: result.status, statusCode: result.statusCode,
            reasons: result.reasonCodes, pass: 'verification', controlId: control.id,
            expected: control.expected, confirmed: result.status === control.expected };
          if (control.id.startsWith('p')) {
            const evidence = markerEvidenceFrom(payload, controls.map(item => item.username));
            positiveEvidence.set(control.id, evidence);
            row.markerEvidence = evidence;
          }
          report.rows.push(row);
          save();
          if (result.status === 'blocked' && ++blocks >= 2) {
            stoppedSources.add(site.name);
            heldByBlocks = true;
            for (const remaining of controls.slice(index + 1)) {
              report.rows.push({ source: site.name, status: 'held', statusCode: 0,
                reasons: ['guarded_controls_repeated_block'], pass: 'verification',
                controlId: remaining.id, expected: remaining.expected, confirmed: false });
            }
            save();
            break;
          }
          if (result.status === control.expected) {
            (control.expected === 'found' ? positives : negatives).push(control);
          }
        }
        for (const host of hosts) lastHost.set(host, now());
        if (heldByBlocks) return;
        if (positives.length >= 2 && negatives.length >= 2) {
          const identityEvidence = identityEvidenceFor(site, positiveEvidence);
          if (!identityEvidence) {
            report.rows.push({ source: site.name, status: 'held', statusCode: 0,
              reasons: ['verification_missing_identity_marker'], pass: 'verification',
              controlId: 'selection', expected: 'identity_specific_positive_marker', confirmed: false });
            save();
            return;
          }
          const selected = [
            ...positives.slice(0, 2).map((control, index) => ({ ...control, id: `p${index + 1}` })),
            ...negatives.slice(0, 2).map((control, index) => ({ ...control, id: `n${index + 1}` })),
          ];
          verifiedBySource.set(site.name, { site, controls: selected, identityEvidence });
        } else {
          report.rows.push({ source: site.name, status: 'held', statusCode: 0,
            reasons: [`verification_failed_positive_${positives.length}_negative_${negatives.length}`],
            pass: 'verification', controlId: 'selection', expected: 'found_and_not_found' });
          save();
        }
      }));
      verifiedEntries = entries.map(({ site }) => verifiedBySource.get(site.name)).filter(Boolean);
    }
    entries = verifiedEntries;
    for (const pass of [1, 2]) {
      await waitForHosts(entries);
      await runSourceTasks(entries.map(({ site, controls, identityEvidence }) => async () => {
        const hosts = hostsFor(site);
        const eligible = !site.engineId && !site.credential && !site.requiresAuth && !stoppedSources.has(site.name);
        let blocks = 0;
        for (const control of controls) {
          let result;
          if (!eligible || stoppedSources.has(site.name)) {
            result = { status: 'held', statusCode: 0, reasonCodes: [
              stoppedSources.has(site.name) ? 'guarded_controls_repeated_block' : 'guarded_controls_ineligible_source',
            ] };
          } else {
            const payload = await observeControl({ site: site.name, username: control.username,
              guardedControls: true, controlIdentityEvidence: identityEvidence, ...identity });
            result = payload.result;
            if (!result || typeof result.status !== 'string' || !Number.isInteger(result.statusCode) ||
                !Array.isArray(result.reasonCodes) || result.reasonCodes.some(reason => !/^[a-z0-9_]+$/.test(reason))) {
              throw new Error('Invalid production classifier observation.');
            }
            if (result.status === 'blocked' && ++blocks >= 2) stoppedSources.add(site.name);
          }
          report.rows.push({ source: site.name, status: result.status, statusCode: result.statusCode,
            reasons: result.reasonCodes, pass, controlId: control.id, expected: control.expected,
            confirmed: confirmedByEvidence(control, result) });
          save();
        }
        if (eligible) for (const host of hosts) lastHost.set(host, now());
      }));
    }
    monitor(await call({ controlCampaign: { action: 'status', ...identity } }));
    const finish = await call({ controlCampaign: { action: 'finish', ...identity } });
    assertCampaign(finish.guardedControls, identity, report.used, 'finished');
    if (finish.guardedControls.used !== report.used) throw new Error('Control campaign finish count mismatched.');
    report.complete = true;
  } catch (error) {
    report.failure = error.message;
    if (started && identity) {
      try {
        await call({ controlCampaign: { action: 'stop', ...identity } });
        report.stopAcknowledged = true;
      } catch (_) { report.stopAcknowledged = false; }
    }
    throw error;
  } finally {
    report.finishedAt = new Date(now()).toISOString();
    save();
  }
  return report;
}

if (require.main === module) {
  const [manifestFile, outputDir] = process.argv.slice(2);
  (async () => {
    if (!manifestFile || !outputDir) throw new Error('Usage: node tools/run-guarded-controls.js MANIFEST OUTPUT_DIR');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
    catch (_) { throw new Error('Controls manifest could not be read or parsed.'); }
    const sites = JSON.parse(fs.readFileSync(path.join(ROOT, 'sites.json'), 'utf8'));
    const deployedCommit = process.env.PROBE_DEPLOYED_COMMIT;
    const identityInfo = deployedCommit ? {
      commit: deployedCommit,
      fingerprint: {
        classifierSha256: runtimeCodeSha256(ROOT),
        ...Object.fromEntries(Object.entries(FINGERPRINT_FILES).map(([key, file]) =>
          [key, crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex')])),
        nodeVersion: process.version,
      },
    } : undefined;
    return runControls({ manifest, sites, outputDir, identityInfo });
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { validateManifest, validateVerificationManifest, assertCampaign, csv, runControls };
