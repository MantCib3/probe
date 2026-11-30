'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const dnsPromises = require('node:dns').promises;
const { ROOT_DIR } = require('../lib/config');
const { serveRequestPath, handleHead } = require('../lib/static');
const { fetchStatus, fetchText, fetchStatusV } = require('../lib/http-fetch');

function fakeRes() {
  return {
    statusCode: 0,
    body: undefined,
    writeHead(code) { this.statusCode = code; },
    end(data) { this.body = data; },
  };
}

function get(pathname) {
  const res = fakeRes();
  serveRequestPath(res, pathname);
  return res;
}

function head(pathname) {
  const res = fakeRes();
  handleHead(res, pathname);
  return res;
}

test('static server never serves private repository files (GET and HEAD)', t => {
  // A stand-in for the contact-form store: reports/ holds submitted PII.
  const reportsDir = path.join(ROOT_DIR, 'reports');
  const createdDir = !fs.existsSync(reportsDir);
  fs.mkdirSync(reportsDir, { recursive: true });
  const canaryName = `__public-surface-canary-${process.pid}.jsonl`;
  fs.writeFileSync(path.join(reportsDir, canaryName), '{"type":"contact","email":"canary@example.com"}\n');
  t.after(() => {
    fs.rmSync(path.join(reportsDir, canaryName), { force: true });
    if (createdDir) fs.rmSync(reportsDir, { recursive: true, force: true });
  });

  const privatePaths = [
    `/reports/${canaryName}`, '/reports/', '/.git/config', '/.git/HEAD', '/.gitignore', '/.node-version',
    '/.github/workflows/test.yml', '/package.json', '/package-lock.json', '/metadata-hints.json',
    '/render.yaml', '/render.staging.yaml', '/STAGING.md', '/BACKEND_SOURCE_ADAPTERS.md',
    '/social/captions.txt', '/social/render-cards.js', '/tools/census-observe.js', '/lib/config.js',
    '/server.js', '/../package.json', '/%2e%2e/package.json', '/%2egit/config',
  ];
  for (const pathname of privatePaths) {
    const getRes = get(pathname);
    assert.equal(getRes.statusCode, 404, `GET ${pathname}`);
    assert.ok(!String(getRes.body || '').includes('canary@example.com'), `GET ${pathname} leaked file content`);
    assert.equal(head(pathname).statusCode, 404, `HEAD ${pathname}`);
  }
});

test('static server still serves every public page and asset (GET and HEAD agree)', () => {
  const publicPaths = [
    '/', '/privacy', '/roadmap', '/blog', '/script.min.js', '/roadmap.min.js', '/styles.min.css',
    '/editorial.min.css', '/sites.json', '/name-sites.json', '/robots.txt', '/sitemap.xml', '/llms.txt',
    '/favicon.svg', '/.well-known/security.txt', '/social/probe-blog.png',
  ];
  for (const pathname of publicPaths) {
    assert.equal(get(pathname).statusCode, 200, `GET ${pathname}`);
    assert.equal(head(pathname).statusCode, 200, `HEAD ${pathname}`);
  }
});

async function internalListener(t) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.headers.host);
    res.writeHead(200);
    res.end('internal-only');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { hits, port: server.address().port };
}

test('fetch helpers refuse private IP literals without connecting', async t => {
  const { hits, port } = await internalListener(t);
  const target = `http://127.0.0.1:${port}/`;
  assert.equal((await fetchStatus(target)).statusCode, 0);
  assert.equal((await fetchStatus('http://169.254.169.254/latest/meta-data/')).statusCode, 0);
  await assert.rejects(fetchText(target, 2000), /blocked/i);
  await assert.rejects(fetchStatusV(target, 2000), /blocked/i);
  assert.deepEqual(hits, [], 'the internal listener must never be contacted');
});

test('fetch helpers refuse hostnames that resolve to private addresses (DNS-time guard)', async t => {
  const { hits, port } = await internalListener(t);
  const realLookup = dnsPromises.lookup;
  let lookups = 0;
  dnsPromises.lookup = async (hostname, options) => {
    if (hostname !== 'rebind.example.com') return realLookup.call(dnsPromises, hostname, options);
    lookups++;
    return [{ address: '127.0.0.1', family: 4 }];
  };
  t.after(() => { dnsPromises.lookup = realLookup; });

  const target = `http://rebind.example.com:${port}/`;
  assert.equal((await fetchStatus(target)).statusCode, 0);
  await assert.rejects(fetchText(target, 2000), /blocked|address/i);
  await assert.rejects(fetchStatusV(target, 2000), /blocked|address/i);
  assert.ok(lookups >= 3, 'each helper must resolve through the guarded lookup');
  assert.deepEqual(hits, [], 'the internal listener must never be contacted');
});
