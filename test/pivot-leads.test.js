'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
function between(start, end) {
  const first = script.indexOf(start);
  const last = script.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function context() {
  const list = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = vm.createContext({
    URL, pinnedItems: [], lastScannedTarget: '', scanActive: false,
    usernameInput: { value: '' }, scanBtn: { clicks: 0, click() { this.clicks++; } },
    window: { confirm: () => true }, $: id => id === 'npPivotLeadsList' ? list : null,
    linkMatchers: [{ name: 'Example', regex: /^example\.test\/([A-Za-z0-9._-]{1,50})\/?$/i }],
  });
  for (const [start, end] of [
    ['function escHtml(', '\nfunction sanitizeRichHtml('],
    ['function stripControls(', '\nfunction encodePlainText('],
    ['function compareCodeUnits(', '\nfunction computeNextProbeRecommendations('],
    ['function httpsUrl(', '\nconst ENRICHMENT_FIELDS'],
    ['const ENRICHMENT_FIELDS', '\n// Profile links that point at another catalog source'],
    ['function linkedAccountsFor(', '\nfunction compactCount('],
    ['function computePivotLeads(', '\nfunction planHandlingExport('],
    ['function renderPivotLeads(', '\nfunction ',],
    ['function probePivotHandle(', '\nfunction ',],
  ]) vm.runInContext(between(start, end), ctx);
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
    vettingState: 'unvetted', verdictContribution: 'none',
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
    pin('6', { contactEmail: 'someone@example.test', name: '@somebody', location: '@elsewhere', picture: 'https://other.test/a' }),
    pin('7', { bio: '@bad\u202ehandle', links: ['https://localhost/a', 'javascript:alert(1)'] }),
    pin('8', { links: Array(6).fill('https://example.test/other') })];
  assert.equal(ctx.computePivotLeads(pins).totalLeads, 0);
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
  assert.match(list.innerHTML, /Pin a found result/);
  ctx.pinnedItems = [pin('1', { bio: '@other', links: ['https://example.test/another'] }, { name: '<img src=x>' })];
  ctx.renderPivotLeads();
  assert.match(list.innerHTML, /provenance unavailable — unverified clue/);
  assert.match(list.innerHTML, /&lt;img src=x&gt;/);
  assert.doesNotMatch(list.innerHTML, /<img|<script/);
  assert.match(list.innerHTML, /target="_blank" rel="noopener noreferrer"/);
  const code = between('function computePivotLeads(', '\nfunction planHandlingExport(')
    + between('function renderPivotLeads(', '\nfunction probePivotHandle(');
  assert.doesNotMatch(code, /\bfetch\s*\(|XMLHttpRequest|window\.open|prefetch/i);
  assert.match(code, /safeUrl\(/);
});

test('probing requires a valid handle, confirmation and an idle scan', () => {
  const { ctx } = context();
  ctx.probePivotHandle('new_handle');
  assert.equal(ctx.usernameInput.value, 'new_handle');
  assert.equal(ctx.scanBtn.clicks, 1);
  ctx.probePivotHandle('<script>');
  ctx.scanActive = true;
  ctx.probePivotHandle('other');
  ctx.scanActive = false;
  ctx.window.confirm = () => false;
  ctx.probePivotHandle('other');
  assert.equal(ctx.scanBtn.clicks, 1);
  assert.equal(ctx.usernameInput.value, 'new_handle');
});
