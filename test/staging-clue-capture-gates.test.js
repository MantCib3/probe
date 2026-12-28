'use strict';

process.env.NODE_ENV = 'test';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';
delete process.env.TURNSTILE_SECRET;
delete process.env.PROBE_STAGING;
delete process.env.STAGING_PROBE_KEY;

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');
const config = require('../lib/config');
const probeEngine = require('../lib/probe-engine');
const profileMetadata = require('../profile-metadata');
const { handleLinkGraph, handleAvatarHash, handleGravatar } = require('../lib/routes/intel');
const { handleFreeCapture } = require('../lib/routes/free-capture');
const { verdictProjection } = require('../lib/evidence-envelope');
const { SITES } = config;

function response() {
  const res = new EventEmitter();
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.writeHead = (status, headers = {}) => { res.statusCode = status; res.headers = headers; };
  res.write = chunk => { res.body = (res.body || '') + chunk; };
  res.end = chunk => { res.body = (res.body || '') + (chunk || ''); res.writableEnded = true; res.emit('finish'); };
  return res;
}

function request(body, method = 'POST') {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method, headers: {}, socket: { remoteAddress: 'staging-gate-fixture' } });
  return req;
}

function setStaging(t, value) {
  const previous = process.env.PROBE_STAGING;
  t.after(() => {
    if (previous === undefined) delete process.env.PROBE_STAGING;
    else process.env.PROBE_STAGING = previous;
  });
  if (value === undefined) delete process.env.PROBE_STAGING;
  else process.env.PROBE_STAGING = value;
}

async function call(handler, body, ...args) {
  const res = response();
  const finished = new Promise(resolve => res.once('finish', resolve));
  await handler(request(body), res, ...args);
  await finished;
  return res;
}

function setProductionIdentity(t, identity) {
  for (const name of ['NODE_ENV', 'PROBE_DEV', 'RENDER_SERVICE_NAME', 'PROBE_SERVICE_NAME']) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    delete process.env[name];
  }
  process.env.NODE_ENV = 'production';
  if (identity) process.env.RENDER_SERVICE_NAME = identity;
}

test('newly staging-gated clue and capture routes return the unavailable response off staging', async t => {
  const calls = [
    () => call(handleLinkGraph, { links: [] }),
    () => call(handleAvatarHash, { items: [] }),
    () => call(handleGravatar, { hash: 'a'.repeat(64) }, new URL('https://probe.test/api/gravatar/profile')),
    () => call(handleFreeCapture, { name: 'GitHub', username: 'alice' }, { skipRateLimit: true }),
  ];
  for (const value of [undefined, '0', 'true']) {
    setStaging(t, value);
    for (const invoke of calls) {
      const res = await invoke();
      assert.equal(res.statusCode, 404);
      assert.deepEqual(JSON.parse(res.body), { error: 'Unavailable.' });
      assert.equal(res.headers['Content-Type'], 'application/json');
      assert.equal(res.headers['Cache-Control'], 'no-store');
    }
  }
});

test('staging flag alone or a non-staging identity cannot enable routes in production', async t => {
  setStaging(t, '1');
  setProductionIdentity(t);
  const calls = [
    () => call(handleLinkGraph, { links: [] }),
    () => call(handleAvatarHash, { items: [] }),
    () => call(handleGravatar, { hash: 'a'.repeat(64) }, new URL('https://probe.test/api/gravatar/profile')),
    () => call(handleFreeCapture, { name: 'GitHub', username: 'alice' }, { skipRateLimit: true }),
  ];
  for (const identity of [undefined, 'probe-production']) {
    if (identity) process.env.RENDER_SERVICE_NAME = identity;
    for (const invoke of calls) {
      const res = await invoke();
      assert.equal(res.statusCode, 404);
      assert.deepEqual(JSON.parse(res.body), { error: 'Unavailable.' });
      assert.equal(res.headers['Cache-Control'], 'no-store');
    }
  }
});

test('staging-gated routes preserve their existing success behavior on staging', async t => {
  setStaging(t, '1');
  const graph = await call(handleLinkGraph, { links: [], cfToken: 'fixture' });
  assert.equal(graph.statusCode, 200);
  assert.deepEqual(JSON.parse(graph.body), { results: [] });

  const avatar = await call(handleAvatarHash, { items: [], cfToken: 'fixture' });
  assert.equal(avatar.statusCode, 200);
  assert.deepEqual(JSON.parse(avatar.body), { results: [] });

  const gravatar = await call(handleGravatar, { hash: 'invalid' }, new URL('https://probe.test/api/gravatar/profile'));
  assert.equal(gravatar.statusCode, 400);
  assert.deepEqual(JSON.parse(gravatar.body), { error: 'Invalid request.' });

  const auto = SITES.find(site => !site.defunct && !site.undetectable);
  const captured = await call(handleFreeCapture, { name: auto.name, username: 'alice' }, {
    skipRateLimit: true,
    transport: async () => ({ status: 200, headers: { 'content-type': 'text/html' },
      body: '<title>alice</title><meta name="description" content="alice profile">', truncated: false }),
  });
  assert.equal(captured.statusCode, 200);
  assert.equal(JSON.parse(captured.body).tier, 'free');
});

test('ordinary scan exposes Keybase proofs only while staging is enabled', async t => {
  const site = SITES.find(candidate => candidate.name === 'Keybase');
  assert.ok(site);
  const previousSites = config.getScanSites;
  const previousProbe = probeEngine.probeWithDeadline;
  config.getScanSites = () => [site];
  probeEngine.probeWithDeadline = (_site, username) => ({
    promise: Promise.resolve(probeEngine.withProfile({
      name: site.name, category: site.category, url: site.url.replace('{}', username),
      status: 'found', statusCode: 200, confidence: 0.9, reasonCodes: ['fixture'],
      evidence: { bodyHash: 'fixture' },
    }, site, username, Buffer.from(JSON.stringify({ them: [{
      basics: { username }, proofs_summary: { all: [{
        proof_type: 'twitter', nametag: 'lead', service_url: 'https://x.com/lead',
      }] },
    }] })), 'application/json', site.apiUrl.replace('{}', username))), cancel() {},
  });
  t.after(() => {
    config.getScanSites = previousSites;
    probeEngine.probeWithDeadline = previousProbe;
  });
  const { handleScan } = require('../lib/routes/scan');

  const scan = async staging => {
    setStaging(t, staging ? '1' : undefined);
    const req = new EventEmitter();
    req.headers = {};
    req.socket = { remoteAddress: `keybase-${staging}` };
    const res = response();
    const finished = new Promise(resolve => res.once('finish', resolve));
    handleScan(req, res, new URL('https://probe.test/api/check?username=alice'));
    await finished;
    return res.body.split('\n\n').map(line => line.slice(6)).filter(Boolean).map(JSON.parse);
  };

  const outside = (await scan(false)).find(event => event.type === 'result' && event.name === 'Keybase');
  const inside = (await scan(true)).find(event => event.type === 'result' && event.name === 'Keybase');
  assert.ok(outside.profile);
  assert.equal(outside.profile?.keybaseProofs, undefined);
  assert.equal(outside.profileProvenance?.keybaseProofs, undefined);
  assert.equal(outside.enrichment?.fields?.keybaseProofs, undefined);
  assert.equal(inside.profile.keybaseProofs[0].nametag, 'lead');
  assert.ok(inside.enrichment.fields.keybaseProofs);
  assert.deepEqual(verdictProjection(outside), verdictProjection(inside));
  setProductionIdentity(t);
  const production = (await scan(true)).find(event => event.type === 'result' && event.name === 'Keybase');
  assert.ok(production.profile);
  assert.equal(production.profile?.keybaseProofs, undefined);
  assert.equal(production.profileProvenance?.keybaseProofs, undefined);
  assert.equal(production.enrichment?.fields?.keybaseProofs, undefined);
  assert.deepEqual(verdictProjection(production), verdictProjection(inside));
});

test('Keybase follow-up merge omits proofs outside a valid staging deployment', t => {
  const site = SITES.find(candidate => candidate.name === 'Keybase');
  const url = site.apiUrl.replace('{}', 'alice');
  const body = JSON.stringify({ them: [{ basics: { username: 'alice' }, proofs_summary: { all: [{
    proof_type: 'twitter', nametag: 'lead', service_url: 'https://x.com/lead',
  }] } }] });
  const extracted = profileMetadata.extractProfileWithProvenance(site, 'alice', body, 'application/json', url);
  const previousMerge = profileMetadata.mergeFollowUpWithProvenance;
  profileMetadata.mergeFollowUpWithProvenance = () => structuredClone(extracted);
  t.after(() => { profileMetadata.mergeFollowUpWithProvenance = previousMerge; });
  setStaging(t, '1');
  const original = probeEngine.withProfile({ status: 'found', reasonCodes: ['fixture'] },
    site, 'alice', body, 'application/json', url);
  const merge = () => probeEngine.mergeFollowUpProfile(original, site, 'alice', { body, contentType: 'application/json', url });
  const staging = merge();
  assert.ok(staging.profile.keybaseProofs);
  assert.ok(staging.enrichment.fields.keybaseProofs);
  setProductionIdentity(t);
  for (const identity of [undefined, 'probe-production']) {
    if (identity) process.env.RENDER_SERVICE_NAME = identity;
    const production = merge();
    assert.equal(production.profile.keybaseProofs, undefined);
    assert.equal(production.enrichment?.fields?.keybaseProofs, undefined);
    assert.deepEqual(verdictProjection(production), verdictProjection(staging));
  }
});
