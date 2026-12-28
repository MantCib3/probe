'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

function functionSlice(name) {
  const start = script.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  const open = script.indexOf('{', start);
  let depth = 0, quote = null, escaped = false;
  for (let index = open; index < script.length; index++) {
    const char = script[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return script.slice(start, index + 1);
  }
  assert.fail(`unterminated function ${name}`);
}

function makeContext() {
  const button = { disabled: false };
  const status = { textContent: '' };
  const saved = [];
  const context = vm.createContext({
    pinnedItems: [],
    button,
    status,
    $: id => id === 'npCompareAvatars' ? button : id === 'npCompareAvatarsStatus' ? status : null,
    profileView: pin => ({ profile: pin.profile }),
    httpsUrl: value => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' ? url.href : null;
      } catch (_) { return null; }
    },
    contentPictureReference: value => `picture:${value}`,
    isIsoTimestamp: value => typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value),
    avatarHashDistance: () => 0,
    acquireTurnstileToken: async () => 'fixture-token',
    readApiResponse: async response => response.payload,
    fetch: async () => { throw new Error('unexpected avatar request'); },
    pinStore: { putPin: pin => { saved.push(pin); } },
    renderContentClues() {},
  });
  vm.runInContext(functionSlice('compareAvatars'), context);
  context.savedPins = saved;
  return context;
}

function pin({ username, picture, sourceUrl, avatarHash }) {
  return {
    name: 'Example', sourceId: 'example', username, status: 'found', url: sourceUrl,
    profile: { picture }, ...(avatarHash ? { avatarHash } : {}),
  };
}

const observedAt = '2026-12-27T12:00:00.000Z';

test('compareAvatars reuses valid matching saved hashes and fetches only missing groups', async () => {
  const context = makeContext();
  const savedPicture = 'https://images.example/saved.png';
  const savedPin = pin({ username: 'saved', picture: savedPicture,
    sourceUrl: 'https://example.test/saved',
    avatarHash: { hash: 'abcdef0123456789', pictureReference: `picture:${savedPicture}`, observedAt } });
  const badHash = pin({ username: 'bad-hash', picture: 'https://images.example/bad-hash.png',
    sourceUrl: 'https://example.test/bad-hash',
    avatarHash: { hash: 'not-hex', pictureReference: 'picture:https://images.example/bad-hash.png', observedAt } });
  const staleReference = pin({ username: 'stale', picture: 'https://images.example/stale.png',
    sourceUrl: 'https://example.test/stale',
    avatarHash: { hash: '1111111111111111', pictureReference: 'picture:https://images.example/old.png', observedAt } });
  const nonOkStatus = pin({ username: 'non-ok', picture: 'https://images.example/non-ok.png',
    sourceUrl: 'https://example.test/non-ok',
    avatarHash: { status: 'unavailable', hash: '4444444444444444',
      pictureReference: 'picture:https://images.example/non-ok.png', observedAt } });
  context.pinnedItems.push(savedPin, badHash, staleReference, nonOkStatus);
  context.tokenCalls = 0;
  context.requestItems = null;
  context.acquireTurnstileToken = async () => { context.tokenCalls++; return 'fixture-token'; };
  context.fetch = async (_url, options) => {
    context.requestItems = JSON.parse(options.body).items;
    return { ok: true, payload: { results: context.requestItems.map((item, index) => ({
      status: 'ok', hash: index ? '3333333333333333' : '2222222222222222',
      observedAt, width: 64, height: 64, format: 'png',
    })) } };
  };

  await vm.runInContext('compareAvatars()', context);
  assert.equal(context.tokenCalls, 1);
  assert.deepEqual(context.requestItems.map(item => item.handle), ['bad-hash', 'stale', 'non-ok']);
  assert.equal(savedPin.avatarHash.hash, 'abcdef0123456789');
  assert.equal(badHash.avatarHash.hash, '2222222222222222');
  assert.equal(staleReference.avatarHash.hash, '3333333333333333');
  assert.match(context.status.textContent, /reused saved hashes 1/);
});

test('compareAvatars skips the auxiliary check when every eligible group has a valid saved hash', async () => {
  const context = makeContext();
  const picture = 'https://images.example/saved.png';
  context.pinnedItems.push(pin({ username: 'alice', picture, sourceUrl: 'https://example.test/alice',
    avatarHash: { hash: '0123456789abcdef', pictureReference: `picture:${picture}`, observedAt } }));
  context.acquireTurnstileToken = async () => { throw new Error('should not request a token'); };

  await vm.runInContext('compareAvatars()', context);
  assert.match(context.status.textContent, /reused saved hashes 1/);
  assert.equal(context.button.disabled, false);
});
