'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCdx, parseIndexedResults, publicProfileUrl, MAX_CAPTURES } = require('../lib/trace-clues');
const { CLUE_SCHEMA_VERSION, createClue, assessCluePromotion } = require('../lib/clues');
const { cdxUrl, fetchCdx } = require('../lib/routes/trace-archive');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { verdictProjection } = require('../lib/evidence-envelope');

const observedAt = '2026-12-25T00:00:00.000Z';
const context = { profileUrl: 'https://example.com/alice', handle: 'alice', sourceId: 'example', observedAt };

test('CDX parser accepts only dated captures of the exact URL and keeps capture status', () => {
  const rows = [
    ['timestamp', 'original', 'statuscode'],
    ['20200102030405', context.profileUrl, '404'],
    ['20210230030405', context.profileUrl, '200'],
    ['20200102030405', 'https://example.com/alice2', '200'],
  ];
  const clues = parseCdx(rows, context);
  assert.equal(clues.length, 1);
  const clue = clues[0];
  assert.equal(clue.kind, 'archived_snapshot');
  assert.equal(clue.verdictContribution, 'none');
  assert.equal(clue.payload.timestamp, '2020-01-02T03:04:05.000Z');
  assert.equal(clue.payload.captureStatus, '404');
  assert.match(clue.payload.label, /not current state/);
  assert.match(clue.payload.label, /archived trace only/);
  assert.equal(clue.payload.coverage, 'denominator unknown');
  assert.deepEqual(createClue(clue), clue);
  assert.equal(assessCluePromotion(clue).eligible, false);
  assert.equal(parseCdx([rows[0], ...Array(MAX_CAPTURES + 2).fill(rows[1])], context).length, MAX_CAPTURES);
});

test('404/410 archive captures disclose captured status without asserting deletion', () => {
  const rows = [
    ['timestamp', 'original', 'statuscode'],
    ['20240203040506', context.profileUrl, '404'],
    ['20240203040507', context.profileUrl, '410'],
  ];
  const clues = parseCdx(rows, context);
  assert.equal(clues.length, 2);
  assert.match(clues[0].payload.label, /HTTP 404, not proof of account deletion/);
  assert.match(clues[1].payload.label, /HTTP 410, not proof of account deletion/);
});

test('indexed explicit author and mentions are distinct and disclose unknown denominator', () => {
  const clues = parseIndexedResults([
    { url: 'https://x.com/alice/status/1', author: '@alice', snippet: 'alice posted' },
    { url: 'https://reddit.com/r/test/1', snippet: 'Hello @alice' },
    { url: 'https://example.com/no', snippet: 'alice2' },
  ], { handle: 'alice', sourceId: 'example', observedAt, source: 'example index',
    sourceUrl: 'https://example.com/search' });
  assert.deepEqual(clues.map(c => c.kind), ['indexed_authored', 'indexed_mention']);
  assert.ok(clues.every(c => c.verdictContribution === 'none' && /denominator unknown/.test(c.payload.coverage)));
  assert.ok(clues.every(c => /index-only, incomplete/.test(c.payload.label) && /excerpt/.test(c.payload.label)));
  assert.equal(parseIndexedResults([{ url: 'https://external.example/post', snippet: 'hello @alice' }],
    { handle: 'alice', sourceId: 'example', observedAt, source: 'X', sourceUrl: 'https://x.com/search',
      sourceDomain: 'x.com' }).length, 0);
});

test('trace provenance hashes observed source material and labels unavailable provenance', () => {
  const header = ['timestamp', 'original', 'statuscode'];
  const row = ['20200102030405', context.profileUrl, '200'];
  const archive = rows => parseCdx([header, rows], context)[0];
  const indexedContext = { handle: 'alice', sourceId: 'example', observedAt,
    source: 'index', sourceUrl: 'https://example.com/search' };
  const item = { url: 'https://example.com/post', title: 'Alice', snippet: 'hello @alice' };
  const indexed = result => parseIndexedResults([result], indexedContext)[0];
  for (const [first, repeated, changed] of [
    [archive(row), archive([...row]), archive([row[0], row[1], '404'])],
    [indexed(item), indexed({ ...item }), indexed({ ...item, title: 'Alice changed' })],
  ]) {
    assert.match(first.provenance.evidenceHash, /^[a-f0-9]{64}$/);
    assert.equal(first.provenance.evidenceHash, repeated.provenance.evidenceHash);
    assert.notEqual(first.provenance.evidenceHash, changed.provenance.evidenceHash);
    assert.equal(first.schemaVersion, CLUE_SCHEMA_VERSION);
    assert.equal(first.provenance.classifierVersion, 'unknown');
    assert.equal(first.provenance.catalogueHash, 'unknown');
    assert.equal(first.verdictContribution, 'none');
  }
});

test('profile targets reject credentials, internal hosts, ports and fragments', () => {
  for (const url of ['http://example.com/a', 'https://user@example.com/a', 'https://127.0.0.1/a',
    'https://8.8.8.8/a', 'https://internal.local/a', 'https://example.com:444/a', 'https://example.com/a#x',
    'https://example.com/a?token=private']) {
    assert.equal(publicProfileUrl(url), null);
  }
});

test('CDX requests have exact authority, bounded results and reject redirects', async t => {
  const url = new URL(cdxUrl(context.profileUrl));
  assert.equal(url.host, 'web.archive.org');
  assert.equal(url.searchParams.get('matchType'), 'exact');
  assert.equal(Number(url.searchParams.get('limit')), MAX_CAPTURES);
  assert.equal(url.searchParams.get('url'), context.profileUrl);
  await assert.rejects(fetchCdx('https://web.archive.org.evil.test/cdx/search/cdx', new AbortController().signal));
  t.mock.method(https, 'get', (target, options, callback) => {
    assert.equal(target.host, 'web.archive.org');
    assert.equal(typeof options.lookup, 'function');
    const request = new EventEmitter();
    request.destroy = () => {};
    queueMicrotask(() => {
      const response = new EventEmitter();
      response.statusCode = 302;
      response.destroy = () => {};
      callback(response);
    });
    return request;
  });
  await assert.rejects(fetchCdx(url.href, new AbortController().signal));
});

test('CDX empty bodies are checked empty and timeout remains distinct', async t => {
  let mode = 'empty';
  t.mock.method(https, 'get', (target, options, callback) => {
    assert.equal(options.headers['User-Agent'], 'PROBE (+https://usernameprobe.com)');
    const request = new EventEmitter();
    request.destroy = () => {};
    if (mode === 'empty') queueMicrotask(() => {
      const response = new EventEmitter();
      Object.assign(response, { statusCode: 200, complete: true, destroy() {} });
      callback(response);
      response.emit('data', Buffer.from(' \n'));
      response.emit('end');
    });
    return request;
  });
  assert.deepEqual(await fetchCdx(cdxUrl(context.profileUrl), new AbortController().signal), []);
  mode = 'timeout';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = fetchCdx(cdxUrl(context.profileUrl), new AbortController().signal);
  t.mock.timers.tick(5000);
  await assert.rejects(pending, { code: 'timeout' });
});

test('archive clues round-trip through the case allowlist, rejecting substituted links', () => {
  const source = fs.readFileSync(require.resolve('../client/analyst-core.js'), 'utf8');
  const start = source.indexOf('function safeTraceUrl(');
  const end = source.indexOf('\nfunction exportResult(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = vm.createContext({ Date, URL,
    isIsoTimestamp: value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
    safeCaseUrl: value => value.startsWith('https://') ? value : '#',
    stripControls: value => value });
  vm.runInContext(source.slice(start, end), sandbox);
  const [clue] = parseCdx([['timestamp', 'original'], ['20200102030405', context.profileUrl]], context);
  const clean = sandbox.sanitiseArchiveClues([clue], context.profileUrl);
  assert.equal(clean.length, 1);
  assert.equal(clean[0].payload.archivedUrl, clue.payload.archivedUrl);
  assert.equal(clean[0].verdictContribution, 'none');
  const hostile = structuredClone(clue);
  hostile.payload.archivedUrl = 'https://evil.example/';
  assert.equal(sandbox.sanitiseArchiveClues([hostile], context.profileUrl).length, 0);
  assert.equal(sandbox.sanitiseArchiveClues([clue], 'https://example.com/other').length, 0);
});

test('indexed activity clues retain provenance but reject hostile imported result URLs', () => {
  const source = fs.readFileSync(require.resolve('../client/analyst-core.js'), 'utf8');
  const start = source.indexOf('function safeTraceUrl(');
  const end = source.indexOf('\nfunction exportResult(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = vm.createContext({ Date, URL,
    isIsoTimestamp: value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
    safeCaseUrl: value => value.startsWith('https://') ? value : '#',
    stripControls: value => value });
  vm.runInContext(source.slice(start, end), sandbox);
  const [clue] = parseIndexedResults([{ url: 'https://x.com/alice/status/123',
    title: 'Alice on X', snippet: 'Posted by @alice — snippet only' }],
  { handle: 'alice', sourceId: 'x', observedAt, source: 'X', sourceUrl: 'https://www.google.com/search?q=x' });
  assert.equal(clue.kind, 'indexed_authored');
  assert.equal(sandbox.sanitiseTraceClues([clue]).length, 1);
  const hostile = structuredClone(clue);
  hostile.payload.url = 'https://127.0.0.1/admin';
  assert.equal(sandbox.sanitiseTraceClues([hostile]).length, 0);
  hostile.payload.url = 'https://x.com/alice/status/123';
  hostile.provenance.sourceUrl = 'javascript:alert(1)';
  assert.equal(sandbox.sanitiseTraceClues([hostile]).length, 0);
});

test('archive and index clues do not change any verdict projection', () => {
  const [archive] = parseCdx([['timestamp', 'original'], ['20200102030405', context.profileUrl]], context);
  const [indexed] = parseIndexedResults([{ url: 'https://example.com/post', snippet: 'hello @alice' }],
    { handle: 'alice', sourceId: 'example', observedAt, source: 'index', sourceUrl: 'https://example.com/search' });
  for (const status of ['found', 'not_found', 'unknown', 'blocked']) {
    const result = { status, confidence: 0.5, reasonCodes: ['fixture'], evidence: { checkedAt: observedAt } };
    assert.equal(JSON.stringify(verdictProjection({ ...result, clues: [archive, indexed] })),
      JSON.stringify(verdictProjection(result)));
  }
});
