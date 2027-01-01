'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cheerio = require('../lib/html-query');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
const start = script.indexOf('function pinEvidenceActionsHtml(');
const end = script.indexOf('function updateNotepad()', start);
assert.ok(start >= 0 && end > start);

function setup() {
  const pin = { localId: 'pin-2', name: 'Reddit', sourceId: 'Reddit', username: 'alice',
    status: 'found', url: 'https://www.reddit.com/user/alice', profile: { links: [] } };
  const nodes = {
    npArchiveSection: { hidden: false },
    npAuthoredActivity: { hidden: false, open: false },
    npArchiveDetails: { open: false },
    npArchivePin: { value: 'pin-1', options: [{ value: 'pin-1' }, { value: 'pin-2' }] },
    npArchiveHandle: { value: '' },
    npSelectedIndexedPin: { value: 'pin-1', options: [{ value: 'pin-1' }, { value: 'pin-2' }] },
    npSelectedIndexedLookup: { focus() {}, scrollIntoView() {} },
    npDiscoursePinSelect: { value: 'pin-1', options: [{ value: 'pin-1' }, { value: 'pin-2' }] },
    npArchiveLookup: { focus() {}, scrollIntoView() {} },
    npFetchDiscourseActivity: { focus() {}, scrollIntoView() {} },
    npCompareSection: {},
    npCompareAvatars: { focus() {}, scrollIntoView() {} },
  };
  nodes.npEvidenceGroup = { open: false, querySelectorAll: () => [nodes.npAuthoredActivity, nodes.npArchiveDetails] };
  let fetches = 0;
  let renders = 0;
  const context = vm.createContext({
    $: id => nodes[id], pinnedItems: [pin], escHtml: String,
    safeCaseUrl: value => value, httpsUrl: value => value || null,
    profileView: value => ({ profile: value.profile }),
    isPinnedDiscourseProfile: value => value.sourceId === 'Reddit' && value.status === 'found',
    indexedPinTarget: value => value.sourceId === 'Instagram' && value.url === `https://www.instagram.com/${value.username}/`,
    indexedSearchConfigured: false,
    renderDiscourseActivity: () => { renders++; },
    fetch: () => { fetches++; },
  });
  vm.runInContext(script.slice(start, end), context);
  return { pin, nodes, context, fetches: () => fetches, renders: () => renders };
}

test('pin evidence actions preselect the requested profile without fetching', () => {
  const { pin, nodes, context, fetches, renders } = setup();
  assert.match(context.pinEvidenceActionsHtml(pin, 0), /See public posts\/comments/);
  context.openPinEvidenceAction(pin, 'activity');
  assert.equal(nodes.npDiscoursePinSelect.value, 'pin-2');
  assert.equal(nodes.npAuthoredActivity.open, true);
  assert.equal(renders(), 1);
  context.openPinEvidenceAction(pin, 'archive');
  assert.equal(nodes.npArchivePin.value, 'pin-2');
  assert.equal(nodes.npArchiveHandle.value, 'alice');
  assert.equal(nodes.npArchiveDetails.open, true);
  assert.equal(nodes.npAuthoredActivity.open, false);
  context.openPinEvidenceAction(pin, 'avatars');
  assert.equal(nodes.npEvidenceGroup.open, true);
  assert.equal(nodes.npArchiveDetails.open, false);
  assert.equal(fetches(), 0);
});

test('every pin shortcut opens a section and control that exist in the page', () => {
  const $ = cheerio.load(fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
  const source = script.slice(start, end);
  const offered = [...source.matchAll(/Available, '(\w+)', '/g)].map(match => match[1]);
  assert.deepEqual(offered, ['activity', 'archive', 'indexed', 'selectedIndexed', 'avatars']);
  const maps = [...source.matchAll(/\{ (activity: 'np[^}]+) \}\[action\]/g)]
    .map(match => Object.fromEntries([...match[1].matchAll(/(\w+): '(\w+)'/g)].map(([, key, id]) => [key, id])));
  assert.equal(maps.length, 2);
  for (const map of maps) for (const action of offered) {
    assert.equal($(`#npEvidenceGroup #${map[action]}`).length, 1, `${action} -> ${map[action]}`);
  }
});

test('indexed shortcut preselects the exact pin and explains unconfigured search', () => {
  const { pin, nodes, context } = setup();
  Object.assign(pin, { sourceId: 'Instagram', name: 'Instagram', url: 'https://www.instagram.com/alice/' });
  assert.match(context.pinEvidenceActionsHtml(pin, 0), /search backend is not configured/);
  context.openPinEvidenceAction(pin, 'selectedIndexed');
  assert.equal(nodes.npSelectedIndexedPin.value, 'pin-2');
  assert.equal(nodes.npArchiveDetails.open, true);
});

test('indexed pin matching accepts only exact public Instagram and X profiles', () => {
  const first = script.indexOf('function indexedPinTarget(');
  const last = script.indexOf('\nfunction renderSelectedIndexedPins(', first);
  const context = vm.createContext({ URL });
  vm.runInContext(script.slice(first, last), context);
  for (const [sourceId, host] of [['Instagram', 'instagram.com'], ['X (Twitter)', 'x.com']]) {
    const pin = { status: 'found', sourceId, username: 'Alice', url: `https://${host}/Alice` };
    assert.ok(context.indexedPinTarget(pin));
    assert.ok(context.indexedPinTarget({ ...pin, url: `https://www.${host}/Alice/` }));
    for (const url of [`https://${host}.example/Alice`, `https://${host}/Alice?x=1`,
      `https://${host}/Alice#x`, `https://${host}/Alice?`, `https://${host}/AliceOther`]) {
      assert.equal(context.indexedPinTarget({ ...pin, url }), null, url);
    }
  }
});

test('disabled features and ineligible pins cannot start evidence actions', () => {
  const { pin, nodes, context, fetches } = setup();
  nodes.npAuthoredActivity.hidden = true;
  nodes.npArchiveSection.hidden = true;
  const html = context.pinEvidenceActionsHtml(pin, 0);
  assert.doesNotMatch(html, /data-pin-evidence="(?:activity|archive|indexed)"/);
  context.openPinEvidenceAction(pin, 'activity');
  context.openPinEvidenceAction(pin, 'archive');
  assert.equal(nodes.npEvidenceGroup.open, false);
  nodes.npArchiveSection.hidden = false;
  pin.analystDisposition = 'excluded';
  assert.doesNotMatch(context.pinEvidenceActionsHtml(pin, 0), /data-pin-evidence="(?:activity|archive|indexed|links|avatars)"/);
  context.openPinEvidenceAction(pin, 'archive');
  assert.equal(nodes.npEvidenceGroup.open, false);
  pin.status = 'unknown';
  assert.equal(context.pinEvidenceActionsHtml(pin, 0), '');
  context.openPinEvidenceAction(pin, 'links');
  assert.equal(fetches(), 0);
});
