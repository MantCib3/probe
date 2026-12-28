'use strict';

const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { keyUrl, fingerprints, fetchKeys, comparePublicKeys } = require('../lib/staging-ssh-clues');

const left = { provider: 'GitHub', username: 'fixture1' };
const right = { provider: 'Codeberg', username: 'fixture2' };
function field(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
const publicKey = `ssh-ed25519 ${Buffer.concat([field('ssh-ed25519'), field(Buffer.alloc(32, 7))]).toString('base64')} fixture`;
const otherKey = `ssh-ed25519 ${Buffer.concat([field('ssh-ed25519'), field(Buffer.alloc(32, 8))]).toString('base64')} fixture`;

test('public key matching yields fingerprints only and explicit source provenance', async () => {
  const urls = [];
  const match = await comparePublicKeys({ left, right, fetch: async url => {
    urls.push(url);
    return publicKey;
  } });
  assert.deepEqual(urls, ['https://github.com/fixture1.keys', 'https://codeberg.org/fixture2.keys']);
  assert.equal(match.complete, true);
  assert.equal(match.clues.length, 1);
  const clue = match.clues[0];
  assert.match(clue.payload.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(clue.verdictContribution, 'none');
  assert.equal(clue.payload.peerUrl, urls[1]);
  assert.equal(clue.provenance.sourceUrl, urls[0]);
  assert.equal(JSON.stringify(match).includes(publicKey), false);
  assert.equal(JSON.stringify(match).includes(publicKey.split(' ')[1]), false);
});

test('invalid targets, unrelated keys, absent data and oversized lists do not produce matches', async () => {
  assert.equal(keyUrl({ provider: 'GitHub', username: '../admin' }), null);
  assert.equal(keyUrl({ provider: 'GitHub', username: 'fixture', url: 'https://example.org/' }), null);
  assert.equal(keyUrl({ provider: 'Other', username: 'fixture' }), null);
  let calls = 0;
  assert.equal(await comparePublicKeys({ left, right: left, fetch: async () => { calls++; } }), null);
  assert.equal(calls, 0);
  const noMatch = await comparePublicKeys({ left, right, fetch: async url => url === keyUrl(left) ? publicKey : otherKey });
  assert.deepEqual(noMatch, { complete: true, clues: [] });
  assert.deepEqual(await comparePublicKeys({ left, right, fetch: async () => null }), { complete: false, clues: [] });
  assert.deepEqual(await comparePublicKeys({ left, right, fetch: async () => `${publicKey}\n`.repeat(65) }), { complete: false, clues: [] });
  assert.deepEqual(fingerprints('-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----'), []);
  assert.deepEqual(fingerprints('ssh-ed25519 invalid'), []);
});

test('public key fetch uses guarded HTTPS and rejects redirects and oversized responses', async () => {
  for (const scenario of ['redirect', 'oversized', 'ok']) {
    const get = mock.method(https, 'get', (_url, options, callback) => {
      assert.equal(options.agent, false);
      assert.equal(typeof options.lookup, 'function');
      const req = new EventEmitter();
      req.destroy = () => {};
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = scenario === 'redirect' ? 302 : 200;
        res.complete = true;
        res.destroy = () => {};
        callback(res);
        if (scenario !== 'redirect') {
          res.emit('data', Buffer.from(scenario === 'oversized' ? 'x'.repeat(65537) : publicKey));
          res.emit('end');
        }
      });

      return req;
    });

    assert.equal(await fetchKeys(keyUrl(left)), scenario === 'ok' ? publicKey : null);
    get.mock.restore();
  }
});

test('key fetch rejects unapproved or credentialed authorities before transport', async () => {
  const get = mock.method(https, 'get', () => assert.fail('transport must not run'));
  try {
    for (const url of ['https://github.com.evil.test/fixture.keys',
      'https://github.com:444/fixture.keys', 'https://user@github.com/fixture.keys']) {
      assert.equal(await fetchKeys(url), null);
    }
  } finally { get.mock.restore(); }
});
