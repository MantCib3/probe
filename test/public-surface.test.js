'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { ROOT_DIR } = require('../lib/config');
const { serveRequestPath, handleHead } = require('../lib/static');
const { fetchStatus, fetchText, fetchStatusV } = require('../lib/http-fetch');
const { setLookupOverride } = require('../lib/net-guard');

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
    '/engine-sites.json', '/engine-templates.json', '/name-sites.json', '/public/lab-review.html', '/public/lab-review.css',
    '/docs/briefs/sherlock-maigret-and-wmn-source-list-application/probe-source-lists/sherlock-data.json',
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
    '/', '/privacy', '/terms', '/roadmap', '/blog', '/script.min.js', '/roadmap.min.js', '/styles.min.css',
    '/editorial.min.css', '/sites.json', '/robots.txt', '/sitemap.xml', '/llms.txt',
    '/favicon.svg', '/.well-known/security.txt', '/social/probe-blog.png',
  ];
  for (const pathname of publicPaths) {
    assert.equal(get(pathname).statusCode, 200, `GET ${pathname}`);
    assert.equal(head(pathname).statusCode, 200, `HEAD ${pathname}`);
  }
});

test('terms route serves the prepaid terms and refund policy', () => {
  const response = get('/terms');
  assert.equal(response.statusCode, 200);
  assert.match(String(response.body), /USD 5 buys 100 credits/);
  for (const phrase of ['only after Stripe confirms payment', 'Do not buy another pack while your balance is near the cap',
    'expire after 90 days', 'device and browser profile may see them',
    'Stripe may retain identity and payment records', 'pseudonymous references, consent and a credit ledger',
    'store it only to restore access to your balance']) {
    assert.ok(String(response.body).includes(phrase), phrase);
  }
  for (const phrase of ['Credits do not expire', 'Within 14 days of purchase',
    'fully unused credit pack (no credits from that pack spent)',
    'the refund removes those credits', 'Partly or fully used packs are not refundable for change of mind',
    'refunds for service faults or rights under the Australian Consumer Law',
    'Refunds and payment disputes remove the matching credits from the balance',
    'at least 18 years old to use PROBE and to buy credits',
    'Buying or using paid features confirms you are 18 or over',
    'Governing law: the laws of Queensland, Australia']) {
    assert.ok(String(response.body).includes(phrase), phrase);
  }
  assert.equal(head('/terms').statusCode, 200);
});

test('public policies use adopted operator, age and contact details while retention remains undecided', () => {
  for (const pathname of ['/terms', '/privacy']) {
    const response = get(pathname);
    const body = String(response.body);
    assert.equal(response.statusCode, 200);
    assert.match(body, /Effective date: 18 December 2026/);
    assert.match(body, /<strong>Operator:<\/strong> PROBE \(usernameprobe\.com\)\./);
    assert.match(body, /href="\/#contact">contact form<\/a>/);
    assert.doesNotMatch(body, /support@usernameprobe\.com|legal entity|ABN|contact email/i);
  }
  const privacy = String(get('/privacy').body);
  assert.match(privacy, /PROBE is for people 18 or over/);
  for (const phrase of ['[OPERATOR TO CONFIRM: financial-record retention period]',
    '[OPERATOR TO CONFIRM: contact-message retention period]', '[OPERATOR TO CONFIRM: log retention period]']) {
    assert.ok(privacy.includes(phrase), phrase);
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
  // Stub DNS at the layer production code actually uses: the resolver seam
  // in publicLookup. No ambient resolver is involved, so this test is
  // hermetic — it passes or fails on the guard's behaviour alone, and it
  // fails if the guard is ever bypassed again (e.g. a default agent that
  // never calls the lookup). The stub answers only for the rebinding
  // hostname and refuses anything else, so a stray lookup is loud.
  let lookups = 0;
  setLookupOverride(async hostname => {
    if (hostname !== 'rebind.example.com') throw new Error(`unexpected lookup for ${hostname}`);
    lookups++;
    return [{ address: '127.0.0.1', family: 4 }];
  });
  t.after(() => setLookupOverride(null));

  const target = `http://rebind.example.com:${port}/`;
  assert.equal((await fetchStatus(target)).statusCode, 0);
  await assert.rejects(fetchText(target, 2000), /blocked|address/i);
  await assert.rejects(fetchStatusV(target, 2000), /blocked|address/i);
  assert.ok(lookups >= 3, 'each helper must resolve through the guarded lookup');
  assert.deepEqual(hits, [], 'the internal listener must never be contacted');
});

test('fetch helpers apply the DNS-time guard over HTTPS too', async t => {
  // Same guard, HTTPS transport: the lookup must be invoked and the
  // private resolution refused before any TLS handshake is attempted,
  // so no certificate or listener is needed.
  let lookups = 0;
  setLookupOverride(async hostname => {
    if (hostname !== 'rebind.example.com') throw new Error(`unexpected lookup for ${hostname}`);
    lookups++;
    return [{ address: '127.0.0.1', family: 4 }];
  });
  t.after(() => setLookupOverride(null));

  await assert.rejects(fetchText('https://rebind.example.com:8443/', 2000), /blocked|address/i);
  await assert.rejects(fetchStatusV('https://rebind.example.com:8443/', 2000), /blocked|address/i);
  assert.equal((await fetchStatus('https://rebind.example.com:8443/')).statusCode, 0);
  assert.ok(lookups >= 3, 'each HTTPS helper must resolve through the guarded lookup');
});
