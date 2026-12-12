'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const {
  validateManifest, validateVerificationManifest, assertCampaign, runControls,
} = require('../tools/run-guarded-controls');
const { isGuardedControlSource, isVerificationCandidate } = require('../tools/guarded-control-scope');
const { createControlCampaign } = require('../tools/guarded-census-campaign');
const { createStagingHandler } = require('../staging-probe');

const site = {
  name: 'BuzzFeed', url: 'https://example.com/{}', checkMethod: 'message', expectedStatus: 200, defunct: true,
};
const controls = [
  { id: 'p1', username: 'positiveOne', expected: 'found', independentlyVerified: true },
  { id: 'p2', username: 'positiveTwo', expected: 'found', independentlyVerified: true },
  { id: 'n1', username: 'missingOne', expected: 'not_found', independentlyVerified: true },
  { id: 'n2', username: 'missingTwo', expected: 'not_found', independentlyVerified: true },
];
const candidateNames = [
  'BuzzFeed', 'darudar', 'Discord (User)', 'Eyeem', 'freesound', 'Gitea',
  'Iconfinder', 'InsaneJournal', 'Kwai', 'LeetCode', 'medyczka.pl',
  'Minecraft List', 'Myspreadshop', 'Topcoder', 'Ubisoft', 'uwu.ai',
  'VIP-blog', 'wego', 'Чатовка.net', 'Myspace',
];
const manifest = { schemaVersion: 1, sources: [{ source: site.name, controls }] };

function fixture(t, { blocked = false, credential = false, restartOnHeartbeat = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guarded-controls-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 2_000_000_000;
  let state = 'not_started';
  let used = 0;
  let campaignId;
  let profileCalls = 0;
  let healthCalls = 0;
  let instanceId = 'instance';
  const fingerprint = { test: 'fingerprint' };
  const snapshot = () => ({ instanceId, campaignId, state, requestLimit: 500, used, remaining: 500 - used });
  const fetchImpl = async (_url, request) => {
    const body = request.body && JSON.parse(request.body);
    let payload;
    if (!body) {
      healthCalls++;
      if (restartOnHeartbeat && healthCalls === 2) {
        instanceId = 'restarted';
        campaignId = undefined;
        state = 'not_started';
      }
      payload = { ok: true, deployment: { commit: 'commit' }, guardedCampaign: null,
        guardedControls: state === 'not_started' ? { instanceId, state } : snapshot(),
        runtimeFingerprint: fingerprint };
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
      payload = { ok: true, guardedControls: snapshot(), runtimeFingerprint: fingerprint,
        result: { status: blocked ? 'blocked' : expected, statusCode: blocked ? 403 : expected === 'found' ? 200 : 404,
          reasonCodes: [blocked ? 'blocked_http_403' : expected === 'found' ? 'site_positive_message' : 'http_404'] },
        ...(body.captureControlMarkers ? { controlMarkerEvidence: {
          positiveIdentityMarkers: ['<title>{} - Example profile</title>'], jsonIdentityPaths: [],
        } } : {}) };
    }
    return { ok: true, json: async () => payload };
  };
  const options = { manifest, sites: [{ ...site, ...(credential ? { credential: { env: 'TOKEN' } } : {}) }],
    outputDir: path.join(dir, 'output'), secret: 'a'.repeat(32), identityInfo: { commit: 'commit', fingerprint },
    fetchImpl, now: () => time, wait: async ms => { time += ms; } };
  return { options, profileCalls: () => profileCalls, healthCalls: () => healthCalls, time: () => time };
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
  assert.equal(validateManifest(recheck, [{ ...site, name: 'Patreon', defunct: false, undetectable: false }]).length, 1);
  recheck.sources[0].source = 'Example';
  assert.throws(() => validateManifest(recheck, [site]), /invalid/i);
});

test('guarded-control scope admits only the 20 explicit defunct candidates and preserves active eligibility', () => {
  assert.equal(candidateNames.length, 20);
  for (const name of candidateNames) {
    assert.equal(isVerificationCandidate(name), true);
    assert.equal(isGuardedControlSource({ name, defunct: true }), true, name);
  }
  assert.equal(isGuardedControlSource({ name: 'Other defunct source', defunct: true }), false);
  assert.equal(isGuardedControlSource({ name: 'Figma', undetectable: true }), false);
  assert.equal(isGuardedControlSource({ name: 'PyPI', defunct: false }), true);
  assert.equal(isGuardedControlSource({ name: 'Manual', undetectable: true }), true);
  assert.equal(isGuardedControlSource({ name: 'Manual', defunct: true, undetectable: true }), false);
});

test('verification manifests require independent attestations and reject duplicate handles or excess sources', () => {
  const sites = candidateNames.map(name => ({ ...site, name, defunct: true }));
  const sourceControls = controls;
  const pool = { mode: 'verification', schemaVersion: 1,
    sources: candidateNames.map(source => ({ source, controls: structuredClone(sourceControls) })) };
  assert.equal(validateVerificationManifest(pool, sites).length, 20);
  const unattested = structuredClone(pool);
  unattested.sources[0].controls[0].independentlyVerified = false;
  assert.throws(() => validateVerificationManifest(unattested, sites), /non-independent/);
  const duplicateHandle = structuredClone(pool);
  duplicateHandle.sources[0].controls[1].username = duplicateHandle.sources[0].controls[0].username;
  assert.throws(() => validateVerificationManifest(duplicateHandle, sites), /non-independent/);
  const tooMany = structuredClone(pool);
  tooMany.sources.push({ source: 'BuzzFeed duplicate', controls: structuredClone(sourceControls) });
  assert.throws(() => validateVerificationManifest(tooMany, sites), /Invalid verification manifest/);
});

test('unattested verification controls are rejected before contacting staging', async t => {
  const f = fixture(t);
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [{ source: site.name, controls: structuredClone(controls) }] };
  f.options.manifest.sources[0].controls[0].independentlyVerified = false;
  let calls = 0;
  f.options.fetchImpl = async () => { calls++; };
  await assert.rejects(runControls(f.options), /non-independent/);
  assert.equal(calls, 0);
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
  assert.equal(f.healthCalls(), 7);
  assert.equal(report.rows.length, 8);
  assert.deepEqual(report.rows.map(row => row.pass), [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.ok(f.time() >= 2_000_000_000 + 65 * 60 * 1000);
  for (const file of ['campaign.json', 'guarded-controls.csv']) {
    const text = fs.readFileSync(path.join(f.options.outputDir, file), 'utf8');
    for (const control of controls) assert.equal(text.includes(control.username), false);
  }
});

test('campaign aborts if the staging process restarts during a host cooldown', async t => {
  const f = fixture(t, { restartOnHeartbeat: true });
  await assert.rejects(runControls(f.options), /identity, state or budget mismatch/);
  assert.equal(f.profileCalls(), 4);
  assert.equal(f.healthCalls(), 2);
});

test('bare 200 outcomes are not confirmed as identity-positive evidence', async t => {
  const f = fixture(t);
  const originalFetch = f.options.fetchImpl;
  f.options.fetchImpl = async (url, request) => {
    const body = request.body && JSON.parse(request.body);
    const response = await originalFetch(url, request);
    if (!body?.guardedControls || !body.username.startsWith('positive')) return response;
    const payload = await response.json();
    payload.result.reasonCodes = ['site_status_code_200'];
    return { ...response, json: async () => payload };
  };
  const report = await runControls(f.options);
  const positives = report.rows.filter(row => row.pass === 1 || row.pass === 2)
    .filter(row => row.expected === 'found');
  assert.equal(positives.length, 4);
  assert.ok(positives.every(row => row.status === 'found' && row.confirmed === false));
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

test('staging HTTP errors retain safe diagnostics without leaking controls or secrets', async t => {
  for (const [message, expected] of [
    ['Invalid automatic source, variant or username.', 'Invalid automatic source, variant or username.'],
    [`${controls[0].username} ${'a'.repeat(32)}`, 'error detail unavailable or withheld'],
  ]) {
    const f = fixture(t);
    const originalFetch = f.options.fetchImpl;
    f.options.fetchImpl = async (url, request) => {
      const body = request.body && JSON.parse(request.body);
      if (body?.guardedControls) return { ok: false, status: 400, json: async () => ({ error: message }) };
      return originalFetch(url, request);
    };
    await assert.rejects(runControls(f.options), error => error.message.includes(expected));
    const report = JSON.parse(fs.readFileSync(path.join(f.options.outputDir, 'campaign.json'), 'utf8'));
    assert.match(report.failure, /Staging HTTP 400/);
    assert.ok(report.failure.includes(expected));
    assert.equal(report.failure.includes(controls[0].username), false);
    assert.equal(report.failure.includes(f.options.secret), false);
    assert.equal(report.stopAcknowledged, true);
  }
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

test('real staging wiring admits defunct candidates only to guarded controls', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'controls-route-test-'));
  const variables = ['NODE_ENV', 'PROBE_STAGING', 'STAGING_PROBE_KEY', 'PROBE_GUARDED_CONTROLS',
    'PROBE_GUARDED_CONTROLS_BUDGET_PATH', 'PROBE_GUARDED_CENSUS', 'PROBE_GUARDED_CENSUS_BUDGET_PATH'];
  const previous = Object.fromEntries(variables.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    NODE_ENV: 'test', PROBE_STAGING: '1', STAGING_PROBE_KEY: 'a'.repeat(32),
    PROBE_GUARDED_CONTROLS: '1', PROBE_GUARDED_CONTROLS_BUDGET_PATH: path.join(dir, 'budget.sqlite'),
    PROBE_GUARDED_CENSUS: '0',
  });
  delete process.env.PROBE_GUARDED_CENSUS_BUDGET_PATH;
  const engine = require('../lib/probe-engine');
  const originalProbe = engine.probeWithDeadline;
  const seen = [];
  engine.probeWithDeadline = (candidate, _username, _deadline, options) => {
    seen.push(candidate.name);
    assert.equal(typeof options.requestGuard, 'function');
    return { promise: Promise.resolve({ status: 'unknown', statusCode: 0, reasonCodes: ['fixture'] }),
      cancel() {} };
  };
  t.after(() => {
    engine.probeWithDeadline = originalProbe;
    for (const key of variables) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    delete require.cache[require.resolve('../lib/routes/staging')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { handleStaging } = require('../lib/routes/staging');
  const { SITES, GUARDED_CONTROL_CANDIDATES } = require('../lib/config');
  assert.equal(SITES.some(candidate => candidate.name === 'BuzzFeed'), false);
  assert.equal(GUARDED_CONTROL_CANDIDATES.length, 20);
  const request = async (method, route, body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = { authorization: `Bearer ${'a'.repeat(32)}` };
    req.setTimeout = () => {};
    const res = new EventEmitter();
    res.writeHead = status => { res.status = status; };
    res.end = text => { res.payload = JSON.parse(text); res.writableEnded = true; };
    await handleStaging(route, req, res);
    return res;
  };
  const health = await request('GET', '/api/staging-health');
  const identity = { instanceId: health.payload.guardedControls.instanceId, campaignId: randomUUID() };
  const start = await request('POST', '/api/staging-probe', {
    controlCampaign: { action: 'start', ...identity },
  });
  assert.equal(start.status, 200);
  for (const name of ['BuzzFeed', 'Gitea']) {
    const response = await request('POST', '/api/staging-probe',
      { site: name, username: 'testuser', guardedControls: true, ...identity });
    assert.equal(response.status, 200, name);
  }
  for (const name of ['Ask.fm', 'Figma']) {
    const response = await request('POST', '/api/staging-probe',
      { site: name, username: 'testuser', guardedControls: true, ...identity });
    assert.equal(response.status, 400, name);
  }
  const unguarded = await request('POST', '/api/staging-probe', { site: 'BuzzFeed', username: 'testuser' });
  assert.equal(unguarded.status, 400);
  assert.deepEqual(seen, ['BuzzFeed', 'Gitea']);
  const stop = await request('POST', '/api/staging-probe', {
    controlCampaign: { action: 'stop', ...identity },
  });
  assert.equal(stop.status, 200);
  assert.equal(stop.payload.guardedControls.used, 0);
});

test('verified controls are not replayed until the host cap window has elapsed', async t => {
  const f = fixture(t);
  const secondSite = { ...site, name: 'darudar', url: 'https://other.example/{}' };
  f.options.sites.push(secondSite);
  f.options.manifest = {
    mode: 'verification',
    schemaVersion: 1,
    sources: [site.name, secondSite.name].map(source => ({
      source, controls: structuredClone(controls),
    })),
  };
  const report = await runControls(f.options);
  assert.equal(report.complete, true);
  assert.equal(report.used, 24);
  assert.equal(f.profileCalls(), 24);
  const verified = report.rows.filter(row => row.pass === 'verification');
  assert.equal(verified.length, 8);
  assert.equal(report.rows.filter(row => row.pass === 1).length, 8);
  assert.equal(report.rows.filter(row => row.pass === 2).length, 8);
  assert.ok(verified.every(row => row.confirmed === true));
  assert.ok(verified.filter(row => row.controlId.startsWith('p'))
    .every(row => Array.isArray(row.markerEvidence.positiveIdentityMarkers)));
  assert.ok(verified.every(row => !Object.hasOwn(row, 'candidateUrl')));
  const csvText = fs.readFileSync(path.join(f.options.outputDir, 'guarded-controls.csv'), 'utf8');
  assert.equal(csvText.includes('candidateUrl'), false);
  for (const control of controls) assert.equal(csvText.includes(control.username), false);
  assert.ok(f.time() >= 2_000_000_000 + (2 * 65 * 60 * 1000));
  assert.ok(f.time() < 2_000_000_000 + (2 * 65 * 60 * 1000) + (10 * 60 * 1000));
});

test('failed control verification is held while the next source proceeds', async t => {
  const f = fixture(t);
  const second = structuredClone(manifest.sources[0]);
  second.source = 'darudar';
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [manifest.sources[0], second] };
  f.options.sites.push({ ...site, name: 'darudar', url: 'https://other.example/{}' });
  const originalFetch = f.options.fetchImpl;
  f.options.fetchImpl = async (url, request) => {
    const body = request.body && JSON.parse(request.body);
    if (body?.site === 'BuzzFeed' && body.username.startsWith('missing')) {
      const current = await originalFetch(url, request);
      const payload = await current.json();
      payload.result.status = 'found';
      payload.result.statusCode = 200;
      return { ...current, json: async () => payload };
    }
    return originalFetch(url, request);
  };
  const report = await runControls(f.options);
  assert.equal(report.complete, true);
  assert.equal(report.rows.filter(row => row.pass === 'verification' && row.source === 'BuzzFeed').length, 5);
  assert.equal(report.rows.filter(row => row.pass === 'verification' && row.source === 'BuzzFeed').filter(row => row.confirmed).length, 2);
  assert.equal(report.rows.some(row => row.source === 'darudar' && row.pass === 'verification'), true);
  assert.equal(report.rows.some(row => row.source === 'darudar' && row.pass === 1), true);
  assert.equal(report.used, 16);
  assert.equal(f.profileCalls(), 16);
  const artifact = fs.readFileSync(path.join(f.options.outputDir, 'campaign.json'), 'utf8');
  for (const control of controls) assert.equal(artifact.includes(control.username), false);
});

test('two blocked verification controls hold one source without aborting the campaign', async t => {
  const f = fixture(t);
  const secondSite = { ...site, name: 'darudar', url: 'https://other.example/{}' };
  f.options.sites.push(secondSite);
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [site.name, secondSite.name].map(source => ({
      source, controls: structuredClone(controls),
    })) };
  const originalFetch = f.options.fetchImpl;
  f.options.fetchImpl = async (url, request) => {
    const body = request.body && JSON.parse(request.body);
    const response = await originalFetch(url, request);
    if (body?.site !== site.name || !body.guardedControls) return response;
    const payload = await response.json();
    payload.result = { status: 'blocked', statusCode: 403, reasonCodes: ['blocked_http_403'] };
    return { ...response, json: async () => payload };
  };
  const report = await runControls(f.options);
  assert.equal(report.complete, true);
  assert.equal(report.used, 14);
  assert.equal(f.profileCalls(), 14);
  assert.equal(report.rows.filter(row => row.source === site.name && row.status === 'blocked').length, 2);
  assert.equal(report.rows.filter(row => row.source === site.name && row.status === 'held').length, 2);
  assert.equal(report.rows.some(row => row.source === 'darudar' && row.pass === 2), true);
});

test('verification manifest rejects duplicate sources before making requests', async t => {
  const f = fixture(t);
  f.options.manifest = { mode: 'verification', schemaVersion: 1,
    sources: [manifest.sources[0], manifest.sources[0]] };
  await assert.rejects(runControls(f.options), /Invalid verification source/);
  assert.equal(f.profileCalls(), 0);
});
