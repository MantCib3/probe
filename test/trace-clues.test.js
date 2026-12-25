'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCdx, parseIndexedResults, publicProfileUrl, MAX_CAPTURES } = require('../lib/trace-clues');
const { createClue, assessCluePromotion } = require('../lib/clues');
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
  assert.equal(clue.payload.coverage, 'denominator unknown');
  assert.deepEqual(createClue(clue), clue);
  assert.equal(assessCluePromotion(clue).eligible, false);
  assert.equal(parseCdx([rows[0], ...Array(MAX_CAPTURES + 2).fill(rows[1])], context).length, MAX_CAPTURES);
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

test('archive clues round-trip through the case allowlist, rejecting substituted links', () => {
  const source = fs.readFileSync(require.resolve('../client/analyst-core.js'), 'utf8');
  const start = source.indexOf('function sanitiseArchiveClues(');
  const end = source.indexOf('\nfunction exportResult(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = vm.createContext({ Date,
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
