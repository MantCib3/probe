'use strict';

// Task 2 (P0-2): the scan path's SSRF guard, exercised through the real
// probe() path — not just the fetch helpers. A catalog redirect (or a
// follow-up URL, or a direct target) to a private address must be refused
// before any socket is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { test } = require('node:test');
const metadata = require('../profile-metadata');
const { probeWithDeadline } = require('../server');
const { setTestHostAllowlist, setLookupOverride } = require('../lib/net-guard');
const { PROBE_DEADLINE_MS } = require('../lib/config');

// 127.0.0.2 is loopback (127/8) like 127.0.0.1, but it is NOT allowlisted
// in these tests — so it stands in for "a private address the guard must
// refuse", while a listener on it proves no connection was ever attempted.
async function listener(t, host) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200);
    res.end('internal-only');
  });
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { hits, port: server.address().port };
}

function allowLocalhost(t) {
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
}

// Raw TCP listener: counts ANY connection, not just a well-formed HTTP
// request. The follow-up test targets an https: URL, so a plain HTTP
// listener would not record a TLS ClientHello — this one records the
// TCP connect itself, which is what "never contacted" has to mean.
async function tcpListener(t, host) {
  const hits = [];
  const server = net.createServer(socket => { hits.push(socket.remoteAddress); socket.destroy(); });
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { hits, port: server.address().port };
}

test('engine refuses a direct probe of a private IP literal without connecting', async t => {
  const { hits, port } = await listener(t, '127.0.0.2');
  const result = await probeWithDeadline({
    name: 'Private',
    category: 'test',
    url: `http://127.0.0.2:${port}/users/{}`,
  }, 'alice', 5000).promise;
  assert.equal(result.status, 'error');
  assert.equal(result.statusCode, 0);
  assert.deepEqual(result.reasonCodes, ['private_address_blocked']);
  assert.deepEqual(hits, [], 'the internal listener must never be contacted');
});

test('engine refuses the well-known NAT64 prefix without connecting', async () => {
  const result = await probeWithDeadline({
    name: 'Nat64Private',
    category: 'test',
    url: 'http://[64:ff9b::a9fe:a9fe]/users/{}',
  }, 'alice', 5000).promise;
  assert.equal(result.status, 'error');
  assert.equal(result.statusCode, 0);
  assert.deepEqual(result.reasonCodes, ['private_address_blocked']);
});

test('engine refuses a redirect to a private IP literal without connecting', async t => {
  allowLocalhost(t);
  const target = await listener(t, '127.0.0.2');
  const upstream = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.2:${target.port}/users/alice` });
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const result = await probeWithDeadline({
    name: 'RedirectToPrivate',
    category: 'test',
    url: `http://127.0.0.1:${upstream.address().port}/users/{}`,
  }, 'alice', 5000).promise;
  assert.equal(result.status, 'error');
  assert.equal(result.statusCode, 0);
  assert.deepEqual(result.reasonCodes, ['private_address_blocked']);
  assert.deepEqual(target.hits, [], 'the redirect target must never be contacted');
});

test('recursive guard holds a cross-authority redirect before interpreting it', async t => {
  allowLocalhost(t);
  const target = await listener(t, '127.0.0.1');
  const upstream = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target.port}/404` });
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const guard = () => () => {};
  guard.sameOriginRedirects = true;
  const result = await probeWithDeadline({
    name: 'RecursiveRedirect', category: 'test',
    url: `http://127.0.0.1:${upstream.address().port}/users/{}`,
    redirectMeansFound: true,
  }, 'alice', 5000, { requestGuard: guard }).promise;
  assert.deepEqual(result.reasonCodes, ['redirect_authority_refused']);
  assert.deepEqual(target.hits, []);
});

test('engine refuses a redirect to cloud metadata (169.254.169.254)', async t => {
  allowLocalhost(t);
  const upstream = http.createServer((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const result = await probeWithDeadline({
    name: 'RedirectToMetadata',
    category: 'test',
    url: `http://127.0.0.1:${upstream.address().port}/users/{}`,
  }, 'alice', 5000).promise;
  assert.equal(result.status, 'error');
  assert.equal(result.statusCode, 0);
  assert.deepEqual(result.reasonCodes, ['private_address_blocked']);
});

test('follow-up page to a private host is refused and the verdict stands', async t => {
  allowLocalhost(t);
  const target = await tcpListener(t, '127.0.0.2');
  const api = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ username: 'alice', name: 'Alice Smith' }));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const port = api.address().port;

  metadata.setHints({ sites: {
    Local: {
      fields: { name: [{ schema: 'json_api' }] },
      followUp: {
        url: `https://127.0.0.2:${target.port}/u/{}`,
        fields: { picture: [{ schema: 'open_graph' }] },
      },
    },
  } });
  t.after(() => metadata.setHints(JSON.parse(fs.readFileSync(require.resolve('../metadata-hints.json'), 'utf8'))));

  const result = await probeWithDeadline({
    name: 'Local',
    category: 'test',
    url: `http://127.0.0.1:${port}/u/{}`,
    apiUrl: `http://127.0.0.1:${port}/api/{}`,
    checkMethod: 'status_code',
  }, 'alice', PROBE_DEADLINE_MS).promise;
  assert.equal(result.status, 'found');
  assert.deepEqual(result.profile, { name: 'Alice Smith' });
  assert.deepEqual(target.hits, [], 'the follow-up target must never be contacted');
});

test('engine invokes the guard lookup over HTTPS', async t => {
  // The lookup stub throws, so if https.request ever consults it the
  // probe fails fast with an error — if the lookup were silently skipped
  // (the old default-agent behaviour) the request would proceed to real
  // DNS instead and the stub would record zero calls.
  let lookups = 0;
  setLookupOverride(async hostname => {
    lookups++;
    throw new Error(`lookup-blocked-by-stub for ${hostname}`);
  });
  setTestHostAllowlist(['guarded.example.com']);
  t.after(() => { setLookupOverride(null); setTestHostAllowlist([]); });

  const result = await probeWithDeadline({
    name: 'Guarded',
    category: 'test',
    url: 'https://guarded.example.com/u/{}',
  }, 'alice', 5000).promise;
  assert.equal(result.status, 'error');
  assert.equal(result.statusCode, 0);
  assert.ok(lookups >= 1, 'the engine must resolve through the guarded lookup over HTTPS');
});
