'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const metadata = require('../profile-metadata');

const util = fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(__dirname, '..', 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(__dirname, '..', 'lib', 'trace-presentation.js'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
const start = source.indexOf('function attachProfileAvatar(');
const end = source.indexOf('\n/* ── Card creation', start);
assert.ok(start >= 0 && end > start);

test('X oEmbed has no reviewed avatar extraction or configured follow-up', () => {
  const site = require('../sites.json').find(item => item.name === 'X (Twitter)');
  const body = JSON.stringify({ provider_name: 'X', html: '<a href="https://x.com/alice">alice</a>',
    thumbnail_url: 'https://pbs.twimg.com/profile_images/123/alice.jpg' });
  assert.equal(metadata.extractProfile(site, 'alice', body, 'application/json', site.checkUrl), null);
  assert.equal(metadata.followUpPlan(site, 'alice', null), null);
});

test('a failed X avatar load is removed and shows the unavailable notice', () => {
  let handler;
  const image = { addEventListener(_name, callback) { handler = callback; }, remove() { this.removed = true; } };
  const notice = { hidden: true };
  const block = { classList: { remove(name) { assert.equal(name, 'has-avatar'); } },
    prepend(node) { assert.equal(node, image); } };
  const context = vm.createContext({ document: { createElement(tag) {
    return tag === 'img' ? image : {};
  } } });
  vm.runInContext(source.slice(start, end), context);
  context.attachProfileAvatar({ querySelector: selector => selector === '.profile-meta' ? block : notice }, 'https://pbs.twimg.com/a.jpg');
  handler();
  assert.equal(image.removed, true);
  assert.equal(notice.hidden, false);
});

test('found X cards show an unavailable notice when no picture was captured', () => {
  const makeCardStart = source.indexOf('function makeCard(');
  const makeCardEnd = source.indexOf('\nfunction makeIntelCard(', makeCardStart);
  const identityStart = source.indexOf('function pinIdentityKey(');
  const identityEnd = source.indexOf('\nfunction setPinButtonLabel(', identityStart);
  assert.ok(makeCardStart >= 0 && makeCardEnd > makeCardStart);
  assert.ok(identityStart >= 0 && identityEnd > identityStart);
  const context = vm.createContext({
    URL,
    document: { createElement: () => ({ dataset: {}, style: {} }) },
    safeUrl: value => value, escHtml: value => String(value),
    profileView: () => null,
    cardHeadingHtml: () => '', categoryBadgeHtml: () => '',
    formerHandleCluesHtml: () => '',
    pinnedItems: [],
  });
  const traceStart = analystCore.indexOf('function safeTraceUrl(');
  const traceEnd = analystCore.indexOf('\nfunction exportResult(', traceStart);
  assert.ok(traceStart >= 0 && traceEnd > traceStart);
  vm.runInContext(util + '\n' + captureHonesty + '\n' + tracePresentation + '\n' +
    analystCore.slice(analystCore.indexOf('function safeCaseUrl('), traceEnd) + '\n' +
    source.slice(source.indexOf('function traceItemHtml('), source.indexOf('\nfunction recordTraceCheck(')), context);
  vm.runInContext(source.slice(source.indexOf('const REASON_LABEL'), source.indexOf('\nlet results')) +
    source.slice(source.indexOf('function humanizeReasons('), source.indexOf('\nfunction pushCaseEvent(')) +
    source.slice(start, end) + source.slice(identityStart, identityEnd) +
    source.slice(makeCardStart, makeCardEnd), context);
  const card = context.makeCard({ name: 'X (Twitter)', status: 'found', url: 'https://x.com/alice' });
  assert.match(card.innerHTML, /X avatar unavailable/);
  const other = context.makeCard({ name: 'Other', status: 'found', url: 'https://example.com/alice' });
  assert.doesNotMatch(other.innerHTML, /avatar unavailable/);
  const unknown = context.makeCard({ name: 'X (Twitter)', status: 'unknown', url: 'https://x.com/alice' });
  assert.doesNotMatch(unknown.innerHTML, /avatar unavailable/);
});
