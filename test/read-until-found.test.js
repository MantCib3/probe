'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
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
