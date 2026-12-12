'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { validateManifest, assertCampaign, runControls } = require('../tools/run-guarded-controls');
const { createControlCampaign } = require('../tools/guarded-census-campaign');
const { createStagingHandler } = require('../staging-probe');

const site = { name: 'Example', url: 'https://example.com/{}', checkMethod: 'message', undetectable: true };
const controls = [
  { id: 'p1', username: 'positiveOne', expected: 'found', independentlyVerified: true },
  { id: 'p2', username: 'positiveTwo', expected: 'found', independentlyVerified: true },
  { id: 'n1', username: 'missingOne', expected: 'not_found', independentlyVerified: true },
  { id: 'n2', username: 'missingTwo', expected: 'not_found', independentlyVerified: true },
];
const manifest = { schemaVersion: 1, sources: [{ source: 'Example', controls }] };

function fixture(t, { blocked = false, credential = false, identitySpecific = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-controls-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 2_000_000_000;
  let state = 'not_started';
  let used = 0;
  let campaignId;
  let profileCalls = 0;
  const instanceId = 'instance';
  const fingerprint = { test: 'fingerprint' };
  const testSite = { ...site, ...(identitySpecific ? {
    positiveIdentityMarkers: ['<link href="https://example.com/{}" rel="canonical">'],
  } : {}) };
  const snapshot = () => ({ instanceId, campaignId, state, requestLimit: 500, used, remaining: 500 - used });
  const fetchImpl = async (_url, request) => {
    const body = request.body && JSON.parse(request.body);
    let payload;
    if (!body) {
      payload = { ok: true, deployment: { commit: 'commit' }, guardedCampaign: null,
        guardedControls: { instanceId, state }, runtimeFingerprint: fingerprint };
    } else if (body.controlCampaign) {
      if (body.controlCampaign.action === 'start') {
        campaignId = body.controlCampaign.campaignId;
        state = 'active';
      } else if (body.controlCampaign.action === 'finish') state = 'finished';
      else if (body.controlCampaign.action === 'stop') state = 'aborted';
      payload = { ok: true, guardedControls: snapshot(), runtimeFingerprint: fingerprint };
    } else {
      profileCalls++;
      used++;
      const expected = controls.find(item => item.username === body.username).expected;
      const reason = blocked ? 'blocked_http_403' :
        identitySpecific && expected === 'found' ? 'site_positive_message' : 'fixture_reason';
      payload = { ok: true, guardedControls: snapshot(), runtimeFingerprint: fingerprint,
        result: { status: blocked ? 'blocked' : expected, statusCode: blocked ? 403 : expected === 'found' ? 200 : 404,
          reasonCodes: [reason] } };
    }
    return { ok: true, json: async () => payload };
  };
  const options = { manifest, sites: [{ ...testSite, ...(credential ? { credential: { env: 'TOKEN' } } : {}) }],
    outputDir: path.join(dir, 'output'), secret: 'a'.repeat(32), identityInfo: { commit: 'commit', fingerprint },
    fetchImpl, now: () => time, wait: async ms => { time += ms; } };
  return { options, profileCalls: () => profileCalls, time: () => time };
}

test('manifest requires four distinct attested controls and holds Figma', () => {
  assert.equal(validateManifest(manifest, [site]).length, 1);
  const duplicate = structuredClone(manifest);
  duplicate.sources[0].controls[1].username = controls[0].username;
  assert.throws(() => validateManifest(duplicate, [site]), /non-independent/);
  const unattested = structuredClone(manifest);
  unattested.sources[0].controls[0].independentlyVerified = false;
  assert.throws(() => validateManifest(unattested, [site]), /non-independent/);
  const held = { schemaVersion: 1, sources: [{ source: 'Figma', controls }] };
  assert.throws(() => validateManifest(held, [{ ...site, name: 'Figma' }]), /held/);
  const recheck = { schemaVersion: 1, sources: [{ source: 'Patreon', mode: 'recheck', controls: [controls[2]] }] };
  assert.equal(validateManifest(recheck, [{ ...site, name: 'Patreon', undetectable: false }]).length, 1);
  recheck.sources[0].source = 'Example';
  assert.throws(() => validateManifest(recheck, [site]), /invalid/i);
});

test('campaign rejects a changed or increased budget and identity', () => {
  const id = { instanceId: 'i', campaignId: 'c' };
  const snapshot = { ...id, requestLimit: 500, used: 2, remaining: 498, state: 'active' };
  assert.doesNotThrow(() => assertCampaign(snapshot, id, 1));
  assert.throws(() => assertCampaign({ ...snapshot, requestLimit: 1500 }, id, 1));
  assert.throws(() => assertCampaign(snapshot, id, 3));
  assert.throws(() => assertCampaign({ ...snapshot, instanceId: 'other' }, id, 1));
});

test('controls run two passes, retain no usernames and wait out the host cap', async t => {
  const f = fixture(t);
  const report = await runControls(f.options);
  assert.equal(report.complete, true);
  assert.equal(report.used, 8);
  assert.equal(f.profileCalls(), 8);
  assert.equal(report.rows.length, 8);
  assert.deepEqual(report.rows.map(row => row.pass), [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.ok(f.time() >= 2_000_000_000 + 65 * 60 * 1000);
  for (const file of ['campaign.json', 'guarded-controls.csv']) {
    const text = fs.readFileSync(path.join(f.options.outputDir, file), 'utf8');
    for (const control of controls) assert.equal(text.includes(control.username), false);
  }
});

test('two blocked controls hold the remainder without more requests', async t => {
  const f = fixture(t, { blocked: true });
  const report = await runControls(f.options);
  assert.equal(f.profileCalls(), 2);
  assert.equal(report.rows.filter(row => row.status === 'blocked').length, 2);
  assert.equal(report.rows.filter(row => row.status === 'held').length, 6);
});

test('credentialed sources are held without sending profile requests', async t => {
  const f = fixture(t, { credential: true });
  const report = await runControls(f.options);
  assert.equal(f.profileCalls(), 0);
  assert.equal(report.rows.filter(row => row.status === 'held').length, 8);
});

test('uncertain transport stops once, preserves partial evidence and does not retry', async t => {
  const f = fixture(t);
  const originalFetch = f.options.fetchImpl;
  let attempts = 0;
  f.options.fetchImpl = async (url, request) => {
    const body = request.body && JSON.parse(request.body);
    if (body?.guardedControls) {
      attempts++;
      throw new Error('transport failed');
    }
    return originalFetch(url, request);
  };
  await assert.rejects(runControls(f.options), /outcome uncertain/);
  assert.equal(attempts, 1);
  const report = JSON.parse(fs.readFileSync(path.join(f.options.outputDir, 'campaign.json'), 'utf8'));
  assert.equal(report.complete, false);
  assert.equal(report.stopAcknowledged, true);
  assert.match(report.countScope, /interrupted requests may consume more/);
  assert.deepEqual(report.rows, []);
});

test('runner and staging endpoint share the real guarded 500-request campaign', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'controls-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = 'a'.repeat(32);
  const source = { name: 'Patreon', url: 'https://example.com/{}', checkMethod: 'status_code' };
  const campaign = createControlCampaign({ file: path.join(dir, 'private', 'controls.sqlite'),
    requestRobots: async () => ({ statusCode: 404, headers: {}, body: '' }) });
  const fingerprint = { test: 'fingerprint' };
  const handler = createStagingHandler({
    enabled: true, secret, sites: [source], isValidUsername: () => true,
    readBody: async req => req.body, deadlineMs: 15000,
    runtimeFingerprint: fingerprint, deployment: { commit: 'commit' },
    normalizeResult: result => result, controlCampaign: campaign,
    probeWithDeadline: (_site, username, _deadline, options) => ({
      promise: (async () => {
        const reserve = await options.requestGuard({ url: `https://example.com/${username}`, method: 'GET',
          headers: { 'User-Agent': 'PROBE' } });
        reserve();
        return { status: 'not_found', statusCode: 404, reasonCodes: ['site_specific_not_found_status'] };
      })(),
      cancel() {},
    }),
  });
  const fetchImpl = async (url, input) => {
    const req = { method: input.method, headers: { authorization: input.headers.Authorization },
      body: input.body, setTimeout() {} };
    const res = new EventEmitter();
    res.writeHead = status => { res.status = status; };
    res.end = text => { res.payload = JSON.parse(text); res.writableEnded = true; };
    await handler(new URL(url).pathname, req, res);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.payload };
  };
  const recheck = { schemaVersion: 1, sources: [{ source: 'Patreon', mode: 'recheck', controls: [controls[2]] }] };
  let time = 2_000_000_000;
  const report = await runControls({ manifest: recheck, sites: [source], outputDir: path.join(dir, 'output'),
    secret, identityInfo: { commit: 'commit', fingerprint }, fetchImpl,
    now: () => time, wait: async ms => { time += ms; } });
  assert.equal(report.complete, true);
  assert.equal(report.used, 3);
  assert.deepEqual(report.rows.map(row => row.status), ['not_found', 'not_found']);
  assert.equal(campaign.identity().state, 'finished');
});

test('verified controls are not replayed until the host cap window has elapsed', async t => {
  const f = fixture(t, { identitySpecific: true });
  const firstSite = f.options.sites[0];
  const secondSite = { ...firstSite, name: 'Other', url: 'https://other.example/{}',
    positiveIdentityMarkers: ['<link href="https://other.example/{}" rel="canonical">'] };
  f.options.sites.push(secondSite);
  f.options.manifest = {
    mode: 'verification',
    schemaVersion: 1,
    sources: [firstSite.name, secondSite.name].map(source => ({
      source, controls: controls.map(control => ({ ...control, independentlyVerified: false })),
    })),
  };
  const report = await runControls(f.options);
  assert.equal(report.complete, true);
  const verified = report.rows.filter(row => row.pass === 'verification');
  assert.equal(verified.length, 8);
  assert.equal(report.rows.filter(row => row.pass === 1).length, 8);
  assert.equal(report.rows.filter(row => row.pass === 2).length, 8);
  assert.ok(verified.every(row => row.confirmed === true &&
    (row.expected === 'found' ? row.identitySpecificPositive === true : row.identitySpecificPositive === null)));
  assert.ok(f.time() >= 2_000_000_000 + (2 * 65 * 60 * 1000));
});

test('failed control verification preserves other sources and skips its repeatability pass', async t => {
  const f = fixture(t, { identitySpecific: true });
  const firstSite = f.options.sites[0];
  const second = structuredClone(manifest.sources[0]);
  second.source = 'Other';
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [manifest.sources[0], second].map(entry => ({ ...entry, controls: entry.controls.map(control => ({
      ...control, independentlyVerified: false,
    })) })) };
  f.options.sites.push({ ...firstSite, name: 'Other', url: 'https://other.example/{}' });
  const originalFetch = f.options.fetchImpl;
  f.options.fetchImpl = async (url, request) => {
    const body = request.body && JSON.parse(request.body);
    if (body?.site === 'Example' && body.username.startsWith('missing')) {
      const current = await originalFetch(url, request);
      const payload = await current.json();
      payload.result.status = 'found';
      payload.result.statusCode = 200;
      return { ...current, json: async () => payload };
    }
    return originalFetch(url, request);
  };
  const report = await runControls(f.options);
  assert.equal(report.complete, false);
  assert.equal(report.rows.filter(row => row.pass === 'verification').length, 9);
  assert.equal(report.rows.filter(row => row.pass === 'verification' && row.confirmed).length, 6);
  assert.equal(report.rows.filter(row => row.source === 'Other' && row.pass === 'verification').length, 4);
  assert.equal(report.rows.filter(row => row.source === 'Example' && (row.pass === 1 || row.pass === 2)).length, 0);
  assert.equal(report.rows.filter(row => row.source === 'Other' && (row.pass === 1 || row.pass === 2)).length, 8);
});

test('generic positive signals do not confirm controls or trigger repeatability passes', async t => {
  const f = fixture(t);
  const firstSite = f.options.sites[0];
  const secondSite = { ...firstSite, name: 'Other', url: 'https://other.example/{}' };
  f.options.sites.push(secondSite);
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [firstSite.name, secondSite.name].map(source => ({ source, controls: controls.map(control => ({
      ...control, independentlyVerified: false,
    })) })) };
  const report = await runControls(f.options);
  assert.equal(report.complete, false);
  assert.equal(report.rows.filter(row => row.pass === 'verification' &&
    row.expected === 'found' && row.confirmed).length, 0);
  assert.equal(report.rows.filter(row => row.pass === 'verification' &&
    row.expected === 'found' && row.identitySpecificPositive === false).length, 4);
  assert.equal(report.rows.filter(row => row.controlId === 'selection').every(row =>
    row.reasons.includes('identity_specific_positive_signal_unverified')), true);
  assert.equal(report.rows.some(row => row.pass === 1 || row.pass === 2), false);
});

test('verification manifest rejects duplicate sources before making requests', async t => {
  const f = fixture(t);
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [manifest.sources[0], manifest.sources[0]].map(entry => ({
      ...entry, controls: entry.controls.map(control => ({ ...control, independentlyVerified: false })),
    })) };
  await assert.rejects(runControls(f.options), /Invalid verification source/);
  assert.equal(f.profileCalls(), 0);
});
