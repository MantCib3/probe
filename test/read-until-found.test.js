'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const previousNodeEnv = process.env.NODE_ENV;
const previousStaging = process.env.PROBE_STAGING;
process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';
process.env.STAGING_PROBE_KEY = 'a'.repeat(64);
test.after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousStaging === undefined) delete process.env.PROBE_STAGING;
  else process.env.PROBE_STAGING = previousStaging;
});
const { probeWithDeadline } = require('../server');
const { setTestHostAllowlist } = require('../lib/net-guard');
const { httpHop, MAX_HTML_BYTES } = require('../lib/credit-capture');
setTestHostAllowlist(['127.0.0.1']);

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return server.address().port;
}
const site = port => ({ name: 'Marker source', category: 'test',
  url: `http://127.0.0.1:${port}/user/{}`, positiveMsg: 'PROFILE-EXISTS' });

test('probe finds a marker beyond 32 KiB and stops once decided', async t => {
  let sent = 0;
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const pad = 'x'.repeat(40000);
    sent += pad.length; res.write(pad);
    sent += 14; res.write('PROFILE-EXISTS');
    const iv = setInterval(() => { sent += 65536; res.write('y'.repeat(65536)); }, 5);
    res.on('close', () => clearInterval(iv));
  });
  const result = await probeWithDeadline(site(port), 'alice', 5000).promise;
  assert.equal(result.status, 'found');
  assert.ok(sent < 1024 * 1024, `read too much: ${sent}`);
});

test('probe deciding inside 32 KiB behaves as before', async t => {
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('PROFILE-EXISTS alice');
  });
  const result = await probeWithDeadline(site(port), 'alice', 5000).promise;
  assert.equal(result.status, 'found');
});

test('probe returns unknown at the 1 MiB safety ceiling without a decision', async t => {
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('x'.repeat(2 * 1024 * 1024));
  });
  const result = await probeWithDeadline(site(port), 'alice', 10000).promise;
  assert.equal(result.status, 'unknown');
});

test('paid capture finds metadata beyond 512 KiB; free truncates; paid stops early', async t => {
  const meta = '<title>Late Title</title><meta name="description" content="late">';
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/late') res.end('x'.repeat(600 * 1024) + meta);
    else if (req.url === '/early') { res.write(meta); const iv = setInterval(() => res.write('y'.repeat(65536)), 5); res.on('close', () => clearInterval(iv)); }
    else res.end('x'.repeat(600 * 1024) + meta);
  });
  const paid = await httpHop(new URL(`http://127.0.0.1:${port}/late`), Date.now() + 10000, { paid: true });
  assert.match(paid.body, /Late Title/);
  const free = await httpHop(new URL(`http://127.0.0.1:${port}/late`), Date.now() + 10000, {});
  assert.equal(free.body.length, MAX_HTML_BYTES);
  assert.equal(free.truncated, true);
  assert.doesNotMatch(free.body, /Late Title/);
  const early = await httpHop(new URL(`http://127.0.0.1:${port}/early`), Date.now() + 10000, { paid: true });
  assert.match(early.body, /Late Title/);
  assert.ok(early.bytesRead < 256 * 1024, `read too much: ${early.bytesRead}`);
});

test('free capture tier: automatic catalogue only, 512 KiB cap, no credits', async t => {
  const { handleFreeCapture } = require('../lib/routes/free-capture');
  const { SITES } = require('../lib/config');
  const auto = SITES.find(s => !s.defunct && !s.undetectable && !s.errorMsg && !s.positiveMsg && !s.positiveIdentityMarkers);
  const manual = SITES.find(s => !s.defunct && s.undetectable);
  async function call(body, transport) {
    const { Readable } = require('node:stream');
    const req = Readable.from([JSON.stringify(body)]);
    req.method = 'POST'; req.socket = { remoteAddress: '127.0.0.1' };
    let status; let out = '';
    const res = { writeHead: s => { status = s; }, end: b => { out = b || ''; } };
    await handleFreeCapture(req, res, { skipRateLimit: true, transport });
    return { status, body: JSON.parse(out) };
  }
  const transport = async () => ({ status: 200, headers: { 'content-type': 'text/html' },
    body: '<title>alice</title><meta name="description" content="alice profile">', truncated: true });
  const ok = await call({ name: auto.name, username: 'alice' }, transport);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.tier, 'free');
  assert.equal(ok.body.readLimitBytes, 512 * 1024);
  assert.equal(ok.body.truncated, true);
  const refused = await call({ name: manual.name, username: 'alice' }, transport);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'free_capture_automatic_sources_only');
});

test('paid read limits are editable: 512k truncates, until-decision finds late metadata', async t => {
  const meta = '<title>Late</title><meta name="description" content="d">';
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('x'.repeat(600 * 1024) + meta);
  });
  const { PAID_READ_LIMITS } = require('../lib/credit-capture');
  assert.deepEqual(Object.keys(PAID_READ_LIMITS), ['512k', '1m', '5m', 'until-decision']);
  const capped = await httpHop(new URL(`http://127.0.0.1:${port}/`), Date.now() + 10000,
    { paid: true, limitBytes: PAID_READ_LIMITS['512k'] });
  assert.equal(capped.truncated, true);
  assert.doesNotMatch(capped.body, /Late/);
  const uncapped = await httpHop(new URL(`http://127.0.0.1:${port}/`), Date.now() + 10000,
    { paid: true, limitBytes: PAID_READ_LIMITS['until-decision'] });
  assert.match(uncapped.body, /Late/);
});

// ── Brief D (F-3c-01/F-3c-10): presence may decide early, absence abstains ──
const { classify } = require('../lib/classifier');
const { evaluateCapture } = require('../lib/credit-capture');
const errSite = port => ({ name: 'Error-marker source', category: 'test',
  url: `http://127.0.0.1:${port}/user/{}`, expectedStatus: 200, errorMsg: 'USER-NOT-FOUND-MARKER' });

test('Brief D §5.1 S1 reproduction: errorMsg beyond 32 KiB returns not_found, not found', async t => {
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('x'.repeat(40000));
    res.end('USER-NOT-FOUND-MARKER');
  });
  const result = await probeWithDeadline(errSite(port), 'alice', 5000).promise;
  assert.equal(result.status, 'not_found');
  assert.deepEqual(result.reasonCodes, ['site_error_message']);
});

test('Brief D §5.2 bare-status variant: challenge text after 40 KiB pad is not found', async t => {
  const bare = port => ({ name: 'Bare source', category: 'test',
    url: `http://127.0.0.1:${port}/user/{}`, expectedStatus: 200 });
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('x'.repeat(40000));
    res.end('cf-challenge-running');
  });
  const result = await probeWithDeadline(bare(port), 'alice', 5000).promise;
  assert.equal(result.status, 'blocked');
  // Partial-body unit check: absence alone abstains with the new reason.
  const partial = classify(bare(port), 'alice', 'http://x/alice', 200, {},
    'x'.repeat(40000), 'http', true, 200);
  assert.equal(partial.status, 'unknown');
  assert.deepEqual(partial.reasonCodes, ['site_absence_unconfirmed_incomplete_body']);
});

test('Brief D §5.3 truncated at ceiling: unknown with ceiling reason, never found', async t => {
  let sent = 0;
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const iv = setInterval(() => { sent += 65536; res.write('y'.repeat(65536)); }, 2);
    res.on('close', () => clearInterval(iv));
  });
  const result = await probeWithDeadline(errSite(port), 'alice', 10000).promise;
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['site_absence_unconfirmed_read_ceiling']);
  assert.ok(sent < 1024 * 1024 + 4 * 65536, `read too much: ${sent}`);
});

test('Brief D §5.4 presence still decides early: errorMsg inside 32 KiB stops the read', async t => {
  let sent = 0;
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    sent += 21; res.write('USER-NOT-FOUND-MARKER');
    const iv = setInterval(() => { sent += 65536; res.write('y'.repeat(65536)); }, 5);
    res.on('close', () => clearInterval(iv));
  });
  const result = await probeWithDeadline(errSite(port), 'alice', 5000).promise;
  assert.equal(result.status, 'not_found');
  assert.ok(sent < 512 * 1024, `read too much: ${sent}`);
});

test('Brief D §5.5 complete 40 KiB body is complete: configured not_found, not unknown', async t => {
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('x'.repeat(40000));
  });
  const s = { ...site(port), positiveMissingStatus: 'not_found' };
  const result = await probeWithDeadline(s, 'alice', 5000).promise;
  assert.equal(result.status, 'not_found');
});

test('Brief D §5.6 multibyte body stops at the byte ceiling', async t => {
  let sentBytes = 0;
  const chunk = 'é'.repeat(32768); // 64 KiB in UTF-8, 32 Ki chars
  const port = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const iv = setInterval(() => { sentBytes += Buffer.byteLength(chunk); res.write(chunk); }, 2);
    res.on('close', () => clearInterval(iv));
  });
  const result = await probeWithDeadline(errSite(port), 'alice', 10000).promise;
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['site_absence_unconfirmed_read_ceiling']);
  assert.ok(sentBytes < 1024 * 1024 + 4 * 65536, `read too many bytes: ${sentBytes}`);
});

test('Brief D §5.7 capture truncation abstains instead of founding by absence', () => {
  const body = '<title>alice</title><meta name="description" content="p">' + 'x'.repeat(40000);
  const args = { status: 200, headers: { 'content-type': 'text/html' }, body,
    url: 'https://example.test/alice', site: errSite(1), username: 'alice' };
  assert.throws(() => evaluateCapture({ ...args, truncated: true }),
    err => err.publicCode === 'capture_not_profile');
  assert.equal(evaluateCapture({ ...args, truncated: false }).title, 'alice');
});

test('Brief D absence branches abstain incomplete, decide complete', () => {
  const cases = [
    [{ name: 'a', category: 't', checkMethod: 'status_code' }, 0],
    [{ name: 'b', category: 't', skipBodyCheck: true }, 0],
    [{ name: 'c', category: 't', usernameInBody: true }, 0],
    [{ name: 'd', category: 't', errorMsg: 'NOPE', expectedStatus: 200 }, 200],
  ];
  for (const [s, exp] of cases) {
    const inc = classify(s, 'alice', 'http://x/alice', 200, {}, 'plain page', 'http', true, exp);
    assert.equal(inc.status, 'unknown', s.name);
    assert.deepEqual(inc.reasonCodes, ['site_absence_unconfirmed_incomplete_body'], s.name);
    const complete = classify(s, 'alice', 'http://x/alice', 200, {}, 'plain page', 'http', false, exp);
    assert.notEqual(complete.status, 'unknown', s.name);
  }
  // Presence on incomplete bodies still decides.
  assert.equal(classify(cases[3][0], 'alice', 'http://x/a', 200, {}, 'NOPE', 'http', true, 200).status, 'not_found');
  assert.equal(classify({ name: 'e', category: 't', positiveMsg: 'YES' }, 'alice',
    'http://x/a', 200, {}, 'YES', 'http', true).status, 'found');
});
