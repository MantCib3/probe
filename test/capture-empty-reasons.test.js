'use strict';

process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const honesty = require('../lib/capture-honesty');
const profileMetadata = require('../profile-metadata');
const engine = require('../lib/probe-engine');
const { handleFreeCapture } = require('../lib/routes/free-capture');
const { createStagingHandler } = require('../staging-probe');
const unchecked = { items: [], checks: [], message: 'archive traces not checked' };

function response() {
  const res = new EventEmitter();
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.write = chunk => { res.body = (res.body || '') + chunk; };
  res.end = chunk => { res.body = (res.body || '') + (chunk || ''); res.writableEnded = true; res.emit('finish'); };
  return res;
}

test('empty reasons distinguish actual status and attempt states', () => {
  const cases = [
    [{ status: 'blocked' }, 'blocked'],
    [{ reason: 'blocked' }, 'blocked'],
    [{ status: 'not_found' }, 'not_found'],
    [{ status: 'unknown' }, 'unknown'],
    [{ status: 'timeout' }, 'fetch_error'],
    [{ status: 'found', captureAttempt: { attempted: false, reason: 'engine_resolved' } }, 'engine_resolved'],
    [{ status: 'found', captureAttempt: { attempted: false, reason: 'no_body' } }, 'no_body'],
    [{ status: 'found', captureAttempt: { attempted: false, reason: 'privacy_restricted' } }, 'privacy_restricted'],
    [{ status: 'found', captureAttempt: { attempted: false, reason: 'extraction_error' } }, 'extraction_error'],
    [{ status: 'found', captureAttempt: { attempted: true, rulesAvailable: false } }, 'no_extraction_rules'],
    [{ status: 'found', captureAttempt: { attempted: true, rulesAvailable: true } }, 'no_fields_matched'],
    [{ status: 'found', captureAttempt: { attempted: true, truncated: true } }, 'body_truncated'],
    [{ status: 'skipped', reasonCodes: ['suppressed_by_request'] }, 'suppressed'],
    [{ status: 'auth_required' }, 'blocked'],
    [{ status: 'unknown', reasonCodes: ['body_authentication_required'] }, 'blocked'],
    [{ status: 'unknown', reasonCodes: ['request_error'] }, 'fetch_error'],
    [{ status: 'unknown', reasonCodes: ['site_absence_unconfirmed_read_ceiling'] }, 'body_truncated'],
    [{ status: 'unknown', captureAttempt: { attempted: true, rulesAvailable: false } }, 'no_extraction_rules'],
    [{ lane: 'manual', status: 'manual', outcome: 'not_attempted_prohibited' }, 'manual_prohibited'],
    [{ lane: 'manual', status: 'manual', outcome: 'not_attempted_deadline' }, 'manual_deadline'],
    [{ lane: 'manual', status: 'manual', outcome: 'not_attempted_robots_unverified' }, 'manual_robots_unverified'],
    [{ lane: 'manual', status: 'manual', outcome: 'not_attempted_error' }, 'manual_start_error'],
    [{ lane: 'manual', status: 'manual', outcome: 'not_attempted_suppressed' }, 'suppressed'],
    [{ lane: 'manual', status: 'found', attempted: true }, 'manual_metadata_only'],
  ];
  for (const [result, code] of cases) {
    const reason = honesty.captureEmptyReason(result);
    assert.equal(reason.code, code);
    assert.ok(reason.message);
  }
  assert.match(honesty.captureEmptyReason({ captureAttempt: { attempted: false, reason: 'no_body' } }).message, /no body/i);
  assert.match(honesty.captureEmptyReason({ status: 'skipped', reasonCodes: ['suppressed_by_request'] }).message, /suppressed/i);
});

test('meaningful fields clear stale reasons and empty containers do not', () => {
  const captureEmptyReason = { code: 'blocked', message: 'stale' };
  assert.equal(honesty.captureEmptyReason({ profile: { bio: '  hello  ' }, captureEmptyReason }), undefined);
  assert.equal(honesty.captureEmptyReason({ profile: { followers: 0 }, captureEmptyReason }), undefined);
  for (const profile of [{ verified: true }, { isAdmin: false }, { isModerator: false }]) {
    assert.equal(honesty.captureEmptyReason({ profile, captureEmptyReason }), undefined);
  }
  assert.equal(honesty.captureEmptyReason({ profile: { verified: false }, captureEmptyReason }).code, 'blocked');
  assert.equal(honesty.captureEmptyReason({ profile: { bio: ' ', links: [], nested: {} }, captureEmptyReason }).code, 'blocked');
  assert.equal(honesty.captureEmptyReason({ profile: { bio: ' ' }, captureAttempt: { attempted: true } }).code, 'no_fields_matched');
  assert.equal(honesty.captureEmptyReason({ profile: { name: 'Alice' },
    captureAttempt: { attempted: false, reason: 'metadata_only' } }), undefined);
  assert.equal(honesty.captureEmptyReason({ captureAttempt: {
    attempted: false, reason: 'metadata_only', truncated: true,
  } }).code, 'metadata_only');
});

test('UMD and stored reasons use the same validated fixed catalogue', () => {
  const context = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../lib/capture-honesty'), 'utf8'), context);
  assert.equal(context.CaptureHonesty.captureEmptyReason({ status: 'blocked' }).code, 'blocked');
  const stored = { code: 'no_fields_matched', message: '<img onerror=alert(1)>' };
  assert.deepEqual(honesty.captureEmptyReason({ captureEmptyReason: stored }), honesty.sanitizeCaptureEmptyReason(stored));
  assert.equal(honesty.captureEmptyReason({ captureEmptyReason: stored }).message, honesty.REASON_MESSAGES.no_fields_matched);
  assert.equal(honesty.sanitizeCaptureEmptyReason({ code: '__proto__', message: 'bad' }), undefined);
  assert.equal(honesty.captureEmptyReason({ captureEmptyReason: stored, captureAttempt: { attempted: true, truncated: true } }).code, 'body_truncated');
  for (const code of ['no_body', 'privacy_restricted', 'extraction_error', 'suppressed']) {
    const result = honesty.captureEmptyReason({ captureAttempt: { attempted: false, reason: code } });
    assert.deepEqual(honesty.sanitizeCaptureEmptyReason(result), result);
  }
  assert.deepEqual(honesty.withArchiveTrace({}).archiveTrace, unchecked);
  const existing = { archiveTrace: { items: ['kept'], checks: [], message: 'checked' } };
  assert.equal(honesty.withArchiveTrace(existing), existing);
});

test('profile extraction records only staging attempt facts', t => {
  const original = {
    extractProfileWithProvenance: profileMetadata.extractProfileWithProvenance,
    extractProfileDetails: profileMetadata.extractProfileDetails,
    hintFor: profileMetadata.hintFor,
  };
  t.after(() => Object.assign(profileMetadata, original));
  profileMetadata.extractProfileWithProvenance = () => null;
  profileMetadata.extractProfileDetails = () => ({ profile: null, provenance: {} });
  profileMetadata.hintFor = () => null;
  const site = { name: 'Fixture', url: 'https://example.com/{}' };
  const result = { status: 'found', statusCode: 200, url: 'https://example.com/alice' };
  const run = (body, contentType, truncated) => engine.withProfile(result, site, 'alice', body, contentType, result.url, truncated);
  assert.equal(honesty.captureEmptyReason(run('{}', 'application/json')).code, 'no_extraction_rules');
  assert.equal(honesty.captureEmptyReason(run('<html></html>', 'text/html')).code, 'no_fields_matched');
  assert.equal(honesty.captureEmptyReason(run('<html></html>', 'text/html', true)).code, 'body_truncated');
  assert.equal(honesty.captureEmptyReason(run('', 'text/html')).code, 'no_body');
  const engineResult = engine.withProfile(result, { ...site, engineId: 'fixture' }, 'alice', '{}', 'application/json', result.url);
  assert.equal(honesty.captureEmptyReason(engineResult).code, 'engine_resolved');
  const restricted = engine.withProfile(result, { ...site, url: 'https://forum.breastcancernow.org/{}' },
    'alice', '{}', 'application/json', result.url);
  assert.equal(honesty.captureEmptyReason(restricted).code, 'privacy_restricted');
  delete process.env.PROBE_STAGING;
  try { assert.equal(run('{}', 'application/json').captureAttempt, undefined); }
  finally { process.env.PROBE_STAGING = '1'; }
});

test('deadline results expose reasons only on staging', async () => {
  const site = { name: 'Private fixture', url: 'https://example.com/{}', requiresAuth: true };
  const staging = await engine.probeWithDeadline(site, 'alice').promise;
  assert.equal(staging.captureEmptyReason.code, 'blocked');
  assert.deepEqual(staging.archiveTrace, unchecked);
  delete process.env.PROBE_STAGING;
  try {
    const outside = await engine.probeWithDeadline(site, 'alice').promise;
    assert.equal(outside.captureEmptyReason, undefined);
    assert.equal(outside.archiveTrace, undefined);
    assert.equal(outside.status, staging.status);
  } finally { process.env.PROBE_STAGING = '1'; }
});

async function freeCapture(transport, payload = { name: 'GitHub', username: 'alice' }) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  Object.assign(req, { method: 'POST', headers: {}, socket: { remoteAddress: 'fixture' } });
  const res = response();
  await handleFreeCapture(req, res, { skipRateLimit: true, transport,
    suppression: { suppressionConfigured: () => false }, logger: { warn() {} } });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('free capture reports actual failures and leaves successful metadata unchanged', async () => {
  const reply = (status, body, truncated = false, type = 'text/html') => async () => ({
    status, headers: { 'content-type': type }, body, truncated,
  });
  const cases = [
    [reply(200, '<html></html>'), 'no_fields_matched'],
    [reply(200, '<html></html>', true), 'body_truncated'],
    [reply(200, '<title>Just a moment</title>'), 'blocked'],
    [reply(200, '<title>Page Not Found</title>'), 'not_found'],
    [reply(403, ''), 'blocked'],
    [reply(404, ''), 'not_found'],
    [reply(200, '{}', false, 'application/json'), 'unsupported_content'],
    [async () => { throw new Error('network'); }, 'fetch_error'],
  ];
  for (const [transport, code] of cases) {
    const result = await freeCapture(transport);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.captureEmptyReason.code, code);
    assert.deepEqual(result.body.archiveTrace, unchecked);
  }
  const success = await freeCapture(reply(200, '<title>Example</title>'));
  assert.equal(success.body.ok, true);
  assert.equal(success.body.metadata.title, 'Example');
  assert.equal(success.body.captureEmptyReason.code, 'metadata_only');
  assert.deepEqual(success.body.archiveTrace, unchecked);
  const truncatedSuccess = await freeCapture(reply(200, '<title>Example</title>', true));
  assert.equal(truncatedSuccess.body.truncated, true);
  assert.equal(truncatedSuccess.body.captureEmptyReason.code, 'metadata_only');
  const invalid = await freeCapture(null, { name: 'not a source', username: 'alice' });
  assert.equal(invalid.body.captureEmptyReason.code, 'request_rejected');
});

test('free capture keeps production response payloads unchanged even if the route gate is bypassed', async t => {
  const gate = require('../lib/routes/staging-gate');
  const originalGate = gate.unavailableOutsideStaging;
  const routePath = require.resolve('../lib/routes/free-capture');
  const originalCache = require.cache[routePath];
  gate.unavailableOutsideStaging = () => false;
  delete require.cache[routePath];
  const handler = require('../lib/routes/free-capture').handleFreeCapture;
  gate.unavailableOutsideStaging = originalGate;
  require.cache[routePath] = originalCache;
  delete process.env.PROBE_STAGING;
  t.after(() => { process.env.PROBE_STAGING = '1'; });
  async function invoke(payload, transport) {
    const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
    Object.assign(req, { method: 'POST', headers: {}, socket: { remoteAddress: 'fixture' } });
    const res = response();
    await handler(req, res, { skipRateLimit: true, transport,
      suppression: { suppressionConfigured: () => false }, logger: { warn() {} } });
    return JSON.parse(res.body);
  }
  const invalid = await invoke({ name: 'invalid', username: 'alice' });
  assert.deepEqual(invalid, { ok: false, error: 'free_capture_automatic_sources_only' });
  const failed = await invoke({ name: 'GitHub', username: 'alice' }, async () => { throw new Error('network'); });
  assert.deepEqual(failed, { ok: false, error: 'capture_failed' });
  const success = await invoke({ name: 'GitHub', username: 'alice' }, async () => ({
    status: 200, headers: { 'content-type': 'text/html' }, body: '<title>Example</title>', truncated: false,
  }));
  assert.equal(success.ok, true);
  assert.equal(success.captureEmptyReason, undefined);
  assert.equal(success.archiveTrace, undefined);
});

test('server fallback reports unexpected capture failure only on staging', async t => {
  const http = require('node:http');
  const route = require('../lib/routes/free-capture');
  const originalHandler = route.handleFreeCapture;
  const originalCreate = http.createServer;
  const serverPath = require.resolve('../server');
  const previousServer = require.cache[serverPath];
  const previousKey = process.env.STAGING_PROBE_KEY;
  let dispatch;
  process.env.STAGING_PROBE_KEY = 'a'.repeat(64);
  route.handleFreeCapture = async () => { throw new Error('fixture'); };
  http.createServer = callback => { dispatch = callback; return new EventEmitter(); };
  delete require.cache[serverPath];
  try { require('../server'); } finally {
    route.handleFreeCapture = originalHandler;
    http.createServer = originalCreate;
    if (previousServer) require.cache[serverPath] = previousServer;
    else delete require.cache[serverPath];
  }
  t.after(() => {
    process.env.PROBE_STAGING = '1';
    if (previousKey === undefined) delete process.env.STAGING_PROBE_KEY;
    else process.env.STAGING_PROBE_KEY = previousKey;
  });
  async function invoke() {
    const req = Readable.from([]);
    Object.assign(req, { method: 'POST', url: '/api/capture/free', headers: {}, socket: { remoteAddress: 'fixture' } });
    const res = response();
    res.setHeader = () => {};
    const finished = new Promise(resolve => res.once('finish', resolve));
    dispatch(req, res);
    await finished;
    return JSON.parse(res.body);
  }
  const staging = await invoke();
  assert.equal(staging.captureEmptyReason.code, 'capture_failed');
  assert.deepEqual(staging.archiveTrace, unchecked);
  delete process.env.PROBE_STAGING;
  assert.deepEqual(await invoke(), { ok: false, error: 'capture_failed' });
});

test('staging probe recomputes reason after result normalization', async () => {
  let probeResult = { status: 'found', profile: { name: 'Alice' },
    captureEmptyReason: { code: 'blocked', message: 'stale' } };
  const secret = 'a'.repeat(64);
  const handler = createStagingHandler({
    enabled: true, secret, sites: [{ name: 'Example' }],
    isValidUsername: () => true, readBody: async req => req.body,
    probeWithDeadline: () => ({ promise: Promise.resolve(probeResult), cancel() {} }),
    normalizeResult: result => result, deadlineMs: 1000, runtimeFingerprint: {},
  });
  const invoke = async () => {
    const req = { method: 'POST', headers: { authorization: 'Bearer ' + secret },
      body: '{"site":"Example","username":"alice"}', setTimeout() {} };
    const res = response();
    await handler('/api/staging-probe', req, res);
    return JSON.parse(res.body).result;
  };
  assert.equal((await invoke()).captureEmptyReason, undefined);
  assert.deepEqual((await invoke()).archiveTrace, unchecked);
  probeResult = { status: 'found', captureAttempt: { attempted: true, rulesAvailable: false } };
  assert.equal((await invoke()).captureEmptyReason.code, 'no_extraction_rules');
  probeResult.archiveTrace = { items: ['existing'], checks: [], message: 'checked' };
  assert.deepEqual((await invoke()).archiveTrace, probeResult.archiveTrace);
});

test('scan finalization removes stale reason after follow-up and remains staging-only', async t => {
  const config = require('../lib/config');
  const followUpModule = require('../lib/scan-follow-up');
  const site = config.SITES.find(entry => entry.name === 'GitHub');
  const originalSites = config.getScanSites;
  const originalProbe = engine.probeWithDeadline;
  const originalFollowUp = followUpModule.createScanFollowUp;
  config.getScanSites = () => [site];
  engine.probeWithDeadline = () => ({
    promise: Promise.resolve({ name: site.name, status: 'found', statusCode: 200,
      captureAttempt: { attempted: true }, captureEmptyReason: { code: 'no_fields_matched', message: 'old' } }),
    cancel() {}, controller: new AbortController(),
  });
  followUpModule.createScanFollowUp = () => async result => ({ ...result, profile: { name: 'Alice' } });
  delete require.cache[require.resolve('../lib/routes/scan')];
  const { handleScan } = require('../lib/routes/scan');
  t.after(() => {
    config.getScanSites = originalSites;
    engine.probeWithDeadline = originalProbe;
    followUpModule.createScanFollowUp = originalFollowUp;
    delete require.cache[require.resolve('../lib/routes/scan')];
  });
  const req = new EventEmitter();
  req.headers = {};
  req.socket = { remoteAddress: 'capture-reason-test' };
  const res = response();
  const finished = new Promise(resolve => res.once('finish', resolve));
  handleScan(req, res, new URL('https://probe.test/api/check?username=alice'));
  await finished;
  const result = res.body.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6))).find(event => event.type === 'result');
  assert.equal(result.profile.name, 'Alice');
  assert.equal(result.captureEmptyReason, undefined);
  assert.deepEqual(result.archiveTrace, unchecked);
});
