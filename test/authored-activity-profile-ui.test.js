'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const cheerio = require('cheerio');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
const start = script.indexOf('function isPinnedDiscourseProfile(');
const end = script.indexOf('\nfunction renderDiscourseActivity(', start);
const context = vm.createContext({ URL, httpsUrl: value => value });
vm.runInContext(script.slice(start, end), context);

test('activity and indexed controls remain unique inside the closed evidence group', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const $ = cheerio.load(html);
  assert.equal($('#npEvidenceGroup').length, 1);
  assert.equal($('#npEvidenceGroup').attr('open'), undefined);
  for (const id of ['npAuthoredActivity', 'npDiscoursePinSelect', 'npFetchDiscourseActivity',
    'npArchiveDetails', 'npSelectedIndexedPin', 'npSelectedIndexedLookup']) {
    assert.equal($(`[id="${id}"]`).length, 1, id);
    assert.equal($(`#npEvidenceGroup [id="${id}"]`).length, 1, id);
  }
  const platforms = $('#npAuthoredActivity .np-platform-list').text();
  assert.match(platforms, /Works on: GitHub, Hacker News, Discourse/);
  assert.match(platforms, /Often blocked by the site: Reddit/);
  assert.match(platforms, /Search-engine snippets only: X, Instagram/);
  assert.match(platforms, /Not available: YouTube.*exact public channel attribution/);
  assert.match(platforms, /Not available: Stack Exchange.*display-name search/);
});

test('the notes panel opens on the title, editor, pins and tools without section accordions', () => {
  const $ = cheerio.load(fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
  for (const id of ['npTitle', 'npExportBtn', 'npEditor', 'npPins', 'npUrlInput', 'npRequirement', 'npAchSection', 'npActionLog']) {
    assert.equal($(`#notepadBody #${id}`).length, 1, id);
    assert.equal($(`#${id}`).parents('details').length, 0, `${id} must not be hidden in a disclosure`);
  }
  const order = $('#notepadBody [id]').map((_, el) => el.attribs.id).get();
  const positions = ['npTitle', 'npExportBtn', 'npEditor', 'npPins', 'npUrlInput', 'npEvidenceGroup',
    'npRequirement', 'npAchSection', 'npActionLog', 'npHandling'].map(id => order.indexOf(id));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test('activity profile selection requires a Found pin with the exact platform URL', () => {
  for (const [sourceId, url] of [
    ['Hacker News', 'https://news.ycombinator.com/user?id=Alice'],
    ['GitHub', 'https://github.com/Alice'],
    ['Reddit', 'https://www.reddit.com/user/Alice'],
  ]) {
    const pin = { sourceId, username: 'Alice', status: 'found', url };
    assert.equal(context.isPinnedDiscourseProfile(pin), true, sourceId);
    assert.equal(context.isPinnedDiscourseProfile({ ...pin, status: 'unknown' }), false);
    assert.equal(context.isPinnedDiscourseProfile({ ...pin, username: 'Mallory' }), false);
    assert.equal(context.isPinnedDiscourseProfile({ ...pin, url: `${url}#fragment` }), false);
  }
});

test('partial Hacker News coverage is visible and never displayed as a complete empty lookup', () => {
  const start = script.indexOf('function renderDiscourseActivity(');
  const end = script.indexOf('\nasync function loadDiscourseActivityConfig(', start);
  const select = { value: 'pin', innerHTML: '' };
  const button = {};
  const list = {};
  const pin = { localId: 'pin', name: 'Hacker News', username: 'Alice' };
  const activity = {
    sourceId: 'Hacker News', observedAt: '2026-12-29T00:00:00Z', items: [],
    coverage: { returned: 0, total: 30, attempted: 5, partial: true,
      omitted: { mismatch: 0, deleted: 4, unsupported: 0, fetchFailure: 1, robotsDisallowed: 0 } },
  };
  const elements = { npDiscoursePinSelect: select, npFetchDiscourseActivity: button, npDiscourseActivityList: list };
  const browser = vm.createContext({
    $: id => elements[id], pinnedItems: [pin], isPinnedDiscourseProfile: () => true,
    discourseActivityPending: false, sanitiseAuthoredActivity: () => activity,
    escHtml: String, formatObservedAt: String, historicalOriginNotice: () => '',
  });
  vm.runInContext(script.slice(start, end), browser);
  browser.renderDiscourseActivity();
  assert.match(list.innerHTML, /submitted IDs.*30/);
  assert.match(list.innerHTML, /5 IDs attempted/);
  assert.match(list.innerHTML, /1 fetch failures/);
  assert.match(list.innerHTML, /Partial lookup: some items were unavailable/);
  assert.doesNotMatch(list.innerHTML, /The site answered, but returned no recent public posts/);
});

test('new first-party activity provenance is accepted only for its matching source', () => {
  const core = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
  const start = core.indexOf('function sanitiseAuthoredActivity(');
  const end = core.indexOf('\nfunction safeTraceUrl(', start);
  const browser = vm.createContext({
    safeCaseUrl: value => value,
    stripControls: (value, limit) => value.slice(0, limit),
    isIsoTimestamp: value => typeof value === 'string' && !Number.isNaN(Date.parse(value)),
  });
  vm.runInContext(core.slice(start, end), browser);
  const timestamp = '2026-12-28T00:00:00.000Z';
  for (const [sourceId, method] of [
    ['GitHub', 'github_public_events'],
    ['Hacker News', 'hacker_news_firebase_submitted_item'],
  ]) {
    const url = 'https://example.com/post';
    const activity = {
      schemaVersion: 1, sourceId, handle: 'Alice', observedAt: timestamp,
      coverage: { label: 'Public/indexed only, never all', returned: 1, total: null, denominator: 'unknown' },
      items: [{
        tier: 'B', source: sourceId, permalink: url, timestamp, acquisitionClass: 'first-party',
        provenance: { tier: 'B', epistemicState: 'extracted', acquisitionClass: 'first-party', url },
        clue: {
          schemaVersion: 1, id: 'a'.repeat(64), kind: 'activity_trace', epistemicState: 'extracted',
          vettingState: 'unvetted', verdictContribution: 'none', target: { handle: 'Alice', sourceId },
          payload: { activity: 'authored', authorMarker: 'Alice', timestamp, corroborationUrl: url },
          provenance: { sourceUrl: url, observedAt: timestamp, extractionMethod: method },
        },
      }],
    };
    assert.equal(browser.sanitiseAuthoredActivity(activity).items.length, 1);
    activity.sourceId = 'Other';
    activity.items[0].clue.target.sourceId = 'Other';
    assert.equal(browser.sanitiseAuthoredActivity(activity).items.length, 0);
    activity.sourceId = sourceId;
    activity.items[0].clue.target.sourceId = sourceId;
    activity.items[0].acquisitionClass = 'indexed';
    assert.equal(browser.sanitiseAuthoredActivity(activity).items.length, 0);
  }
});
