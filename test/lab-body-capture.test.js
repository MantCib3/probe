'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { probeWithDeadline } = require('../lib/probe-engine');
const { MAX_LAB_BODY_BYTES } = require('../lib/lab-body-capture');
const { setTestHostAllowlist } = require('../lib/net-guard');

async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  setTestHostAllowlist(['127.0.0.1']);
  t.after(() => setTestHostAllowlist([]));
  return `http://127.0.0.1:${server.address().port}/u/{}`;
}

test('lab capture retains a late marker without changing the verdict', async t => {
  const first = 'x'.repeat(32768);
  const tail = 'late-marker';
  const url = await fixture(t, (_req, res) => {
    res.write(first);
    setTimeout(() => res.end(tail), 30);
  });
  const site = { name: 'Lab fixture', category: 'test', url, expectedStatus: 200, positiveMsg: tail };
  const baseline = await probeWithDeadline(site, 'alice', 5000).promise;
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  const result = await check.promise;
  const body = await check.labBody;
  assert.equal(result.status, baseline.status);
  assert.deepEqual(result.reasonCodes, baseline.reasonCodes);
  // Read-until-decided (12 Dec 2026): the late marker now decides.
  assert.equal(result.status, 'found');
  assert.equal(body.body.toString(), first + tail);
  assert.equal(body.complete, true);
  assert.equal(body.truncated, false);
});

test('lab capture caps retained bytes and never retains blocked or absent bodies', async t => {
  const url = await fixture(t, (req, res) => {
    if (req.url.endsWith('/absent')) { res.writeHead(404); return res.end('absent'); }
    if (req.url.endsWith('/blocked')) { res.writeHead(403); return res.end('blocked'); }
    res.write('profile '.repeat(4096));
    setTimeout(() => res.end(Buffer.alloc(MAX_LAB_BODY_BYTES + 10, 120)), 20);
  });
  const site = { name: 'Lab fixture', category: 'test', url, positiveMsg: 'profile' };
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  assert.equal((await check.promise).status, 'found');
  const body = await check.labBody;
  assert.equal(body.body.length, MAX_LAB_BODY_BYTES);
  assert.equal(body.truncated, true);
  assert.equal(body.complete, false);
  for (const username of ['absent', 'blocked']) {
    const excluded = probeWithDeadline(site, username, 5000, { captureLabBody: true });
    assert.ok(['not_found', 'blocked'].includes((await excluded.promise).status));
    assert.equal(await excluded.labBody, null);
  }
});

test('cancelling an already decided capture keeps its verdict and marks the body incomplete', async t => {
  const url = await fixture(t, (_req, res) => {
    res.write('profile'.repeat(5000));
  });
  const site = { name: 'Lab fixture', category: 'test', url, positiveMsg: 'profile' };
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  const result = await check.promise;
  assert.equal(result.status, 'found');
  check.cancel();
  const body = await check.labBody;
  assert.equal(body.complete, false);
  assert.equal(body.truncated, false);
  assert.equal(result.status, 'found');
});

test('capture preserves UTF-8 bytes split across network chunks', async t => {
  const page = Buffer.from('profile ' + 'x'.repeat(32768) + '\u20ac');
  const url = await fixture(t, (_req, res) => {
    res.write(page.subarray(0, page.length - 2));
    setTimeout(() => res.end(page.subarray(page.length - 2)), 20);
  });
  const site = { name: 'Lab fixture', category: 'test', url, positiveMsg: 'profile' };
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  assert.equal((await check.promise).status, 'found');
  assert.deepEqual((await check.labBody).body, page);
});

test('capture retains the final response after a redirect without changing the verdict', async t => {
  const url = await fixture(t, (req, res) => {
    if (req.url.startsWith('/u/')) {
      res.writeHead(302, { location: req.url.replace('/u/', '/profile/') });
      return res.end('redirect body');
    }
    res.end('profile marker');
  });
  const site = { name: 'Lab fixture', category: 'test', url, positiveMsg: 'profile marker' };
  const baseline = await probeWithDeadline(site, 'alice', 5000).promise;
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  const result = await check.promise;
  assert.equal(result.status, baseline.status);
  assert.deepEqual(result.reasonCodes, baseline.reasonCodes);
  assert.equal(result.status, 'found');
  assert.equal((await check.labBody).body.toString(), 'profile marker');
});

test('capture retains the terminal response for an unresolved redirect', async t => {
  const url = await fixture(t, (_req, res) => {
    res.writeHead(302);
    res.end('redirect without location');
  });
  const site = { name: 'Lab fixture', category: 'test', url };
  const baseline = await probeWithDeadline(site, 'alice', 5000).promise;
  const check = probeWithDeadline(site, 'alice', 5000, { captureLabBody: true });
  const result = await check.promise;
  assert.equal(result.status, baseline.status);
  assert.deepEqual(result.reasonCodes, baseline.reasonCodes);
  assert.equal(result.status, 'unknown');
  assert.equal((await check.labBody).body.toString(), 'redirect without location');
});
