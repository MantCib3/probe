'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createSuppression, suppressionDigest } = require('../lib/suppression');

const key = 'fixture-key-not-for-production-123456789';
const username = 'suppressed-fixture-1';
test('keyed entries normalize input and distinguish source and key', () => {
  const whole = suppressionDigest(key, username);
  const scoped = suppressionDigest(key, username, 'fixture-source');
  assert.equal(whole, suppressionDigest(key, ` ${username.toUpperCase()} `));
  assert.notEqual(whole, scoped);
  const messages = [];
  const logger = Object.fromEntries(['log', 'warn', 'error'].map(name => [name, text => messages.push(text)]));
  const list = createSuppression({ SUPPRESSION_HMAC_KEY: key, SUPPRESSION_HASHES: `${scoped},invalid` }, logger);
  assert.equal(list.isSuppressed(username), false);
  assert.equal(list.isSuppressed(username, 'fixture-source'), true);
  assert.equal(list.isSuppressed(username, 'another-source'), false);
  const wrongKey = createSuppression({ SUPPRESSION_HMAC_KEY: 'different-key', SUPPRESSION_HASHES: whole }, logger);
  assert.equal(wrongKey.isSuppressed(username), false);
  const missingKey = createSuppression({ SUPPRESSION_HASHES: whole }, logger);
  assert.equal(missingKey.suppressionConfigured(), false);
  assert.equal(missingKey.isSuppressed(username), false);
  assert.ok(messages.some(message => message.includes('list configured without key')));
  assert.equal(messages.some(message => message.includes(username)), false);
  assert.ok(messages.some(message => message.includes('invalid_entries=1')));
});

test('file entries reload after the throttle period without logging plaintext', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-suppression-test-'));
  const file = path.join(directory, 'entries.txt');
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(directory); });
  const digest = suppressionDigest(key, username);
  fs.writeFileSync(file, `# fixture\ninvalid\n${digest}\n`);
  const logs = [];
  const logger = Object.fromEntries(['log', 'warn', 'error'].map(name => [name, message => logs.push(message)]));
  const originalNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  const list = createSuppression({ SUPPRESSION_HMAC_KEY: key, SUPPRESSION_FILE: file }, logger);
  assert.equal(list.isSuppressed(username), true);
  fs.writeFileSync(file, '# empty\n');
  fs.utimesSync(file, new Date(500000), new Date(500000));
  assert.equal(list.isSuppressed(username), true);
  now += 60000;
  assert.equal(list.isSuppressed(username), false);
  assert.equal(logs.some(message => message.includes(username)), false);
});

test('unreadable suppression file fails closed across the reload throttle', () => {
  const logger = { log() {}, warn() {}, error() {} };
  const list = createSuppression({ SUPPRESSION_HMAC_KEY: key,
    SUPPRESSION_FILE: path.join(os.tmpdir(), `missing-suppression-fixture-${process.pid}`) }, logger);
  assert.throws(() => list.isSuppressed(username), /suppression_list_unavailable/);
  assert.throws(() => list.isSuppressed(username), /suppression_list_unavailable/);
});

test('hash utility emits only digest and scrub refuses a missing database', () => {
  const hash = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'suppression-hash.js')],
    { input: username, encoding: 'utf8', env: { ...process.env, SUPPRESSION_HMAC_KEY: key } });
  assert.equal(hash.status, 0);
  assert.equal(hash.stdout.trim(), suppressionDigest(key, username));
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const scrub = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'billing-scrub.js')],
    { encoding: 'utf8', env });
  assert.notEqual(scrub.status, 0);
  assert.match(scrub.stderr, /failed/);
});
