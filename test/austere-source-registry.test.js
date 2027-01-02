'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

async function startFixture(t) {
  const requests = [];
  const fixture = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Austere profile</title><h1>Austere profile</h1>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    fixture.closeAllConnections();
    fixture.close(resolve);
  }));
  return { port: fixture.address().port, requests };
}

async function startProbe(t, catalogPath) {
  const env = {
    ...process.env,
    PORT: '0',
    NODE_ENV: 'test',
    RENDER: '',
    RENDER_SERVICE_NAME: '',
    PROBE_STAGING: '1',
    PROBE_SERVICE_NAME: 'probe-staging',
    PROBE_ENGINE_EGRESS_ENABLED: '0',
    PROBE_SITES_PATH: catalogPath,
    PROBE_TEST_ALLOW_PRIVATE_HOSTS: '127.0.0.1',
    TURNSTILE_SECRET: '',
    STAGING_PROBE_KEY: 'test-only-staging-key-with-at-least-32-bytes',
  };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  });

  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 60000);
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${output}`));
    });
  });
}

async function scan(base, username) {
  const response = await fetch(`${base}/api/check?username=${encodeURIComponent(username)}`);
  assert.equal(response.status, 200);
  const text = await response.text();
  return text.split('\n\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
}

test('dummy catalog IDs propagate through scan provenance and gate capture by registry membership', async t => {
  const fixture = await startFixture(t);
  const fixtureDir = fs.mkdtempSync(path.join(__dirname, '.austere-registry-'));
  const catalogPath = path.join(fixtureDir, 'sites.json');
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
  fs.writeFileSync(catalogPath, JSON.stringify([{
    name: 'Austere Dummy Source',
    sourceId: 'austere-fixture',
    category: 'test',
    url: `http://127.0.0.1:${fixture.port}/profile/{}`,
    checkMethod: 'status_code',
  }]));
  const base = await startProbe(t, catalogPath);

  const version = await (await fetch(`${base}/version.json`)).json();
  assert.equal(version.sources.active, 1);
  assert.equal(version.sources.manual, 0);

  const events = await scan(base, 'alice');
  const result = events.find(event => event.type === 'result');
  assert.ok(result, 'the dummy registry entry was scanned');
  assert.equal(result.name, 'Austere Dummy Source');
  assert.equal(result.provenance.source.sourceId, 'austere-fixture');
  assert.equal(result.provenance.catalogueHash, version.catalogueHash);
  assert.equal(events.at(-1).type, 'done');

  const known = await fetch(`${base}/api/capture/free`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceId: 'austere-fixture', username: 'alice' }),
  });
  const knownBody = await known.json();
  assert.equal(known.status, 400);
  assert.equal(knownBody.error, 'capture_forbidden_url',
    'the registered source resolves; its loopback URL is then blocked by capture URL policy');
  const requestsBeforeUnknownIds = [...fixture.requests];
  assert.ok(requestsBeforeUnknownIds.includes('/profile/alice'));

  for (const sourceId of ['not-in-registry', 'codepen', 'austere-fixture-copy']) {
    const rejected = await fetch(`${base}/api/capture/free`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId, username: 'alice' }),
    });
    assert.equal(rejected.status, 400, `unregistered source ID ${sourceId} must be refused`);
    const body = await rejected.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'free_capture_automatic_sources_only');
    assert.equal(body.captureEmptyReason.code, 'request_rejected');
    assert.match(body.captureEmptyReason.message, /rejected before fetching/);
    assert.equal(body.archiveTrace.message, 'archive traces not checked');
  }
  assert.deepEqual(fixture.requests, requestsBeforeUnknownIds,
    'rejected IDs must not trigger an outbound request');
});
