'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CLUES, createIndexedActivityParser, INTEGRATION_CONTRACT } = require('../lib/indexed-activity');

const parse = createIndexedActivityParser({ indexedOrigins: ['https://archive.example'],
  suppression: () => false });
const target = { optIn: true, platform: 'instagram', sourceId: 'Instagram', username: 'Alice',
  profileUrl: 'https://www.instagram.com/Alice/', observedAt: '2026-12-25T10:01:00Z' };
const indexed = (overrides = {}) => ({
  visibility: 'public', kind: 'post', acquisitionClass: 'indexed',
  attribution: { relationship: 'author', handle: 'Alice', profileUrl: target.profileUrl },
  permalink: 'https://www.instagram.com/p/ABC123/',
  sourceUrl: 'https://archive.example/observation/1',
  observedAt: '2026-12-25T10:00:00Z', timestamp: '2026-12-24T10:00:00Z',
  ...overrides,
});

test('fixture-backed structured observations retain provenance, attribution and acquisition without claiming a verdict', () => {
  const first = indexed({ acquisitionClass: 'first-party', sourceUrl: 'https://www.instagram.com/p/DEF456/',
    permalink: 'https://www.instagram.com/p/DEF456/' });
  const archive = indexed({ acquisitionClass: 'public-archive',
    permalink: 'https://www.instagram.com/p/GHI789/' });
  const result = parse(target, [indexed(), first, archive]);
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].acquisitionClass, 'indexed');
  assert.equal(result.items[1].acquisitionClass, 'first-party');
  assert.equal(result.items[2].acquisitionClass, 'public-archive');
  assert.equal(result.items[0].clue.payload.authorMarker, 'Alice');
  assert.equal(result.items[0].clue.provenance.sourceUrl, 'https://archive.example/observation/1');
  assert.equal(result.items[1].clue.provenance.extractionMethod, 'trusted_first_party_observation');
  assert.equal(result.items[2].clue.provenance.extractionMethod, 'trusted_public_archive_observation');
  assert.ok(result.items.every(item => item.clue.epistemicState === 'extracted' &&
    item.clue.vettingState === 'unvetted' && item.clue.verdictContribution === 'none'));
  assert.equal(result.observedAt, '2026-12-25T10:01:00.000Z');
  assert.deepEqual(result.coverage, { label: 'Public/indexed only, never all', returned: 3, total: null, denominator: 'unknown' });
  for (const item of result.items) {
    assert.equal(item.tier, 'B');
    assert.equal(item.source, 'Instagram');
    assert.deepEqual(item.provenance, { source: 'Instagram', url: item.permalink,
      observedAt: '2026-12-25T10:00:00.000Z', tier: 'B', epistemicState: 'extracted',
      acquisitionClass: item.acquisitionClass, coverage: result.coverage });
  }
  assert.match(INTEGRATION_CONTRACT.limitation, /No live search adapter/);
});

test('opt-in, source identity and suppression are required before processing', () => {
  for (const change of [{ optIn: false }, { optIn: 'true' }, { sourceId: 'Other' },
    { username: 'Alice/other' }, { profileUrl: 'https://instagram.com/Alice/' },
    { profileUrl: 'https://www.instagram.com/Alice/?foo=1' }, { platform: 'toString' },
    { observedAt: null }]) {
    assert.throws(() => parse({ ...target, ...change }, [indexed()]), /Unavailable/);
  }
  const denied = createIndexedActivityParser({ suppression: () => true });
  assert.throws(() => denied(target, [indexed()]), /Unavailable/);
  const failed = createIndexedActivityParser({ suppression: () => { throw new Error('unavailable'); } });
  assert.throws(() => failed(target, [indexed()]), /unavailable/);
  let checks = 0;
  const changed = createIndexedActivityParser({ indexedOrigins: ['https://archive.example'],
    suppression: () => ++checks === 2 });
  assert.throws(() => changed(target, [indexed()]), /Unavailable/);
});

test('indexed parser preserves distinct internal failure codes', () => {
  assert.throws(() => parse({ ...target, username: '' }, []), { code: 'missing_identity' });
  assert.throws(() => parse({ ...target, profileUrl: 'https://other.example/Alice' }, []), { code: 'denied_host' });
  assert.throws(() => parse(target, null), { code: 'malformed_body' });
  assert.throws(() => parse(target, Array(251)), { code: 'budget_exhausted' });
  const denied = createIndexedActivityParser({ suppression: () => true });
  assert.throws(() => denied(target, []), { code: 'suppressed' });
});

test('dork snippets, mentions, private or conflicting authorship cannot become clues', () => {
  const rows = [
    { title: 'Alice post', snippet: 'Alice said something', url: 'https://www.instagram.com/p/ABC123/' },
    indexed({ visibility: undefined }),
    indexed({ visibility: 'private' }), indexed({ deleted: true }), indexed({ hidden: true }),
    indexed({ private: true }), indexed({ attribution: undefined }),
    indexed({ attribution: { relationship: 'mentioned', handle: 'Alice', profileUrl: target.profileUrl } }),
    indexed({ attribution: { relationship: 'author', handle: 'Mallory', profileUrl: target.profileUrl } }),
    indexed({ attribution: { relationship: 'author', handle: 'Alice',
      profileUrl: 'https://www.instagram.com/Mallory/' } }),
    indexed({ kind: 'like' }), indexed({ timestamp: 'yesterday' }), indexed({ timestamp: null }),
    indexed({ observedAt: null }),
  ];
  assert.deepEqual(parse(target, rows).items, []);
});

test('exact authorities, permissible paths, trusted source and no redirects are required', () => {
  const rejected = [
    indexed({ permalink: 'https://www.instagram.com.evil.example/p/ABC/' }),
    indexed({ permalink: 'https://www.instagram.com@evil.example/p/ABC/' }),
    indexed({ permalink: 'http://www.instagram.com/p/ABC/' }),
    indexed({ permalink: 'https://www.instagram.com:444/p/ABC/' }),
    indexed({ permalink: 'https://www.instagram.com/p/ABC/#frag' }),
    indexed({ permalink: 'https://www.instagram.com/p/ABC/?redirect=elsewhere' }),
    indexed({ sourceUrl: 'https://archive.example.evil.example/observation/1' }),
    indexed({ sourceUrl: 'https://archive.example:444/observation/1' }),
    indexed({ sourceUrl: 'https://127.0.0.1/observation/1' }),
    indexed({ sourceUrl: 'https://forum.breastcancernow.org/observation/1' }),
    indexed({ acquisitionClass: 'first-party' }),
  ];
  assert.deepEqual(parse(target, rejected).items, []);
  for (const origin of ['http://archive.example', 'https://archive.example/path',
    'https://127.0.0.1', 'https://user@archive.example', 'https://archive.example:444']) {
    assert.throws(() => createIndexedActivityParser({ indexedOrigins: [origin] }));
  }
});

test('comments require explicit attribution and comment permalink; X status author must match', () => {
  const comment = indexed({ kind: 'comment', permalink: 'https://www.instagram.com/p/ABC/?comment_id=123' });
  assert.equal(parse(target, [comment]).items.length, 1);
  for (const permalink of ['https://www.instagram.com/p/ABC/', 'https://www.instagram.com/p/ABC/?comment_id=',
    'https://www.instagram.com/p/ABC/?comment_id=1&comment_id=2']) {
    assert.equal(parse(target, [{ ...comment, permalink }]).items.length, 0);
  }
  const x = { optIn: true, platform: 'x', sourceId: 'X (Twitter)', username: 'Alice',
    profileUrl: 'https://x.com/Alice', observedAt: '2026-12-25T10:01:00Z' };
  const post = indexed({ attribution: { relationship: 'author', handle: 'alice', profileUrl: 'https://x.com/alice' },
    permalink: 'https://x.com/Alice/status/123' });
  assert.equal(parse(x, [post]).items.length, 1);
  assert.equal(parse(x, [{ ...post, permalink: 'https://x.com/Mallory/status/123' }]).items.length, 0);
  assert.equal(parse(x, [{ ...post, permalink: 'https://twitter.com/Alice/status/123' }]).items.length, 0);
});

test('deduplicates and caps results, rejects oversized batches and omits arbitrary text', () => {
  const rows = Array.from({ length: 40 }, (_, i) =>
    indexed({ permalink: `https://www.instagram.com/p/post${i}/`, excerpt: '<script>private</script>' }));
  const result = parse(target, [rows[0], ...rows]);
  assert.equal(result.items.length, MAX_CLUES);
  assert.equal(new Set(result.items.map(item => item.permalink)).size, MAX_CLUES);
  assert.doesNotMatch(JSON.stringify(result), /private|script/);
  assert.throws(() => parse(target, Array(251).fill(indexed())), /Unavailable/);
});

test('deduplicates equivalent permalinks and rejects normalized or ambiguous URLs', () => {
  const rows = [
    indexed({ permalink: 'https://www.instagram.com/p/ABC/' }),
    indexed({ permalink: 'https://www.instagram.com/p/ABC' }),
    indexed({ permalink: 'https://www.instagram.com/other/../p/DEF/' }),
    indexed({ permalink: 'https://www.instagram.com/p/DEF/?' }),
    indexed({ permalink: 'https://www.instagram.com:443/p/DEF/' }),
    indexed({ permalink: 'https://www.instagram.com/p/%44EF/' }),
    indexed({ kind: 'comment', permalink: 'https://www.instagram.com/p/ABC/?comment_id=%31' }),
    indexed({ kind: 'comment', permalink: 'https://www.instagram.com/p/ABC/?comment_id=1' }),
  ];
  const result = parse(target, rows);
  assert.equal(result.items.length, 2);
  assert.equal(result.coverage.returned, 2);
  assert.equal(result.coverage.denominator, 'unknown');
  const x = { optIn: true, platform: 'x', sourceId: 'X (Twitter)', username: 'Alice',
    profileUrl: 'https://x.com/Alice', observedAt: target.observedAt };
  const post = indexed({ attribution: { relationship: 'author', handle: 'Alice', profileUrl: x.profileUrl },
    permalink: 'https://x.com/Alice/status/123/' });
  assert.equal(parse(x, [post, { ...post, permalink: 'https://x.com/alice/status/123' }]).items.length, 1);
});
