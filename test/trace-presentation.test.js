'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { traceFields, traceCheckMessage } = require('../lib/trace-presentation');
const { parseCdx, parseIndexedResults } = require('../lib/trace-clues');
const { createClue } = require('../lib/clues');
const { indexedTarget, createIndexedSearch } = require('../lib/indexed-search');

const profileUrl = 'https://x.com/Alice/';
const observedAt = '2026-12-25T00:00:00.000Z';

test('archive presentation preserves capture, query and exact URLs without implying account state', () => {
  const [clue] = parseCdx([['timestamp', 'original', 'statuscode'], ['20200102030405', profileUrl, '404']],
    { profileUrl, handle: 'Alice', sourceId: 'X', observedAt });
  const fields = clue.payload.presentation;
  assert.equal(fields.kind, 'archived_snapshot');
  assert.equal(fields.verdictContribution, 'none');
  assert.equal(fields.source, 'Wayback CDX');
  assert.equal(fields.captureDate, '2020-01-02T03:04:05.000Z');
  assert.equal(fields.queryDate, observedAt);
  assert.equal(fields.queryUrl, clue.provenance.sourceUrl);
  assert.equal(fields.sourceReportedDate, null);
  assert.equal(fields.pageAge, 'page age unknown');
  assert.equal(fields.originalUrl, profileUrl);
  assert.equal(fields.traceUrl, clue.payload.archivedUrl);
  assert.equal(fields.captureStatus, '404');
  assert.equal(fields.label, 'Archived/indexed trace — page as captured on 2020-01-02T03:04:05.000Z, not current state. Not proof the account exists now or who controlled it.');
  assert.match(fields.reuseCaveat, /reused/);
  assert.equal(clue.verdictContribution, 'none');
  assert.deepEqual(createClue(clue), clue);
});

test('indexed presentation distinguishes capture date from source-reported timestamp', () => {
  const result = { url: 'https://x.com/Alice/status/123', snippet: 'Posted by @Alice',
    timestamp: '2021-01-01T00:00:00.000Z' };
  const context = { handle: 'Alice', sourceId: 'X', source: 'X', observedAt,
    sourceUrl: 'https://www.bing.com/search?q=Alice', profileUrl, engine: 'bing' };
  const [clue] = parseIndexedResults([result], context);
  assert.equal(clue.payload.engine, 'bing');
  assert.equal(clue.payload.originalUrl, profileUrl);
  assert.equal(clue.payload.timestamp, result.timestamp);
  assert.equal(clue.payload.presentation.captureDate, 'capture date not stated by source');
  assert.equal(clue.payload.presentation.sourceReportedDate, result.timestamp);
  assert.equal(clue.payload.presentation.queryUrl, context.sourceUrl);
  assert.equal(clue.payload.presentation.pageAge, 'page age unknown');
  assert.equal(clue.payload.presentation.source, 'Bing');
  assert.equal(clue.payload.presentation.verdictContribution, 'none');
  assert.equal(clue.payload.presentation.originalUrl, profileUrl);
  assert.equal(clue.payload.presentation.traceUrl, result.url);
  assert.match(clue.payload.presentation.coverage, /index-only, incomplete.*denominator unknown/);
  assert.equal(clue.payload.presentation.queryDate, observedAt);
  assert.equal(clue.verdictContribution, 'none');
  assert.deepEqual(createClue(clue), clue);
  const legacy = structuredClone(clue);
  delete legacy.payload.engine;
  delete legacy.payload.originalUrl;
  delete legacy.payload.presentation;
  assert.equal(createClue(legacy).id, clue.id);
  const [known] = parseIndexedResults([result], { ...context, total: 14 });
  assert.match(known.payload.presentation.coverage, /index total 14/);
  const [captured] = parseIndexedResults([{ ...result, captureDate: '2022-03-04T05:06:07Z' }], context);
  assert.equal(captured.payload.captureDate, '2022-03-04T05:06:07.000Z');
  assert.equal(captured.payload.presentation.captureDate, captured.payload.captureDate);
  assert.equal(captured.payload.presentation.sourceReportedDate, result.timestamp);
  assert.equal(captured.id, clue.id);
  assert.deepEqual(createClue(captured), captured);
  const [invalid] = parseIndexedResults([{ ...result, captureDate: 'not a date' }], context);
  assert.equal(invalid.payload.captureDate, undefined);
  assert.equal(invalid.payload.presentation.captureDate, 'capture date not stated by source');
});

test('engine inference is restricted to known hosts, and missing values stay unknown', () => {
  const clue = { kind: 'indexed_mention', payload: { source: 'Instagram', url: 'https://example.com/post' },
    provenance: { sourceUrl: 'https://www.google.com/search?q=a', observedAt } };
  assert.equal(traceFields(clue, profileUrl).source, 'Google');
  assert.equal(traceFields(clue, profileUrl).originalUrl, profileUrl);
  assert.equal(traceFields(clue).originalUrl, null);
  assert.equal(traceFields(clue).captureDate, 'capture date not stated by source');
  assert.match(traceFields(clue).coverage, /denominator unknown/);
  clue.provenance.sourceUrl = 'https://google.com.evil.example/search';
  assert.equal(traceFields(clue).source, 'search engine not stated by source');
  clue.payload.engine = 'ddg';
  assert.equal(traceFields(clue).source, 'DuckDuckGo');
});

test('browser global matches Node export', () => {
  const sandbox = { URL };
  vm.runInNewContext(fs.readFileSync(require.resolve('../lib/trace-presentation'), 'utf8'), sandbox);
  const clue = { kind: 'indexed_mention', payload: {}, provenance: {} };
  assert.equal(JSON.stringify(sandbox.TracePresentation.traceFields(clue, profileUrl)),
    JSON.stringify(traceFields(clue, profileUrl)));
  assert.equal(sandbox.TracePresentation.traceCheckMessage([], false), traceCheckMessage([], false));
});

test('check messages distinguish absent, unavailable, empty and stored traces', () => {
  const complete = { source: 'Wayback CDX', status: 'complete', queryDate: observedAt };
  const unavailable = { source: 'Bing', status: 'unavailable', queryDate: observedAt };
  assert.equal(traceCheckMessage([], false), 'archive traces not checked');
  assert.match(traceCheckMessage([], true), /Live state not rechecked/);
  assert.match(traceCheckMessage([complete], false), /No archived\/indexed trace found.*not proof/);
  assert.equal(traceCheckMessage([complete], true), `Checked Wayback CDX on ${observedAt}.`);
  assert.match(traceCheckMessage([unavailable], false), /Unavailable does not mean no trace exists/);
  assert.equal(traceCheckMessage([complete, unavailable], true),
    `Checked Wayback CDX on ${observedAt}. Archive/index lookup unavailable — Bing, query date ${observedAt}. Unavailable does not mean no trace exists.`);
});

test('selected indexed search carries the validated profile and configured engine into its clues', async () => {
  const target = indexedTarget(new URLSearchParams({ target: 'Alice', sourceId: 'X (Twitter)',
    site: 'x.com', profileUrl, pinStatus: 'found' }));
  for (const provider of ['brave', 'exa']) {
    const item = { url: 'https://x.com/Alice/status/123', description: 'Posted by @Alice', highlights: ['Posted by @Alice'] };
    const search = createIndexedSearch({ now: () => Date.parse(observedAt), suppression: () => false,
      config: () => ({ enabled: true, provider, braveKey: 'fixture', exaKey: 'fixture' }),
      request: async () => ({ status: 200, body: JSON.stringify(provider === 'brave'
        ? { web: { results: [item] } } : { results: [item] }) }) });
    const [clue] = await search(target);
    assert.equal(clue.payload.presentation.originalUrl, profileUrl);
    assert.equal(clue.payload.presentation.source, provider === 'brave' ? 'Brave' : 'Exa');
    assert.equal(clue.verdictContribution, 'none');
  }
});
