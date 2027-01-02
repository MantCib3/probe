'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { load } = require('../lib/html-query');

const root = path.join(__dirname, '..');
const profileFields = fs.readFileSync(path.join(root, 'client', 'profile-fields.js'), 'utf8');
const profileModel = fs.readFileSync(path.join(root, 'client', 'profile-model.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(root, 'client', 'analyst-core.js'), 'utf8');
const script = fs.readFileSync(path.join(root, 'client', 'util.js'), 'utf8') + '\n' +
  profileFields + '\n' + profileModel + '\n' +
  '\n' + fs.readFileSync(path.join(root, 'script.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');
function between(start, end, source = script) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return source.slice(first, last);
}

function context() {
  const list = { innerHTML: '' };
  const ctx = vm.createContext({
    URL, pinnedItems: [], $: id => id === 'npContentCluesList' ? list : null,
    isPrivateProfileHost: () => false,
  });
  vm.runInContext(profileFields + '\n' + profileModel, ctx);
  ctx.normaliseEnrichment = raw => raw?.fields ? raw : null;
  for (const [start, end, source = script] of [
    ['function escHtml(', '\nfunction sanitizeRichHtml('],
    ['function stripControls(', '\nfunction encodePlainText('],
    ['function compareCodeUnits(', '\nfunction computeNextProbeRecommendations(', analystCore],
    ['function httpsUrl(', '\nfunction isPrivateProfileHost('],
    ['function isPrivateProfileHost(', '\nfunction compactCount('],
    ['function contentNormText(', '\nfunction planHandlingExport(', analystCore],
    ['function plainEpistemicState(', '\nfunction renderPivotLeads('],
    ['function renderContentClues(', '\nfunction probePivotHandle('],
  ]) vm.runInContext(between(start, end, source), ctx);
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

test('fallback avatars never produce picture-match evidence', () => {
  const pins = ['1', '2'].map(id => {
    const picture = 'https://cdn.example.test/avatar/shared.png?fallback=default';
    return pin(id, { picture }, {
      sourceId: `source${id}`,
      avatarHash: {
        hash: '0123456789abcdef',
        pictureReference: 'cdn.example.test/avatar/shared.png',
        observedAt: '2026-12-22T00:00:00Z',
      },
    });
  });
  assert.deepEqual(clues(pins).filter(clue => [
    'same_picture_reference', 'default_picture_reference', 'image_hash_match',
  ].includes(clue.kind)), []);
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
  assert.match(list.innerHTML, /Save \(pin\) Found results/);
  ctx.pinnedItems = [pin('only', { location: 'Any place' })];
  ctx.renderContentClues();
  assert.match(list.innerHTML, /Save \(pin\) at least two Found profiles/);
  ctx.pinnedItems = [
    pin('1', { name: '<img src=x>' }), pin('2', { name: '<img src=x>' }),
  ];
  ctx.renderContentClues();
  assert.match(list.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(list.innerHTML, /<img|<a\b|<button\b/);
  const code = between('function contentNormText(', '\nfunction planHandlingExport(', analystCore)
    + between('function renderContentClues(', '\nfunction probePivotHandle(');
  assert.doesNotMatch(code, /\bfetch\s*\(|XMLHttpRequest|window\.open|createElement\s*\(\s*['"]img|new\s+Image/i);
  const exportSource = script.slice(script.indexOf('function exportMarkdown('), script.indexOf('\nfunction exportAllImages('));
  assert.match(exportSource, /const exportPins = redacted \? redacted\.pins : pinnedItems/);
  assert.match(exportSource, /computeContentClues\(exportPins\)[\s\S]*markdownText\(clue\.detail\)/);
  assert.match(exportSource, /clue\.pinLabels\.map\(markdownText\)/);
  assert.match(exportSource, /Same picture reference ≠ same image content ≠ same person/);
});

test('HTML includes the opt-in comparison and cache-busted script', () => {
  assert.match(html, /Matching words and pictures \(content &amp; image clues\)/);
  assert.match(html, /Derived from captured profile text and pictures/);
  assert.match(html, /Similar text or pictures are observations, not identity claims/);
  assert.doesNotMatch(html, /<details id="npContentClues">/);
  assert.match(html, /id="npCompareAvatarsStatus" aria-live="polite"/);
  assert.match(html, /script\.min\.js\?v=96/);
});

test('notepad scrolls and the picture comparison control remains inside the panel and wired', () => {
  const $ = load(html);
  for (const [id, handler] of [['npCompareAvatars', 'compareAvatars']]) {
    assert.equal($(`#caseNotepad #notepadBody details button[type="button"]#${id}`).length, 1);
    assert.match(script, new RegExp(`\\$\\('${id}'\\)\\?\\.addEventListener\\('click', ${handler}\\)`));
  }
  const rule = css.match(/^\.sp-inner\s*\{([^}]*)\}/m)[1];
  assert.match(rule, /max-height:\s*calc\(100dvh\s*-\s*24px\)/);
  assert.match(rule, /overflow-y:\s*auto/);
  assert.match(rule, /overflow-x:\s*hidden/);
  assert.match(rule, /resize:\s*horizontal/);
  assert.match(css, /\.side-panel\s*\{[^}]*display:\s*flex/);
  assert.doesNotMatch(css, /\.side-panel\s*\{\s*display:\s*none/);
});

test('open notepad is fitted into the viewport at each edge and when detached', () => {
  const code = between('  function fitNotepadInViewport()', "\n  window.addEventListener('resize', fitNotepadInViewport);");
  for (const [edge, detached, rect, property, expected] of [
    ['right', false, { top: -50, bottom: 710, height: 760 }, 'top', '380px'],
    ['left', false, { top: 100, bottom: 860, height: 760 }, 'top', '420px'],
    ['top', false, { left: -50, right: 250, width: 300 }, 'left', '150px'],
    ['bottom', false, { left: 1100, right: 1400, width: 300 }, 'left', '1130px'],
    ['right', true, { top: 300, bottom: 1060, height: 760, left: 1200, right: 1500, width: 300 }, 'top', '40px'],
  ]) {
    const panel = { dataset: { edge }, style: {}, getBoundingClientRect: () => rect,
      classList: { contains: name => name === 'sp-open' || (name === 'detached' && detached) } };
    const ctx = vm.createContext({ panel, window: { innerWidth: 1280, innerHeight: 800 } });
    vm.runInContext(code, ctx);
    ctx.fitNotepadInViewport();
    assert.equal(panel.style[property], expected);
    if (detached) assert.equal(panel.style.left, '980px');
  }
});

function hashPin(id, hash, extra = {}) {
  const picture = `https://cdn${id}.example.test/avatar.png`;
  return pin(id, { picture }, { sourceId: `source${id}`, avatarHash: {
    hash, pictureReference: `cdn${id}.example.test/avatar.png`, observedAt: '2026-12-22T00:00:00Z',
  }, ...extra });
}

test('image hash clusters are transitive, non-verdict and report maximum pairwise distance', () => {
  const result = clues([
    hashPin('1', '0000000000000000'), hashPin('2', '00000000000003ff'),
    hashPin('3', '00000000000fffff'), hashPin('4', 'ffffffffffffffff'),
  ], 'image_hash_match');
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].pinIds, ['1', '2', '3']);
  assert.match(result[0].detail, /distance 20, threshold 10/);
  assert.match(result[0].detail, /not the same person, not face recognition/);
  assert.equal(result[0].epistemicState, 'inferred');
  assert.equal(result[0].verdictContribution, 'none');
});

test('image hashes require current references and ignore suppressed or malformed hashes', () => {
  const valid = hashPin('1', '0123456789abcdef');
  for (const other of [
    hashPin('2', '0123456789abcdef', { avatarHash: { hash: '0123456789abcdef', pictureReference: 'old.test/avatar.png' } }),
    hashPin('2', '0123456789abcdef', { avatarHash: { hash: '0123456789abcdef', pictureReference: 'cdn2.example.test/avatar.png', status: 'default_suppressed' } }),
    hashPin('2', '0123456789abcdef', { avatarHash: { hash: '0123456789abcdef', pictureReference: 'cdn2.example.test/avatar.png', status: 'low_information' } }),
    hashPin('2', 'not-a-hash'),
  ]) assert.deepEqual(clues([valid, other], 'image_hash_match'), []);
});

test('default and legacy Discourse letter avatars cannot become image-hash matches', () => {
  for (const reference of [
    'https://cdn.example.test/profile-default.png',
    'https://cdn.example.test/user/letter_avatar/alice/120/1.png',
  ]) {
    const normalized = reference.replace(/^https:\/\//, '').toLowerCase();
    const pins = ['1', '2'].map(id => pin(id, { picture: reference }, {
      sourceId: `source${id}`,
      avatarHash: {
        hash: '0123456789abcdef',
        pictureReference: normalized,
        observedAt: '2026-12-22T00:00:00Z',
      },
    }));
    assert.deepEqual(clues(pins, 'image_hash_match'), [], reference);
  }
});

test('five distinct close sources carry common-image caution and clusters cap sources', () => {
  const pins = Array.from({ length: 11 }, (_, i) => hashPin(String(i), '0123456789abcdef'));
  const result = clues(pins, 'image_hash_match')[0];
  assert.match(result.detail, /common\/default image; treat with extra caution/);
  assert.equal(result.sources.length, 10);
  assert.equal(result.sourcesTruncated, true);
  for (const item of pins) item.sourceId = 'same-source';
  assert.doesNotMatch(clues(pins, 'image_hash_match')[0].detail, /extra caution/);
});

test('compare is opt-in, deduplicates and caps requests, persists results and reports outcomes', async () => {
  const { ctx } = context();
  const button = { disabled: false }, status = { textContent: '' };
  ctx.$ = id => ({ npCompareAvatars: button, npCompareAvatarsStatus: status })[id] || null;
  ctx.pinnedItems = Array.from({ length: 14 }, (_, i) => ({
    ...hashPin(String(i), 'ffffffffffffffff'), url: `https://source${i}.test/user`, username: `user${i}`,
  }));
  for (const pin of ctx.pinnedItems) delete pin.avatarHash;
  const duplicate = { ...ctx.pinnedItems[0], localId: 'duplicate' };
  ctx.pinnedItems.splice(1, 0, duplicate);
  const saved = [];
  let request;
  ctx.pinStore = { putPin: async pin => saved.push(pin.localId) };
  ctx.acquireTurnstileToken = async (surface, container) => {
    assert.equal(surface, 'aux'); assert.equal(container, 'turnstileContainerAux'); return 'token';
  };
  ctx.isIsoTimestamp = value => value === '2026-12-22T00:00:00Z';
  ctx.fetch = async (url, options) => {
    assert.equal(url, '/api/avatar-hash'); request = JSON.parse(options.body);
    return { ok: true, data: { results: request.items.map((_, i) => i < 2
      ? { status: 'ok', hash: '0000000000000000', observedAt: '2026-12-22T00:00:00Z', width: 48, height: 48, format: i ? 'jpeg' : 'png' }
      : { status: ['default_suppressed', 'low_information', 'unsupported_format', 'unavailable'][i % 4],
        reason: 'timeout', format: i === 2 ? 'webp' : 'gif' }) } };
  };
  ctx.readApiResponse = async response => response.data;
  vm.runInContext(between('async function compareAvatars(', '\nfunction renderClusters('), ctx);
  assert.equal(request, undefined);
  await ctx.compareAvatars();
  assert.equal(request.cfToken, 'token');
  assert.equal(request.items.length, 12);
  assert.equal(saved.length, 13);
  assert.equal(duplicate.avatarHash.hash, '0000000000000000');
  assert.equal(ctx.pinnedItems[3].avatarHash, undefined);
  assert.match(status.textContent, /profile pictures look alike/);
  assert.match(status.textContent, /default pictures were excluded; some pictures lacked enough detail; some picture formats are not supported; some pictures could not be retrieved or decoded/);
  assert.doesNotMatch(status.textContent, /timeout|png|jpeg|webp|gif/);
  assert.equal(button.disabled, false);
});

test('comparison reports zero eligible inputs and all-unavailable results without division errors', async () => {
  const { ctx } = context();
  const button = {}, status = {};
  ctx.$ = id => ({ npCompareAvatars: button, npCompareAvatarsStatus: status })[id] || null;
  vm.runInContext(between('async function compareAvatars(', '\nfunction renderClusters('), ctx);
  await ctx.compareAvatars();
  assert.equal(status.textContent, 'No eligible public profile pictures (avatars) to compare.');
  ctx.pinnedItems = [{ ...hashPin('1', 'ffffffffffffffff'), url: 'https://source.test/user' }];
  delete ctx.pinnedItems[0].avatarHash;
  ctx.pinStore = { putPin: async () => {} };
  ctx.acquireTurnstileToken = async () => 'token';
  ctx.isIsoTimestamp = () => true;
  ctx.fetch = async () => ({ ok: true });
  ctx.readApiResponse = async () => ({ results: [{ status: 'unavailable', reason: 'http_error' }] });
  await ctx.compareAvatars();
  assert.match(status.textContent, /No profile pictures could be compared/);
  assert.doesNotMatch(status.textContent, /NaN|Infinity/);
});

test('comparison ignores results when the picture or eligibility changes in flight', async () => {
  const { ctx } = context();
  const button = {}, status = {};
  ctx.$ = id => ({ npCompareAvatars: button, npCompareAvatarsStatus: status })[id] || null;
  ctx.pinnedItems = [{ ...hashPin('1', 'ffffffffffffffff'), url: 'https://source.test/user' }];
  ctx.pinnedItems[0].avatarHash.pictureReference = 'old.test/avatar.png';
  ctx.pinStore = { putPin: () => assert.fail('stale pin must not be persisted') };
  ctx.acquireTurnstileToken = async () => 'token';
  ctx.isIsoTimestamp = () => true;
  let fetched = false;
  ctx.fetch = async () => {
    fetched = true;
    ctx.pinnedItems[0].profile.picture = 'https://new.test/avatar.png';
    return { ok: true };
  };
  ctx.readApiResponse = async () => ({ results: [{ status: 'ok', hash: '0000000000000000', observedAt: '2026-12-22T00:00:00Z' }] });
  vm.runInContext(between('async function compareAvatars(', '\nfunction renderClusters('), ctx);
  await ctx.compareAvatars();
  assert.equal(fetched, true);
  assert.equal(ctx.pinnedItems[0].avatarHash.hash, 'ffffffffffffffff');
  assert.deepEqual(clues(ctx.pinnedItems, 'image_hash_match'), []);
});
