'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
function between(start, end) {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function pinContext() {
  const nodes = {
    npPins: { innerHTML: '', querySelectorAll: () => [] },
    npPinCount: {}, npClearSaved: { style: {} },
  };
  const saved = [];
  const deleted = [];
  const context = vm.createContext({
    pinnedItems: [], captures: {}, paidCaptureEnabled: false,
    lastScannedTarget: 'alice', usernameInput: null,
    $: id => nodes[id], URL, Blob, setTimeout() {},
    document: { createElement: () => ({ click() {} }) },
    pinStore: { putPin: pin => saved.push(pin), deletePin: pin => deleted.push(pin), deleteCapture() {} },
    fetchPinMeta() {}, renderCaptures() {},
    resultsGrid: { querySelector: () => null }, CSS: { escape: x => x },
  });
  vm.runInContext(between('function escHtml(', '\nfunction humanizeReasons('), context);
  vm.runInContext(between('function togglePin(', '\n/* Capture metadata on a pin:'), context);
  vm.runInContext(between('function compactCount(', '\nfunction attachProfileAvatar('), context);
  vm.runInContext(between('function exportMarkdown(', '\nfunction exportAllImages('), context);
  return { context, nodes, saved, deleted };
}

const profile = {
  picture: null, name: '<Alice>', bio: 'A bio', location: 'Earth', joined: '2020-01-02',
  followers: 0, following: 12, posts: 34, verified: true, accountId: 'id-1',
  lastActive: '2025-01-02', contactEmail: 'alice@example.test',
  links: ['https://example.test/alice'],
  linkedAccounts: [{ site: 'Example', username: 'alice', url: 'https://example.test/alice' }],
};
const result = {
  name: 'Example', url: 'https://example.test/alice', status: 'found', category: 'test',
  sourceId: 'example', username: 'alice', profile, evidence: {
    checkedAt: '2026-01-02T03:04:05Z', method: 'http', statusCode: 200,
  }, provenance: { catalogueHash: 'fixture-hash', source: { sourceId: 'example' } },
  confidence: 0.87, reasonCodes: ['match_<tag>'], statusCode: 200,
  detectionMethod: 'http', displayName: 'Alice', resolvedBy: 'browser', verificationLabel: 'not verified',
};

test('result construction copies sourceId and provenance and defaults missing values to null', () => {
  const construction = between('      const category = msg.category', '\n      results.push(result);');
  const context = vm.createContext({ msg: { name: 'Fixture', sourceId: 'example', provenance: result.provenance } });
  vm.runInContext(`${construction}\nthis.value = result;`, context);
  assert.equal(context.value.sourceId, 'example');
  assert.deepEqual(context.value.provenance, result.provenance);
  context.msg = { name: 'Fixture' };
  vm.runInContext(`{${construction}\nthis.value = result;}`, context);
  assert.equal(context.value.sourceId, null);
  assert.equal(context.value.provenance, null);
});

test('pinning retains the assertion and unpinning deletes it', () => {
  const { context, saved, deleted } = pinContext();
  const button = { classList: { add() {}, remove() {} } };
  context.result = result;
  context.button = button;
  vm.runInContext('togglePin(result, button)', context);
  for (const field of ['profile', 'evidence', 'provenance', 'confidence', 'reasonCodes', 'sourceId', 'username',
    'statusCode', 'detectionMethod', 'displayName', 'resolvedBy', 'verificationLabel']) {
    assert.deepEqual(saved[0][field], result[field], field);
  }
  vm.runInContext('togglePin(result, button)', context);
  assert.equal(context.pinnedItems.length, 0);
  assert.equal(deleted[0], saved[0]);
});

test('manual URL pins explicitly have no source, profile, or evidence', () => {
  const { context, saved } = pinContext();
  vm.runInContext(between('  function addPinFromUrl(', '\n  // ── Notepad content'), context);
  assert.equal(vm.runInContext("addPinFromUrl('https://example.test/manual', 'manual')", context), true);
  assert.equal(saved[0].sourceId, null);
  assert.equal(saved[0].profile, null);
  assert.equal(saved[0].evidence, null);
});

test('notepad and export include profile and evidence while accepting legacy pins', async () => {
  const { context, nodes } = pinContext();
  context.pinnedItems.push(result, { name: 'Old pin', status: 'found', url: '' });
  vm.runInContext('updateNotepad()', context);
  assert.match(nodes.npPins.innerHTML, /&lt;Alice&gt;/);
  assert.match(nodes.npPins.innerHTML, /87%/);
  assert.match(nodes.npPins.innerHTML, /match_&lt;tag&gt;/);
  assert.match(nodes.npPins.innerHTML, /2026-01-02/);
  assert.doesNotMatch(nodes.npPins.innerHTML, /undefined|<Alice>|match_<tag>/);

  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  for (const expected of ['<Alice>', 'A bio', 'Earth', '2020-01-02', '0', '12', '34',
    'Verified', 'id-1', '2025-01-02', 'alice@example.test', 'https://example.test/alice',
    'Example @alice', '87%', 'match_<tag>', '2026-01-02T03:04:05Z', 'http', '200', 'Old pin']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.doesNotMatch(text, /undefined/);
});

test('zero confidence and status are not dropped and evidence is escaped', async () => {
  const { context, nodes } = pinContext();
  context.pinnedItems.push({ name: 'Zero', status: 'unknown', confidence: 0,
    reasonCodes: ['<reason>'], evidence: { checkedAt: '<date>', statusCode: 0 } });
  vm.runInContext('updateNotepad()', context);
  assert.match(nodes.npPins.innerHTML, /Confidence: 0%/);
  assert.match(nodes.npPins.innerHTML, /&lt;reason&gt;/);
  assert.match(nodes.npPins.innerHTML, /&lt;date&gt;/);
  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  assert.match(text, /Confidence: 0%/);
  assert.match(text, /HTTP status: 0/);
});

test('paid metadata selects catalogue or URL body based on the pin', async () => {
  const { context } = pinContext();
  const bodies = [];
  context.pinnedItems.push(result, { name: 'Manual', url: 'https://example.test/manual' });
  context.window = { confirm: () => true };
  context.crypto = { randomUUID: () => 'fixture-request' };
  context.document.querySelector = () => null;
  context.pinStore.putCapture = async () => {};
  context.fetch = async (url, options) => {
    if (url === '/api/paid/config') return { json: async () => ({ prepaid: { enabled: true } }) };
    if (url === '/api/paid/status') return { ok: true, json: async () => ({ credits: {}, csrf: 'fixture' }) };
    bodies.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ metadata: {} }) };
  };
  vm.runInContext(between('async function captureMetadataPin(', '\nasync function capturePin('), context);
  await vm.runInContext('captureMetadataPin(0, {})', context);
  await vm.runInContext('captureMetadataPin(1, {})', context);
  assert.equal(bodies[0].sourceId, 'example');
  assert.equal(bodies[0].username, 'alice');
  assert.equal('url' in bodies[0], false);
  assert.equal(bodies[1].url, 'https://example.test/manual');
  assert.equal('sourceId' in bodies[1], false);
});
