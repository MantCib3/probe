'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'script.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
function between(start, end) {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function context() {
  const list = { innerHTML: '' };
  const ctx = vm.createContext({
    URL, pinnedItems: [], linkMatchers: [], $: id => id === 'npContentCluesList' ? list : null,
    isPrivateProfileHost: () => false, linkedAccountsFor: () => [],
    normaliseEnrichment: raw => raw?.fields ? raw : null,
    formatObservedAt: value => value || '',
  });
  for (const [start, end] of [
    ['function escHtml(', '\nfunction sanitizeRichHtml('],
    ['function stripControls(', '\nfunction encodePlainText('],
    ['function compareCodeUnits(', '\nfunction computeNextProbeRecommendations('],
    ['function httpsUrl(', '\nconst ENRICHMENT_FIELDS'],
    ['function normaliseProfile(', '\nconst ENRICHMENT_FIELDS'],
    ['function contentNormText(', '\nfunction planHandlingExport('],
    ['function renderContentClues(', '\nfunction probePivotHandle('],
  ]) vm.runInContext(between(start, end), ctx);
  return { ctx, list };
}

function pin(id, profile, extra = {}) {
  return { localId: id, name: `Source ${id}`, username: `handle${id}`, status: 'found', profile, ...extra };
}

const plain = value => JSON.parse(JSON.stringify(value));
const clues = (pins, kind) => {
  const { ctx } = context();
  return plain(ctx.computeContentClues(pins)).clues.filter(clue => !kind || clue.kind === kind);
};

test('picture references compare HTTPS host and lower-case path while dropping query and fragment', () => {
  const same = clues([
    pin('1', { picture: 'https://WWW.Example.test/Avatar/Case.png?sig=one#x' }),
    pin('2', { picture: 'https://www.example.test/avatar/case.png?sig=two' }),
  ], 'same_picture_reference');
  assert.equal(same.length, 1);
  assert.equal(same[0].detail, 'example.test/avatar/case.png');
  assert.deepEqual(clues([
    pin('1', { picture: 'https://example.test/avatar/one.png' }),
    pin('2', { picture: 'https://example.test/avatar/two.png' }),
  ], 'same_picture_reference'), []);
});

test('shared default-looking picture references use their low-weight clue kind', () => {
  assert.deepEqual(clues([
    pin('1', { picture: 'https://example.test/profile-default.png' }),
  ], 'default_picture_reference'), []);
  const result = clues([
    pin('1', { picture: 'https://example.test/profile-default.png' }),
    pin('2', { picture: 'https://example.test/profile-default.png?cache=2' }),
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].kind, 'default_picture_reference');
  assert.match(result[0].detail, /default or placeholder.*little weight/);
});

test('shared bio phrases retain maximal phrases and reject stopword-only matches', () => {
  const result = clues([
    pin('1', { bio: 'we build community for people everywhere' }),
    pin('2', { bio: 'we build community for people everywhere' }),
  ], 'shared_bio_phrase');
  assert.deepEqual(result.map(clue => clue.detail), ['we build community for people everywhere']);
  assert.deepEqual(clues([
    pin('1', { bio: 'this is for you and that' }),
    pin('2', { bio: 'this is for you and that' }),
  ], 'shared_bio_phrase'), []);
});

test('shared display names exclude names equal to a pin handle', () => {
  assert.equal(clues([
    pin('1', { name: 'Common Name' }), pin('2', { name: 'Common Name' }),
  ], 'shared_display_name').length, 1);
  assert.deepEqual(clues([
    pin('1', { name: 'commonname' }, { username: 'commonname' }),
    pin('2', { name: 'commonname' }, { username: 'otherhandle' }),
  ], 'shared_display_name'), []);
});

test('shared locations and hashtags are grouped once across three pins', () => {
  const location = clues([
    pin('1', { location: 'North Shore' }),
    pin('2', { location: ' north   shore ' }),
    pin('3', { location: 'North Shore' }),
  ], 'shared_location');
  assert.equal(location.length, 1);
  assert.equal(location[0].pinIds.length, 3);
  assert.deepEqual(clues([
    pin('1', { bio: 'I like #CommonTag' }), pin('2', { bio: '#commontag today' }),
  ], 'shared_hashtags').map(clue => clue.detail), ['#commontag']);
});

test('bio terms require three distinctive shared tokens and use pairwise groups', () => {
  assert.deepEqual(clues([
    pin('1', { bio: 'silver cedar' }),
    pin('2', { bio: 'silver cedar' }),
  ], 'shared_bio_terms'), []);
  const result = clues([
    pin('1', { bio: 'silver cedar meadow' }),
    pin('2', { bio: 'silver cedar meadow' }),
  ], 'shared_bio_terms');
  assert.equal(result.length, 1);
  assert.equal(result[0].pinIds.length, 2);
  assert.equal(result[0].detail, 'cedar, meadow, silver');
});

test('three pins sharing a display name produce one clue listing all pins', () => {
  const result = clues([
    pin('1', { name: 'Shared Display' }),
    pin('2', { name: 'Shared Display' }),
    pin('3', { name: 'Shared Display' }),
  ], 'shared_display_name');
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].pinIds, ['1', '2', '3']);
});

test('clue sources cap at ten and expose truncation', () => {
  const result = clues(Array.from({ length: 12 }, (_, i) =>
    pin(String(i), { location: 'Shared location' })), 'shared_location');
  assert.equal(result[0].sources.length, 10);
  assert.equal(result[0].pinIds.length, 10);
  assert.equal(result[0].sourcesTruncated, true);
});

test('only found, eligible pins with normalised profiles participate', () => {
  const profile = { location: 'Same Place' };
  assert.deepEqual(clues([
    pin('1', profile, { status: 'unknown' }), pin('2', profile, { status: 'blocked' }),
    pin('3', profile, { status: 'not_found' }), pin('4', profile, { analystDisposition: 'excluded' }),
    pin('5', profile, { analystDisposition: 'rejected' }), pin('6', null),
    pin('7', profile), pin('8', profile),
  ], 'shared_location').map(clue => clue.pinIds), [['7', '8']]);
});

test('contact email and non-content profile metrics never generate clues', () => {
  const { ctx } = context();
  const profile = { contactEmail: 'private@example.test', joined: '2020-01-01',
    followers: 42, following: 12, posts: 8, verified: true, accountId: 'acct-1' };
  assert.equal(plain(ctx.computeContentClues([
    pin('1', profile), pin('2', profile),
  ])).totalClues, 0);
});

test('unsafe text fields are skipped rather than sanitized into clues', () => {
  const result = clues([
    pin('1', { bio: 'shared\u202e phrase content' }),
    pin('2', { bio: 'shared phrase content' }),
  ]);
  assert.equal(result.length, 0);
});

test('field provenance is preserved when present and null when unavailable', () => {
  const result = clues([
    pin('1', { location: 'Same place' }, { enrichment: { fields: { location: {
      provenance: { epistemicState: 'extracted', schema: 'meta', source: { host: 'origin.test' },
        observedAt: '2026-12-19T08:00:00.000Z' },
    } } } }),
    pin('2', { location: 'Same place' }),
  ], 'shared_location');
  assert.deepEqual(result[0].sources.map(source => source.provenance), [
    { epistemicState: 'extracted', schema: 'meta', host: 'origin.test', observedAt: '2026-12-19T08:00:00.000Z' },
    null,
  ]);
});

test('clues are ordered, capped, truncated, and explicitly non-verdict inferences', () => {
  const pins = [];
  for (let i = 0; i < 26; i++) {
    pins.push(pin(`a${i}`, { name: `Shared Name ${i}`, location: `Place ${i}` }));
    pins.push(pin(`b${i}`, { name: `Shared Name ${i}`, location: `Place ${i}` }));
  }
  for (let i = 0; i < 48; i++) pins.push(pin(`f${i}`, { bio: `unique filler ${i}` }));
  pins.push(pin('extra', { bio: 'no overlap here' }));
  const { ctx } = context();
  const result = plain(ctx.computeContentClues(pins));
  assert.equal(result.clues.length, 50);
  assert.equal(result.totalClues, 52);
  assert.equal(result.pinsConsidered, 100);
  assert.equal(result.pinsTruncated, true);
  assert.deepEqual(result.clues.map(clue => [clue.kind, clue.pinIds.length, clue.key]),
    [...result.clues].sort((a, b) => {
      const order = ['same_picture_reference', 'shared_bio_phrase', 'shared_display_name',
        'shared_location', 'shared_hashtags', 'shared_bio_terms', 'default_picture_reference'];
      return order.indexOf(a.kind) - order.indexOf(b.kind) || b.pinIds.length - a.pinIds.length
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    }).map(clue => [clue.kind, clue.pinIds.length, clue.key]));
  assert.ok(result.clues.every(clue => clue.epistemicState === 'inferred'
    && clue.verdictContribution === 'none'));
  assert.deepEqual(plain(ctx.computeContentClues(pins)), result);
});

test('rendering escapes hostile clues and offers no network or action elements', () => {
  const { ctx, list } = context();
  ctx.renderContentClues();
  assert.match(list.innerHTML, /Pin found results/);
  ctx.pinnedItems = [pin('only', { location: 'Any place' })];
  ctx.renderContentClues();
  assert.match(list.innerHTML, /Pin at least two found profiles/);
  ctx.pinnedItems = [
    pin('1', { name: '<img src=x>' }), pin('2', { name: '<img src=x>' }),
  ];
  ctx.renderContentClues();
  assert.match(list.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(list.innerHTML, /<img|<a\b|<button\b/);
  const code = between('function contentNormText(', '\nfunction planHandlingExport(')
    + between('function renderContentClues(', '\nfunction probePivotHandle(');
  assert.doesNotMatch(code, /\bfetch\s*\(|XMLHttpRequest|window\.open|createElement\s*\(\s*['"]img|new\s+Image/i);
  const exportSource = script.slice(script.indexOf('function exportMarkdown('), script.indexOf('\nfunction exportAllImages('));
  assert.match(exportSource, /const exportPins = redacted \? redacted\.pins : pinnedItems/);
  assert.match(exportSource, /computeContentClues\(exportPins\)[\s\S]*markdownText\(clue\.detail\)/);
  assert.match(exportSource, /clue\.pinLabels\.map\(markdownText\)/);
  assert.match(exportSource, /Same picture reference ≠ same image content ≠ same person/);
});

test('HTML includes the clue section, safety note, and cache-busted v40 script', () => {
  assert.match(html, /<details id="npContentClues" open>/);
  assert.match(html, /Same picture reference ≠ same image content ≠ same person/);
  assert.match(html, /Images are not fetched or face-matched/);
  assert.match(html, /script\.min\.js\?v=40/);
});
