'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openCaptureStore, RETENTION_MS } = require('../lib/engine-pilot-capture-store');
const { MAX_CAPTURE_BYTES } = require('../lib/engine-pilot-observation');
const { purgeCaptures } = require('../scripts/engine-pilot-purge-captures');

test('private capture store encrypts a bounded prefix and expires it after 30 days', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-capture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  let time = Date.parse('2026-12-06T00:00:00Z');
  const options = { directory, key, worktreeRoots: [path.resolve(__dirname, '..')], now: () => time };
  const store = openCaptureStore(options);
  const attempt = crypto.randomUUID();
  const body = Buffer.concat([Buffer.from('private-profile-value'), Buffer.alloc(MAX_CAPTURE_BYTES, 97)]);
  const saved = store.save(attempt, body, { complete: true, observedBytes: body.length });
  assert.equal(saved.capturedBytes, MAX_CAPTURE_BYTES);
  assert.equal(saved.observedBytes, body.length);
  assert.equal(saved.truncated, true);
  assert.equal(saved.complete, false);
  assert.equal(saved.hashScope, 'captured_prefix');
  assert.match(saved.sha256, /^[a-f0-9]{64}$/);
  const file = path.join(directory, `capture-${attempt}.json`);
  assert.equal(fs.readFileSync(file, 'utf8').includes('private-profile-value'), false);
  assert.deepEqual(store.read(attempt), body.subarray(0, MAX_CAPTURE_BYTES));
  assert.throws(() => store.save(attempt, body, { complete: true, observedBytes: body.length }), /EEXIST/);
  assert.throws(() => openCaptureStore({ ...options, key: crypto.randomBytes(32) }).read(attempt));
  const other = path.join(directory, 'other-file');
  fs.writeFileSync(other, 'preserve');
  time += RETENTION_MS;
  assert.throws(() => store.read(attempt), /expired/);
  assert.equal(store.purgeExpired(), 1);
  assert.equal(fs.readFileSync(other, 'utf8'), 'preserve');
});

test('capture store refuses worktree locations and invalid keys', () => {
  const root = path.resolve(__dirname, '..');
  assert.throws(() => openCaptureStore({
    directory: root, key: crypto.randomBytes(32), worktreeRoots: [root],
  }), /outside all worktrees/);
  assert.throws(() => openCaptureStore({
    directory: os.tmpdir(), key: Buffer.alloc(4), worktreeRoots: [root],
  }), /32-byte key/);
});

test('purge command deletes expired encrypted captures with the configured key', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-capture-purge-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const store = openCaptureStore({
    directory, key, worktreeRoots: [path.resolve(__dirname, '..')],
    now: () => Date.now() - RETENTION_MS - 1000,
  });
  store.save(crypto.randomUUID(), Buffer.from('private'), { complete: true, observedBytes: 7 });
  const env = { PROBE_ENGINE_CAPTURE_DIR: directory, PROBE_ENGINE_CAPTURE_KEY_BASE64: key.toString('base64') };
  assert.throws(() => purgeCaptures({ ...env, PROBE_ENGINE_CAPTURE_KEY_BASE64: 'invalid' }), /32-byte key/);
  assert.equal(purgeCaptures(env), 1);
  assert.equal(purgeCaptures(env), 0);
});
