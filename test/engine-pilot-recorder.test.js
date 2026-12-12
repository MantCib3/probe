'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { createLabBodyCapture } = require('../lib/lab-body-capture');
const { createLedger, initializeLedger, opaqueHostKey, readLedger } = require('../lib/engine-ledger');
const { openCaptureStore } = require('../lib/engine-pilot-capture-store');
const { createPilotRecorder, createRobotsRecorder, initializeObservationLog } = require('../lib/engine-pilot-recorder');
const { fetchRobotsPolicy } = require('../lib/engine-robots-fetch');
const { createBatteryTransport } = require('../lib/engine-battery-transport');
const { summarizeObservations } = require('../lib/engine-pilot-observation-report');

test('one-pass stream capture keeps blocked response bodies within the byte cap', async () => {
  const capture = createLabBodyCapture({ captureAll: true, maxBytes: 32768 });
  const response = new PassThrough();
  response.statusCode = 403;
  response.httpVersion = '1.1';
  response.headers = { 'content-type': 'text/html' };
  capture.observe(response);
  capture.select({ status: 'blocked' });
  response.end(Buffer.alloc(32769, 97));
  const result = await capture.promise;
  assert.equal(result.body.length, 32768);
  assert.equal(result.observedBytes, 32769);
  assert.equal(result.truncated, true);
  assert.equal(result.complete, false);
});

test('battery recorder persists encrypted body and private observation without handles or cookies', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-recorder-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.resolve(__dirname, '..');
  const roots = [root];
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  const logPath = path.join(directory, 'observations.jsonl');
  const key = crypto.randomBytes(32);
  initializeLedger(ledgerPath);
  initializeObservationLog(logPath, roots);
  const ledger = createLedger(ledgerPath);
  const site = {
    engineId: 'discourse-json', engineInstanceId: 'instance-one', engineMode: 'found-only',
    apiUrl: 'https://private-host.invalid/u/{}.json', url: 'https://private-host.invalid/u/{}',
  };
  const fields = {
    runId: 'b1-run', instanceId: site.engineInstanceId, engineId: site.engineId,
    operation: 'positive', round: 1, controlSlot: 0, hostKey: opaqueHostKey('private-host.invalid'),
  };
  const attemptId = ledger.startAttempt(fields);
  const body = Buffer.from('{"user":{"username":"private-handle","email":"private-email"}}');
  const store = openCaptureStore({ directory, key, worktreeRoots: roots });
  const record = createPilotRecorder({
    logPath, ledgerPath, roots, store, site, step: 'B1', networkPath: 'local', pageKind: 'primary',
  });
  record({
    result: { status: 'found', reasonCodes: ['engine_json_identity_match'] },
    control: { handle: 'private-handle' },
    options: { reservation: { ...fields, attemptId } },
    capture: {
      body, observedBytes: body.length, complete: true, truncated: false, statusCode: 200,
      contentType: 'application/json', headers: { 'content-type': 'application/json',
        'set-cookie': ['session=private-cookie; Secure'], 'x-private': 'private-header' },
      httpVersion: '1.1', request: { method: 'GET', headers: { 'user-agent': 'PROBE' } },
      timings: { totalMs: 42 }, errorCode: null,
    },
  });
  ledger.finishAttempt({ ...fields, attemptId, statusClass: '2xx', statusCode: 200 });
  const saved = fs.readFileSync(logPath, 'utf8');
  assert.equal(saved.includes('private-handle'), false);
  assert.equal(saved.includes('private-email'), false);
  assert.equal(saved.includes('private-cookie'), false);
  assert.equal(saved.includes('private-header'), false);
  const entry = JSON.parse(saved);
  assert.deepEqual(entry.response.headers['set-cookie-names'], ['session']);
  assert.equal(entry.request.pathTemplate, '/u/{username}.json');
  assert.deepEqual(store.read(attemptId), body);
  const report = summarizeObservations([entry], readLedger(ledgerPath));
  assert.equal(report.metadataByEngine[0].fields.email.sensitive, true);
  assert.equal(JSON.stringify(report).includes('private-host.invalid'), false);
});

test('robots reads are captured before their ledger outcomes using a mocked transport', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-robots-record-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const roots = [path.resolve(__dirname, '..')];
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  const logPath = path.join(directory, 'observations.jsonl');
  initializeLedger(ledgerPath);
  initializeObservationLog(logPath, roots);
  const ledger = createLedger(ledgerPath);
  const store = openCaptureStore({ directory, key: crypto.randomBytes(32), worktreeRoots: roots });
  const instance = { id: 'instance-one', engineId: 'discourse-json', baseUrl: 'https://forum.invalid' };
  const site = { engineId: instance.engineId, engineInstanceId: instance.id, engineMode: 'found-only' };
  const onAttempt = createRobotsRecorder({
    logPath, ledgerPath, roots, store, site, step: 'B2', networkPath: 'production',
  });
  const policy = await fetchRobotsPolicy(instance, {
    ledger, runId: 'robots-test', onAttempt,
    requestImpl: async () => ({ statusCode: 404, headers: {}, body: 'not found' }),
  });
  assert.deepEqual(policy.rules, []);
  const events = readLedger(ledgerPath);
  const observation = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  assert.equal(observation.attemptId, events[0].attemptId);
  assert.equal(observation.operation, 'robots');
  assert.equal(observation.request.pathTemplate, '/robots.txt');
  assert.equal(events[1].eventType, 'outcome');
  assert.deepEqual(store.read(observation.attemptId), Buffer.from('not found'));
});

test('capture failure stops robots work and leaves the charged attempt pending', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pilot-capture-fail-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledgerPath = path.join(directory, 'ledger.jsonl');
  initializeLedger(ledgerPath);
  const ledger = createLedger(ledgerPath);
  let requests = 0;
  await assert.rejects(() => fetchRobotsPolicy({
    id: 'instance-one', engineId: 'discourse-json', baseUrl: 'https://forum.invalid',
  }, {
    ledger, runId: 'robots-test',
    requestImpl: async () => { requests++; return { statusCode: 404, headers: {}, body: '' }; },
    onAttempt: () => { throw new Error('disk error'); },
  }), error => error.code === 'PILOT_CAPTURE_FAILED');
  assert.equal(requests, 1);
  assert.deepEqual(readLedger(ledgerPath).map(event => event.eventType), ['attempt']);
});

test('diagnostic transport rejects unapproved actions before calling its probe', () => {
  let probes = 0;
  const transport = createBatteryTransport({}, () => { probes++; });
  const options = { allowRedirects: false, retryLimit: 0, credentials: false, egressPath: 'free',
    reservation: { operation: 'diagnostic' }, diagnosticReason: 'proxy_rotation' };
  assert.throws(() => transport({}, options), /Unsupported diagnostic/);
  assert.equal(probes, 0);
  transport({}, { ...options, diagnosticReason: 'normalization_variant' });
  assert.equal(probes, 1);
});

test('asynchronous probe failures without capture leave the attempt unresolved', async () => {
  const transport = createBatteryTransport({}, async () => { throw new Error('request failed'); },
    () => { throw new Error('unexpected capture'); });
  await assert.rejects(() => transport({}, {
    allowRedirects: false, retryLimit: 0, credentials: false, egressPath: 'free',
    reservation: { operation: 'positive' },
  }), error => error.code === 'PILOT_CAPTURE_FAILED');
});
