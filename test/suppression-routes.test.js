'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { suppressionDigest } = require('../lib/suppression');

const key = 'fixture-key-not-for-production-123456789';
const whole = 'suppressed-fixture-1';
const scoped = 'suppressed-fixture-2';
process.env.SUPPRESSION_HMAC_KEY = key;
process.env.SUPPRESSION_HASHES = [
  suppressionDigest(key, whole), suppressionDigest(key, scoped, 'fixture-source'),
].join(',');
delete process.env.SUPPRESSION_FILE;

const sites = [
  { name: 'Fixture one', sourceId: 'fixture-source', category: 'test', url: 'https://example.test/{}' },
  { name: 'Fixture two', category: 'test', url: 'https://example.test/{}' },
];
const config = require('../lib/config');
config.SITES = sites;
config.getScanSites = () => sites;
const scheduler = require('../lib/scan-scheduler');
let reservations = 0;
let probes = 0;
let fetches = 0;
scheduler.reserveScanSlot = () => { reservations++; return true; };
scheduler.verifyTurnstile = async () => true;
scheduler.acquireScanCapacity = () => ({ ready: Promise.resolve(true), cancel() {} });
scheduler.releaseScanCapacity = () => {};
scheduler.sourceCooldownResult = site => site.undetectable ? {
  name: site.name, status: 'blocked', statusCode: 0, reasonCodes: ['source_cooldown'],
} : null;
const engine = require('../lib/probe-engine');
engine.probeWithDeadline = site => {
  probes++;
  return { cancel() {}, promise: Promise.resolve({ name: site.name, status: 'not_found' }) };
};
const waves = require('../lib/scan-waves');
let preflightSkip = false;
waves.planScanWaves = () => ({
  normal: { total: sites.length, queue: preflightSkip ? sites.slice(1) : sites,
    skipped: preflightSkip ? [{ name: sites[0].name, category: 'test',
      url: 'https://example.test/fixture', status: 'skipped', reasonCodes: ['username_format_incompatible'] }] : [] },
  engine: { total: 0, queue: [], skipped: [] }, total: sites.length, scheduled: sites.length, skipped: 0,
});
waves.runScanWaves = async (plans, options) => {
  let done = 0;
  for (const result of plans[0].plan.skipped) options.onResult(result, null, ++done);
  for (const site of plans[0].plan.queue) options.onResult(await options.probe(site), site, ++done);
  return done;
};
const httpFetch = require('../lib/http-fetch');
httpFetch.fetchText = async () => { fetches++; return ''; };
const { handleScan } = require('../lib/routes/scan');
const { handleDorkSearch } = require('../lib/routes/dork-search');

function response() {
  const res = new EventEmitter();
  let resolve;
  res.finished = new Promise(done => { resolve = done; });
  res.writeHead = status => { res.status = status; };
  res.write = chunk => { res.body += chunk; };
  res.end = chunk => { res.body += chunk || ''; res.writableEnded = true; resolve(); };
  res.body = '';
  return res;
}
async function scan(username) {
  const req = new EventEmitter();
  req.socket = { remoteAddress: '127.0.0.1' };
  req.headers = {};
  const res = response();
  handleScan(req, res, new URL(`http://localhost/api/check?username=${username}`));
  await res.finished;
  return res.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
}

test('whole scan is rejected before quota or source calls', async () => {
  const events = await scan(whole);
  assert.equal(events[0].code, 'suppressed_by_request');
  assert.equal(reservations, 0);
  assert.equal(probes, 0);
});
test('source suppression skips only the selected source', async () => {
  const events = await scan(scoped);
  const results = events.filter(event => event.type === 'result');
  assert.equal(results.length, 2);
  assert.equal(results[0].status, 'skipped');
  assert.deepEqual(results[0].reasonCodes, ['suppressed_by_request']);
  assert.equal(results[0].sourceId, 'fixture-source');
  assert.equal(results[0].url, null);
  assert.equal('checkUrl' in results[0], false);
  assert.equal(results[1].status, 'not_found');
  assert.equal(results[1].sourceId, null);
  assert.equal(probes, 1);
});
test('source suppression takes precedence over manual-only status', async () => {
  sites[0].undetectable = true;
  const before = probes;
  try {
    const events = await scan(scoped);
    const result = events.find(event => event.type === 'result' && event.name === sites[0].name);
    assert.equal(result.status, 'skipped');
    assert.deepEqual(result.reasonCodes, ['suppressed_by_request']);
    assert.equal(result.url, null);
    assert.equal(probes, before + 1, 'only the other automatic source is probed');
  } finally { delete sites[0].undetectable; }
});
test('manual-only status takes precedence over source cooldown', async () => {
  sites[0].undetectable = true;
  const before = probes;
  try {
    const events = await scan('fixture-user');
    const result = events.find(event => event.type === 'result' && event.name === sites[0].name);
    assert.equal(result.status, 'manual');
    assert.deepEqual(result.reasonCodes, ['manual_check_required']);
    assert.equal(probes, before + 1, 'only the other automatic source is probed');
  } finally { delete sites[0].undetectable; }
});
test('normal scan results carry the catalogue source ID when present', async () => {
  const results = (await scan('fixture-user')).filter(event => event.type === 'result');
  assert.equal(results[0].sourceId, 'fixture-source');
  assert.equal(results[1].sourceId, null);
  for (const result of results) {
    assert.equal(result.provenance.source.sourceId, result.sourceId);
    assert.equal(result.provenance.catalogueHash, config.LAB_RUNTIME_FINGERPRINT.catalogueHash);
    assert.equal(result.provenance.handle, 'fixture-user');
    assert.equal(result.provenance.metadataHintsHash, config.LAB_RUNTIME_FINGERPRINT.metadataHintsSha256);
    assert.equal(result.evidence.evidenceHash, result.provenance.evidenceHash);
  }
});
test('source suppression also replaces preflight skips without exposing the source URL', async () => {
  preflightSkip = true;
  try {
    const events = await scan(scoped);
    const result = events.find(event => event.type === 'result' && event.name === sites[0].name);
    assert.deepEqual(result.reasonCodes, ['suppressed_by_request']);
    assert.equal(result.url, null);
    assert.equal(result.sourceId, null);
    assert.equal('checkUrl' in result, false);
  } finally { preflightSkip = false; }
});
test('scan results use a null source ID when a source has none', async () => {
  const site = { name: 'No ID', category: 'test', url: 'https://example.test/{}' };
  sites.push(site);
  try {
    const events = await scan('unsuppressed-fixture');
    assert.equal(events.find(event => event.type === 'result' && event.name === site.name).sourceId, null);
  } finally { sites.pop(); }
});
test('dork search makes no upstream call for whole or source suppression', async () => {
  for (const target of [whole, scoped]) {
    const res = response();
    handleDorkSearch(res, new URL(`http://localhost/api/dork-search?target=${target}`));
    await res.finished;
    assert.deepEqual(JSON.parse(res.body), { ok: true, results: [] });
  }
  assert.equal(fetches, 0);
});
