'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createClue, assessCluePromotion, CLUE_KINDS } = require('../lib/clues');
const { stripClues, verdictProjection } = require('../lib/evidence-envelope');

const base = {
  epistemicState: 'observed', target: { handle: 'alice', sourceId: 'site' },
  provenance: { sourceUrl: 'https://example.test/a', observedAt: '2026-01-01T00:00:00Z',
    extractionMethod: 'fixture', sourceTier: 'first_party_public' },
};
const payloads = {
  former_username: { formerHandle: 'old', proofLevel: 'F1' },
  account_state: { state: 'deleted', marker: 'removed' },
  activity_trace: { activity: 'authored', authorMarker: 'alice', timestamp: '2026-01-01T00:00:00Z', corroborationUrl: 'https://other.test/a' },
  handle_lead: { leadHandle: 'alice2' },
  profile_link: { linkUrl: 'https://other.test/a', linkedHandle: 'alice', linkedSourceId: 'other' },
  shared_link: { linkUrl: 'https://other.test/a', linkedHandle: 'alice', linkedSourceId: 'other' },
  friend_list_member: { memberHandle: 'bob' },
  image_hash_match: { hashDistance: 1, threshold: 2 },
  bio_text_overlap: { overlapText: 'text' },
  archived_snapshot: { originalUrl: 'https://example.test/a', archivedUrl: 'https://web.archive.org/web/20200101000000/https://example.test/a',
    timestamp: '2020-01-01T00:00:00Z', source: 'Wayback', label: 'archived', tier: 'archive_capture', coverage: 'denominator unknown' },
  indexed_authored: { url: 'https://example.test/post', source: 'index', label: 'index-only', tier: 'explicit_author', coverage: 'denominator unknown' },
  indexed_mention: { url: 'https://example.test/post', source: 'index', label: 'index-only', tier: 'mention', coverage: 'denominator unknown' },
  public_account_claim: { service: 'twitter', linkUrl: 'https://other.test/a', assertion: 'self_asserted' },
  ssh_key_match: { fingerprint: `SHA256:${'A'.repeat(43)}`, peerHandle: 'bob', peerSourceId: 'GitLab', peerUrl: 'https://gitlab.com/bob.keys' },
};
const make = (kind, payload = payloads[kind], overrides = {}) => createClue({ ...base, kind, payload, ...overrides });

test('all frozen kinds create; reject unknown and invalid required data', () => {
  assert.deepEqual(Object.keys(payloads), CLUE_KINDS);
  for (const kind of CLUE_KINDS) {
    assert.equal(make(kind).kind, kind);
    assert.equal(make(kind, {}), null);
  }
  for (const kind of ['comment_footprint', 'other']) assert.equal(make(kind, {}), null);
  assert.equal(createClue(null), null);
  for (const provenance of [null, {}, { ...base.provenance, sourceUrl: 'http://example.test' },
    { ...base.provenance, sourceUrl: `https://${'user'}:${'pass'}@example.test/` },
    { ...base.provenance, sourceUrl: 'https://singlelabel' },
    { ...base.provenance, observedAt: 'bad' },
    { ...base.provenance, validFrom: '2026-02-01T00:00:00Z', validTo: '2026-01-01T00:00:00Z' }]) {
    assert.equal(make('account_state', undefined, { provenance }), null);
  }
  for (const handle of ['', 'a/b', 'x'.repeat(51)]) {
    assert.equal(make('account_state', undefined, { target: { handle, sourceId: 'site' } }), null);
  }
});

test('clues allowlist data, sanitize text, ignore vetting, and hash stable evidence', () => {
  const clue = make('account_state', { state: 'deleted', marker: `ok\u202e\u0000${'x'.repeat(300)}`, match: true },
    { vettingState: 'vetted', confidence: 1, target: { ...base.target, samePerson: true },
      provenance: { ...base.provenance, verdict: 'found' } });
  assert.equal(clue.vettingState, 'unvetted');
  assert.equal(clue.payload.marker.length, 280);
  assert.ok(!JSON.stringify(clue).match(/samePerson|confidence|verdict|match/));
  assert.equal(clue.provenance.validFrom, null);
  assert.equal(make('account_state', { state: 'deleted', marker: 'ok' }).id,
    make('account_state', { state: 'deleted', marker: 'ok' },
      { provenance: { ...base.provenance, observedAt: '2026-02-01T00:00:00Z' } }).id);
  assert.notEqual(clue.id, make('account_state', { state: 'deleted', marker: 'different' }).id);
});

test('promotion requires kind-specific corroboration without mutation', () => {
  for (const kind of CLUE_KINDS) {
    const clue = make(kind, undefined, kind === 'former_username'
      ? { provenance: { ...base.provenance, validFrom: '2025-01-01T00:00:00Z' } } : {});
    const before = structuredClone(clue);
    assert.equal(assessCluePromotion(clue).eligible,
      !['handle_lead', 'friend_list_member', 'bio_text_overlap', 'archived_snapshot', 'indexed_authored',
        'indexed_mention', 'public_account_claim', 'ssh_key_match'].includes(kind), kind);
    assert.deepEqual(clue, before);
  }
  for (const proofLevel of ['count_only', 'redirect_only', 'snippet_only']) {
    const assessment = assessCluePromotion(make('former_username', { formerHandle: 'old', proofLevel }));
    assert.equal(assessment.eligible, false);
    assert.ok(assessment.reasons.some(reason => reason.includes(proofLevel)));
  }
  assert.equal(assessCluePromotion(make('former_username')).eligible, false);
  for (const payload of [{ activity: 'mentioned' }, { activity: 'quoted' }, { activity: 'authored' },
    { ...payloads.activity_trace, corroborationUrl: base.provenance.sourceUrl }]) {
    assert.equal(assessCluePromotion(make('activity_trace', payload)).eligible, false);
  }
  assert.equal(assessCluePromotion(make('image_hash_match', { hashDistance: 3, threshold: 2 })).eligible, false);
  assert.equal(assessCluePromotion(make('profile_link', { linkUrl: 'https://other.test/a' })).eligible, false);
  assert.equal(assessCluePromotion(null).eligible, false);
});

test('real clues are stripped without affecting verdicts', () => {
  const result = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { evidenceHash: 'hash' } };
  const decorated = { ...result, clues: [make('account_state')] };
  assert.deepEqual(stripClues(decorated), result);
  assert.deepEqual(verdictProjection(decorated), verdictProjection(result));
});
