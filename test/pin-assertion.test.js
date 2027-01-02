'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildEnrichment } = require('../lib/enrichment');

const util = fs.readFileSync(path.join(__dirname, '..', 'client', 'util.js'), 'utf8');
const profileFields = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-fields.js'), 'utf8');
const profileModel = fs.readFileSync(path.join(__dirname, '..', 'client', 'profile-model.js'), 'utf8');
const analystCore = fs.readFileSync(path.join(__dirname, '..', 'client', 'analyst-core.js'), 'utf8');
const captureHonesty = fs.readFileSync(path.join(__dirname, '..', 'lib', 'capture-honesty.js'), 'utf8');
const tracePresentation = fs.readFileSync(path.join(__dirname, '..', 'lib', 'trace-presentation.js'), 'utf8');
const script = util + '\n' + profileFields + '\n' + profileModel + '\n' +
  fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
function between(start, end, source = script) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `missing ${start} or ${end}`);
  return source.slice(first, last);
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

function pinContext() {
  const nodes = {
    npPins: { innerHTML: '', querySelectorAll: () => [] },
    npPinCount: {}, npClearSaved: { style: {} },
  };
  const saved = [];
  const deleted = [];
  const context = vm.createContext({
    pinnedItems: [], captures: {}, paidCaptureEnabled: false,
    paidRecoveryCodeConfigured: false,
    paidRecoveryPrompt: 'Create and save a recovery code first.',
    lastScannedTarget: 'alice', usernameInput: null,
    $: id => nodes[id], URL, Blob, setTimeout() {},
    document: { createElement: () => ({ click() {} }), dispatchEvent() {} },
    Event,
    pinStore: { putPin: pin => saved.push(pin), deletePin: pin => deleted.push(pin), deleteCapture() {} },
    fetchPinMeta() {}, renderCaptures() {},
    resultsGrid: { querySelector: () => null }, CSS: { escape: x => x },
  });
  vm.runInContext(functionSlice('stripControls') + functionSlice('exportEvidenceBridge') +
    functionSlice('exportCalibration'), context);
  vm.runInContext(between('const REASON_LABEL', '\nlet results') +
    between('function humanizeReasons(', '\nfunction pushCaseEvent('), context);
  vm.runInContext(util + '\n' + functionSlice('saveCaseNotes'), context);
  vm.runInContext(between('function setPaidRecoveryCodeConfigured(', '\nfunction revealPaidPanelIfEnabled('), context);
  vm.runInContext(between('function httpsUrl(', '\nfunction isPrivateProfileHost('), context);
  vm.runInContext(profileFields + '\n' + profileModel, context);
  vm.runInContext(captureHonesty + '\n' + tracePresentation + '\n' + functionSlice('safeCaseUrl') +
    '\n' + analystCore.slice(analystCore.indexOf('function safeTraceUrl('),
      analystCore.indexOf('\nfunction exportResult(', analystCore.indexOf('function safeTraceUrl('))) +
    '\n' + functionSlice('traceItemHtml') + '\n' + functionSlice('captureHonestyHtml') +
    '\n' + functionSlice('captureHonestyText'), context);
  vm.runInContext(between('function isPrivateProfileHost(', '\nfunction compactCount('), context);
  context.buildLinkMatchers([{ name: 'Example', url: 'https://example.test/{}' }]);
  vm.runInContext(between('function pinIdentityKey(', '\nfunction samePinIdentity('), context);
  vm.runInContext(between('function samePinIdentity(', '\nfunction togglePin('), context);
  vm.runInContext(between('function togglePin(', '\n/* Capture metadata on a pin:'), context);
  vm.runInContext(between('function scanResultFromMessage(', '\nfunction startScan('), context);
  vm.runInContext(functionSlice('compactCount'), context);
  vm.runInContext(functionSlice('profileBlockHtml'), context);
  vm.runInContext(between('function markdownText(', '\nfunction exportMarkdown('), context);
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

test('captured handles and field-level verification appear honestly in UI and Markdown', async () => {
  const { context } = pinContext();
  const rawProfile = {
    twitterUsername: 'alice_x',
    mastodonFields: [{ name: 'Site', value: '<Alice>', urls: ['https://one.example/', 'https://two.example/'],
      verifiedAt: '2024-01-02T03:04:05.000Z' }],
  };
  const normalized = context.normaliseProfile(rawProfile);
  const html = context.profileBlockHtml(normalized);
  assert.match(html, /Twitter username: @alice_x/);
  assert.match(html, /&lt;Alice&gt;/);
  assert.match(html, /source-reported field verification/);
  assert.doesNotMatch(html, /link verified at|class="profile-verified"/);
  context.pinnedItems.push({ name: 'Mastodon', status: 'found', url: 'https://example.test/alice', profile: rawProfile });
  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const markdown = await blob.text();
  assert.match(markdown, /source-reported field verification/);
  assert.doesNotMatch(markdown, /link verified at/);
});

test('Keybase public claims render and export only as qualified clues with safe links', async () => {
  const { context } = pinContext();
  const profile = context.normaliseProfile({
    keybaseProofs: [{
      service: 'fixture-service',
      nametag: '<fixture_claim>',
      url: 'https://proofs.example.test/fixture_claim',
    }],
  });
  const html = context.profileBlockHtml(profile);
  assert.match(html, /Keybase proofs \(public claims\)/);
  assert.match(html, /Keybase lists a public proof for fixture-service: &lt;fixture_claim&gt;/);
  assert.match(html, /does not show that accounts belong to the same person/);
  assert.match(html, /href="https:\/\/proofs\.example\.test\/fixture_claim"/);
  assert.doesNotMatch(html, /verified identity|confirmed/i);

  context.pinnedItems.push({
    name: 'Keybase', status: 'found', url: 'https://keybase.io/fixture_probe',
    profile: { keybaseProofs: profile.keybaseProofs },
  });
  let blob;
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const markdown = await blob.text();
  assert.match(markdown, /Keybase lists a public proof for fixture\\-service: &lt;fixture\\_claim&gt;/);
  assert.match(markdown, /does not show that accounts belong to the same person/);
  assert.doesNotMatch(markdown, /verified identity|confirmed/i);
});

test('SSE result mapping preserves source identity, capture metadata and provenance', () => {
  const { context } = pinContext();
  context.msg = { ...result, captureMetadata: { url: result.url, title: 'From scan' },
    profileProvenance: { name: { kind: 'extracted', schema: 'open_graph' } },
    clues: [{ kind: 'public_clue' }] };
  vm.runInContext('this.value = scanResultFromMessage(msg)', context);
  assert.equal(context.value.sourceId, result.sourceId);
  assert.deepEqual({ ...context.value.provenance }, result.provenance);
  assert.equal(context.value.captureMetadata.title, 'From scan');
  assert.equal(context.value.profileProvenance.name.schema, 'open_graph');
  assert.equal(context.value.clues[0].kind, 'public_clue');
  context.msg = { name: 'Fixture', status: 'unknown' };
  vm.runInContext('this.value = scanResultFromMessage(msg)', context);
  assert.equal(context.value.sourceId, null);
  assert.equal(context.value.provenance, null);
  assert.equal(context.value.captureMetadata, null);
  assert.equal(context.value.profileProvenance, null);
});

test('pinning retains the assertion and unpinning deletes it', () => {
  const { context, saved, deleted } = pinContext();
  const button = { classList: { add() {}, remove() {} } };
  context.result = result;
  context.button = button;
  vm.runInContext('togglePin(result, button)', context);
  for (const field of ['profile', 'evidence', 'reasonCodes', 'sourceId', 'username',
    'statusCode', 'detectionMethod', 'displayName', 'resolvedBy', 'verificationLabel']) {
    const expected = field === 'profile' ? context.normaliseProfile(result.profile) : result[field];
    assert.deepEqual(saved[0][field], expected, field);
  }
  assert.equal(saved[0].confidence, result.confidence);
  assert.equal(saved[0].confidenceKind, 'uncalibrated_evidence_strength_bucket');
  assert.equal(saved[0].calibrationState, 'uncalibrated');
  assert.deepEqual({ ...saved[0].provenance }, { ...result.provenance, caseId: saved[0].caseId });
  assert.ok(saved[0].caseId);
  assert.ok(saved[0].localId);
  assert.equal(result.provenance.caseId, undefined);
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
  assert.match(nodes.npPins.innerHTML, /Status evidence:<\/strong> See reasons/);
  assert.match(nodes.npPins.innerHTML, /match_&lt;tag&gt;/);
  assert.match(nodes.npPins.innerHTML, /2026-01-02/);
  assert.doesNotMatch(nodes.npPins.innerHTML, /undefined|<Alice>|match_<tag>/);

  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  for (const expected of ['&lt;Alice&gt;', 'A bio', 'Earth', '2020\\-01\\-02', '0', '12', '34',
    'Verified', '2025\\-01\\-02', 'alice@example\\.test',
    'https://example.test/alice', 'Example @alice', 'Status evidence: See reasons', 'match\\_&lt;tag&gt;',
    '2026\\-01\\-02T03&#58;04&#58;05Z', 'http', '200', 'Old pin']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.doesNotMatch(text, /<Alice>|match_<tag>/);
  assert.ok(!text.includes('id\\-1'));
  assert.doesNotMatch(text, /undefined/);
});

test('zero confidence and status are not dropped and evidence is escaped', async () => {
  const { context, nodes } = pinContext();
  context.pinnedItems.push({ name: 'Zero', status: 'unknown', confidence: 0,
    reasonCodes: ['<reason>'], evidence: { checkedAt: '<date>', statusCode: 0 } });
  vm.runInContext('updateNotepad()', context);
  assert.match(nodes.npPins.innerHTML, /Status evidence:<\/strong> Cannot decide/);
  assert.match(nodes.npPins.innerHTML, /Evidence concerns this source&#39;s status only\. It does not show that accounts belong to the same person\./);
  assert.match(nodes.npPins.innerHTML, /&lt;reason&gt;/);
  assert.match(nodes.npPins.innerHTML, /&lt;date&gt;/);
  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  assert.match(text, /Status evidence: Cannot decide/);
  assert.match(text, /Evidence concerns this source's status only/);
  assert.doesNotMatch(text, /Status confidence:\s*\d+%/);
  assert.match(text, /HTTP status: 0/);
});

test('persisted enrichment is rendered with Markdown provenance', async () => {
  const { context, nodes } = pinContext();
  const enriched = {
    ...result,
    enrichment: {
      schemaVersion: 1,
      kind: 'profile_enrichment',
      verdictContribution: 'none',
      observedAt: '2026-01-03T04:05:06.000Z',
      fetchedAt: '2026-01-03T04:05:06.000Z',
      source: {
        sourceId: 'example',
        name: 'Example',
        host: 'example.test',
        profileUrl: 'https://example.test/alice',
        fetchedUrl: 'https://example.test/alice/profile',
      },
      fields: {
        bio: {
          value: 'A bio',
          provenance: {
            epistemicState: 'extracted',
            schema: 'meta',
            source: { sourceId: 'example', name: 'Example', host: 'source.example.test' },
            observedAt: '2026-01-03T04:05:06.000Z',
            fetchedAt: '2026-01-03T04:05:06.000Z',
          },
        },
      },
    },
  };
  context.result = enriched;
  context.button = { classList: { add() {}, remove() {} } };
  vm.runInContext('togglePin(result, button)', context);
  assert.deepEqual({ ...context.pinnedItems[0].provenance },
    { ...result.provenance, caseId: context.pinnedItems[0].caseId });
  assert.deepEqual(context.pinnedItems[0].enrichment, enriched.enrichment);
  vm.runInContext('updateNotepad()', context);
  assert.match(nodes.npPins.innerHTML, /Bio — taken from page data \(extracted\) · meta · Example \(source\.example\.test\) · seen 2026-01-03 04:05 UTC/);

  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const text = await blob.text();
  assert.ok(text.includes(
    'Provenance bio: extracted via meta from Example \\(source\\.example\\.test\\), observed 2026\\-01\\-03 04&#58;05 UTC; clue only, not identity proof',
  ), text);
});

test('Markdown link provenance is limited to the captured links subset', async () => {
  const { context } = pinContext();
  const observedAt = '2026-01-03T04:05:06.000Z';
  const capturedLink = 'https://example.test/alice';
  const addedLink = 'https://example.test/bob';
  context.pinnedItems.push({
    name: 'Example', status: 'found', url: 'https://origin.test/alice',
    profile: { links: [capturedLink, addedLink] },
    enrichment: {
      schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none', observedAt,
      source: { host: 'origin.test' },
      fields: { links: { value: [capturedLink], provenance: {
        epistemicState: 'extracted', schema: 'json_ld',
        source: { host: 'origin.test' }, observedAt,
      } } },
    },
  });
  let blob;
  context.URL = class extends URL {};
  context.URL.createObjectURL = value => { blob = value; return 'blob:fixture'; };
  vm.runInContext('exportMarkdown()', context);
  const markdown = await blob.text();
  assert.match(markdown, /Provenance linked accounts \(captured subset: @alice\)/);
  assert.doesNotMatch(markdown, /Provenance linked accounts[^\n]*@bob/);
});

test('JSON and case bundle exports retain only safely normalised enrichment provenance', () => {
  const { context } = pinContext();
  const enrichment = buildEnrichment({
    site: { name: 'Example', sourceId: 'example', url: 'https://example.test/{}' },
    username: 'alice',
    profile,
    fields: { followers: { schema: 'json_api', epistemicState: 'observed' } },
    fetchedAt: '2026-01-03T04:05:06Z',
  });
  context.CASE_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;
  vm.runInContext([
    between('function safeCaseUrl(', '\nfunction caseExportFilename(', analystCore),
    ...['stripControls', 'exportEvidence', 'exportProfile', 'exportProvenance',
      'sanitiseFormerUsernameClues', 'exportResult', 'isIsoTimestamp', 'exportMetadata', 'localId',
      'validateCaseBundle', 'parseCaseBundle']
      .map(functionSlice),
  ].join('\n'), context);
  const raw = { ...result, captureId: 'capture-local', profile, enrichment };
  const exported = vm.runInContext(`exportResult(${JSON.stringify(raw)})`, context);
  assert.equal(exported.captureId, 'capture-local');
  assert.equal(exported.enrichment.verdictContribution, 'none');
  assert.equal(exported.enrichment.fields.followers.value, 0);
  assert.equal(exported.enrichment.fields.followers.provenance.schema, 'json_api');

  const hostile = structuredClone(raw);
  hostile.enrichment.verdictContribution = 'identity';
  const rejected = vm.runInContext(`exportResult(${JSON.stringify(hostile)})`, context);
  assert.equal(rejected.enrichment, null);

  context.bundleText = JSON.stringify({
    bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 1,
    caseId: 'case-1', title: 'Case', notesText: '', notes: '',
    generatedAt: '2026-01-03T04:05:06Z', pins: [exported], captures: [],
  });
  const parsed = vm.runInContext('parseCaseBundle(bundleText)', context);
  assert.equal(parsed.pins[0].captureId, 'capture-local');
  assert.equal(parsed.pins[0].enrichment.fields.followers.value, 0);
  assert.equal(parsed.pins[0].enrichment.verdictContribution, 'none');
});

test('CSV retains evidence and field provenance alongside format rules', () => {
  const { context } = pinContext();
  vm.runInContext(between('function safeCaseUrl(', '\nfunction caseExportFilename(', analystCore), context);
  vm.runInContext(between('function csvCell(', '\nfunction exportCsv('), context);
  const widenedProfile = {
    ...profile, lastPosted: '2026-01-02', trustLevel: 0, badgeCount: 2,
    groups: ['=group', 'community'], pronouns: 'they/them', timezone: 'UTC',
    title: '=2+2', profileViews: 0, timeRead: 7, isAdmin: false, isModerator: true,
  };
  const widenedFields = Object.fromEntries([
    'lastPosted', 'trustLevel', 'badgeCount', 'groups', 'pronouns', 'timezone', 'title',
    'profileViews', 'timeRead', 'isAdmin', 'isModerator',
  ].map(field => [field, { schema: 'meta', epistemicState: 'extracted' }]));
  context.result = {
    ...result, profile: widenedProfile,
    formatReason: 'matched format',
    enrichment: buildEnrichment({
      site: { name: 'Example', sourceId: 'example', url: 'https://example.test/{}' },
      username: 'alice', profile: widenedProfile,
      fields: { bio: { schema: 'meta', epistemicState: 'extracted' }, ...widenedFields },
      fetchedAt: '2026-01-03T04:05:06Z',
    }),
  };
  const csv = vm.runInContext('buildCsvRows([result])', context);
  const [note, header, row] = csv.split('\r\n');
  assert.match(note, /^# This export records what a page showed at the time of the check;/);
  const widenedColumns = ['Last posted', 'Trust level', 'Badge count', 'Groups', 'Pronouns',
    'Timezone', 'Title', 'Profile views', 'Time read', 'Admin', 'Moderator',
    'Twitter username', 'GitHub username', 'Mastodon profile fields',
    'Evidence strength reason', 'Calibration (nightly controls)'];
  const columns = header.split(',');
  const widenedStart = columns.indexOf('Last posted');
  assert.deepEqual(columns.slice(widenedStart, widenedStart + widenedColumns.length), widenedColumns);
  assert.deepEqual(columns.slice(widenedStart + widenedColumns.length), [
    'Signal', 'Lane', 'Attempted', 'Attempted at', 'HTTP status', 'Final URL', 'Outcome',
    'Attempt reason', 'Returned page title', 'Returned page description', 'Returned page OG title', 'Former handle clues',
  ]);
  assert.equal(header.split(',').length, row.split(',').length);
  assert.equal(row.split(',').slice(widenedStart, widenedStart + widenedColumns.length).join(','),
    '"2026-01-02","0","2","\'=group|community","they/them","UTC","\'=2+2","0","7","no","yes","","","","",""');
  assert.match(header, /Format rule,Method/);
  assert.match(header, /Evidence hash,Classifier version,Catalogue hash,Checked at,Enrichment fetched,Field provenance/);
  assert.match(row, /"matched format"/);
  assert.match(row, /"fixture-hash"/);
  assert.match(row, /"2026-01-03T04:05:06\.000Z"/);
  assert.match(row, /bio:extracted:meta@example\.test:2026-01-03T04:05:06\.000Z/);
});

test('captured zero counters retain provenance in the client and saved pin', () => {
  const { context, nodes, saved } = pinContext();
  const counters = { followers: 0, following: 0, posts: 0 };
  const observed = { schema: 'json_api', epistemicState: 'observed' };
  const enrichment = buildEnrichment({
    site: { name: 'Example', sourceId: 'example', url: 'https://example.test/{}' },
    username: 'alice', profile: counters,
    fields: { followers: observed, following: observed, posts: observed },
    fetchedAt: '2026-01-03T04:05:06Z',
  });
  context.rawProfile = counters;
  context.rawEnrichment = enrichment;
  vm.runInContext('this.profile = normaliseProfile(rawProfile); this.enrichment = normaliseEnrichment(rawEnrichment, profile);', context);
  context.result = { ...result, profile: context.profile, enrichment: context.enrichment };
  context.button = { classList: { add() {}, remove() {} } };
  vm.runInContext('togglePin(result, button); updateNotepad();', context);
  for (const [field, label] of [['followers', 'Followers'], ['following', 'Following'], ['posts', 'Posts']]) {
    assert.equal(saved[0].profile[field], 0);
    assert.equal(saved[0].enrichment.fields[field].value, 0);
    assert.match(nodes.npPins.innerHTML, new RegExp(`${label} — seen on the page \\(captured\\) · json_api · Example \\(example\\.test\\) · seen 2026-01-03 04:05 UTC`));
  }
  assert.doesNotMatch(nodes.npPins.innerHTML, /provenance unavailable/);
});

test('fresh scans with incomplete provenance are not mislabeled as legacy pins', () => {
  const { context, nodes } = pinContext();
  const freshPin = { ...result, enrichment: null };
  const legacyPin = { ...result };
  delete legacyPin.enrichment;
  context.pinnedItems.push(freshPin, legacyPin);

  vm.runInContext('updateNotepad()', context);
  assert.match(nodes.npPins.innerHTML,
    /Where this came from is unavailable \(provenance unavailable\) — one or more details shown have no matching source record; treat as an unverified clue\./);
  assert.match(nodes.npPins.innerHTML,
    /Where this came from is unavailable \(provenance unavailable\) — saved before source tracking began; treat as an unverified clue\./);
});

test('provenance UI labels captured/inferred, covers accountId, and rejects relabelled or undated fields', () => {
  const { context, nodes } = pinContext();
  const enrichment = buildEnrichment({
    site: { name: 'Example', sourceId: 'example', url: 'https://example.test/{}' },
    username: 'alice', profile,
    fields: {
      accountId: { schema: 'account_json', epistemicState: 'observed', endpoint: 'account_json',
        fieldPath: 'id', namespace: 'example.test', stability: 'unverified' },
      links: { schema: 'link_rel', epistemicState: 'extracted' },
    },
    fetchedAt: '2026-01-03T04:05:06Z',
  });
  context.result = { ...result, enrichment };
  context.button = { classList: { add() {}, remove() {} } };
  vm.runInContext('togglePin(result, button); updateNotepad();', context);
  assert.match(nodes.npPins.innerHTML,
    /Account ID — seen on the page \(captured\) · account_json · Example \(example\.test\) · seen 2026-01-03 04:05 UTC/);
  assert.match(nodes.npPins.innerHTML,
    /Linked accounts — worked out from a link \(inferred\) · from a link on the profile · Example \(example\.test\) · seen 2026-01-03 04:05 UTC/);

  // Legacy fetchedAt-only envelopes still normalise, gaining observedAt.
  const legacy = structuredClone(enrichment);
  delete legacy.observedAt;
  delete legacy.fields.accountId.provenance.observedAt;
  context.rawProfile = profile;
  context.rawEnrichment = legacy;
  vm.runInContext('this.normalised = normaliseEnrichment(rawEnrichment, normaliseProfile(rawProfile));', context);
  assert.equal(context.normalised.observedAt, '2026-01-03T04:05:06.000Z');
  assert.equal(context.normalised.fields.accountId.provenance.observedAt, '2026-01-03T04:05:06.000Z');

  // An imported bundle cannot relabel extracted as captured, claim a field
  // is inferred, or keep provenance with no observation time.
  for (const mutate of [
    e => { e.fields.links.provenance.epistemicState = 'observed'; },
    e => { e.fields.accountId.provenance.epistemicState = 'inferred'; },
    e => {
      delete e.fields.accountId.provenance.observedAt;
      delete e.fields.accountId.provenance.fetchedAt;
    },
  ]) {
    const hostile = structuredClone(enrichment);
    mutate(hostile);
    context.rawEnrichment = hostile;
    vm.runInContext('this.normalised = normaliseEnrichment(rawEnrichment, normaliseProfile(rawProfile));', context);
    const field = hostile.fields.links.provenance.epistemicState === 'observed' ? 'links' : 'accountId';
    assert.equal(context.normalised.fields[field], undefined);
  }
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
    if (url === '/api/paid/config') return { ok: true, json: async () => ({ prepaid: { enabled: true, captureEnabled: true } }) };
    if (url === '/api/paid/status') return { ok: true, json: async () => ({
      credits: {}, csrf: 'fixture', recoveryCodeConfigured: true,
    }) };
    bodies.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ metadata: {} }) };
  };
  vm.runInContext(functionSlice('paidCaptureAvailable'), context);
  vm.runInContext(between('async function captureMetadataPin(', '\nasync function capturePin('), context);
  await vm.runInContext('captureMetadataPin(0, {})', context);
  await vm.runInContext('captureMetadataPin(1, {})', context);
  assert.equal(bodies[0].sourceId, 'example');
  assert.equal(bodies[0].username, 'alice');
  assert.equal('url' in bodies[0], false);
  assert.equal(bodies[1].url, 'https://example.test/manual');
  assert.equal('sourceId' in bodies[1], false);
});
