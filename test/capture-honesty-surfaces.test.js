'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { parseCdx, parseIndexedResults } = require('../lib/trace-clues');
const { REASON_MESSAGES } = require('../lib/capture-honesty');

const root = path.join(__dirname, '..');
const originalUrl = 'https://x.com/alice';
const queryDate = '2026-12-29T14:00:00.000Z';

function context() {
  const sandbox = vm.createContext({
    URL, Blob, console,
    document: {
      getElementById: () => null,
      addEventListener() {},
      createElement: () => ({ dataset: {}, style: {}, classList: { toggle() {} } }),
    },
  });
  for (const file of ['client/util.js', 'client/profile-fields.js', 'client/profile-model.js', 'client/evidence-grade.js',
    'lib/capture-honesty.js', 'lib/trace-presentation.js', 'client/analyst-core.js', 'script.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
  }
  vm.runInContext('captureHonestyEnabled = true', sandbox);
  return sandbox;
}

function fixture(extra = {}) {
  return { name: 'X', sourceId: 'X (Twitter)', category: 'social', status: 'found',
    username: 'alice', url: originalUrl, profile: null, ...extra };
}

function surfaces(sandbox, result) {
  sandbox.fixture = result;
  return vm.runInContext(`({
    payload: captureHonestyFields(fixture),
    card: makeCard(fixture).innerHTML,
    exported: exportResult(fixture),
    roundtrip: exportResult(exportResult(fixture)),
    csv: buildCsvRows([fixture]),
    markdown: captureHonestyText(fixture),
    capture: exportCapture({ ...fixture, metadata: {} }, fixture.url),
  })`, sandbox);
}

test('every fixed empty reason survives payload, card, JSON, CSV, Markdown and capture export', () => {
  const sandbox = context();
  for (const [code, message] of Object.entries(REASON_MESSAGES)) {
    const rendered = surfaces(sandbox, fixture({ captureEmptyReason: { code, message: 'untrusted copy' } }));
    for (const key of ['payload', 'exported', 'roundtrip', 'capture']) {
      assert.equal(rendered[key].captureEmptyReason.code, code, `${code}: ${key}`);
      assert.equal(rendered[key].captureEmptyReason.message, message, `${code}: ${key}`);
    }
    for (const key of ['card', 'csv', 'markdown']) {
      assert.ok(rendered[key].includes(message), `${code}: ${key}`);
      assert.ok(rendered[key].includes(code), `${code}: ${key} code`);
    }
    assert.doesNotMatch(rendered.card, />\s*(?:null|undefined|-)\s*</);
    assert.match(rendered.card, /class="capture-honesty" role="region"/);
    assert.doesNotMatch(rendered.card, /<section class="capture-honesty"/);
    assert.doesNotMatch(rendered.markdown, /^(?:null|undefined|-)?$/);
  }
});

test('nonempty capture clears stale reason from card response and all exports', () => {
  const sandbox = context();
  const rendered = surfaces(sandbox, fixture({ profile: { bio: 'A public biography.' },
    captureEmptyReason: { code: 'no_fields_matched', message: REASON_MESSAGES.no_fields_matched } }));
  for (const key of ['payload', 'exported', 'roundtrip', 'capture']) assert.equal(rendered[key].captureEmptyReason, undefined);
  for (const key of ['card', 'csv', 'markdown']) assert.ok(!rendered[key].includes(REASON_MESSAGES.no_fields_matched));
  assert.doesNotMatch(rendered.card, /&quot;captureEmptyReason&quot;/);
  const bundle = { bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 2,
    generatedAt: queryDate, pins: [rendered.exported], captures: [rendered.capture] };
  const parsed = sandbox.parseCaseBundle(JSON.stringify(bundle));
  assert.equal(parsed.captures[0].captureEmptyReason, undefined);
  assert.equal(sandbox.exportCapture(parsed.captures[0], originalUrl).captureEmptyReason, undefined);
});

test('evidence grade and capture trace coexist in card response and case export', () => {
  const sandbox = context();
  const [archive] = parseCdx([['timestamp', 'original', 'statuscode'],
    ['20200102030405', originalUrl, '200']], { profileUrl: originalUrl, handle: 'alice', sourceId: 'X', observedAt: queryDate });
  const result = fixture({ confidence: 90, confidenceKind: 'uncalibrated_evidence_strength_bucket',
    evidenceStrengthBucket: 'strong', evidenceStrengthReason: 'Profile evidence', archiveClues: [archive],
    provenance: { decision: { confidence: 90, confidenceKind: 'uncalibrated_evidence_strength_bucket' } },
    extra: { numericConfidence: 80 } });
  result.extra.loop = result.extra;
  const rendered = surfaces(sandbox, result);
  assert.equal(rendered.exported.evidenceStrengthBucket, 'strong');
  assert.equal(rendered.exported.archiveTrace.items.length, 1);
  assert.match(rendered.card, /&quot;evidenceStrengthBucket&quot;: &quot;strong&quot;/);
  assert.match(rendered.card, /&quot;captureEmptyReason&quot;/);
  assert.match(rendered.card, /&quot;archiveTrace&quot;/);
  assert.match(rendered.card, /\[Circular\]/);
  assert.doesNotMatch(rendered.card, /&quot;(?:confidence|confidenceKind|numericConfidence)&quot;/);
});

test('configured index engines and manual-attempt reasons survive card and exports', () => {
  const sandbox = context();
  for (const [engine, label] of [['brave', 'Brave'], ['exa', 'Exa']]) {
    const [clue] = parseIndexedResults([{ url: 'https://x.com/alice/status/123', snippet: 'Posted by @alice' }],
      { handle: 'alice', sourceId: 'X', observedAt: queryDate, source: 'X',
        engine, sourceUrl: `https://${engine === 'brave' ? 'api.search.brave.com' : 'api.exa.ai'}/search`,
        profileUrl: originalUrl });
    const rendered = surfaces(sandbox, fixture({ lane: 'manual', attempted: false,
      outcome: 'not_attempted_prohibited', status: 'manual', traceClues: [clue], indexedHandle: 'alice' }));
    for (const key of ['payload', 'exported', 'roundtrip', 'card', 'csv', 'markdown']) {
      const text = typeof rendered[key] === 'string' ? rendered[key] : JSON.stringify(rendered[key]);
      assert.ok(text.includes(label), `${key}: ${label}`);
      assert.ok(text.includes(REASON_MESSAGES.manual_prohibited), `${key}: manual reason`);
      assert.ok(text.includes(originalUrl), `${key}: original URL`);
    }
    assert.equal(rendered.exported.status, 'manual');
  }
});

test('only matching indexed profiles appear as card traces, including validated host aliases', () => {
  const sandbox = context();
  const options = { handle: 'alice', sourceId: 'Instagram', observedAt: queryDate, source: 'Instagram',
    engine: 'brave', sourceUrl: 'https://api.search.brave.com/search', profileUrl: 'https://www.instagram.com/alice' };
  const [matching] = parseIndexedResults([{ url: 'https://www.instagram.com/p/123', snippet: 'Posted by @alice' }], options);
  const [other] = parseIndexedResults([{ url: 'https://x.com/alice/status/123', snippet: 'Posted by @alice' }],
    { ...options, source: 'X', profileUrl: undefined });
  const alias = fixture({ sourceId: 'Instagram', url: 'https://instagram.com/alice', traceClues: [matching, other] });
  const rendered = surfaces(sandbox, alias);
  assert.equal(rendered.payload.archiveTrace.items.length, 1);
  assert.equal(rendered.payload.archiveTrace.items[0].originalUrl, 'https://www.instagram.com/alice');
  assert.equal(rendered.payload.archiveTrace.items[0].traceUrl, matching.payload.url);
  assert.equal(rendered.exported.traceClues.find(clue => clue.id === other.id).payload.presentation, undefined);
  const wrongHandle = surfaces(sandbox, { ...alias, url: 'https://instagram.com/bob' });
  assert.equal(wrongHandle.payload.archiveTrace.items.length, 0);
});

test('refreshing a traced card preserves bulk identity and filter visibility', () => {
  const sandbox = context();
  let hiddenClass = false;
  const oldCard = { dataset: { resultIndex: '0', scanUsername: 'alice' }, style: { display: 'none' },
    hidden: true, classList: { contains: () => true },
    replaceWith(card) { sandbox.replacement = card; } };
  sandbox.document.createElement = () => ({ dataset: {}, style: {},
    classList: { toggle: (name, value) => { if (name === 'hidden') hiddenClass = value; } } });
  sandbox.document.querySelectorAll = () => [oldCard];
  sandbox.fixture = fixture();
  vm.runInContext('results.push(fixture); recordTraceCheck(fixture, "Wayback CDX", "complete", "2026-12-29T14:00:00.000Z")', sandbox);
  assert.equal(sandbox.replacement.dataset.resultIndex, '0');
  assert.equal(sandbox.replacement.dataset.scanUsername, 'alice');
  assert.equal(sandbox.replacement.style.display, 'none');
  assert.equal(sandbox.replacement.hidden, true);
  assert.equal(hiddenClass, true);
});

test('archive/index fields survive every surface, with exact links and dates, independently of verdict', () => {
  const sandbox = context();
  const [archive] = parseCdx([['timestamp', 'original', 'statuscode'],
    ['20200102030405', originalUrl, '404']], { profileUrl: originalUrl, handle: 'alice', sourceId: 'X', observedAt: queryDate });
  for (const status of ['not_found', 'unknown']) {
    const result = fixture({ status, archiveClues: [archive] });
    const before = JSON.stringify(result);
    const rendered = surfaces(sandbox, result);
    const expected = ['archived_snapshot', 'Wayback CDX', '2020-01-02T03:04:05.000Z', queryDate,
      'page age unknown', originalUrl, archive.payload.archivedUrl, '404',
      'Not proof the account exists now or who controlled it.', 'denominator unknown'];
    for (const key of ['payload', 'exported', 'roundtrip', 'capture', 'card', 'csv', 'markdown']) {
      const text = typeof rendered[key] === 'string' ? rendered[key] : JSON.stringify(rendered[key]);
      for (const value of expected) assert.ok(text.includes(value), `${status}: ${key}: ${value}`);
    }
    assert.equal(rendered.exported.status, status);
    assert.equal(rendered.exported.archiveClues[0].verdictContribution, 'none');
    assert.equal(JSON.stringify(result), before);
    assert.ok(rendered.card.includes(`href="${originalUrl}"`));
    assert.ok(rendered.card.includes(`href="${archive.payload.archivedUrl}"`));
  }
  for (const timestamp of [undefined, '2021-02-03T04:05:06.000Z']) {
    const clues = parseIndexedResults([{ url: 'https://x.com/alice/status/123',
      snippet: 'Posted by @alice', ...(timestamp ? { captureDate: timestamp } : {}) }],
    { handle: 'alice', sourceId: 'X', observedAt: queryDate, source: 'X',
      engine: 'bing', sourceUrl: 'https://www.bing.com/search?q=alice', profileUrl: originalUrl });
    const rendered = surfaces(sandbox, fixture({ traceClues: clues }));
    for (const key of ['payload', 'exported', 'roundtrip', 'capture', 'card', 'csv', 'markdown']) {
      const text = typeof rendered[key] === 'string' ? rendered[key] : JSON.stringify(rendered[key]);
      for (const value of ['indexed_authored', 'Bing', timestamp || 'capture date not stated by source',
        queryDate, 'page age unknown', originalUrl, 'https://x.com/alice/status/123',
        'index-only, incomplete', 'denominator unknown', 'Not proof the account exists now or who controlled it.']) {
        assert.ok(text.includes(value), `${key}: ${value}`);
      }
    }
  }
});

test('not checked, no result and unavailable are different persisted states', () => {
  const sandbox = context();
  for (const [checks, expected] of [
    [[], 'archive traces not checked'],
    [[{ source: 'Wayback CDX', status: 'complete', queryDate }], 'Absence of a capture is not proof the account never existed.'],
    [[{ source: 'bing', status: 'unavailable', queryDate }], 'Unavailable does not mean no trace exists.'],
  ]) {
    const rendered = surfaces(sandbox, fixture({ archiveTrace: { checks } }));
    for (const key of ['payload', 'exported', 'roundtrip', 'capture', 'card', 'csv', 'markdown']) {
      const text = typeof rendered[key] === 'string' ? rendered[key] : JSON.stringify(rendered[key]);
      assert.ok(text.includes(expected), key);
      if (checks.length) assert.ok(text.includes(queryDate), key);
    }
  }
});

test('full archive and index lanes survive case-file parsing without dropping either lane', () => {
  const sandbox = context();
  const archiveClues = parseCdx([['timestamp', 'original'], ...Array.from({ length: 20 }, (_, i) =>
    [`202001${String(i + 1).padStart(2, '0')}030405`, originalUrl])],
  { profileUrl: originalUrl, handle: 'alice', sourceId: 'X', observedAt: queryDate });
  const traceClues = parseIndexedResults([{ url: 'https://x.com/search?q=alice', snippet: 'A mention of @alice' }],
    { handle: 'alice', sourceId: 'X', observedAt: queryDate, source: 'X',
      engine: 'bing', sourceUrl: 'https://www.bing.com/search?q=alice', profileUrl: originalUrl });
  const rendered = surfaces(sandbox, fixture({ archiveClues, traceClues }));
  assert.equal(rendered.exported.archiveTrace.items.length, 21);
  const bundle = { bundleVersion: 1, schemaVersion: 1, evidenceSchemaVersion: 2,
    generatedAt: queryDate, pins: [rendered.exported], captures: [rendered.capture] };
  const parsed = sandbox.parseCaseBundle(JSON.stringify(bundle));
  assert.equal(parsed.pins[0].archiveTrace.items.length, 21);
  assert.equal(parsed.captures[0].archiveTrace.items.length, 21);
  assert.equal(parsed.pins[0].archiveTrace.items[20].kind, 'indexed_mention');
});

test('free-capture UI persists actual network failures and metadata-only reasons', async () => {
  const sandbox = context();
  sandbox.fixture = fixture({ captureEmptyReason: { code: 'no_fields_matched' } });
  vm.runInContext(`pinnedItems.push(fixture); results.push({ ...fixture });
    pinStore.putPin = async () => ({ ok: true });
    pinStore.putCapture = async () => ({ ok: true });
    updateNotepad = () => {};`, sandbox);
  sandbox.document.querySelectorAll = () => [];
  sandbox.fetch = async () => { throw new Error('network unavailable'); };
  await sandbox.captureFreePin(0, { disabled: false });
  assert.equal(vm.runInContext('pinnedItems[0].captureEmptyReason.code', sandbox), 'fetch_error');
  assert.equal(vm.runInContext('results[0].captureEmptyReason.code', sandbox), 'fetch_error');
  sandbox.fetch = async () => ({ ok: true, json: async () => ({
    ok: true, metadata: { title: 'Page metadata' }, captureEmptyReason: { code: 'metadata_only' },
  }) });
  await sandbox.captureFreePin(0, { disabled: false });
  assert.equal(vm.runInContext('pinnedItems[0].captureEmptyReason.code', sandbox), 'metadata_only');
  assert.equal(vm.runInContext('captures[fixture.url].captureEmptyReason.code', sandbox), 'metadata_only');
  assert.equal(vm.runInContext('results[0].captureEmptyReason.code', sandbox), 'metadata_only');
  sandbox.fixture.status = 'not_found';
  const rendered = surfaces(sandbox, sandbox.fixture);
  for (const key of ['payload', 'exported', 'roundtrip', 'card', 'csv', 'markdown']) {
    const text = typeof rendered[key] === 'string' ? rendered[key] : JSON.stringify(rendered[key]);
    assert.ok(text.includes(REASON_MESSAGES.metadata_only), key);
  }
  assert.equal(rendered.exported.status, 'not_found');
});

test('new presentation copy has no identity-ranking language; production stays unchanged', () => {
  const sandbox = context();
  const rendered = surfaces(sandbox, fixture());
  for (const message of [...Object.values(REASON_MESSAGES), rendered.markdown]) {
    assert.doesNotMatch(message, /same person|score|likelihood/i);
  }
  vm.runInContext('captureHonestyEnabled = false', sandbox);
  assert.equal(Object.keys(sandbox.captureHonestyFields(fixture())).length, 0);
});
