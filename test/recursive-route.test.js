'use strict';

process.env.NODE_ENV = 'test';
process.env.PROBE_STAGING = '1';
process.env.TURNSTILE_HOSTNAMES = 'fixture.example';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { handleRecursiveExpansion } = require('../lib/routes/recursive-expansion');
const { acquireScanCapacity, releaseScanCapacity, MAX_ACTIVE_SCANS } = require('../lib/scan-scheduler');
const { createEliteFixture } = require('./helpers/elite-access-fixture');

async function server(t, eliteAccess) {
  const instance = http.createServer((req, res) => void handleRecursiveExpansion(req, res, { eliteAccess }));
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(() => instance.close());
  return `http://127.0.0.1:${instance.address().port}/api/recursive-expansion`;
}
const request = (url, body, signal, token) => fetch(url, { method: 'POST', signal,
  headers: { 'Content-Type': 'application/json', 'x-probe-elite-token': token }, body: JSON.stringify(body) });

test('route validates consent and streams a bounded no-op expansion', async t => {
  const gate = await createEliteFixture();
  const url = await server(t, gate.access);
  const invalid = await request(url, { username: 'alice', seeds: [{ value: 'bob' }] }, undefined, gate.token);
  assert.equal(invalid.status, 400);
  const response = await request(url, { username: 'alice', seeds: [{ value: 'alice', confirmed: true }], cfToken: 'fixture' },
    undefined, gate.token);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events.map(event => event.type), ['start', 'finish']);
  assert.equal(events[1].counts.unprobedSources, 0);
});

test('queued disconnect cancels the waiter and returns capacity', async t => {
  const gate = await createEliteFixture();
  const url = await server(t, gate.access);
  const slots = Array.from({ length: MAX_ACTIVE_SCANS }, () => acquireScanCapacity(() => {}));
  await Promise.all(slots.map(slot => slot.ready));
  const controller = new AbortController();
  const pending = request(url, { username: 'root', seeds: [{ value: 'root', confirmed: true }], cfToken: 'fixture' },
    controller.signal, gate.token);
  const rejection = assert.rejects(pending, { name: 'AbortError' });
  await new Promise(resolve => setTimeout(resolve, 100));
  controller.abort();
  await rejection;
  await new Promise(resolve => setTimeout(resolve, 100));
  slots.forEach(() => releaseScanCapacity());
  const replacements = Array.from({ length: MAX_ACTIVE_SCANS }, () => acquireScanCapacity(() => {}));
  const granted = await Promise.race([Promise.all(replacements.map(slot => slot.ready)), new Promise(resolve => setTimeout(() => resolve(null), 300))]);
  assert.deepEqual(granted, Array(MAX_ACTIVE_SCANS).fill(true));
  replacements.forEach(() => releaseScanCapacity());
});

test('production staging accepts only the aux Turnstile action', async t => {
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'helpers/turnstile-stub.js'),
    '-e', `const http = require('node:http');
      const { handleRecursiveExpansion } = require('./lib/routes/recursive-expansion');
      const { createEliteAccess, createMemoryEliteStore } = require('./lib/elite-access');
      const store = createMemoryEliteStore();
      const access = createEliteAccess({ enabled: true, secret: 'fixture-staging-operator-secret-32-bytes', store });
      (async () => {
        const app = await access.submitApplication({ name: 'Test Applicant', organisation: 'Test Org',
          purpose: 'Bounded test use.', acknowledged: true });
        await access.transition(app.id, 'approve');
        const server = http.createServer((req, res) => void handleRecursiveExpansion(req, res, { eliteAccess: access }));
        server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, token: app.token }));
      })();`], {
    env: { ...process.env, NODE_ENV: 'production', PROBE_DEV: '', PROBE_STAGING: '1',
      PROBE_SERVICE_NAME: 'probe-staging', TURNSTILE_SECRET: 'fixture-secret',
      TURNSTILE_HOSTNAMES: 'fixture.example' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => child.kill());
  const [ready] = await once(child, 'message');
  const { port, token: eliteToken } = ready;
  const url = `http://127.0.0.1:${port}/api/recursive-expansion`;
  const body = { username: 'alice', seeds: [{ value: 'alice', confirmed: true }] };
  for (const challenge of ['wrong-action', 'no-action', 'bad']) {
    const response = await request(url, { ...body, cfToken: challenge }, undefined, eliteToken);
    assert.equal(response.status, 403);
    await response.text();
  }
  const response = await request(url, { ...body, cfToken: 'valid' }, undefined, eliteToken);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"finish"/);
});

test('deadline releases scan capacity even when the cancelled probe never settles', async t => {
  const child = spawn(process.execPath, ['-e', `
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, delay, ...args) =>
      realSetTimeout(fn, delay === 300000 ? 20 : delay, ...args);
    const config = require('./lib/config');
    config.getScanSites = () => [{ name: 'Stuck', sourceId: 'stuck', category: 'test',
      url: 'https://stuck.example/user/{}' }];
    let cancelled = false;
    require('./lib/probe-engine').probeWithDeadline = () => ({
      promise: new Promise(() => {}), cancel() { cancelled = true; }
    });
    const { handleRecursiveExpansion } = require('./lib/routes/recursive-expansion');
    const { createEliteAccess, createMemoryEliteStore } = require('./lib/elite-access');
    const { acquireScanCapacity, releaseScanCapacity } = require('./lib/scan-scheduler');
    const store = createMemoryEliteStore();
    const access = createEliteAccess({ enabled: true, secret: 'fixture-staging-operator-secret-32-bytes', store });
    const http = require('node:http');
    (async () => {
      const app = await access.submitApplication({ name: 'Test Applicant', organisation: 'Test Org',
        purpose: 'Bounded test use.', acknowledged: true });
      await access.transition(app.id, 'approve');
      const server = http.createServer(async (req, res) => {
      if (req.url === '/capacity') {
        const slot = acquireScanCapacity(() => {});
        if (!slot) { res.writeHead(503); return res.end(); }
        await slot.ready;
        releaseScanCapacity();
        return res.end(JSON.stringify({ cancelled }));
      }
      return handleRecursiveExpansion(req, res, { eliteAccess: access });
      });
      server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, token: app.token }));
    })();
  `], { env: { ...process.env, NODE_ENV: 'test', PROBE_STAGING: '1', MAX_ACTIVE_SCANS: '1',
    TURNSTILE_SECRET: '', TURNSTILE_HOSTNAMES: 'fixture.example' },
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => child.kill());
  const [ready] = await once(child, 'message');
  const { port, token: eliteToken } = ready;
  const base = `http://127.0.0.1:${port}`;
  const response = await request(`${base}/api/recursive-expansion`, {
    username: 'alice', seeds: [{ value: 'bob', confirmed: true }], cfToken: 'fixture',
  }, AbortSignal.timeout(3000), eliteToken);
  const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(events.at(-1).reasons, ['deadline_exceeded']);
  assert.equal(events.at(-1).counts.unprobedSources, 1);
  assert.equal(events.some(event => event.type === 'result'), false);
  const capacity = await fetch(`${base}/capacity`, { signal: AbortSignal.timeout(1000) });
  assert.deepEqual(await capacity.json(), { cancelled: true });
});
