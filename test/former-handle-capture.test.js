'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { withProfile } = require('../lib/probe-engine');
const { verdictProjection } = require('../lib/evidence-envelope');

const site = { name: 'Fixture source', sourceId: 'fixture-source', url: 'https://example.test/users/{}' };
const url = 'https://example.test/users/alice';
const found = { status: 'found', confidence: 0.8, reasonCodes: ['fixture_found'],
  evidence: { evidenceHash: 'synthetic-evidence' }, url };
const json = value => JSON.stringify(value);

test('identity-matched, explicitly named former handles carry dates and complete provenance without verdict changes', () => {
  const body = json({ account: { username: 'alice', previousUsername: '  OldAlice ',
    usernameHistory: [{ username: 'EarlierAlice', changedAt: '2024-01-02T00:00:00.000Z' }] } });
  const result = withProfile(found, site, 'alice', body, 'application/json', url);
  const clues = result.clues;
  assert.deepEqual(clues.map(clue => clue.payload.formerHandle), ['OldAlice', 'EarlierAlice']);
  assert.equal(clues[0].payload.fieldPath, 'account.previousUsername');
  assert.equal(clues[0].payload.sourceName, site.name);
  assert.equal(clues[0].payload.profileUrl, url);
  assert.equal(clues[0].payload.proofLevel, 'snippet_only');
  assert.equal(clues[0].verdictContribution, 'none');
  assert.equal(clues[1].payload.changedAt, '2024-01-02T00:00:00.000Z');
  assert.equal(clues[0].provenance.sourceUrl, url);
  assert.ok(Number.isFinite(Date.parse(clues[0].provenance.observedAt)));
  assert.equal(clues[0].provenance.extractionMethod, 'profile_body:account.previousUsername');
  assert.deepEqual(verdictProjection(result), verdictProjection(found));
});

test('former handles are absent on identity mismatch and non-found results', () => {
  const body = json({ username: 'bob', previousUsername: 'old-bob' });
  assert.equal(withProfile(found, site, 'alice', body, 'application/json', url).clues, undefined);
  for (const status of ['not_found', 'unknown', 'blocked']) {
    const result = { ...found, status };
    assert.strictEqual(withProfile(result, site, 'alice',
      json({ username: 'alice', previousUsername: 'old-alice' }), 'application/json', url), result);
  }
});

test('normalization drops current, empty, whitespace and duplicate names and caps at ten', () => {
  const result = withProfile(found, site, 'alice', json({ username: 'alice',
    previousUsername: ' ALICE ',
    usernameHistory: ['  ', 'old-one', 'OLD-ONE', ...Array.from({ length: 12 }, (_, i) => `old-${i + 2}`)] }),
  'application/json', url);
  assert.deepEqual(result.clues.map(clue => clue.payload.formerHandle),
    ['old-one', 'old-2', 'old-3', 'old-4', 'old-5', 'old-6', 'old-7', 'old-8', 'old-9', 'old-10']);
});

test('ambiguous name fields, unlabeled values, and undated records do not become inferred names or dates', () => {
  const result = withProfile(found, site, 'alice', json({ username: 'alice',
    formerName: 'AmbiguousDisplayName', displayName: 'Different Name', bio: 'formerly @bio-name',
    previousUsername: 'old-alice' }), 'application/json', url);
  assert.deepEqual(result.clues.map(clue => clue.payload.formerHandle), ['old-alice']);
  assert.equal(result.clues[0].payload.firstSeen, undefined);
  assert.equal(result.clues[0].payload.superseded, undefined);
  assert.equal(result.clues[0].payload.changedAt, undefined);
});
