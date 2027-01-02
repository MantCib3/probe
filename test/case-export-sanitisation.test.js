'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { load } = require('../lib/html-query');

const profileFields = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-fields.js'), 'utf8');
const profileModel = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-model.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
const util = fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(__dirname, '..', 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(__dirname, '..', 'lib', 'trace-presentation.js'), 'utf8');
const script = util + '\n' +
  profileFields + '\n' + profileModel + '\n' +
  '\n' + fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

function between(start, end) {
  const first = script.indexOf(start);
  const last = first >= 0 ? script.indexOf(end, first + start.length) : -1;
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return script.slice(first, last);
}

function functionSlice(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const source = re.test(analystCore) ? analystCore : script;
  const match = re.exec(source);
  assert.ok(match, `missing function ${name}`);
  const open = source.indexOf('{', match.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  assert.fail(`unterminated function ${name}`);
}

function makeContext(extra = {}) {
  const context = vm.createContext({
    URL, Blob, setTimeout() {}, console,
    CASE_BUNDLE_MAX_DEPTH: 8, CASE_BUNDLE_MAX_NODES: 10000,
    scanPlannedTotal: 0, plannedManualTotal: null,
    ...extra,
  });
  vm.runInContext(util + '\n' + captureHonesty + '\n' + tracePresentation, context);
  vm.runInContext(profileFields, context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'client', 'evidence-grade.js'), 'utf8'), context);
  vm.runInContext(functionSlice('stripControls') + functionSlice('exportEvidenceBridge') +
    functionSlice('exportCalibration'), context);
  vm.runInContext(between('const REASON_LABEL', '\nlet results') +
    between('function humanizeReasons(', '\nfunction pushCaseEvent('), context);
  const traceStart = analystCore.indexOf('function safeTraceUrl(');
  const traceEnd = analystCore.indexOf('\nfunction exportResult(', traceStart);
  assert.ok(traceStart >= 0 && traceEnd > traceStart);
  vm.runInContext(functionSlice('safeCaseUrl') + '\n' +
    analystCore.slice(traceStart, traceEnd) + '\n' +
    functionSlice('traceItemHtml') + '\n' +
    functionSlice('captureHonestyHtml') + '\n' + functionSlice('captureHonestyText'), context);
  return context;
}

test('hostile URLs are rejected or returned as an inert Markdown link', () => {
  const context = makeContext();
  vm.runInContext(functionSlice('stripControls') + functionSlice('mdText') +
    functionSlice('mdUrl') + functionSlice('safeUrl'), context);
  for (const value of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///etc/passwd', 'vbscript:msgbox(1)']) {
    assert.equal(vm.runInContext(`mdUrl(${JSON.stringify(value)})`, context), '[url withheld]');
    assert.equal(vm.runInContext(`safeUrl(${JSON.stringify(value)})`, context), '#');
  }
  for (const value of ['https://name:' + 'password@example.test/', 'https://example.test/a\nb',
    'https://example.test/\u202Eevil', ' https://user@example.test/', ' \tjavascript:alert(1)']) {
    assert.equal(context.safeUrl(value), '#', JSON.stringify(value));
  }
  assert.equal(context.safeUrl('  https://example.test/path  '), '#');
  assert.equal(vm.runInContext("mdUrl('https://example.test/a_(b)?x=1&y=2')", context),
    'https://example.test/a_(b)?x=1&y=2');
});

test('download slugs neutralize traversal and preserve safe names', () => {
  const context = makeContext();
  vm.runInContext(functionSlice('safeFilenameSlug'), context);
  assert.equal(context.safeFilenameSlug('../../A/B \u202eFile'), 'a-b-file');
  assert.equal(context.safeFilenameSlug('...'), 'export');
  assert.match(context.safeFilenameSlug('A'.repeat(100)), /^[a-z0-9-]{1,60}$/);
});

test('metadata preview withholds dangerous canonical URLs and invalid images', () => {
  const body = { innerHTML: '', insertAdjacentHTML(_where, html) { this.innerHTML = html + this.innerHTML; } };
  const nodes = { metaPreviewOverlay: { style: {} }, metaPreviewBody: body, metaPreviewDomain: {} };
  const url = 'https://example.test/profile';
  const capture = { metadata: { canonical: 'javascript:alert(1)', ogImage: 'data:text/html,evil', url }, mimeType: 'image/png', screenshot: 'aW1hZ2U=' };
  const context = makeContext({ captures: { [url]: capture }, document: { getElementById: id => nodes[id] } });
  vm.runInContext(between('function escHtml(', '\nfunction safeUrl(') +
    ['safeUrl', 'safeCaseUrl', 'safeImageMime', 'validBase64', 'previewMeta']
      .map(functionSlice).join('\n'), context);
  context.previewMeta(url);
  assert.equal((body.innerHTML.match(/\[url withheld\]/g) || []).length, 2);
  assert.doesNotMatch(body.innerHTML, /href="javascript:/i);
  assert.match(body.innerHTML, /href="https:\/\/example\.test\/profile"/);
  assert.match(body.innerHTML, /data:image\/png;base64,aW1hZ2U=/);
  for (const [mime, screenshot] of [
    ['image/svg+xml', 'aW1hZ2U='], ['image/png', 'invalid!"'], ['image/jpeg', 'AAA'],
  ]) {
    capture.mimeType = mime; capture.screenshot = screenshot;
    context.previewMeta(url);
    assert.doesNotMatch(body.innerHTML, /<img\b/);
  }
  capture.mimeType = 'image/jpeg'; capture.screenshot = 'aW1hZ2U=';
  context.previewMeta(url);
  assert.match(body.innerHTML, /data:image\/jpeg;base64,aW1hZ2U=/);
});

test('metadata preview markup is present outside the case panel and initially hidden', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const $ = load(html);
  assert.equal($('#metaPreviewOverlay').length, 1);
  assert.match($('#metaPreviewOverlay').attr('style'), /display\s*:\s*none/);
  assert.equal($('#caseNotepad #metaPreviewOverlay').length, 0);
  assert.equal($('#metaPreviewOverlay > #metaPreviewPanel > #metaPreviewHeader > #metaPreviewDomain').length, 1);
  assert.equal($('#metaPreviewOverlay > #metaPreviewPanel > #metaPreviewHeader > button#metaPreviewClose').length, 1);
  assert.equal($('#metaPreviewOverlay > #metaPreviewPanel > #metaPreviewBody').length, 1);
});

test('metadata preview shows metadata-only, screenshot-only, and empty captures', () => {
  const body = { innerHTML: '', textContent: '', insertAdjacentHTML(_where, html) { this.innerHTML = html + this.innerHTML; } };
  const nodes = { metaPreviewOverlay: { style: {} }, metaPreviewBody: body, metaPreviewDomain: {} };
  const url = 'https://example.test/profile';
  const capture = { metadata: { title: '<Example>', url } };
  const context = makeContext({ captures: { [url]: capture }, document: { getElementById: id => nodes[id] } });
  vm.runInContext(between('function escHtml(', '\nfunction safeUrl(') +
    ['safeUrl', 'safeCaseUrl', 'safeImageMime', 'validBase64', 'previewMeta']
      .map(functionSlice).join('\n'), context);
  context.previewMeta(url);
  assert.equal(nodes.metaPreviewOverlay.style.display, 'flex');
  assert.match(body.innerHTML, /&lt;Example&gt;/);
  assert.doesNotMatch(body.innerHTML, /<img\b/);

  capture.metadata = {};
  capture.mimeType = 'image/png';
  capture.screenshot = 'aW1hZ2U=';
  context.previewMeta(url);
  assert.match(body.innerHTML, /<img\b[^>]*data:image\/png;base64,aW1hZ2U=/);
  assert.equal(body.textContent, '');

  capture.screenshot = '';
  context.previewMeta(url);
  assert.equal(body.textContent, 'No captured metadata for this capture yet.');
});

test('Markdown text escapes headings, links, markup, controls and oversized values', () => {
  const context = makeContext();
  vm.runInContext(functionSlice('mdText') + functionSlice('stripControls'), context);
  const markdown = vm.runInContext("mdText('# forged\\n[link](javascript:alert(1))')", context);
  assert.ok(markdown.includes('\\# forged'));
  assert.ok(markdown.includes('\\[link\\]'));
  assert.ok(markdown.includes('\\(javascript:alert\\(1\\)\\)'));
  assert.equal(vm.runInContext("stripControls('a\\u0000b', 2)", context), 'ab');
  assert.equal(vm.runInContext("stripControls('abcdef', 3)", context), 'abc');
});

test('CSV formulas, pipe and percent cells are neutralised and quotes are escaped', () => {
  const context = makeContext();
  vm.runInContext(functionSlice('stripControls') + functionSlice('csvCell'), context);
  for (const value of ['=2+5', '  =cmd', '\t=cmd', '|calc', '%1', '+cmd', '@SUM(A1:A2)', '-2+5']) {
    const result = vm.runInContext(`csvCell(${JSON.stringify(value)})`, context);
    assert.ok(result.startsWith('"'), value);
    assert.match(result, /'/, value);
  }
  assert.equal(vm.runInContext("csvCell('He said \\\"hello\\\"')", context),
    '"He said ""hello"""');
  assert.equal(vm.runInContext("csvCell('A'.repeat(12000)).length", context), 1002);
});

test('widened profile fields are sanitised and round-trip with matching provenance', () => {
  const context = makeContext({
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    isPrivateProfileHost: () => false,
  });
  const support = [
    profileModel, functionSlice('stripControls'), functionSlice('safeUrl'),
    functionSlice('safeCaseUrl'), functionSlice('httpsUrl'), functionSlice('localId'),
    ...['exportEvidence', 'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues', 'exportResult',
      'validateCaseBundle', 'parseCaseBundle'].map(functionSlice),
  ].join('\n');
  vm.runInContext(support, context);

  const rawProfile = {
    lastPosted: '2026-12-01', trustLevel: 0, badgeCount: 3,
    groups: [' one ', 'one', 'two\u0000', ...Array.from({ length: 10 }, (_, i) => `g${i}`)],
    pronouns: ` they/them\u0000${'x'.repeat(50)}`, timezone: 'UTC', title: '=2+2',
    profileViews: 0, timeRead: 12, isAdmin: false, isModerator: true,
    twitterUsername: 'alice_x', githubUsername: 'alice-gh',
    mastodonFields: [{ name: 'Site\u0085   name', value: 'Alice\n site',
      urls: ['https://alice.example/', 'http://unsafe.example/'], verifiedAt: '2024-01-02T03:04:05Z' }],
  };
  const expectedProfile = context.normaliseProfile(context.exportProfile(rawProfile));
  assert.equal(expectedProfile.trustLevel, 0);
  assert.equal(expectedProfile.isAdmin, false);
  assert.deepEqual(JSON.parse(JSON.stringify(expectedProfile.groups)),
    ['one', 'two', ...Array.from({ length: 8 }, (_, i) => `g${i}`)]);
  assert.equal(expectedProfile.pronouns.length, 40);
  assert.equal(expectedProfile.mastodonFields[0].name, 'Site name');
  assert.deepEqual(Array.from(expectedProfile.mastodonFields[0].urls), ['https://alice.example/']);

  const exportedFields = context.exportProfile({
    lastPosted: '2026-02-30', trustLevel: 11, badgeCount: -1,
    groups: ['valid', 1], pronouns: 4, profileViews: Number.MAX_SAFE_INTEGER + 1,
    timeRead: -1, isAdmin: 'false', isModerator: 0,
  });
  for (const field of ['lastPosted', 'trustLevel', 'badgeCount', 'groups', 'pronouns',
    'profileViews', 'timeRead', 'isAdmin', 'isModerator']) {
    assert.equal(Object.hasOwn(exportedFields, field), false, field);
  }
  assert.equal(context.exportProfile({ title: 'x'.repeat(100) }).title.length, 80);

  const fields = Object.fromEntries(Object.keys(rawProfile).map(field => [field, {
    value: expectedProfile[field],
    provenance: { schema: 'meta', epistemicState: 'extracted',
      source: { host: 'example.test' }, observedAt: '2026-12-22T00:00:00Z' },
  }]));
  fields.githubUsername.provenance.fetchedUrl = 'https://example.test/api/alice';
  fields.githubUsername.provenance.tier = 'follow_up';
  const result = context.exportResult({
    name: 'Example', status: 'found', profile: rawProfile,
    username: 'alice',
    clues: [{
      kind: 'former_username',
      target: { handle: 'alice', sourceId: 'fixture' },
      payload: { formerHandle: 'old-alice', sourceName: 'Example',
        fieldPath: 'profile.previousUsername', profileUrl: 'https://example.test/alice',
        firstSeen: '2024-01-01T00:00:00.000Z' },
      provenance: { sourceUrl: 'https://example.test/api/alice',
        observedAt: '2026-12-22T00:00:00.000Z', extractionMethod: 'profile_body:profile.previousUsername' },
    }],
    enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
      observedAt: '2026-12-22T00:00:00Z',
      source: { sourceId: 'fixture', name: 'Fixture', host: 'example.test' }, fields },
  });
  const bundle = JSON.stringify({
    bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1,
    caseId: 'case-wide', title: 'Wide fields', generatedAt: '2026-12-22T00:00:00Z',
    pins: [result], captures: [],
  });
  const imported = context.parseCaseBundle(bundle).pins[0];
  assert.equal(imported.clues[0].payload.formerHandle, 'old-alice');
  assert.equal(imported.clues[0].payload.sourceName, 'Example');
  assert.equal(imported.clues[0].payload.fieldPath, 'profile.previousUsername');
  assert.equal(imported.clues[0].payload.dates.firstSeen, '2024-01-01T00:00:00.000Z');
  assert.equal(imported.clues[0].payload.dates.superseded, 'unknown');
  assert.equal(imported.clues[0].provenance.sourceUrl, 'https://example.test/api/alice');
  assert.match(imported.clues[0].payload.currentHolderWarning, /may now belong to someone else/);
  assert.equal(imported.enrichment.fields.githubUsername.provenance.fetchedUrl, 'https://example.test/api/alice');
  assert.equal(imported.enrichment.fields.githubUsername.provenance.tier, 'follow_up');
  vm.runInContext([functionSlice('csvCell'), functionSlice('buildCsvRows')].join('\n'), context);
  assert.match(context.buildCsvRows([result]), /tier=follow_up:url=https:\/\/example\.test\/api\/alice/);
  assert.match(context.buildCsvRows([result]), /old-alice; source=Example; field=profile\.previousUsername/);
  assert.match(context.buildCsvRows([result]), /provenance=https:\/\/example\.test\/api\/alice/);
  assert.match(context.buildCsvRows([result]), /may now belong to someone else — lead only, not identity proof/);
  for (const field of Object.keys(rawProfile)) {
    assert.deepEqual(JSON.parse(JSON.stringify(imported.profile[field])),
      JSON.parse(JSON.stringify(expectedProfile[field])), field);
    assert.deepEqual(JSON.parse(JSON.stringify(imported.enrichment.fields[field].value)),
      JSON.parse(JSON.stringify(expectedProfile[field])), `${field} provenance value`);
  }
});

test('case Markdown export treats pinned fields and URLs as untrusted text', async () => {
  const negativePins = ['not_found', 'unknown', 'blocked'].map((status, index) => ({
    name: `Fixture ${status}`,
    status,
    reasonCodes: [`fixture_${status}`],
    evidence: { checkedAt: `2026-12-25T08:0${index}:00.000Z`, method: 'http', statusCode: 404 },
  }));
  const context = makeContext({
    $: id => id === 'npTitle'
      ? { value: '# forged\n[bad](javascript:alert(1))' }
      : id === 'npEditor' ? { innerText: '## forged\n![x](javascript:x)' } : {},
    pinnedItems: [{
      name: 'Bob',
      url: 'javascript:alert(1)',
      status: 'found',
      profile: {
        name: '# injected', bio: '[bad](javascript:x)', links: ['javascript:x'],
        lastPosted: '2026-01-02', trustLevel: 0, badgeCount: 1, groups: ['one', 'two'],
        pronouns: 'they/them', timezone: 'UTC', title: 'Community member',
        profileViews: 0, timeRead: 3, isAdmin: false, isModerator: false,
      },
      clues: [{
        kind: 'former_username',
        target: { handle: 'alice', sourceId: 'fixture' },
        payload: { formerHandle: 'old-alice', sourceName: 'Fixture Source',
          fieldPath: 'profile.previousUsername', profileUrl: 'https://fixture.example/alice' },
        provenance: { sourceUrl: 'https://fixture.example/api/alice',
          observedAt: '2026-12-22T00:00:00.000Z',
          extractionMethod: 'profile_body:profile.previousUsername' },
      }],
      reasonCodes: ['# forged'],
      evidence: { checkedAt: '<time>', method: 'http', statusCode: 200 },
    }],
    captures: {},
    document: { createElement: () => ({ click() {} }) },
  });
  context.pinnedItems.push({
    name: 'Dev.to', status: 'found', profile: { githubUsername: 'alice-gh' },
    enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
      observedAt: '2026-12-22T00:00:00Z', source: { host: 'dev.to' },
      fields: { githubUsername: { value: 'alice-gh', provenance: {
        epistemicState: 'observed', schema: 'account_json', source: { host: 'dev.to' },
        observedAt: '2026-12-22T00:00:00Z', fetchedUrl: 'https://dev.to/api/users?url=alice', tier: 'follow_up',
      } } } },
  });
  context.pinnedItems.push(...negativePins);
  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  context.URL.revokeObjectURL = () => {};
  vm.runInContext(profileModel, context);
  vm.runInContext(functionSlice('mdText') + functionSlice('stripControls') + functionSlice('mdUrl') +
    functionSlice('safeUrl') + functionSlice('safeCaseUrl') + functionSlice('sanitiseFormerUsernameClues') +
    functionSlice('safeFilenameSlug') +
    between('function markdownText(', '\nfunction exportMarkdown(') +
    between('function httpsUrl(', '\nfunction compactCount(') +
    between('function exportMarkdown(', '\nfunction exportAllImages('), context);
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  assert.match(text, /follow-up, captured URL https:\/\/dev\.to\/api\/users\?url=alice/);
  assert.match(text, /This export records what a page showed at the time of the check; it does not establish who controlled the account\./);
  assert.match(text, /Former handle shown by Fixture Source: old\\-alice; field profile\\.previousUsername/);
  assert.match(text, /first seen unknown; superseded unknown; changed unknown/);
  assert.ok(text.includes('provenance https://fixture.example/api/alice'));
  assert.ok(text.includes(context.markdownText('observed 2026-12-22T00:00:00.000Z')));
  assert.match(text, /may now belong to someone else — lead only, not identity proof/);
  for (const [index, pin] of negativePins.entries()) {
    assert.ok(text.includes(`[${context.markdownText(pin.status.toUpperCase())}]`));
    assert.ok(text.includes(context.markdownText(pin.reasonCodes[0])));
    assert.ok(text.includes(context.markdownText(pin.evidence.checkedAt)));
  }
  assert.doesNotMatch(text, /\[[^\]]+\]\(javascript:[^)]+\)/);
  assert.doesNotMatch(text, /  - Link: javascript:/);
  assert.doesNotMatch(text, /\n## forged|\n# forged/);
  assert.match(text, /\\#/);
  assert.match(text, /\[url withheld\]/);
  for (const line of ['Last posted: 2026\\-01\\-02', 'Trust level: 0', 'Badge count: 1',
    'Groups: one, two', 'Pronouns: they/them', 'Timezone: UTC', 'Title: Community member',
    'Profile views: 0', 'Time read: 3', 'Admin: no', 'Moderator: no']) {
    assert.ok(text.includes(line), `${line}\n${text}`);
  }
});

test('CSV and scan JSON exports qualify page observations and retain negative-result signal and time', () => {
  const negativeResults = ['not_found', 'unknown', 'blocked'].map((status, index) => ({
    name: `Fixture ${status}`,
    category: 'social',
    status,
    reasonCodes: [`fixture_${status}`],
    evidence: { checkedAt: `2026-12-25T08:0${index}:00.000Z`, method: 'http', statusCode: 404 },
  }));
  const csvContext = makeContext({
    safeCaseUrl: () => '#',
    results: negativeResults,
  });
  vm.runInContext([
    functionSlice('stripControls'), functionSlice('csvCell'), functionSlice('buildCsvRows'),
  ].join('\n'), csvContext);
  const csv = csvContext.buildCsvRows(negativeResults);
  assert.match(csv, /^# This export records what a page showed at the time of the check; it does not establish who controlled the account\./);
  for (const [index, result] of negativeResults.entries()) {
    assert.match(csv, new RegExp(result.status));
    assert.match(csv, new RegExp(result.reasonCodes[0]));
    assert.match(csv, new RegExp(result.evidence.checkedAt));
  }

  let downloaded;
  const jsonContext = makeContext({
    currentMode: 'username',
    usernameInput: { value: 'fixture' },
    currentCaseId: 'case-fixture',
    ensureCurrentCaseId: () => 'case-fixture',
    safeFilenameSlug: value => value,
    results: negativeResults,
    downloadText: content => { downloaded = JSON.parse(content); },
  });
  vm.runInContext([
    functionSlice('stripControls'), functionSlice('safeCaseUrl'), functionSlice('exportEvidence'),
    functionSlice('exportProfile'), functionSlice('exportProvenance'), functionSlice('sanitiseFormerUsernameClues'),
    functionSlice('exportResult'), functionSlice('exportScanResult'),
    functionSlice('exportJson'),
  ].join('\n'), jsonContext);
  jsonContext.exportJson();
  assert.match(downloaded.observationNote, /page showed at the time of the check/);
  for (const [index, result] of negativeResults.entries()) {
    const exported = downloaded.results[index];
    assert.equal(exported.status, result.status);
    assert.deepEqual(Array.from(exported.reasonCodes), result.reasonCodes);
    assert.equal(exported.evidence.checkedAt, result.evidence.checkedAt);
  }

  const foundResult = { name: 'Fixture found', status: 'found', reasonCodes: ['fixture_found'] };
  jsonContext.results = [foundResult];
  vm.runInContext(functionSlice('exportJsonFound'), jsonContext);
  jsonContext.exportJsonFound();
  assert.match(downloaded.observationNote, /page showed at the time of the check/);
});

test('togglePin copies provenance for the local case without mutating the result', () => {
  const context = makeContext({
    pinnedItems: [],
    pinStore: { putPin() {} },
    ensurePinId: null,
    fetchPinMeta() {},
    updateNotepad() {},
    lastScannedTarget: 'alice',
    usernameInput: null,
    currentCaseId: 'case-current',
  });
  vm.runInContext(functionSlice('ensureCurrentCaseId') + functionSlice('localId') +
    functionSlice('ensurePinId') + functionSlice('pinIdentityKey') +
    functionSlice('samePinIdentity') + functionSlice('togglePin'), context);
  const result = { name: 'Alice', caseId: 'case-original', evidence: { checkedAt: '2026-01-01' },
    provenance: { caseId: 'case-original', evidenceHash: 'a'.repeat(64),
      decision: { status: 'found', confidence: 0.75, reasonCodes: ['match'] } } };
  context.result = result;
  context.button = { classList: { add() {}, remove() {} } };
  vm.runInContext('togglePin(result, button)', context);
  assert.equal(context.pinnedItems[0].caseId, 'case-current');
  assert.equal(context.pinnedItems[0].provenance.caseId, 'case-current');
  assert.deepEqual(result.provenance, { caseId: 'case-original', evidenceHash: 'a'.repeat(64),
    decision: { status: 'found', confidence: 0.75, reasonCodes: ['match'] } });
  assert.equal(result.caseId, 'case-original');
  assert.equal('localId' in result, false);
});

test('case bundle builder and parser use the exact v1 shape and preserve closed fields', () => {
  const context = makeContext({
    fetch: () => { throw new Error('import must never fetch'); },
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    $: id => id === 'npTitle' ? { value: 'Fixture case' }
      : id === 'npEditor' ? { innerText: 'Offline notes' } : {},
  });
  context.localStorage = { getItem: () => 'case-fixture', setItem() {} };
  context.currentCaseId = 'case-fixture';
  const slices = [
    'localId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime', 'caseExportFilename',
    'exportEvidence', 'exportProfile', 'exportProvenance', 'safeTraceUrl', 'sanitiseTraceClues',
    'sanitiseArchiveClues', 'sanitiseFormerUsernameClues', 'exportResult',
    'exportMetadata', 'isIsoTimestamp', 'exportCapture', 'ensureCurrentCaseId', 'ensurePinId',
    'sanitizeRichHtml', 'buildCaseBundle', 'validateCaseBundle', 'parseCaseBundle',
  ];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  vm.runInContext('globalThis.pinnedItems = []; globalThis.captures = {};', context);
  const built = vm.runInContext('buildCaseBundle()', context);
  assert.deepEqual(Object.keys(built).sort(), [
    'bundleVersion', 'captures', 'caseId', 'evidenceSchemaVersion', 'generatedAt',
    'notes', 'notesText', 'pins', 'schemaVersion', 'title',
  ].sort());
  assert.equal(built.bundleVersion, 1);
  assert.equal(built.schemaVersion, 1);
  assert.equal(built.evidenceSchemaVersion, 2);
  assert.equal(built.caseId, 'case-fixture');
  assert.equal(built.title, 'Fixture case');
  assert.equal(built.notesText, 'Offline notes');
  assert.equal(built.notes, "Screenshots are omitted from case bundles. This export records what a page showed at the time of the check; it does not establish who controlled the account. Evidence concerns this source's status only. It does not show that accounts belong to the same person. Numeric confidence values are uncalibrated evidence-strength buckets, not probabilities.");
  assert.equal(built.pins.length, 0);
  assert.equal(built.captures.length, 0);

  vm.runInContext(`pinnedItems = ${JSON.stringify([{
    name: 'Alice', url: 'https://example.test/alice', status: 'found', confidence: 0.75,
    caseId: 'case-fixture', localId: 'pin-fixture',
    evidence: { schemaVersion: 1, classifierVersion: '1.0.0', evidenceHash: 'b'.repeat(64),
      checkedAt: '2026-01-01T00:00:00Z', method: 'http', statusCode: 200 },
    provenance: { schemaVersion: 1, classifierVersion: '1.0.0', evidenceHash: 'b'.repeat(64),
      caseId: 'case-fixture', decision: { status: 'found', confidence: 0.75, reasonCodes: ['match'] },
      futureProvenance: { drop: true } },
    futureField: { drop: true },
  }, {
    name: 'Missing fixture', status: 'not_found', reasonCodes: ['fixture_not_found'],
    evidence: { checkedAt: '2026-12-25T08:05:00.000Z', method: 'http', statusCode: 404 },
  }])}; pinnedItems[0].url = 'javascript:alert(1)';`, context);
  context.captures['https://example.test/alice'] = {
    captureId: 'capture-1', capturedAt: 123, mimeType: 'image/png', screenshot: 'aW1hZ2U=',
    metadata: { title: 'Snapshot', canonical: 'javascript:alert(1)', internal: 'secret' },
    internal: 'secret',
  };
  const hostile = vm.runInContext('buildCaseBundle()', context);
  assert.equal(hostile.captures.length, 1);
  assert.equal(hostile.captures[0].screenshotOmitted, true);
  assert.equal('screenshot' in hostile.captures[0], false);
  assert.equal(hostile.captures[0].metadata.canonical, null);
  hostile.captures.push({ url: null, captureId: 'url-less', capturedAt: 456,
    mimeType: 'image/png', screenshot: 'aW1hZ2U=', metadata: { title: 'No URL' } });
  const text = JSON.stringify(hostile);
  const parsed = vm.runInContext(`parseCaseBundle(${JSON.stringify(text)})`, context);
  assert.equal(parsed.pins[0].url, null);
  assert.equal(parsed.pins[0].evidence.schemaVersion, 1);
  assert.equal(parsed.pins[0].evidence.classifierVersion, '1.0.0');
  assert.equal(parsed.pins[0].evidence.statusCode, 200);
  assert.equal(parsed.pins[0].confidenceKind, 'uncalibrated_evidence_strength_bucket');
  assert.equal(parsed.pins[0].calibrationState, 'uncalibrated');
  assert.ok(parsed.pins[0].evidenceStrengthReason);
  assert.equal(parsed.pins[1].status, 'not_found');
  assert.deepEqual(Array.from(parsed.pins[1].reasonCodes), ['fixture_not_found']);
  assert.equal(parsed.pins[1].evidence.checkedAt, '2026-12-25T08:05:00.000Z');
  assert.equal(parsed.pins[0].provenance.decision.confidence, 0.75);
  assert.equal(parsed.pins[0].provenance.decision.confidenceKind, 'uncalibrated_evidence_strength_bucket');
  assert.equal('futureField' in parsed.pins[0], false);
  assert.equal('futureProvenance' in parsed.pins[0].provenance, false);
  assert.equal(parsed.captures[0].captureId, 'capture-1');
  assert.equal(parsed.captures[0].metadata.title, 'Snapshot');
  assert.equal(parsed.captures[0].screenshotOmitted, true);
  assert.equal('screenshot' in parsed.captures[0], false);
  assert.equal('internal' in parsed.captures[0].metadata, false);
  assert.equal(parsed.captures[1].url, null);
  assert.equal(parsed.captures[1].captureId, 'url-less');
  assert.equal(parsed.captures[1].metadata.title, 'No URL');
  assert.equal(parsed.captures[1].screenshotOmitted, true);
  assert.equal('screenshot' in parsed.captures[1], false);
  assert.equal(parsed.notes, 'Screenshots are omitted from case bundles.');

  vm.runInContext(`pinnedItems[0].url = 'https://example.test/alice';
    pinnedItems[0].status = 'manual';
    pinnedItems[0].pinOrigin = 'user_added';
    pinnedItems[0].archiveClues = [{
      schemaVersion: 1, id: '${'a'.repeat(64)}', kind: 'archived_snapshot', epistemicState: 'observed',
      verdictContribution: 'none', target: { handle: 'alice', sourceId: 'fixture' },
      payload: { originalUrl: 'https://example.test/alice',
        archivedUrl: 'https://web.archive.org/web/20200102030405id_/https://example.test/alice',
        timestamp: '2020-01-02T03:04:05.000Z', source: 'Wayback CDX', tier: 'archive_capture',
        coverage: 'denominator unknown', label: 'archived public capture — page as archived on 2020-01-02T03:04:05.000Z, not current state' },
      provenance: { sourceUrl: 'https://web.archive.org/cdx/search/cdx', observedAt: '2026-01-01T00:00:00.000Z', extractionMethod: 'wayback_cdx' }
    }];
    pinnedItems[0].traceClues = [{
      schemaVersion: 1, id: '${'b'.repeat(64)}', kind: 'indexed_authored', epistemicState: 'extracted',
      verdictContribution: 'none', target: { handle: 'alice', sourceId: 'fixture' },
      payload: { url: 'https://x.com/alice/status/123', source: 'X', tier: 'explicit_author',
        coverage: '1 results returned; denominator unknown; public/indexed only, never all',
        label: 'index-only, incomplete — explicit author attribution; excerpt, not full text' },
      provenance: { sourceUrl: 'https://www.google.com/search?q=x', observedAt: '2026-01-01T00:00:00.000Z', extractionMethod: 'public_index' }
    }];`, context);
  const traces = vm.runInContext('buildCaseBundle()', context);
  assert.equal(traces.pins[0].archiveClues.length, 1);
  assert.equal(traces.pins[0].traceClues.length, 1);
  const archivePresentation = traces.pins[0].archiveClues[0].historicalPresentation;
  assert.equal(archivePresentation.date, '2020-01-02T03:04:05.000Z');
  assert.equal(archivePresentation.observedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(archivePresentation.sourceUrl, 'https://web.archive.org/cdx/search/cdx');
  assert.equal(archivePresentation.coverage, 'denominator unknown');
  assert.equal(archivePresentation.epistemicState, 'observed');
  assert.match(archivePresentation.liveState, /Live state not rechecked/);
  assert.match(archivePresentation.currentHolder, /may now belong to someone else/);
  assert.equal(traces.pins[0].traceClues[0].historicalPresentation.date, 'unknown');
  assert.doesNotMatch(traces.notes, /single-origin returned items/,
    'one archive and one indexed clue are not a single-origin cluster');
  vm.runInContext(`pinnedItems[0].archiveClues.push({
    ...pinnedItems[0].archiveClues[0], id: '${'c'.repeat(64)}',
    payload: { ...pinnedItems[0].archiveClues[0].payload,
      timestamp: '2020-01-02T03:04:06.000Z',
      archivedUrl: 'https://web.archive.org/web/20200102030406id_/https://example.test/alice' }
  });`, context);
  const repeatedOrigin = vm.runInContext('buildCaseBundle()', context);
  assert.match(repeatedOrigin.notes, /single-origin returned items/,
    'multiple clues from the same origin are called out');
  const originalArchiveSanitiser = context.sanitiseArchiveClues;
  const originalTraceSanitiser = context.sanitiseTraceClues;
  const originalActivitySanitiser = context.sanitiseAuthoredActivity;
  context.sanitiseArchiveClues = () => [{ kind: 'archived_snapshot', payload: null, provenance: null }];
  context.sanitiseTraceClues = () => [{ kind: 'indexed_authored', payload: {}, provenance: null }];
  context.sanitiseAuthoredActivity = () => ({
    coverage: { returned: 1 },
    items: [{ clue: { provenance: null }, provenance: null }],
  });
  const originalCaptureHonestyFields = context.captureHonestyFields;
  context.captureHonestyFields = () => ({});
  const missingProvenance = context.exportResult({
    archiveClues: [{}], traceClues: [{}], authoredActivity: {},
  });
  assert.equal(missingProvenance.archiveClues[0].historicalPresentation.observedAt, 'unknown');
  assert.equal(missingProvenance.archiveClues[0].historicalPresentation.sourceUrl, 'unavailable');
  assert.equal(missingProvenance.traceClues[0].historicalPresentation.sourceUrl, 'unavailable');
  assert.equal(missingProvenance.authoredActivity.items[0].historicalPresentation.observedAt, 'unknown');
  assert.equal(missingProvenance.authoredActivity.items[0].historicalPresentation.sourceUrl, 'unavailable');
  const malformedBundle = vm.runInContext('buildCaseBundle()', context);
  assert.doesNotMatch(malformedBundle.notes, /single-origin returned items/,
    'unknown provenance is not treated as a shared origin');
  context.captureHonestyFields = originalCaptureHonestyFields;
  context.sanitiseArchiveClues = originalArchiveSanitiser;
  context.sanitiseTraceClues = originalTraceSanitiser;
  context.sanitiseAuthoredActivity = originalActivitySanitiser;
  const traceRoundTrip = vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify(traces))})`, context);
  assert.equal(traceRoundTrip.pins[0].status, 'manual');
  assert.equal(traceRoundTrip.pins[0].pinOrigin, 'user_added');
  assert.equal(traceRoundTrip.pins[0].archiveClues[0].verdictContribution, 'none');
  assert.equal(traceRoundTrip.pins[0].traceClues[0].payload.url, 'https://x.com/alice/status/123');
  traces.pins[0].traceClues[0].payload.url = 'javascript:alert(1)';
  const hostileTraces = vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify(traces))})`, context);
  assert.equal((hostileTraces.pins[0].traceClues || []).length, 0);

  vm.runInContext(`pinnedItems = Array.from({ length: 2000 }, (_, i) => ({
    name: 'User ' + i, url: 'https://example.test/u/' + i, status: 'found', category: 'social',
    sourceId: 'fixture', username: 'user' + i, confidence: 0.9, reasonCodes: ['profile_found'],
    statusCode: 200, detectionMethod: 'http', localId: 'pin-' + i,
    evidence: { checkedAt: '2026-01-01T00:00:00Z', method: 'http', statusCode: 200,
      schemaVersion: 1, classifierVersion: '1.0.0', catalogueHash: 'catalogue', evidenceHash: 'hash' },
    provenance: { schemaVersion: 1, classifierVersion: '1.0.0', catalogueHash: 'catalogue',
      evidenceHash: 'hash', observedAt: '2026-01-01T00:00:00Z', source: { sourceId: 'fixture', name: 'Fixture' },
      decision: { status: 'found', confidence: 0.9, reasonCodes: ['profile_found'] } },
    profile: { name: 'Public name', bio: 'A public profile', links: ['https://example.test/link'],
      linkedAccounts: [{ site: 'Example', username: 'user', url: 'https://example.test/u' }] },
  })); captures = { 'https://example.test/captured': {
    captureId: 'capture-iso', mimeType: 'image/png',
    metadata: { capturedAt: '2026-01-01T00:00:00Z', title: 'Snapshot' },
  } };`, context);
  const fullBundle = vm.runInContext('buildCaseBundle()', context);
  assert.equal(fullBundle.pins.length, 2000);
  const fullParsed = vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify(fullBundle))})`, context);
  assert.equal(fullParsed.pins.length, 2000);
  assert.equal(fullBundle.captures[0].capturedAt, Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(fullParsed.captures[0].capturedAt, Date.parse('2026-01-01T00:00:00Z'));
});

test('v1 and v2 evidence fixtures round-trip without rehashing pins', () => {
  const context = makeContext({
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    $: id => id === 'npTitle' ? { value: 'Fixture' } : { innerText: 'Notes' },
    fetch: () => { throw new Error('unexpected network request'); },
  });
  context.localStorage = { getItem: () => 'case-fixture', setItem() {} };
  context.currentCaseId = 'case-fixture';
  const slices = ['localId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime',
    'exportEvidence', 'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues', 'exportResult', 'exportMetadata',
    'isIsoTimestamp', 'exportCapture', 'ensureCurrentCaseId', 'ensurePinId',
    'buildCaseBundle', 'validateCaseBundle', 'parseCaseBundle'];
  vm.runInContext(slices.map(functionSlice).join('\n'), context);
  vm.runInContext('globalThis.pinnedItems = []; globalThis.captures = {};', context);
  const provenance = { schemaVersion: 1, classifierVersion: '1.0.0', catalogueHash: 'a'.repeat(64),
    evidenceHash: 'b'.repeat(64), observedAt: '2026-01-01T00:00:00Z', captureId: null, caseId: null,
    source: { sourceId: 'fixture', name: 'Example' },
    decision: { status: 'found', confidence: 0.9, reasonCodes: ['fixture'] } };
  const v1 = { bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1, caseId: 'case-fixture',
    title: 'Fixture', notesText: 'Notes', generatedAt: '2026-01-01T00:00:00Z',
    pins: [{ name: 'Example', status: 'found', pinnedAt: 123, provenance }], captures: [] };
  const parsed = context.parseCaseBundle(JSON.stringify(v1));
  assert.equal(parsed.evidenceSchemaVersion, 1);
  const labeledProvenance = { ...provenance,
    decision: { status: provenance.decision.status, confidence: provenance.decision.confidence,
      confidenceKind: 'uncalibrated_evidence_strength_bucket',
      evidenceStrengthBucket: 'weak', evidenceStrengthReason: 'The deciding signal has no specific description',
      calibrationState: 'uncalibrated', reasonCodes: provenance.decision.reasonCodes } };
  assert.equal(JSON.stringify(parsed.pins[0].provenance), JSON.stringify(labeledProvenance));
  context.pinnedItems = parsed.pins;
  const exported = context.buildCaseBundle();
  assert.equal(JSON.stringify(exported.pins[0].provenance), JSON.stringify(labeledProvenance));
  assert.equal(exported.evidenceSchemaVersion, 2);
  exported.pins[0].provenance.handle = 'Fixture';
  exported.pins[0].provenance.metadataHintsHash = 'c'.repeat(64);
  const v2 = context.parseCaseBundle(JSON.stringify(exported));
  context.pinnedItems = v2.pins;
  const again = context.buildCaseBundle();
  const comparable = bundle => {
    const copy = JSON.parse(JSON.stringify(bundle));
    delete copy.generatedAt;
    for (const pin of copy.pins) delete pin.localId;
    return copy;
  };
  assert.deepEqual(comparable(again), comparable(exported));
  const withSourceUrl = JSON.parse(JSON.stringify(v1));
  withSourceUrl.pins[0].provenance.source.url = 'https://example.test/alice';
  withSourceUrl.pins[0].provenance.source.host = 'example.test';
  const parsedUrl = context.parseCaseBundle(JSON.stringify(withSourceUrl));
  const labeledUrlProvenance = { ...withSourceUrl.pins[0].provenance,
    decision: {
      status: withSourceUrl.pins[0].provenance.decision.status,
      confidence: withSourceUrl.pins[0].provenance.decision.confidence,
      confidenceKind: 'uncalibrated_evidence_strength_bucket',
      evidenceStrengthBucket: 'weak', evidenceStrengthReason: 'The deciding signal has no specific description',
      calibrationState: 'uncalibrated',
      reasonCodes: withSourceUrl.pins[0].provenance.decision.reasonCodes,
    } };
  assert.equal(JSON.stringify(parsedUrl.pins[0].provenance),
    JSON.stringify(labeledUrlProvenance));
  assert.throws(() => context.parseCaseBundle(JSON.stringify({ ...v1, evidenceSchemaVersion: 3 })), /Unsupported/);
});

test('avatar export contains only a valid hash and observation time and redaction removes local-only hashes', () => {
  const context = makeContext({
    sanitiseAnalystState: state => JSON.parse(JSON.stringify(state)),
    analystSourceKey: pin => pin.sourceId || '',
    computePivotLeads: () => ({ leads: [] }),
  });
  vm.runInContext(['stripControls', 'safeUrl', 'safeCaseUrl', 'isIsoTimestamp', 'exportEvidence',
    'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues', 'exportResult', 'buildRedactedExport'].map(functionSlice).join('\n'), context);
  context.contentPictureReference = () => 'cdn.example/avatar.png';
  const avatar = { hash: '0123456789abcdef', observedAt: '2026-12-22T00:00:00Z',
    pictureReference: 'cdn.example/avatar.png', width: 48, height: 48, format: 'png', bytes: 'secret-image' };
  const publicPin = context.exportResult({ name: 'Public', localId: 'public', profile: { picture: 'https://cdn.example/avatar.png' }, avatarHash: avatar });
  const privatePin = context.exportResult({ name: 'Private', localId: 'private', analystHandling: 'local_only',
    avatarHash: { ...avatar, hash: 'fedcba9876543210' } });
  // The actual exporter only accepts analyst handling after sanitisation.
  privatePin.analystHandling = 'local_only';
  assert.deepEqual(JSON.parse(JSON.stringify(publicPin.avatarHash)),
    { hash: avatar.hash, observedAt: avatar.observedAt });
  assert.equal(context.exportResult({ avatarHash: { ...avatar, hash: '<script>' } }).avatarHash, undefined);
  assert.equal(context.exportResult({ avatarHash: { ...avatar, observedAt: 'bad' } }).avatarHash, undefined);
  assert.equal(context.exportResult({ avatarHash: { ...avatar, pictureReference: 'stale' } }).avatarHash, undefined);
  const state = { clusters: [], pivotLeadReviews: [], actions: [], ach: { ratings: {}, diagnosticity: {}, assumptions: [], sensitivity: [] },
    nextProbeTasks: [], nextProbeDismissals: [], clusterSuggestionDismissals: [] };
  const redacted = context.buildRedactedExport([publicPin, privatePin], {}, state);
  assert.equal(redacted.pins.length, 1);
  assert.equal(redacted.pins[0].avatarHash.hash, avatar.hash);
  assert.doesNotMatch(JSON.stringify(redacted), /fedcba9876543210|secret-image|pictureReference/);
});

test('oversized case exports warn instead of downloading an unimportable bundle', () => {
  const warnings = [];
  let downloaded = false;
  const context = makeContext({
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    localStorage: { getItem: () => 'case-large', setItem() {} },
    currentCaseId: 'case-large',
    $: id => id === 'npTitle' ? { value: 'Large case' } : id === 'npEditor' ? { innerText: '' } : {},
    pinnedItems: Array.from({ length: 2000 }, (_, i) => ({
      name: `Large pin ${i}`, url: `https://example.test/${i}`, status: 'found',
      profile: { bio: 'x'.repeat(6000) },
    })),
    captures: {},
    downloadText: () => { downloaded = true; },
    showCaseWarning: message => warnings.push(message),
  });
  vm.runInContext([
    'localId', 'ensureCurrentCaseId', 'ensurePinId', 'stripControls', 'safeUrl', 'safeCaseUrl',
    'safeImageMime', 'isIsoTimestamp', 'exportEvidence', 'exportProfile', 'exportProvenance',
    'sanitiseFormerUsernameClues', 'exportResult', 'exportMetadata', 'exportCapture', 'sanitizeRichHtml', 'buildCaseBundle', 'safeFilenameSlug',
    'caseExportFilename', 'exportCaseBundle',
  ].map(functionSlice).join('\n'), context);
  assert.equal(context.exportCaseBundle(), null);
  assert.equal(downloaded, false);
  assert.match(warnings.at(-1), /exceeds 10 MiB/i);
});

test('bundle import rejects unsupported versions, forbidden keys, limits and unsafe captures', () => {
  const context = makeContext({
    localStorage: { getItem: () => 'case-1', setItem() {} },
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
  });
  vm.runInContext([
    'localId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime', 'exportEvidence', 'exportProfile',
    'exportProvenance', 'sanitiseFormerUsernameClues', 'exportResult', 'exportMetadata', 'isIsoTimestamp', 'exportCapture',
    'ensureCurrentCaseId', 'ensurePinId', 'sanitizeRichHtml', 'buildCaseBundle',
    'validateCaseBundle', 'parseCaseBundle',
  ].map(functionSlice).join('\n'), context);
  vm.runInContext('globalThis.pinnedItems = []; globalThis.captures = {}; globalThis.currentCaseId = null;', context);
  const base = {
    bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1,
    caseId: 'case-1', title: 'Case', notesText: 'Notes', generatedAt: '2026-01-01T00:00:00.000Z',
    pins: [], captures: [], notes: 'Notes',
  };
  for (const payload of [
    { ...base, bundleVersion: 99 },
    { ...base, schemaVersion: 99 },
    { ...base, evidenceSchemaVersion: 99 },
  ]) {
    assert.throws(() => vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify(payload))})`, context));
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const payload = JSON.parse(JSON.stringify(base));
    payload.pins.push(JSON.parse(`{"nested":{"${key}":{"polluted":true}}}`));
    assert.throws(() => context.parseCaseBundle(JSON.stringify(payload)), /forbidden/i, key);
  }
  assert.throws(() => vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify({
    ...base, pins: Array.from({ length: 2001 }, () => ({})),
  }))})`, context));
  assert.throws(() => vm.runInContext(`parseCaseBundle(${JSON.stringify(JSON.stringify({
    ...base, captures: Array.from({ length: 2001 }, () => ({})),
  }))})`, context));
  const overLimit = 'x'.repeat(10 * 1024 * 1024 + 1);
  assert.throws(() => context.parseCaseBundle(overLimit), /10 MiB/i);
});

test('JSON export allowlists nested fields and retains evidence and provenance', () => {
  let downloaded;
  const context = makeContext({
    currentMode: 'username', usernameInput: { value: '../../alice' },
    currentCaseId: 'case-1',
    results: [{ name: 'Alice', url: 'javascript:alert(1)', status: 'found',
      secret: 'internal-token', profile: { bio: 'A bio', accountId: 'private-id', internal: 'internal-profile' },
      evidence: { schemaVersion: 1, classifierVersion: '1.0.0', internal: 'internal-evidence' },
      provenance: { caseId: 'case-1', decision: { confidence: 0.8, secret: 'internal-decision' } } }],
    downloadText: (content, filename) => { downloaded = { content, filename }; },
  });
  vm.runInContext(profileModel + '\n' + ['localId', 'ensureCurrentCaseId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'httpsUrl',
    'safeFilenameSlug', 'exportEvidence', 'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues',
    'exportResult', 'exportScanResult', 'exportJson']
    .map(functionSlice).join('\n'), context);
  context.exportJson();
  const payload = JSON.parse(downloaded.content);
  assert.equal(payload.results[0].url, null);
  assert.equal(payload.results[0].profile.bio, 'A bio');
  assert.equal(payload.results[0].profile.accountId, undefined);
  assert.equal(payload.results[0].evidence.schemaVersion, 1);
  assert.equal(payload.results[0].evidence.classifierVersion, '1.0.0');
  assert.equal(payload.results[0].provenance.decision.confidence, 0.8);
  assert.doesNotMatch(downloaded.content, /internal-(token|profile|evidence|decision)/);
  assert.doesNotMatch(downloaded.filename, /[\\/]/);
});

test('bundle UI import merges locally without fetching and warns on storage failure', async () => {
  let fetchCount = 0;
  const warnings = [];
  const title = { value: 'old' };
  const editor = {
    textContent: 'Existing case notes',
    innerHTML: 'Existing case notes',
    get innerText() { return this.textContent; },
    set innerText(value) { this.textContent = value; },
    append(...nodes) {
      const text = nodes.map(node => String(node)).join('');
      this.textContent += text;
      this.innerHTML += text;
    },
  };
  const stored = {};
  const url = 'https://example.test/a';
  const context = makeContext({
    CASE_BUNDLE_MAX_BYTES: 10 * 1024 * 1024,
    fetch: () => { fetchCount++; throw new Error('unexpected network request'); },
    window: { confirm: () => true },
    $: id => id === 'npTitle' ? title : id === 'npEditor' ? editor : null,
    localStorage: { getItem(key) { return stored[key] || null; }, setItem(key, value) { stored[key] = value; } },
    pinnedItems: [{ name: 'Existing', localId: 'existing' }],
    captures: { [url]: {
      screenshot: 'aW1hZ2U=', mimeType: 'image/png', captureId: 'capture-existing',
      capturedAt: 123, metadata: { title: 'Existing capture' },
    } },
    pinStore: { putPin: async () => ({ ok: false }), putCapture: async () => ({ ok: true }) },
    showCaseWarning: message => warnings.push(message),
    updateNotepad() {},
    document: {
      createElement: tag => {
        if (tag === 'br') return { toString: () => '\n' };
        if (tag === 'template') {
          let html = '';
          return {
            get innerHTML() { return html; },
            set innerHTML(value) { html = String(value); },
            content: { querySelectorAll: () => [] },
          };
        }
        return {};
      },
      createTextNode: text => ({ toString: () => text }),
    },
  });
  vm.runInContext(['localId', 'ensurePinId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime',
    'exportEvidence', 'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues',
    'exportResult', 'exportMetadata', 'isIsoTimestamp',
    'encodePlainText', 'sanitizeRichHtml', 'saveCaseNotes', 'validateCaseBundle', 'parseCaseBundle', 'importCaseBundle'].map(functionSlice).join('\n') +
    between('function escHtml(', '\nfunction safeUrl('), context);
  const bundle = {
    bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1, caseId: 'case-1',
    title: 'Imported', notesText: '<img src=x onerror=alert(1)>', notesHtml: '<b>untrusted</b>',
    generatedAt: '2026-01-01T00:00:00Z',
    pins: [{ name: 'Imported', url, localId: 'untrusted-id' },
      { name: 'Imported local', localId: 'untrusted-local', captureId: 'capture-local' }],
    captures: [
      { url, captureId: 'capture-1', metadata: { title: 'Imported capture' }, screenshot: 'bad' },
      { url: null, captureId: 'capture-local', metadata: { title: 'URL-less capture' }, screenshot: 'bad' },
    ],
    notes: 'Screenshots are omitted from case bundles.',
  };
  const text = JSON.stringify(bundle);
  assert.equal(await context.importCaseBundle({ size: Buffer.byteLength(text), text: async () => text }), true);
  assert.equal(fetchCount, 0);
  assert.equal(context.pinnedItems.length, 3);
  assert.notEqual(context.pinnedItems[1].localId, 'untrusted-id');
  assert.equal(context.pinnedItems[2].captureId, 'capture-local');
  assert.equal(context.captures[url].screenshot, 'aW1hZ2U=');
  assert.equal(context.captures[url].metadata.title, 'Existing capture');
  assert.equal(context.captures[url].captureId, 'capture-existing');
  assert.equal(context.captures[url].capturedAt, 123);
  assert.equal(context.captures['capture-local'].metadata.title, 'URL-less capture');
  assert.equal(context.captures['capture-local'].screenshot, '');
  assert.equal(context.captures['capture-local'].screenshotOmitted, true);
  assert.equal(context.captures['capture-local'].captureId, 'capture-local');
  assert.ok(editor.textContent.includes('Existing case notes'));
  assert.ok(editor.textContent.includes(bundle.notesText));
  assert.ok(stored.probe_case_content.includes('Existing case notes'));
  assert.ok(stored.probe_case_content.includes('onerror'));
  assert.match(warnings.at(-1), /not saved/i);
  const before = context.pinnedItems.length;
  assert.equal(await context.importCaseBundle({ size: 2, text: async () => '{}' }), false);
  assert.equal(context.pinnedItems.length, before);
  assert.ok(warnings.at(-1));
  assert.equal(fetchCount, 0);
});

test('real DOM restores and saves sanitized rich notes and imports plain notes without markup', async t => {
  const { chromium } = require('playwright');
  let browser;
  try {
    const executablePath = fs.existsSync(chromium.executablePath())
      ? chromium.executablePath() : '/usr/bin/chromium';
    browser = await chromium.launch({ headless: true, executablePath });
  } catch (error) {
    t.skip(`Chromium unavailable: ${error.message}`);
    return;
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Local rich notes fixture</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.setContent('<input id="npTitle"><div id="npEditor" contenteditable></div>');
  const persistence = between('  // ── Notepad content (localStorage)', '\n  // ── Format bar');
  const source = [
    functionSlice('stripControls'), functionSlice('sanitizeRichHtml'), functionSlice('saveCaseNotes'),
    'globalThis.notesWarning = ""; globalThis.showCaseWarning = message => { notesWarning = message; };',
    `globalThis.$ = id => document.getElementById(id);`,
    `globalThis.attachNotes = function () { ${persistence} };`,
  ].join('\n');
  await page.addScriptTag({ content: source });
  const initial = await page.evaluate(() => {
    localStorage.setItem('probe_case_content',
      '<b onclick="alert(1)">Bold</b><u>under</u><img src=x onerror=alert(1)><script>bad()</script>');
    attachNotes();
    return document.getElementById('npEditor').innerHTML;
  });
  assert.equal(initial, '<b>Bold</b><u>under</u>');

  await page.evaluate(() => {
    const editor = document.getElementById('npEditor');
    editor.innerHTML += '<div>Line\tkept</div><p>next</p>';
    editor.dispatchEvent(new Event('input'));
  });
  const saved = await page.evaluate(() => localStorage.getItem('probe_case_content'));
  assert.match(saved, /<b>Bold<\/b><u>under<\/u>/);
  assert.match(saved, /<div>Line\tkept<\/div>/);

  const bounded = await page.evaluate(() => {
    const input = '<div>'.repeat(60000) + '你好'.repeat(30000) + '\u202e\u0000';
    const clean = sanitizeRichHtml(input);
    return clean === null ? null : { bytes: new Blob([clean]).size, html: clean };
  });
  assert.equal(bounded, null);
  assert.equal(await page.evaluate(() => sanitizeRichHtml('a'.repeat(102401))), null);
  assert.equal(await page.evaluate(() => sanitizeRichHtml('你'.repeat(40000))), null);

  await page.evaluate(() => {
    const editor = document.getElementById('npEditor');
    editor.innerHTML = '<b>Keep me</b>';
    localStorage.setItem('probe_case_content', '<b>Previous</b>');
    editor.innerHTML = '你好'.repeat(40000) + '<script>bad()</script>';
    editor.dispatchEvent(new Event('input'));
  });
  assert.equal(await page.evaluate(() => localStorage.getItem('probe_case_content')), '<b>Previous</b>');

  await page.addScriptTag({ content: [
    'var pinnedItems = [], captures = {}, currentCaseId = null;',
    'var CASE_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;',
    'var pinStore = { putPin: async () => ({ ok: true }), putCapture: async () => ({ ok: true }) };',
    'var showCaseWarning = () => {}, updateNotepad = () => {};',
    'fetch = () => { throw new Error("unexpected network request"); };',
    ...['localId', 'ensurePinId', 'stripControls', 'safeUrl', 'safeCaseUrl', 'safeImageMime',
      'exportEvidence', 'exportProfile', 'exportProvenance', 'sanitiseFormerUsernameClues', 'exportResult', 'exportMetadata',
      'isIsoTimestamp', 'validateCaseBundle', 'parseCaseBundle', 'importCaseBundle',
    ].map(functionSlice),
  ].join('\n') });
  await page.evaluate(async () => {
    window.confirm = () => true;
    const editor = document.getElementById('npEditor');
    editor.innerHTML = '<b>Existing</b>';
    const file = {
      size: 300,
      text: async () => JSON.stringify({
        bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1,
        title: 'Imported', notesText: '<img src=x onerror=alert(1)>',
        notesHtml: '<b>trusted?</b>', generatedAt: '2026-01-01T00:00:00Z',
        pins: [], captures: [],
      }),
    };
    await importCaseBundle(file);
  });
  const imported = await page.evaluate(() => {
    const editor = document.getElementById('npEditor');
    return { html: editor.innerHTML, text: editor.textContent,
      stored: localStorage.getItem('probe_case_content') };
  });
  assert.match(imported.html, /^<b>Existing<\/b>/);
  assert.match(imported.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(imported.html, /<img|trusted\?|onerror=["']/i);
  assert.match(imported.text, /<img src=x onerror=alert\(1\)>/);
  assert.equal(imported.stored, imported.html);

  const protectedNotes = await page.evaluate(async () => {
    const raw = '<b>Legacy notes</b>' + '你'.repeat(40000);
    const warnings = [];
    showCaseWarning = message => warnings.push(message);
    localStorage.setItem('probe_case_content', raw);
    const editor = document.getElementById('npEditor');
    editor.innerHTML = '';
    attachNotes();
    const loadWarning = warnings.at(-1);
    let replacementPrompts = 0;
    window.confirm = message => {
      if (message.includes('Replace those saved notes')) {
        replacementPrompts++;
        return false;
      }
      return true;
    };
    editor.innerHTML = '<b>New editing</b>';
    editor.dispatchEvent(new Event('input'));
    const afterEdit = localStorage.getItem('probe_case_content');
    await importCaseBundle({ text: async () => JSON.stringify({
      bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1,
      notesText: 'Imported plain text', title: '', pins: [], captures: [],
    }) });
    const afterImport = localStorage.getItem('probe_case_content');
    const importWarning = warnings.at(-1);
    window.confirm = () => true;
    editor.dispatchEvent(new Event('input'));
    return {
      loadWarning, importWarning, replacementPrompts,
      editPreserved: afterEdit === raw, importPreserved: afterImport === raw,
      accepted: localStorage.getItem('probe_case_content'),
    };
  });
  assert.match(protectedNotes.loadWarning, /preserved until you explicitly agree/i);
  assert.equal(protectedNotes.editPreserved, true);
  assert.equal(protectedNotes.importPreserved, true);
  assert.ok(protectedNotes.replacementPrompts >= 2);
  assert.match(protectedNotes.importWarning, /oversized notes are preserved/i);
  assert.match(protectedNotes.importWarning, /Export the current case file \(case bundle\) before leaving\./);
  assert.match(protectedNotes.accepted, /<b>New editing<\/b><br><br>Imported plain text/);
});

test('legacy URL-keyed pins migrate once, survive reload and stay deleted', async t => {
  const { chromium } = require('playwright');
  let browser;
  try {
    const executablePath = fs.existsSync(chromium.executablePath())
      ? chromium.executablePath() : '/usr/bin/chromium';
    browser = await chromium.launch({ headless: true, executablePath });
  } catch (error) {
    t.skip(`Chromium unavailable: ${error.message}`);
    return;
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Local IndexedDB fixture</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const page = await browser.newPage();
  await page.goto(origin);
  const url = 'https://example.test/legacy';
  await page.evaluate(async url => {
    const request = indexedDB.open('probe-case', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('pins', { keyPath: 'key' });
      request.result.createObjectStore('captures', { keyPath: 'url' });
    };
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('pins', 'readwrite');
      tx.objectStore('pins').put({ key: url, url, name: 'Legacy', status: 'found', pinnedAt: Date.now() });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, url);

  const source = [
    'let pinnedItems = [], captures = {}, currentCaseId = null, caseStorageWarning = "";',
    'function updateNotepad() {}',
    ['localId', 'ensureCurrentCaseId', 'ensurePinId', 'showCaseWarning', 'safeImageMime', 'validBase64']
      .map(functionSlice).join('\n'),
    between('/* Pin + capture persistence', "\ndocument.addEventListener('DOMContentLoaded', restorePins);"),
  ].join('\n');
  async function restore() {
    await page.addScriptTag({ content: source });
    await page.evaluate(() => restorePins());
  }
  async function persistedPins() {
    return page.evaluate(async () => (await pinStore.loadAll()).pins);
  }

  await restore();
  const first = await persistedPins();
  assert.equal(first.length, 1, 'migration must not leave the URL-keyed record alongside the new record');
  assert.ok(first[0].localId);
  const id = first[0].localId;
  assert.equal(first[0].url, url);
  await page.reload();
  await restore();
  const second = await persistedPins();
  assert.equal(second.length, 1, 'reload must not duplicate a migrated pin');
  assert.equal(second[0].localId, id, 'the local pin ID must survive reload');
  assert.equal(await page.evaluate(() => pinnedItems.length), 1);
  assert.equal(await page.evaluate(async () => (await pinStore.deletePin(pinnedItems[0])).ok), true);
  await page.reload();
  await restore();
  assert.equal((await persistedPins()).length, 0, 'deleted legacy pins must not reappear');
  assert.equal(await page.evaluate(() => pinnedItems.length), 0);
});
