'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const metadata = require('../profile-metadata');

const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
const start = source.indexOf('function xAvatarStatusHtml(');
const end = source.indexOf('\n/* ── Card creation', start);
assert.ok(start >= 0 && end > start);

test('X oEmbed has no reviewed avatar extraction or configured follow-up', () => {
  const site = require('../sites.json').find(item => item.name === 'X (Twitter)');
  const body = JSON.stringify({ provider_name: 'X', html: '<a href="https://x.com/alice">alice</a>',
    thumbnail_url: 'https://pbs.twimg.com/profile_images/123/alice.jpg' });
  assert.equal(metadata.extractProfile(site, 'alice', body, 'application/json', site.checkUrl), null);
  assert.equal(metadata.followUpPlan(site, 'alice', null), null);
});

test('only found X results without a captured picture show the extraction limitation', () => {
  const context = vm.createContext({});
  vm.runInContext(source.slice(start, end), context);
  const result = { name: 'X (Twitter)', status: 'found' };
  assert.match(context.xAvatarStatusHtml(result, null), /no X profile picture was captured.*no reviewed avatar extraction/);
  assert.match(context.xAvatarStatusHtml(result, { name: 'Alice' }), /Avatar unavailable/);
  assert.equal(context.xAvatarStatusHtml(result, { picture: 'https://pbs.twimg.com/a.jpg' }), '');
  assert.equal(context.xAvatarStatusHtml({ ...result, status: 'blocked' }, null), '');
  assert.equal(context.xAvatarStatusHtml({ ...result, name: 'Other' }, null), '');
});

test('a failed X avatar load reports a browser failure without guessing the cause', () => {
  let handler;
  const image = { addEventListener(_name, callback) { handler = callback; }, remove() { this.removed = true; } };
  const notices = [];
  const block = { classList: { remove(name) { assert.equal(name, 'has-avatar'); } },
    prepend(node) { assert.equal(node, image); }, append(node) { notices.push(node); } };
  const context = vm.createContext({ document: { createElement(tag) {
    return tag === 'img' ? image : {};
  } } });
  vm.runInContext(source.slice(start, end), context);
  context.attachProfileAvatar({ querySelector: () => block }, 'https://pbs.twimg.com/a.jpg', true);
  handler();
  assert.equal(image.removed, true);
  assert.equal(notices[0].textContent, 'Avatar unavailable: the captured image could not be loaded by this browser.');
});

test('result cards show the X limitation even when no profile block exists', () => {
  const makeCardStart = source.indexOf('function makeCard(');
  const makeCardEnd = source.indexOf('\nfunction makeIntelCard(', makeCardStart);
  const identityStart = source.indexOf('function pinIdentityKey(');
  const identityEnd = source.indexOf('\nfunction setPinButtonLabel(', identityStart);
  assert.ok(makeCardStart >= 0 && makeCardEnd > makeCardStart);
  assert.ok(identityStart >= 0 && identityEnd > identityStart);
  const context = vm.createContext({
    document: { createElement: () => ({ dataset: {}, style: {} }) },
    safeUrl: value => value, escHtml: value => String(value),
    profileView: () => null, humanizeReasons: () => [],
    cardHeadingHtml: () => '', categoryBadgeHtml: () => '',
    stableIdRecheckParts: () => ({ warnings: '', content: '' }),
    formerHandleCluesHtml: () => ({ warnings: '', content: '', dateLabels: '' }),
    pinnedItems: [],
  });
  vm.runInContext(source.slice(start, end) + source.slice(identityStart, identityEnd) +
    source.slice(makeCardStart, makeCardEnd), context);
  const card = context.makeCard({ name: 'X (Twitter)', status: 'found', url: 'https://x.com/alice' });
  assert.match(card.innerHTML, /Avatar unavailable: no X profile picture was captured/);
});
