'use strict';

process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const {
  canonicalJson, tokenHash, validateApplication, verifyAuditChain,
  createEliteAccess, createMemoryEliteStore,
} = require('../lib/elite-access');
const { createEliteAccessHandler, eliteSurfaceEnabled } = require('../lib/routes/elite-access');
const { handleDiscourseActivity } = require('../lib/routes/discourse-activity');
const { handleTraceArchive } = require('../lib/routes/trace-archive');
const { handleRecursiveExpansion } = require('../lib/routes/recursive-expansion');
const { SECRET } = require('./helpers/elite-access-fixture');

async function fixture(accessStatus = 'approved') {
  const store = createMemoryEliteStore();
  const access = createEliteAccess({ enabled: true, secret: SECRET, store });
  const applied = await access.submitApplication({
    name: 'Researcher One', organisation: 'Example Registry',
    purpose: 'Review bounded public-source findings.', acknowledged: true,
  });
  if (accessStatus === 'approved' || accessStatus === 'revoked') await access.transition(applied.id, 'approve');
  if (accessStatus === 'refused') await access.transition(applied.id, 'refuse');
  if (accessStatus === 'revoked') await access.transition(applied.id, 'revoke');
  return { store, access, token: applied.token, id: applied.id };
}

function applicationBody() {
  return { name: 'Researcher One', organisation: 'Example Registry',
    purpose: 'Review bounded public-source findings.', acknowledged: true };
}

async function serve(t, handler) {
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const jsonRequest = (url, body, headers = {}, method = 'POST') => fetch(url, {
  method, headers: { 'content-type': 'application/json', ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('application validation excludes email, bounds fields, and requires explicit acknowledgement', () => {
  assert.deepEqual(validateApplication(applicationBody()).fields, { ...applicationBody() });
  assert.equal(validateApplication({ ...applicationBody(), email: 'user@example.test' }).error, 'invalid_application');
  assert.equal(validateApplication({ ...applicationBody(), purpose: 'x'.repeat(1001) }).error, 'invalid_application');
  assert.equal(validateApplication({ ...applicationBody(), acknowledged: false }).error, 'acknowledgement_required');
  assert.equal(validateApplication(null).error, 'invalid_application');
});

test('application route strips Turnstile token, issues 32-byte opaque token once, and requires operator transitions', async t => {
  const store = createMemoryEliteStore();
  const access = createEliteAccess({ enabled: true, secret: SECRET, store });
  const handler = createEliteAccessHandler({ access, enabled: true, operatorSecret: SECRET,
    env: { NODE_ENV: 'test', PROBE_STAGING: '1' },
    reserve: () => ({ ok: true, release() {}, refund() {} }), verify: async () => true });
  const base = await serve(t, (req, res) => handler(new URL(req.url, 'http://local').pathname, req, res));
  const submitted = await jsonRequest(`${base}/api/elite/apply`, { ...applicationBody(), cfToken: 'challenge' });
  assert.equal(submitted.status, 201);
  const { application, token } = await submitted.json();
  assert.equal(application.status, 'applied');
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal((await store.lookup(tokenHash(token))).tokenHash, tokenHash(token));
  assert.equal(await store.lookup(tokenHash(token)).then(row => row?.email), undefined);
  assert.equal((await access.status(token)).tokenHash, undefined);
  assert.notEqual(tokenHash(token), token);

  const auth = { authorization: 'Bearer ' + SECRET };
  assert.equal((await jsonRequest(`${base}/api/elite/operator/applications`, undefined, auth, 'GET')).status, 200);
  const unauthorized = await jsonRequest(`${base}/api/elite/operator/applications`, undefined, {}, 'GET');
  assert.equal(unauthorized.status, 401);
  assert.equal((await jsonRequest(`${base}/api/elite/operator/applications/${application.id}/approve`,
    {}, auth)).status, 200);
  assert.equal((await access.status(token)).status, 'approved');
  assert.equal((await jsonRequest(`${base}/api/elite/operator/applications/${application.id}/revoke`,
    {}, auth)).status, 200);
  assert.equal((await jsonRequest(`${base}/api/elite/operator/applications/${application.id}/approve`,
    {}, auth)).status, 409);
  assert.equal((await access.status(token)).status, 'revoked');
});

test('all three elite lanes deny applied, refused, revoked, and unknown tokens before outbound work', async t => {
  const store = createMemoryEliteStore();
  const access = createEliteAccess({ enabled: true, secret: SECRET, store });
  const records = {};
  for (const state of ['applied', 'refused', 'revoked']) {
    const application = await access.submitApplication(applicationBody());
    if (state === 'refused') await access.transition(application.id, 'refuse');
    if (state === 'revoked') {
      await access.transition(application.id, 'approve');
      await access.transition(application.id, 'revoke');
    }
    records[state] = { access, token: application.token, id: application.id };
  }
  const outbound = { activity: 0, archive: 0, expansion: 0, turnstile: 0 };
  const laneServer = await serve(t, (req, res) => {
    const send = async handler => {
      try { await handler; }
      catch (_) {
        if (!res.headersSent) { res.writeHead(500); res.end(); }
      }
    };
    if (req.url === '/api/discourse-activity') return void send(handleDiscourseActivity(req, res, {
      eliteAccess: access, reserve: () => ({ ok: true, release() {}, refund() {} }),
      verify: async () => { outbound.turnstile++; return true; },
      fetchActivity: async () => { outbound.activity++; return { items: [] }; },
    }));
    if (req.url === '/api/trace-archive') return void send(handleTraceArchive(req, res, {
      eliteAccess: access, reserve: () => ({ ok: true, release() {}, refund() {} }),
      verify: async () => { outbound.turnstile++; return true; },
      fetchArchive: async () => { outbound.archive++; return []; },
    }));
    return void send(handleRecursiveExpansion(req, res, {
      eliteAccess: access, verify: async () => { outbound.turnstile++; return true; },
      reserve: () => true, refund() {},
      run: async () => { outbound.expansion++; },
    }));
  });
  const bodies = {
    '/api/discourse-activity': { sourceId: 'Discourse', username: 'Alice',
      profileUrl: 'https://forum.example.test/u/Alice', cfToken: 'challenge' },
    '/api/trace-archive': { profileUrl: 'https://forum.example.test/u/Alice',
      handle: 'Alice', sourceId: 'Discourse', cfToken: 'challenge' },
    '/api/recursive-expansion': { username: 'Alice', seeds: [{ value: 'Bob', confirmed: true }],
      cfToken: 'challenge' },
  };
  const tokens = [records.applied.token, records.refused.token, records.revoked.token, 'u'.repeat(43), null];
  for (const route of Object.keys(bodies)) for (const token of tokens) {
    const response = await jsonRequest(`${laneServer}${route}`, bodies[route],
      token ? { 'x-probe-elite-token': token } : {});
    assert.equal(response.status, 403, `${route} ${token ? `token ${token.slice(0, 4)}` : 'absent token'}`);
    await response.text();
  }
  assert.deepEqual(outbound, { activity: 0, archive: 0, expansion: 0, turnstile: 0 });
  const audit = await records.applied.access.exportAudit();
  assert.equal(audit.filter(record => record.outcome === 'denied' && record.lane !== 'application' &&
    record.lane !== 'operator' && record.lane !== 'audit-export').length, 15);
  assert.equal(audit.some(record => record.applicantId === null && record.reasonCode === 'unknown_token'), true);
  const expectedHmac = crypto.createHmac('sha256', SECRET).update('alice').digest('hex');
  for (const lane of ['discourse-activity', 'trace-archive', 'recursive-expansion']) {
    assert.equal(audit.find(record => record.lane === lane && record.applicantId === records.applied.id &&
      record.reasonCode === 'application_pending').targetHandleHmac, expectedHmac, lane);
  }
});

test('approved lanes retain Turnstile and existing guards; audit append failure and revocation block egress', async t => {
  const approved = await fixture('approved');
  const calls = { activity: 0, archive: 0, expansion: 0, refunds: 0 };
  let permitChallenge = false;
  const base = await serve(t, (req, res) => {
    const options = { eliteAccess: approved.access };
    if (req.url === '/api/discourse-activity') {
      return void handleDiscourseActivity(req, res, { ...options,
        reserve: () => ({ ok: true, release() {}, refund() { calls.refunds++; } }),
        verify: async () => permitChallenge,
        fetchActivity: async () => { calls.activity++; return { items: [] }; },
      }).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
    }
    if (req.url === '/api/trace-archive') {
      return void handleTraceArchive(req, res, { ...options,
        reserve: () => ({ ok: true, release() {}, refund() { calls.refunds++; } }),
        verify: async () => permitChallenge,
        fetchArchive: async () => { calls.archive++; return []; },
      }).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
    }
    return void handleRecursiveExpansion(req, res, { ...options,
      verify: async () => permitChallenge, reserve: () => true, refund() { calls.refunds++; },
      run: async () => { calls.expansion++; },
    }).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
  });
  const headers = { 'x-probe-elite-token': approved.token };
  const discourse = await jsonRequest(`${base}/api/discourse-activity`, {
    sourceId: 'Discourse', username: 'alice', profileUrl: 'https://forum.example.test/u/alice', cfToken: 'x',
  }, headers);
  permitChallenge = true;
  const trace = await jsonRequest(`${base}/api/trace-archive`, {
    profileUrl: 'https://forum.example.test/u/alice', handle: 'alice', sourceId: 'site', cfToken: 'x',
  }, headers);
  permitChallenge = false;
  const recursive = await jsonRequest(`${base}/api/recursive-expansion`, {
    username: 'alice', seeds: [{ value: 'bob', confirmed: true }], cfToken: 'x',
  }, headers);
  assert.equal(discourse.status, 403);
  assert.equal(trace.status, 200);
  assert.equal(recursive.status, 403);
  assert.deepEqual(calls, { activity: 0, archive: 1, expansion: 0, refunds: 2 });
  let audit = await approved.access.exportAudit();
  assert.ok(audit.filter(record => record.lane === 'discourse-activity' ||
    record.lane === 'trace-archive' || record.lane === 'recursive-expansion')
    .some(record => record.outcome === 'denied' && record.reasonCode === 'turnstile_denied'));
  const targetRecord = audit.find(record => record.lane === 'trace-archive' && record.outcome === 'allowed');
  assert.match(targetRecord.targetHandleHmac, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(audit), /alice/);
  assert.deepEqual(targetRecord.caps, { requests: 1, captures: 20 });

  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  now += 1001;
  permitChallenge = true;
  const finalizeAttempt = approved.store.finalizeAttempt.bind(approved.store);
  approved.store.finalizeAttempt = async () => { throw new Error('injected append failure'); };
  for (const [route, body] of [
    ['/api/discourse-activity', { sourceId: 'Discourse', username: 'alice',
      profileUrl: 'https://forum.example.test/u/alice', cfToken: 'x' }],
    ['/api/trace-archive', { profileUrl: 'https://forum.example.test/u/alice',
      handle: 'alice', sourceId: 'site', cfToken: 'x' }],
    ['/api/recursive-expansion', { username: 'alice',
      seeds: [{ value: 'bob', confirmed: true }], cfToken: 'x' }],
  ]) {
    const failedAudit = await jsonRequest(`${base}${route}`, body, headers);
    assert.equal(failedAudit.status, 503, route);
    await failedAudit.text();
    now += 1001;
  }
  assert.equal(calls.archive, 1);
  assert.equal(calls.activity, 0);
  assert.equal(calls.expansion, 0);
  assert.equal(calls.refunds, 4);

  approved.store.finalizeAttempt = finalizeAttempt;
  await approved.access.transition(approved.id, 'revoke');
  for (const [route, body] of [
    ['/api/discourse-activity', { sourceId: 'Discourse', username: 'alice',
      profileUrl: 'https://forum.example.test/u/alice', cfToken: 'x' }],
    ['/api/trace-archive', { profileUrl: 'https://forum.example.test/u/alice',
      handle: 'alice', sourceId: 'site', cfToken: 'x' }],
    ['/api/recursive-expansion', { username: 'alice',
      seeds: [{ value: 'bob', confirmed: true }], cfToken: 'x' }],
  ]) {
    const revoked = await jsonRequest(`${base}${route}`, body, headers);
    assert.equal(revoked.status, 403, route);
    await revoked.text();
  }
  assert.equal(calls.archive, 1);
});

test('audit chain verifies canonical records from sequence one and rejects tamper, gaps, reordering and wrong types', async () => {
  const { access } = await fixture();
  const attempt = await access.beginAttempt({ token: 'not-a-token', lane: 'trace-archive', target: 'Alice',
    caps: { requests: 1, captures: 20 } });
  assert.equal(attempt.denied, true);
  const records = await access.exportAudit();
  assert.equal(verifyAuditChain(records).ok, true);
  assert.equal(canonicalJson({ z: 1, a: 2 }), '{"a":2,"z":1}');
  assert.equal(verifyAuditChain(records.slice(1)).ok, false);
  assert.equal(verifyAuditChain([...records].reverse()).ok, false);
  const changed = records.map(record => ({ ...record }));
  changed[0].reasonCode = 'changed';
  assert.equal(verifyAuditChain(changed).ok, false);
  const wrongType = records.map(record => ({ ...record }));
  wrongType[0].sequence = String(wrongType[0].sequence);
  assert.equal(verifyAuditChain(wrongType).ok, false);
  assert.equal(JSON.stringify(records).includes('Alice'), false);
  const targeted = records.find(record => record.lane === 'trace-archive');
  assert.equal(targeted.targetHandleHmac, crypto.createHmac('sha256', SECRET).update('alice').digest('hex'));
});

test('own audit export is scoped to token; operator export records itself and secret failures are generic', async t => {
  const first = await fixture('approved');
  const access = first.access;
  const second = await access.submitApplication(applicationBody());
  await access.transition(second.id, 'approve');
  const own = await access.ownAudit(first.token);
  const secondOwn = await access.ownAudit(second.token);
  assert.ok(own.length > 0);
  assert.ok(own.every(record => record.applicantId === first.id));
  assert.ok(secondOwn.length > 0);
  assert.ok(secondOwn.every(record => record.applicantId === second.id));
  const exportBefore = (await access.exportAudit()).length;
  assert.equal((await access.exportAudit()).length, exportBefore + 1);
  const exported = await access.exportAudit();
  assert.equal(exported.at(-1).lane, 'audit-export');
  assert.equal(await access.status('z'.repeat(43)), null);
  assert.notEqual(first.id, second.id);

  const handler = createEliteAccessHandler({ access, enabled: true, operatorSecret: SECRET,
    env: { NODE_ENV: 'test', PROBE_STAGING: '1' } });
  const base = await serve(t, (req, res) => handler(new URL(req.url, 'http://local').pathname, req, res));
  const noAuth = await jsonRequest(`${base}/api/elite/operator/audit-export`, undefined, {}, 'GET');
  assert.equal(noAuth.status, 401);
  assert.equal((await noAuth.json()).error, 'Authentication required.');
  const badAuth = await jsonRequest(`${base}/api/elite/operator/audit-export`, undefined,
    { authorization: 'Basic invalid' }, 'GET');
  assert.equal(badAuth.status, 401);
  const good = await jsonRequest(`${base}/api/elite/operator/audit-export`, undefined,
    { authorization: 'Bearer ' + SECRET }, 'GET');
  assert.equal(good.status, 200);
  assert.equal((await good.json()).records.at(-1).lane, 'audit-export');
});

test('operator audit export fails closed on tampered, gapped, or reordered store snapshots', async t => {
  for (const corruption of ['tampered', 'gapped', 'reordered']) {
    const { access, store } = await fixture('approved');
    const readExport = store.appendAndReadExport.bind(store);
    store.appendAndReadExport = async () => {
      const records = (await readExport()).map(record => ({ ...record, caps: { ...record.caps } }));
      if (corruption === 'tampered') records[0].reasonCode = 'altered';
      if (corruption === 'gapped') records.splice(0, 1);
      if (corruption === 'reordered') records.reverse();
      return records;
    };
    const handler = createEliteAccessHandler({ access, enabled: true, operatorSecret: SECRET,
      env: { NODE_ENV: 'test', PROBE_STAGING: '1' } });
    const base = await serve(t, (req, res) => handler(new URL(req.url, 'http://local').pathname, req, res));
    const response = await jsonRequest(`${base}/api/elite/operator/audit-export`, undefined,
      { authorization: 'Bearer ' + SECRET }, 'GET');
    assert.equal(response.status, 503, corruption);
    assert.deepEqual(await response.json(), { error: 'Application service unavailable.' });
  }
});

test('production identity and missing staging key keep new surface closed without startup exception', async t => {
  assert.equal(eliteSurfaceEnabled({ NODE_ENV: 'production', PROBE_STAGING: '1',
    PROBE_SERVICE_NAME: 'probe-main' }), false);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV: 'test', PROBE_STAGING: '1', STAGING_PROBE_KEY: '',
      LAB_VIEW_PASSWORD: '', DATABASE_URL: '', PORT: '0', RENDER: '', TURNSTILE_SECRET: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  let output = '';
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 30000);
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:(\d+)/);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${output}`)); });
  });
  assert.equal((await fetch(`${origin}/api/public-config`)).status, 200);
  const elite = await fetch(`${origin}/api/elite/status`);
  assert.equal(elite.status, 404);
  const staging = await fetch(`${origin}/api/staging-probe`, { method: 'POST' });
  assert.equal(staging.status, 404);
});
