'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const profileFields = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-fields.js'), 'utf8');
const profileModel = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-model.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8') + '\n' +
  profileFields + '\n' + profileModel + '\n' +
  '\n' + fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
function between(start, end, source = script) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return source.slice(first, last);
}

function context() {
  const list = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = vm.createContext({
    URL, pinnedItems: [], lastScannedTarget: '', scanActive: false,
    resolvedPivotLinks: [],
    usernameInput: { value: '' }, scanBtn: { clicks: 0, click() { this.clicks++; } },
    $: id => id === 'npPivotLeadsList' ? list : null,
  });
  vm.runInContext(profileFields + '\n' + profileModel, ctx);
  ctx.buildLinkMatchers([{ name: 'Example', url: 'https://example.test/{}' }]);
  for (const [start, end, source = script] of [
    ['function escHtml(', '\nfunction sanitizeRichHtml('],
    ['function stripControls(', '\nfunction encodePlainText('],
    ['function compareCodeUnits(', '\nfunction computeNextProbeRecommendations(', analystCore],
    ['function httpsUrl(', '\nfunction isPrivateProfileHost('],
    ['function isPrivateProfileHost(', '\nfunction compactCount('],
    ['function assessHandleRarity(', '\nfunction planHandlingExport(', analystCore],
    ['const RESOLVED_PIVOT_LINK_LIMIT', '\nlet resolvedPivotLinks'],
    ['function mergeResolvedPivotLinks(', '\nfunction plainEpistemicState('],
    ['function pivotLinkCandidates(', '\nfunction renderPivotLeads('],
    ['function plainEpistemicState(', '\nfunction renderPivotLeads('],
    ['function renderPivotLeads(', '\nfunction ',],
    ['function probePivotHandle(', '\nfunction ',],
  ]) vm.runInContext(between(start, end, source), ctx);
  return { ctx, list };
}

function workspaceContext() {
  const { ctx, list } = context();
  Object.assign(ctx, {
    Blob, CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    analystState: null, analystBaselineState: null, analystBaselineRequirement: null,
    analystBaselineAch: null, analystCorruptRaw: null, captures: {},
    localStorage: { getItem: () => null, setItem() {} },
    showCaseWarning() {}, renderAnalystLog() {},
  });
  for (const [start, end, source = script] of [
    ['const CASE_BUNDLE_MAX_BYTES', '\nfunction safeCaseUrl(', analystCore],
    ['function localId(', '\nfunction ensureCurrentCaseId('],
    ['function ensurePinId(', '\nfunction '],
    ['function isIsoTimestamp(', '\nfunction safeImageMime('],
    ['function safeCaseUrl(', '\nfunction mergeDatedRecordLists(', analystCore],
  ]) vm.runInContext(between(start, end, source), ctx);
  vm.runInContext(analystCore.slice(analystCore.indexOf('function mergeDatedRecordLists(')), ctx);
  ctx.analystState = ctx.emptyAnalystState();
  ctx.saveAnalystState = () => true;
  return { ctx, list };
}

function pin(id, profile, extra = {}) {
  return { localId: id, name: 'Fixture', username: 'alice', url: 'https://origin.test/alice',
    status: 'found', profile, ...extra };
}

function enrichment(field, value) {
  return { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
    observedAt: '2026-12-19T08:00:00Z', source: { host: 'origin.test' },
    fields: { [field]: { value, provenance: { schema: 'json_ld', epistemicState: 'extracted',
      source: { host: 'origin.test' }, observedAt: '2026-12-19T08:00:00Z' } } } };
}

const plain = value => JSON.parse(JSON.stringify(value));

test('linked handles use validated field provenance and exclude scanned usernames', () => {
  const { ctx } = context();
  const links = ['https://example.test/other'];
  const p = pin('1', { links, linkedAccounts: [{ username: 'forged' }] }, { enrichment: enrichment('links', links) });
  const lead = plain(ctx.computePivotLeads([p]).leads[0]);
  assert.deepEqual(lead, { key: 'linked_handle:other', kind: 'linked_handle', clueKind: 'profile_link',
    handle: 'other', site: 'Example', url: links[0], epistemicState: 'inferred',
    vettingState: 'unreviewed', reviewReason: '', rarity: { category: 'common_looking', reasons: ['short, letters only', 'letters only with a balanced vowel pattern'] }, verdictContribution: 'none',
    sources: [{ pinId: '1', pinLabel: 'Fixture @alice', field: 'links',
      provenance: { epistemicState: 'extracted', schema: 'json_ld', host: 'origin.test', observedAt: '2026-12-19T08:00:00.000Z' } }] });
  assert.equal(ctx.computePivotLeads([p], { currentUsername: 'OTHER' }).totalLeads, 0);
  assert.equal(ctx.computePivotLeads([pin('2', { links: ['https://example.test/ALICE'] })]).totalLeads, 0);
  p.enrichment.fields.links.value = ['https://example.test/different'];
  assert.equal(ctx.computePivotLeads([p]).leads[0].sources[0].provenance, null);
});

test('deduplicates and orders linked evidence; mentions merge across pins', () => {
  const { ctx } = context();
  const pins = [
    pin('1', { links: ['https://example.test/zed', 'https://example.test/bee'] }),
    pin('2', { links: ['https://example.test/ZED'], bio: '@bee' }),
    pin('3', { bio: '@zed @solo user@example.com word@hidden @123 @x' }),
  ];
  const result = ctx.computePivotLeads(pins);
  assert.deepEqual(plain(result.leads.map(x => [x.key, x.sources.length])),
    [['linked_handle:zed', 3], ['linked_handle:bee', 2], ['bio_mention:solo', 1]]);
  assert.equal(result.leads[2].clueKind, 'handle_lead');
  assert.equal(result.leads[0].sources[2].field, 'bio');
});

test('bio URLs and profile links are safe, classified and corroborated by domain', () => {
  const { ctx } = context();
  const result = ctx.computePivotLeads([
    pin('1', { links: ['https://www.other.test/a', 'https://origin.test/a', 'http://other.test/x',
      'javascript:alert(1)', 'https://127.0.0.1/a'],
    bio: 'https://example.test/else https://other.test/b). https://192.168.1.1/a' }),
    pin('2', { links: ['https://other.test/c'] }),
  ]);
  assert.deepEqual(plain(result.leads.map(x => [x.key, x.clueKind, x.sources.length])),
    [['linked_handle:else', 'profile_link', 1], ['external_domain:other.test', 'shared_link', 3]]);
  assert.equal(result.leads[0].sources[0].field, 'bio');
  assert.equal(result.leads[1].url, 'https://www.other.test/a');
});

test('ignores ineligible pins and fields and rejects hostile profile data', () => {
  const { ctx } = context();
  const profile = { links: ['https://example.test/other'], bio: '@other' };
  const pins = [pin('1', profile, { status: 'unknown' }), pin('2', profile, { status: 'blocked' }),
    pin('3', profile, { status: 'not_found' }), pin('4', profile, { analystDisposition: 'excluded' }),
    pin('5', profile, { analystDisposition: 'rejected' }),
    pin('6', { name: '@somebody', location: '@elsewhere', picture: 'https://other.test/a' }),
    pin('7', { bio: '@bad\u202ehandle https://example.test/other', links: ['https://localhost/a', 'javascript:alert(1)'] })];
  assert.equal(ctx.computePivotLeads(pins).totalLeads, 0);
});

test('accepts twelve links and validates new profile fields', () => {
  const { ctx } = context();
  const links = Array.from({ length: 12 }, (_, i) => `https://example.test/user${i}`);
  assert.equal(ctx.computePivotLeads([pin('1', { links })]).totalLeads, 12);
  const profile = plain(ctx.normaliseProfile({ trustLevel: 0, badgeCount: 0, groups: ['one', 'one', 'two\u0000'],
    pronouns: 'they/them', timezone: 'UTC', lastPosted: '2020-02-29' }));
  assert.deepEqual(profile.groups, ['one', 'two']);
  assert.equal(profile.trustLevel, 0);
  assert.equal(profile.badgeCount, 0);
  assert.equal(ctx.normaliseProfile({ trustLevel: 11, badgeCount: -1, groups: ['ok', 1], lastPosted: '2021-02-29' }), null);
});

test('already-captured public links remain eligible when the saved profile exceeds its field cap', () => {
  const { ctx } = context();
  const links = Array.from({ length: 13 }, (_, i) => `https://example.test/user${i}`);
  const result = ctx.computePivotLeads([pin('1', { links })]);
  assert.equal(result.totalLeads, 12);
  assert.deepEqual(plain(result.leads.map(lead => lead.handle)),
    Array.from({ length: 12 }, (_, i) => `user${i}`).sort());
});

test('captured Mastodon and Keybase URLs are eligible pivot leads', () => {
  const { ctx } = context();
  const result = ctx.computePivotLeads([pin('1', {
    mastodonFields: [{ name: 'Website', value: 'My site', urls: ['https://example.test/mastodon'] }],
    keybaseProofs: [{ service: 'github', nametag: 'keybase', url: 'https://example.test/keybase' }],
  })]);
  assert.deepEqual(plain(result.leads.map(lead => [lead.handle, lead.sources[0].field])),
    [['keybase', 'keybaseProofs'], ['mastodon', 'mastodonFields']]);
});

test('resolver requires selection and confirmation, then submits only the selected captured link', async () => {
  const { ctx } = context();
  const button = { disabled: false };
  const status = { textContent: '' };
  const select = { value: '', innerHTML: '' };
  ctx.$ = id => ({ npResolveLinks: button, npResolveLinksStatus: status,
    npResolveLinkSelect: select, npPivotLeadsList: ctx.__pivotLeadList })[id] || null;
  ctx.__pivotLeadList = { innerHTML: '', querySelectorAll: () => [] };
  ctx.pinnedItems = [pin('1', {
    mastodonFields: [{ name: 'Website', value: 'My site', urls: ['https://other.test/site'] }],
    keybaseProofs: [{ service: 'github', nametag: 'keybase', url: 'https://proof.test/keybase' }],
  }, { name: '<img src=x>' })];
  const confirmations = [];
  let approved = false;
  ctx.window = { confirm: prompt => { confirmations.push(prompt); return approved; } };
  ctx.acquireTurnstileToken = async () => 'fixture-token';
  ctx.readApiResponse = response => response.json();
  let requests = 0;
  let request;
  ctx.fetch = async (url, options) => {
    requests++;
    const body = JSON.parse(options.body);
    request = { url, body };
    return { ok: true, json: async () => ({ results: body.links.map(link => ({
      url: link.url, sourceUrl: link.sourceUrl, finalUrl: 'https://resolved.test/profile',
      finalHost: 'resolved.test', relMe: [], sameAs: [],
    })) }) };
  };
  vm.runInContext(between('async function resolvePivotLinks()', '\nfunction isPinnedDiscourseProfile('), ctx);
  ctx.renderPivotLeads();
  const candidates = ctx.pivotLinkCandidates();
  assert.equal(candidates.length, 2);
  assert.match(select.innerHTML, /other\.test\/site/);
  assert.match(select.innerHTML, /proof\.test\/keybase/);
  assert.match(select.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(select.innerHTML, /<img/);
  assert.equal(ctx.scanBtn.clicks, 0);

  await vm.runInContext('resolvePivotLinks()', ctx);
  assert.equal(requests, 0);
  assert.equal(confirmations.length, 0);
  assert.match(status.textContent, /Select one captured public link/);

  select.value = candidates[1].key;
  await vm.runInContext('resolvePivotLinks()', ctx);
  assert.equal(requests, 0);
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0], /this one public link/);
  assert.match(status.textContent, /Cancelled; no link was resolved/);

  approved = true;
  await vm.runInContext('resolvePivotLinks()', ctx);
  assert.equal(request.url, '/api/link-graph');
  assert.equal(request.body.links.length, 1);
  assert.equal(request.body.links[0].url, 'https://proof.test/keybase');
  assert.equal(request.body.links[0].pinId, '1');
  assert.equal(confirmations.length, 2);
  assert.match(status.textContent, /Resolved 1 of 1 links/);
  assert.equal(ctx.resolvedPivotLinks.length, 1);
  assert.equal(select.value, '');
  assert.match(select.innerHTML, /other\.test\/site/);
  assert.match(select.innerHTML, /proof\.test\/keybase/);
  assert.equal(button.disabled, false);

  select.value = candidates[0].key;
  await vm.runInContext('resolvePivotLinks()', ctx);
  assert.equal(request.body.links.length, 1);
  assert.equal(request.body.links[0].url, 'https://other.test/site');
  assert.equal(ctx.resolvedPivotLinks.length, 2, 'the earlier public-link resolution is preserved');

  select.value = candidates[1].key;
  await vm.runInContext('resolvePivotLinks()', ctx);
  assert.equal(ctx.resolvedPivotLinks.length, 2, 'resolving the same link again replaces its entry');
  assert.equal(requests, 3);
  assert.equal(confirmations.length, 4);
});

test('resolved public links are deduplicated and retain a bounded history', () => {
  const { ctx } = context();
  const results = Array.from({ length: 14 }, (_, i) => ({
    pinId: String(i), sourceUrl: `https://origin.test/${i}`, url: `https://other.test/${i}`,
  }));
  const bounded = ctx.mergeResolvedPivotLinks([], results);
  assert.equal(bounded.length, 12);
  assert.deepEqual(plain(bounded.map(result => result.pinId)),
    Array.from({ length: 12 }, (_, i) => String(i + 2)));
  const repeated = ctx.mergeResolvedPivotLinks(bounded, [results[13]]);
  assert.equal(repeated.length, 12);
  assert.equal(repeated.at(-1).pinId, '13');
});

test('profile cards render new values safely including false roles', () => {
  const { ctx } = context();
  vm.runInContext(between('function compactCount(', '\nfunction attachProfileAvatar('), ctx);
  const profile = ctx.normaliseProfile({ title: '<title>', groups: ['<group>'], isAdmin: false,
    isModerator: true, profileViews: 0, timeRead: 12, trustLevel: 0 });
  const html = ctx.profileBlockHtml(profile);
  assert.match(html, /Title: &lt;title&gt;/);
  assert.match(html, /Groups: &lt;group&gt;/);
  assert.match(html, /Administrator: no/);
  assert.match(html, /Moderator: yes/);
  assert.doesNotMatch(html, /0 profile views/);
});

test('caps leads and sources deterministically without hiding truncation', () => {
  const { ctx } = context();
  const pins = Array.from({ length: 25 }, (_, i) => pin(String(i), { bio: `@handle${String(i).padStart(2, '0')}` }));
  const result = ctx.computePivotLeads(pins);
  assert.equal(result.totalLeads, 25);
  assert.equal(result.leads.length, 20);
  assert.deepEqual(plain(result.leads.map(x => x.handle)), Array.from({ length: 20 }, (_, i) => `handle${String(i).padStart(2, '0')}`));
  const shared = ctx.computePivotLeads(Array.from({ length: 12 }, (_, i) => pin(String(i), { bio: '@shared' }))).leads[0];
  assert.equal(shared.sources.length, 10);
  assert.equal(shared.sourcesTruncated, true);
  const ordered = ctx.computePivotLeads([
    ...Array.from({ length: 10 }, (_, i) => pin(`a${i}`, { bio: '@aaa' })),
    ...Array.from({ length: 11 }, (_, i) => pin(`z${i}`, { bio: '@zzz' })),
  ]);
  assert.equal(ordered.leads[0].handle, 'zzz');
});

test('renders escaped, unverified leads without network actions', () => {
  const { ctx, list } = context();
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /Save \(pin\) a Found result/);
  ctx.pinnedItems = [pin('1', { bio: '@other', links: ['https://example.test/another'] }, { name: '<img src=x>' })];
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /provenance unavailable\) — unverified clue/);
  assert.match(list.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(list.innerHTML, /<img|<script/);
  assert.match(list.innerHTML, /target="_blank" rel="noopener noreferrer"/);
  const code = between('function assessHandleRarity(', '\nfunction planHandlingExport(', analystCore)
    + between('function renderPivotLeads(', '\nfunction probePivotHandle(');
  assert.doesNotMatch(code, /\bfetch\s*\(|XMLHttpRequest|window\.open|prefetch/i);
  assert.match(code, /safeUrl\(/);
});

test('provenance labels are display-only and preserve unknown states', () => {
  const { ctx } = context();
  const provenance = { epistemicState: 'extracted', schema: 'meta', host: 'example.test', observedAt: '2026-01-03T04:05:06.000Z' };
  assert.equal(ctx.plainEpistemicState('observed'), 'seen on the page');
  assert.equal(ctx.plainEpistemicState('inferred'), 'worked out from a link');
  assert.equal(ctx.plainEpistemicState('other'), '(other)');
  assert.equal(ctx.plainEpistemicState('__proto__'), '(__proto__)');
  assert.match(ctx.displayClueProvenance(provenance), /where this came from \(provenance\): taken from page data · meta · example\.test · seen/);
  assert.equal(provenance.epistemicState, 'extracted');
  assert.equal(ctx.displayCoverage('public/indexed only, never all; denominator unknown'),
    'public pages found by search engines only, never all (public/indexed only); total unknown (denominator unknown)');
  assert.equal(ctx.displayCoverage('Public/indexed only, never all'),
    'public pages found by search engines only, never all (public/indexed only)');
});

test('reciprocal wording requires a rel=me backlink for that resolved profile', () => {
  const { ctx, list } = context();
  ctx.pinnedItems = [pin('1', { links: ['https://example.test/other'] })];
  ctx.resolvedPivotLinks = [{ pinId: '1', sourceUrl: 'https://origin.test/alice',
    finalUrl: 'https://example.test/other', finalHost: 'example.test', relMe: [], sameAs: [],
    reciprocal: false }];
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /linked from profile \(unverified, could be anyone\)/);
  assert.doesNotMatch(list.innerHTML, /reciprocal rel=me link/);
  ctx.resolvedPivotLinks[0].sameAsBacklink = true;
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /the linked page names this profile back \(sameAs backlink; unverified, could be anyone\)/);
  assert.doesNotMatch(list.innerHTML, /reciprocal rel=me link, verified/);
  ctx.resolvedPivotLinks[0].reciprocal = true;
  ctx.resolvedPivotLinks[0].relMe = ['https://origin.test/alice'];
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /both profiles link to each other \(reciprocal rel=me link, verified\)/);
});

test('external links retain the strongest resolution evidence and failed links stay unverified', () => {
  const { ctx, list } = context();
  ctx.pinnedItems = [pin('1', { links: ['https://www.other.test/path/', 'https://failed.test/'] })];
  const result = { pinId: '1', sourceUrl: 'https://origin.test/alice',
    url: 'https://other.test:443/path', finalUrl: 'https://other.test/path',
    relMe: ['https://origin.test/alice'], sameAs: [] };
  ctx.resolvedPivotLinks = [result, { pinId: '1', sourceUrl: result.sourceUrl,
    url: 'https://failed.test/', error: 'Unable to resolve link' }];
  for (const [flags, wording] of [
    [{}, 'linked from profile (unverified, could be anyone)'],
    [{ sameAsBacklink: true }, 'the linked page names this profile back (sameAs backlink; unverified, could be anyone)'],
    [{ reciprocal: true }, 'both profiles link to each other (reciprocal rel=me link, verified)'],
  ]) {
    Object.assign(result, { reciprocal: false, sameAsBacklink: false }, flags);
    ctx.renderPivotLeads();
    assert.ok(list.innerHTML.includes(wording));
    assert.ok(list.innerHTML.includes('link not checked yet (not resolved) — unverified'));
  }
  ctx.resolvedPivotLinks.push({ ...result, reciprocal: false, sameAsBacklink: false });
  const lead = ctx.computePivotLeads(ctx.pinnedItems, { resolved: ctx.resolvedPivotLinks }).leads
    .find(item => item.domain === 'other.test');
  assert.equal(lead.reciprocal, true);
  assert.equal(lead.verdictContribution, 'none');
});

test('variant URLs preserve evidence on deduplicated linked handles and source backlinks', () => {
  const { ctx } = context();
  const pins = [pin('1', { links: ['https://example.test/other/'] })];
  const result = { pinId: '1', sourceUrl: pins[0].url, url: 'https://example.test/other/',
    finalUrl: 'https://www.example.test:443/other', relMe: ['https://example.test/alice'],
    sameAs: [], reciprocal: true };
  const leads = ctx.computePivotLeads(pins, { resolved: [result] }).leads;
  assert.equal(leads.length, 1);
  assert.equal(leads[0].reciprocal, true);
  assert.equal(leads[0].url, pins[0].profile.links[0]);
});

test('probing requires a valid handle and an idle scan', () => {
  const { ctx } = context();
  ctx.probePivotHandle('new_handle');
  assert.equal(ctx.usernameInput.value, 'new_handle');
  assert.equal(ctx.scanBtn.clicks, 1);
  ctx.probePivotHandle('<script>');
  ctx.scanActive = true;
  ctx.probePivotHandle('other');
  assert.equal(ctx.scanBtn.clicks, 1);
  assert.equal(ctx.usernameInput.value, 'new_handle');
});

test('rarity is deterministic, lexical and follows category precedence', () => {
  const { ctx } = context();
  for (const [handle, category] of [
    ['abcdefghijkl', 'distinctive'], ['abc-def12', 'distinctive'],
    ['rhythms', 'distinctive'], ['john123', 'common_looking'],
    ['alice', 'common_looking'], ['abc_def', 'ordinary'],
    [null, 'ordinary'], ['bad handle', 'ordinary'],
  ]) {
    const result = plain(ctx.assessHandleRarity(handle));
    assert.equal(result.category, category);
    assert.deepEqual(result, plain(ctx.assessHandleRarity(handle)));
    if (typeof handle === 'string' && !handle.includes(' ')) assert.ok(result.reasons.length);
    else assert.deepEqual(result.reasons, []);
  }
});

test('vetting precedes kind, source count and rarity; rejected leads can be restored', () => {
  const { ctx } = context();
  const pins = [pin('1', { bio: '@john123 @abcdefghijkl @ordinary_x' })];
  const reviews = [{ key: 'bio_mention:john123', state: 'vetted', reason: 'worth checking' },
    { key: 'bio_mention:abcdefghijkl', state: 'rejected', reason: 'irrelevant' }];
  const result = ctx.computePivotLeads(pins, { reviews });
  assert.equal(result.leads[0].handle, 'john123');
  assert.equal(result.leads[0].epistemicState, 'inferred');
  assert.equal(result.leads[0].verdictContribution, 'none');
  assert.equal(result.totalRejected, 1);
  assert.equal(result.rejectedLeads[0].reviewReason, 'irrelevant');
  const restored = ctx.computePivotLeads(pins, { reviews: [] });
  assert.equal(restored.leads[0].handle, 'abcdefghijkl');
  assert.equal(restored.totalRejected, 0);
  const byRarity = ctx.computePivotLeads([pin('2', { bio: '@john123 @abc_def @abcdefghijkl' })]);
  assert.deepEqual(plain(byRarity.leads.map(item => item.handle)), ['abcdefghijkl', 'abc_def', 'john123']);
});

test('review sanitizer rejects malformed records, deduplicates newest and caps state', () => {
  const { ctx } = workspaceContext();
  const review = { key: 'bio_mention:alice', kind: 'bio_mention', label: '@alice',
    state: 'vetted', reason: '', sourcePinIds: ['pin'], reviewedAt: '2026-01-01T00:00:00Z' };
  const newer = { ...review, state: 'rejected', reason: 'no\u202e thanks', reviewedAt: '2026-02-01T00:00:00Z' };
  const clean = plain(ctx.sanitisePivotLeadReviews([review, newer, { ...review, key: 'bad' },
    { ...review, state: 'rejected', reason: '' }, { ...review, label: '<script>' }]));
  assert.equal(clean.length, 1);
  assert.equal(clean[0].state, 'rejected');
  assert.equal(clean[0].reason, 'no thanks');
  const many = Array.from({ length: 205 }, (_, i) => ({ ...review,
    key: `bio_mention:user${i}`, label: `@user${i}` }));
  assert.equal(ctx.sanitisePivotLeadReviews(many).length, 200);
  assert.deepEqual(plain(ctx.sanitiseAnalystState({ analystVersion: 3 }).pivotLeadReviews), []);
});

test('review changes, rollback and latest-only revert preserve verdict semantics', () => {
  const { ctx } = workspaceContext();
  const lead = ctx.computePivotLeads([pin('1', { bio: '@other' })]).leads[0];
  assert.equal(ctx.setPivotLeadReview(lead, 'rejected', ''), false);
  assert.equal(ctx.setPivotLeadReview(lead, 'vetted', 'check'), true);
  const first = ctx.analystState.actions[0];
  assert.equal(ctx.setPivotLeadReview(lead, 'rejected', 'irrelevant'), true);
  const second = ctx.analystState.actions[1];
  assert.equal(ctx.revertAnalystAction(first.id), false);
  assert.equal(ctx.revertAnalystAction(second.id), true);
  assert.equal(ctx.analystState.pivotLeadReviews[0].state, 'vetted');
  assert.equal(ctx.setPivotLeadReview(lead, null), true);
  assert.equal(ctx.analystState.pivotLeadReviews.length, 0);
  ctx.saveAnalystState = () => false;
  assert.equal(ctx.setPivotLeadReview(lead, 'vetted'), false);
  assert.equal(ctx.analystState.pivotLeadReviews.length, 0);
  ctx.saveAnalystState = () => true;
  const record = { kind: 'bio_mention', state: 'vetted', reason: '', sourcePinIds: [],
    reviewedAt: '2026-01-01T00:00:00Z' };
  ctx.analystState.pivotLeadReviews = Array.from({ length: 200 }, (_, i) => ({
    ...record, key: `bio_mention:user${i}`, label: `@user${i}`,
  }));
  assert.equal(ctx.setPivotLeadReview(lead, 'vetted'), false);
});

test('bundle remaps review pin IDs and merge refuses a review overflow', () => {
  const { ctx } = workspaceContext();
  ctx.exportResult = item => ({ ...item });
  const review = { key: 'bio_mention:alice', kind: 'bio_mention', label: '@alice',
    state: 'vetted', reason: '', sourcePinIds: ['old', 'missing'], reviewedAt: '2026-01-01T00:00:00Z' };
  const bundle = { bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 2,
    pins: [{ localId: 'old' }], captures: [], analyst: { analystVersion: 3, pivotLeadReviews: [review] } };
  const parsed = ctx.parseCaseBundle(JSON.stringify(bundle));
  assert.deepEqual(plain(parsed.analyst.pivotLeadReviews[0].sourcePinIds), [parsed.pins[0].localId]);
  const make = i => ({ ...review, key: `bio_mention:user${i}`, label: `@user${i}` });
  assert.throws(() => ctx.prepareSlice3Import({ analystVersion: 3, pivotLeadReviews: Array.from({ length: 200 }, (_, i) => make(i)) },
    { analystVersion: 3, pivotLeadReviews: [make(201)] }), /limit/);
  assert.throws(() => ctx.validateCaseBundle({ ...bundle, analyst: { analystVersion: 3, pivotLeadReviews: Array(201).fill(review) } }), /limit/);
});

test('redacted exports remove reviews and actions derived from local-only pins', () => {
  const { ctx, list } = workspaceContext();
  const privatePin = pin('private', { bio: '@hiddenfixture' }, {
    analystHandling: 'local_only', displayName: 'Private display',
  });
  const lead = ctx.computePivotLeads([privatePin]).leads[0];
  assert.equal(ctx.setPivotLeadReview(lead, 'rejected', '<script>private</script>'), true);
  ctx.recordAnalystAction({ type: 'annotate', targetLabel: 'Private display @alice' });
  ctx.pinnedItems = [privatePin];
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /&lt;script&gt;private&lt;\/script&gt;/);
  assert.doesNotMatch(list.innerHTML, /<script>/i);
  const redacted = ctx.buildRedactedExport([privatePin], {}, ctx.analystState);
  assert.equal(redacted.analyst.pivotLeadReviews.length, 0);
  assert.equal(redacted.analyst.actions.length, 0);
  assert.doesNotMatch(JSON.stringify(redacted), /hiddenfixture/);
  assert.equal(ctx.setPivotLeadReview(lead, null), true);
  assert.doesNotMatch(JSON.stringify(ctx.buildRedactedExport([privatePin], {}, ctx.analystState)), /hiddenfixture/);
});

test('redacted Markdown excludes private pivot leads and actions', () => {
  const { ctx } = workspaceContext();
  const privatePin = pin('private', { bio: '@hiddenfixture' }, { analystHandling: 'local_only' });
  ctx.pinnedItems = [privatePin];
  assert.equal(ctx.setPivotLeadReview(ctx.computePivotLeads([privatePin]).leads[0], 'vetted'), true);
  let output = '';
  ctx.Blob = class { constructor(parts) { this.parts = parts; } };
  ctx.URL.createObjectURL = blob => { output = blob.parts.join(''); return 'blob:fixture'; };
  ctx.URL.revokeObjectURL = () => {};
  ctx.document = { createElement: () => ({ click() {} }) };
  ctx.setTimeout = () => {};
  ctx.safeFilenameSlug = () => 'case';
  ctx.$ = () => null;
  vm.runInContext(between('function markdownText(', '\nfunction exportAllImages('), ctx);
  ctx.exportMarkdown('redacted');
  assert.doesNotMatch(output, /## Pivot leads/);
  assert.doesNotMatch(output, /hiddenfixture/);
});
