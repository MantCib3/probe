'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { probe } = require('../server');
const { setTestHostAllowlist } = require('../lib/net-guard');
const { initializeLedger, readLedger, reconcileLedger } = require('../lib/engine-ledger');
const { loadEngineCatalog } = require('../lib/engine-catalog');

setTestHostAllowlist(['127.0.0.1']);

test('engine probe fails closed before network when no fresh robots policy is attached', async t => {
  let requests = 0;
  const upstream = http.createServer((request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"user":{"username":"alice"}}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const url = `http://127.0.0.1:${upstream.address().port}/u/{}`;
  const result = await probe({
    name: 'Engine runtime fixture',
    category: 'forum',
    url,
    apiUrl: url,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-one',
  }, 'alice');
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['engine_robots_policy_missing_or_disallowed']);
  assert.equal(requests, 0);
});

test('engine probe logs its guarded request before egress and persists a body-free outcome', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-runtime-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const upstream = http.createServer((request, response) => {
    assert.equal(request.headers['user-agent'], 'PROBE');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"user":{"username":"alice"}}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const checkedAt = new Date().toISOString();
  const site = {
    name: 'Engine runtime fixture',
    category: 'forum',
    url: `${origin}/u/{}`,
    apiUrl: `${origin}/u/{}`,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-one',
    enginePolicy: loadEngineCatalog().templates['discourse-json'],
    engineRobotsPolicy: {
      instanceId: 'fixture-one',
      origin,
      checkedAt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'found');
  const events = readLedger(ledgerPath);
  assert.deepEqual(reconcileLedger(events), {
    attempts: 1,
    outcomes: 1,
    pending: 0,
    duplicateAttempts: 0,
    duplicateOutcomes: 0,
    orphanOutcomes: 0,
    reconciled: true,
  });
  assert.equal(events[0].operation, 'search');
  assert.equal(events[1].statusClass, '2xx');
  assert.ok(events.every(event => !Object.hasOwn(event, 'url') && !Object.hasOwn(event, 'handle')));
});

test('engine probe preserves a same-origin XenForo member identity after its normal redirect', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-redirect-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(`${ledgerPath}.lock`)) fs.unlinkSync(`${ledgerPath}.lock`);
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const paths = [];
  const upstream = http.createServer((request, response) => {
    paths.push(request.url);
    if (request.url.startsWith('/members/?username=')) {
      response.writeHead(302, { Location: '/members/alice.123/' });
      return response.end();
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<div class="memberHeader-content"><a href="/members/alice.123/">Alice</a></div>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const site = {
    name: 'XenForo redirect fixture',
    category: 'forum',
    url: `${origin}/members/?username={}`,
    checkUrl: `${origin}/members/?username={}`,
    urlMain: origin,
    engineId: 'xenforo',
    engineInstanceId: 'fixture-xf',
    enginePolicy: loadEngineCatalog().templates.xenforo,
    engineMode: 'full',
    engineRobotsPolicy: {
      instanceId: 'fixture-xf',
      origin,
      checkedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'found');
  assert.deepEqual(paths, ['/members/?username=alice', '/members/alice.123/']);
});

test('found-only engine redirects to absence-shaped paths remain unknown', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-engine-found-only-'));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  t.after(() => {
    if (fs.existsSync(`${ledgerPath}.lock`)) fs.unlinkSync(`${ledgerPath}.lock`);
    if (fs.existsSync(ledgerPath)) fs.unlinkSync(ledgerPath);
    fs.rmdirSync(directory);
  });
  const upstream = http.createServer((request, response) => {
    response.writeHead(302, { Location: '/' });
    response.end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const site = {
    name: 'Discourse redirect fixture',
    category: 'forum',
    url: `${origin}/u/{}.json`,
    apiUrl: `${origin}/u/{}.json`,
    urlMain: origin,
    engineId: 'discourse-json',
    engineInstanceId: 'fixture-discourse',
    enginePolicy: loadEngineCatalog().templates['discourse-json'],
    engineMode: 'found-only',
    engineRobotsPolicy: {
      instanceId: 'fixture-discourse',
      origin,
      checkedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      redirected: false,
      rules: [],
    },
    engineLedgerPath: ledgerPath,
    engineAttemptCap: 10,
  };
  const result = await probe(site, 'alice');
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.reasonCodes, ['engine_ambiguous_redirect']);
});
