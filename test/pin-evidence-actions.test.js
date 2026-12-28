'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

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
    npDiscoursePinSelect: { value: 'pin-1', options: [{ value: 'pin-1' }, { value: 'pin-2' }] },
    npArchiveLookup: { focus() {}, scrollIntoView() {} },
    npFetchDiscourseActivity: { focus() {}, scrollIntoView() {} },
    npContentClues: { open: false },
    npCompareAvatars: { focus() {}, scrollIntoView() {} },
  };
  nodes.npEvidenceGroup = { open: false, querySelectorAll: () => [nodes.npAuthoredActivity, nodes.npArchiveDetails] };
  nodes.npCompareGroup = { open: false, querySelectorAll: () => [nodes.npContentClues] };
  let fetches = 0;
  let renders = 0;
  const context = vm.createContext({
    $: id => nodes[id], pinnedItems: [pin], escHtml: String,
    safeCaseUrl: value => value, httpsUrl: value => value || null,
    profileView: value => ({ profile: value.profile }),
    isPinnedDiscourseProfile: value => value.sourceId === 'Reddit' && value.status === 'found',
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
  assert.equal(nodes.npCompareGroup.open, true);
  assert.equal(nodes.npContentClues.open, true);
  assert.equal(fetches(), 0);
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
