'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../script.js'), 'utf8');
const section = (start, end) => script.slice(script.indexOf(start), script.indexOf(end, script.indexOf(start)));
const context = vm.createContext({ URL });
vm.runInContext(section('function directProfilePin(', '\nfunction renderSelectedIndexedPins('), context);
vm.runInContext(section('function isPinnedDiscourseProfile(', '\nfunction renderDiscourseActivity('), context);
context.httpsUrl = value => value;

test('direct profile URLs normalize aliases, trailing slashes and X/Instagram query strings', () => {
  for (const [url, sourceId, canonical] of [
    ['https://www.x.com/Alice/?s=20', 'X (Twitter)', 'https://x.com/Alice'],
    ['https://instagram.com/alice/?utm_source=foo%20bar', 'Instagram', 'https://www.instagram.com/alice'],
    ['https://github.com/alice/', 'GitHub', 'https://github.com/alice'],
    ['https://reddit.com/user/alice/', 'Reddit', 'https://www.reddit.com/user/alice'],
    ['https://news.ycombinator.com/user?id=alice', 'Hacker News', 'https://news.ycombinator.com/user?id=alice'],
    ['https://stackoverflow.com/users/123/alice', 'StackOverflow', 'https://stackoverflow.com/users/123/alice'],
    ['https://meta.discourse.org/u/alice/', 'Discourse', 'https://meta.discourse.org/u/alice'],
  ]) {
    const pin = context.directProfilePin(url);
    assert.ok(pin, url);
    assert.equal(pin.sourceId, sourceId);
    assert.equal(pin.url, canonical);
    assert.equal(pin.status, 'manual');
    assert.equal(pin.pinOrigin, 'user_added');
    assert.ok(sourceId === 'Instagram' || sourceId === 'X (Twitter)'
      ? context.indexedPinTarget(pin) : context.isPinnedDiscourseProfile(pin), url);
    assert.equal(context.indexedPinTarget({ ...pin, pinOrigin: undefined }), null);
    assert.equal(context.isPinnedDiscourseProfile({ ...pin, pinOrigin: undefined }), false);
  }
});

test('direct profile classification rejects host and path tricks', () => {
  for (const url of [
    'https://x.com.evil.test/alice', 'https://user@x.com/alice', 'https://x.com:443/alice',
    'https://x.com/other/../alice', 'https://x.com/%61lice', 'https://x.com/alice/status/1',
    'http://x.com/alice', 'https://instagram.com/p/post', 'https://evil.test/u/alice',
    'https://news.ycombinator.com/user?id=alice&other=1', 'https://github.com/alice#fragment',
  ]) assert.equal(context.directProfilePin(url), null, url);
});

test('indexed results save only selected clues to their original eligible pin', async () => {
  const pin = { localId: 'p', status: 'found', sourceId: 'X (Twitter)', name: 'X', username: 'alice', url: 'https://x.com/alice' };
  const clues = [{ id: 'one', payload: { url: 'https://x.com/alice/status/1' } },
    { id: 'two', payload: { url: 'https://x.com/alice/status/2' } }];
  const elements = { npSelectedIndexedStatus: {}, npSelectedIndexedResults: {
    innerHTML: '', querySelectorAll: () => [{ dataset: { indexedClue: '1' } }],
  } };
  let stored;
  const browser = vm.createContext({ URL, JSON, pinnedItems: [pin], $: id => elements[id],
    sanitiseTraceClues: value => value, escHtml: String, pinStore: { putPin: async value => { stored = JSON.parse(JSON.stringify(value)); } },
    renderArchiveClues() {}, updateNotepad() {} });
  vm.runInContext('let pendingIndexedResults = null;', browser);
  vm.runInContext(section('function indexedPinTarget(', '\nasync function lookupSelectedIndexedTraces('), browser);
  browser.clues = clues;
  vm.runInContext('pendingIndexedResults = { pin: pinnedItems[0], target: indexedPinTarget(pinnedItems[0]), clues }', browser);
  await vm.runInContext('saveSelectedIndexedClues()', browser);
  assert.deepEqual(stored.traceClues, [clues[1]]);
  assert.match(elements.npSelectedIndexedStatus.textContent, /do not prove authorship/);
});
