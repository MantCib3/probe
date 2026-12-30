'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash, randomUUID } = require('node:crypto');
const { createCollector, clearSellersCache, isValidDomain } = require('../lib/advertising/fetch');
const { publicLookup, setLookupOverride } = require('../lib/net-guard');
const { createAdvertisingHandler, handleAdvertisingAsset } = require('../lib/routes/advertising');

function transport(responses, calls) {
  return (url, options, callback) => {
    calls.push(url.href);
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.agent, false);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      const fixture = responses[url.href];
      if (!fixture) return;
      setImmediate(() => {
        const res = new PassThrough();
        res.statusCode = fixture.status || 200;
        res.headers = fixture.headers || {};
        callback(res);
        if (!res.destroyed) res.end(fixture.body || '');
      });
    };
    return req;
  };
}

test('collector refuses private redirects and records missing and empty artifacts', async () => {
  const calls = [];
  const request = transport({
    'https://example.com/ads.txt': { status: 302, headers: { location: 'https://127.0.0.1/private' } },
    'https://example.com/missing': { status: 404, body: 'not found' },
    'https://example.com/empty': { body: '' },
  }, calls);
  const collector = createCollector({ request });
  const blocked = await collector.fetchArtifact('https://example.com/ads.txt');
  assert.equal(blocked.state, 'unavailable');
  assert.equal(blocked.reason, 'blocked');
  const missing = await collector.fetchArtifact('https://example.com/missing');
  assert.equal(missing.state, 'checked-empty');
  assert.equal(missing.provenance.status, 404);
  assert.equal(missing.provenance.bytes, 9);
  assert.equal(missing.provenance.sha256, createHash('sha256').update('not found').digest('hex'));
  assert.equal(missing.body, '');
  assert.equal((await collector.fetchArtifact('https://example.com/empty')).state, 'checked-empty');
  assert.equal(calls.length, 3);
  for (const domain of ['localhost', '127.0.0.1', 'foo.local', 'example.com:443', 'https://example.com', 'a..com']) {
    assert.equal(isValidDomain(domain), false, domain);
  }
});

test('real HTTPS transport refuses DNS answers pointing to private addresses', async () => {
  setLookupOverride(async () => [{ address: '127.0.0.1', family: 4 }]);
  try {
    const artifact = await createCollector({ deadlineMs: 1000 }).fetchArtifact('https://example.com/ads.txt');
    assert.equal(artifact.state, 'unavailable');
    assert.equal(artifact.reason, 'blocked');
  } finally { setLookupOverride(null); }
});

test('real HTTPS redirect to a private address is not followed', async t => {
  const id = randomUUID();
  const keyFile = `test/.advertising-test-${id}-key.pem`;
  const certFile = `test/.advertising-test-${id}-cert.pem`;
  let key, cert;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-subj', '/CN=example.com', '-keyout', keyFile, '-out', certFile],
    { stdio: 'ignore' });
    key = fs.readFileSync(keyFile);
    cert = fs.readFileSync(certFile);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('openssl is unavailable');
    throw error;
  } finally {
    fs.rmSync(keyFile, { force: true });
    fs.rmSync(certFile, { force: true });
  }
  let requests = 0;
  const server = https.createServer({ key, cert }, (req, res) => {
    requests++;
    res.writeHead(302, { Location: 'https://127.0.0.1/private' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const request = (url, options, callback) => {
      assert.equal(options.lookup, publicLookup);
      return https.request({ ...options, hostname: '127.0.0.1', port: server.address().port,
        path: url.pathname, rejectUnauthorized: false }, callback);
    };
    const result = await createCollector({ request }).fetchArtifact('https://example.com/ads.txt');
    assert.equal(result.state, 'unavailable');
    assert.equal(result.reason, 'blocked');
    assert.equal(requests, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('collector enforces bytes and deadline across requests', async () => {
  const calls = [];
  const request = transport({
    'https://example.com/large': { body: '123456' },
    'https://example.com/small': { body: '1234' },
  }, calls);
  const collector = createCollector({ request, maxFileBytes: 5, maxTotalBytes: 10, deadlineMs: 100 });
  const large = await collector.fetchArtifact('https://example.com/large');
  assert.equal(large.state, 'unavailable');
  assert.equal(large.reason, 'oversize');
  assert.equal((await collector.fetchArtifact('https://example.com/small')).state, 'ok');
  assert.equal((await collector.fetchArtifact('https://example.com/small')).state, 'unavailable');
  const stalled = createCollector({ request, deadlineMs: 15 });
  const timeout = await stalled.fetchArtifact('https://example.com/stall');
  assert.equal(timeout.state, 'unavailable');
  assert.equal(timeout.reason, 'timeout');
});

test('seller requests are capped and successful results are cached', async () => {
  clearSellersCache();
  const domains = Array.from({ length: 30 }, (_, i) => `seller${i}.example.com`);
  const responses = Object.fromEntries(domains.map(domain =>
    [`https://${domain}/sellers.json`, { body: '{"sellers":[]}' }]));
  const calls = [];
  const request = transport(responses, calls);
  const sellers = await createCollector({ request }).fetchSellers(domains, { parserVersion: '1' });
  assert.equal(sellers.length, 25);
  assert.equal(calls.length, 25);
  sellers[0].provenance.url = 'changed';
  const again = await createCollector({ request }).fetchSellers([domains[0]], { parserVersion: '2' });
  assert.equal(calls.length, 25);
  assert.equal(again[0].provenance.parserVersion, '2');
  assert.equal(again[0].provenance.url, `https://${domains[0]}/sellers.json`);
  clearSellersCache();
});

test('route is staging-only and accepts only one domain plus optional developer domain', async () => {
  const saved = { ...process.env };
  const calls = [];
  let hold = null;
  const handler = createAdvertisingHandler({ lookup: async (...args) => {
    calls.push(args);
    if (hold) await new Promise(resolve => {
      hold.resolvers.push(resolve);
      if (hold.resolvers.length === 4) hold.ready();
    });
    return { ok: true };
  } });
  const server = http.createServer((req, res) => void handler(req, res, new URL(req.url, 'http://localhost')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, query = '') => fetch(base + query, { method: 'POST', body: JSON.stringify(body) });
  try {
    delete process.env.PROBE_STAGING;
    assert.equal((await post({ domain: 'example.com' })).status, 404);
    process.env.NODE_ENV = 'development';
    process.env.PROBE_STAGING = '1';
    delete process.env.RENDER_SERVICE_NAME;
    delete process.env.PROBE_SERVICE_NAME;
    let response = await post({ domain: 'Example.com', developerDomain: 'dev.example.com' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, [['example.com', 'dev.example.com']]);
    for (const body of [{ domain: '127.0.0.1' }, { domain: 'example.com', domains: [] },
      { domain: ['example.com'] }, { domain: 'example.com', developerDomain: null }]) {
      assert.equal((await post(body)).status, 400);
    }
    assert.equal((await post({ domain: 'example.com' }, '?domain=other.example')).status, 400);
    assert.equal((await post({ domain: 'a'.repeat(5000) })).status, 413);
    assert.equal((await fetch(base)).status, 405);
    assert.equal(calls.length, 1);
    hold = { resolvers: [] };
    const ready = new Promise(resolve => { hold.ready = resolve; });
    const pending = Array.from({ length: 4 }, () => post({ domain: 'example.com' }));
    await ready;
    assert.equal((await post({ domain: 'example.com' })).status, 503);
    for (const resolve of hold.resolvers) resolve();
    assert.deepEqual((await Promise.all(pending)).map(response => response.status), [200, 200, 200, 200]);
    hold = null;
    for (let i = 0; i < 5; i++) assert.equal((await post({ domain: 'example.com' })).status, 200);
    assert.equal((await post({ domain: 'example.com' })).status, 429);
  } finally {
    process.env = saved;
    await new Promise(resolve => server.close(resolve));
  }
});

test('advertising assets are available only in staging, including HEAD', async () => {
  const saved = { ...process.env };
  const server = http.createServer((req, res) => void handleAdvertisingAsset(req, res, new URL(req.url, 'http://localhost').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    process.env.NODE_ENV = 'production';
    process.env.PROBE_STAGING = '1';
    process.env.PROBE_SERVICE_NAME = 'production';
    for (const name of ['advertising-infrastructure', 'advertising-infrastructure.html', 'advertising-infrastructure.js']) {
      assert.equal((await fetch(`${base}/${name}`)).status, 404);
      assert.equal((await fetch(`${base}/${name}`, { method: 'HEAD' })).status, 404);
    }
    process.env.PROBE_SERVICE_NAME = 'probe-staging';
    delete process.env.RENDER_SERVICE_NAME;
    for (const name of ['advertising-infrastructure', 'advertising-infrastructure.html', 'advertising-infrastructure.js']) {
      const response = await fetch(`${base}/${name}`, { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  } finally {
    process.env = saved;
    await new Promise(resolve => server.close(resolve));
  }
});
