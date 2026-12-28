'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapVerdict, buildPartnerEnvelope } = require('../lib/partner-verdict');
const { createClue } = require('../lib/clues');

test('maps each status and reason variant conservatively', () => {
  const rows = [
    [{ status: 'found' }, 'found', 'none', false],
    [{ status: 'not_found' }, 'not_found', 'none', false],
    [{ status: 'deleted' }, 'deleted', 'none', false],
    [{ status: 'blocked', reasonCodes: ['source_cooldown'] }, 'blocked', 'retry_later', true],
    [{ status: 'auth_required' }, 'auth_required', 'manual_check', false],
    [{ status: 'unknown' }, 'unknown', 'manual_check', false],
    [{ status: 'unknown', reasonCodes: ['network_error'] }, 'unknown', 'manual_check', true],
    [{ status: 'timeout' }, 'timeout', 'retry_later', true],
    [{ status: 'error' }, 'error', 'retry_later', true],
    [{ status: 'skipped', reasonCodes: ['suppressed_by_request'] }, 'not_checked', 'none', false],
    [{ status: 'skipped', reasonCodes: ['username_format_incompatible'] }, 'not_checked', 'fix_handle', false],
    [{ status: 'skipped', formatReason: 'bad' }, 'not_checked', 'fix_handle', false],
    [{ status: 'skipped' }, 'not_checked', 'none', false],
    [{ status: 'manual', reasonCodes: ['manual_check_required'] }, 'manual', 'manual_check', false],
    [{ status: 'link' }, 'manual', 'manual_check', false],
    [{ status: 'not_checked', reasonCodes: ['entitlement_required'] }, 'not_checked', 'use_paid_source', false],
    [{ status: 'not_checked', reasonCodes: ['deadline_exceeded'] }, 'not_checked', 'retry_later', true],
    [{ status: 'not_checked', reasonCodes: ['capacity'] }, 'not_checked', 'retry_later', true],
    [{ status: 'new_status' }, 'unknown', 'manual_check', false],
    [null, 'unknown', 'manual_check', false],
  ];
  for (const [input, verdict, nextAction, retryable] of rows) {
    const mapped = mapVerdict(input);
    assert.deepEqual([mapped.verdict, mapped.nextAction, mapped.retryable], [verdict, nextAction, retryable], JSON.stringify(input));
    assert.equal(mapped.access, input?.status === 'auth_required' ? 'auth_required' : undefined);
    assert.equal(mapped.state, input?.status || 'unknown', JSON.stringify(input));
  }
});

test('snapshot: exact shape, counts, suppression and confidence thresholds', () => {
  const envelope = buildPartnerEnvelope({
    username: 'alice', requestKey: 'request', checkedAt: '2026-01-01T00:00:00Z',
    catalogueHash: 'catalogue', classifierVersion: '1', classifierHash: 'classifier', evidenceSchemaVersion: 2,
    results: [
      { sourceId: 'one', name: 'One', category: 'social', status: 'found', confidence: 0.85,
        statusCode: 200, url: 'https://example.test/alice', reasonCodes: ['ok'], evidence: { evidenceHash: 'hash' } },
      { sourceId: 'two', name: 'Two', status: 'skipped', confidence: 0.6,
        reasonCodes: ['suppressed_by_request'], url: 'https://example.test/private' },
      { status: 'not_checked', reasonCodes: ['deadline_exceeded'] },
    ],
  });
  assert.deepEqual(envelope, {
    apiVersion: '1', requestKey: 'request', username: 'alice', checkedAt: '2026-01-01T00:00:00Z',
    catalogueHash: 'catalogue', classifierVersion: '1', classifierHash: 'classifier', evidenceSchemaVersion: 2,
    complete: false, counts: { found: 1, not_found: 0, unknown: 0, blocked: 0, deleted: 0, not_checked: 2,
      timeout: 0, error: 0, auth_required: 0, manual: 0 },
    results: [
      { sourceId: 'one', sourceName: 'One', category: 'social', verdict: 'found', state: 'found', reasonCodes: ['ok'],
        confidenceBand: 'high', httpStatus: 200, profileUrl: 'https://example.test/alice',
        checkedAt: '2026-01-01T00:00:00Z', retryable: false, nextAction: 'none', evidenceHash: 'hash' },
      { sourceId: 'two', sourceName: 'Two', category: null, verdict: 'not_checked', state: 'skipped', reasonCodes: ['not_checked'],
        confidenceBand: 'medium', httpStatus: null, profileUrl: null, checkedAt: '2026-01-01T00:00:00Z',
        retryable: false, nextAction: 'none', evidenceHash: null },
      { sourceId: null, sourceName: null, category: null, verdict: 'not_checked', state: 'not_checked', reasonCodes: ['deadline_exceeded'],
        confidenceBand: 'low', httpStatus: null, profileUrl: null, checkedAt: '2026-01-01T00:00:00Z',
        retryable: true, nextAction: 'retry_later', evidenceHash: null },
    ],
  });
  assert.equal(Object.values(envelope.counts).reduce((a, b) => a + b), envelope.results.length);
  assert.equal(buildPartnerEnvelope({ complete: false }).complete, false);
});

test('unknown fields and nested hostile extras never escape', () => {
  const extra = { checkUrl: 'secret', apiUrl: 'secret', errorMsg: 'secret', positiveMsg: 'secret',
    checkMethod: 'secret', cors: 'secret', cfProxy: 'secret', bodyHash: 'secret', raw: 'secret',
    profile: 'secret', confidence: 0.99 };
  const envelope = buildPartnerEnvelope({ ...extra, billing: { creditsCharged: 2, ...extra }, results: [
    { ...extra, status: 'found', reasonCodes: ['redirect_location_invalid'], url: 'http://example.test',
      enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
        ...extra, source: { sourceId: 'site', ...extra }, fields: {
          bio: { value: 'text', ...extra, provenance: { schema: 'meta', ...extra,
            source: { sourceId: 'site', ...extra } } }, secret: extra,
        } } },
    { status: 'blocked', retryAfterSeconds: 30, enrichment: { ...extra } },
    { status: 'auth_required' },
  ] });
  const [found, blocked, auth] = envelope.results;
  assert.equal(found.confidenceBand, 'low');
  assert.equal(found.profileUrl, null);
  assert.equal(blocked.retryAfterSeconds, 30);
  assert.equal(blocked.enrichment, undefined);
  assert.equal(auth.access, 'auth_required');
  assert.deepEqual(envelope.billing, { creditsCharged: 2 });
  assert.doesNotMatch(JSON.stringify(envelope), /secret|checkUrl|apiUrl|errorMsg|positiveMsg|checkMethod|cors|cfProxy|bodyHash|"confidence"|"profile"/);
  assert.deepEqual(Object.keys(found), ['sourceId', 'sourceName', 'category', 'verdict', 'state', 'reasonCodes',
    'confidenceBand', 'httpStatus', 'profileUrl', 'checkedAt', 'retryable', 'nextAction', 'evidenceHash', 'enrichment']);
});

test('valid clues and enrichment decorate without changing verdict projection', () => {
  const clue = createClue({ kind: 'handle_lead', epistemicState: 'inferred',
    target: { handle: 'alice', sourceId: 'site' }, payload: { leadHandle: 'alice2' },
    provenance: { sourceUrl: 'https://example.test/alice', observedAt: '2026-01-01T00:00:00Z', extractionMethod: 'fixture' } });
  const result = { status: 'found', confidence: 0.7, reasonCodes: ['ok'] };
  const plain = buildPartnerEnvelope({ results: [result, { status: 'unknown' }] });
  const decorated = buildPartnerEnvelope({ results: [{ ...result, clues: [clue, { kind: 'bad' }],
    enrichment: { kind: 'profile_enrichment', fields: {} } }, { status: 'unknown', enrichment: {} }] });
  assert.deepEqual(decorated.results[0].clues, [clue]);
  assert.equal(decorated.results[1].enrichment, undefined);
  const projection = envelope => JSON.stringify({ counts: envelope.counts, complete: envelope.complete,
    results: envelope.results.map(({ clues, enrichment, ...verdict }) => verdict) });
  assert.equal(projection(decorated), projection(plain));
  assert.equal(buildPartnerEnvelope({ results: [{ ...result, clues: [null] }] }).results[0].clues, undefined);
});

test('nested enrichment URLs use the HTTPS and private-host guard', () => {
  const result = buildPartnerEnvelope({ results: [{ status: 'found', enrichment: {
    source: { profileUrl: 'http://example.test/a', fetchedUrl: 'https://127.0.0.1/a' },
    fields: {
      picture: { value: 'http://example.test/picture' },
      links: { value: ['https://example.test/ok', 'https://127.0.0.1/private', 'http://example.test/no'] },
    },
  } }] }).results[0];
  assert.deepEqual(result.enrichment.source, { profileUrl: null, fetchedUrl: null });
  assert.equal(result.enrichment.fields.picture.value, null);
  assert.deepEqual(result.enrichment.fields.links.value, ['https://example.test/ok']);
});

test('partner enrichment preserves safe per-field follow-up provenance only', () => {
  const result = buildPartnerEnvelope({ results: [{ status: 'found', enrichment: {
    kind: 'profile_enrichment', verdictContribution: 'none',
    fields: {
      githubUsername: { value: 'alice-gh', provenance: {
        epistemicState: 'observed', schema: 'account_json',
        source: { host: 'dev.to' }, observedAt: '2026-12-25T10:00:00Z',
        fetchedUrl: 'https://dev.to/api/users/alice', tier: 'follow_up',
        identityVerification: 'verified-identity', visibilityVerification: 'unverified-visibility',
      } },
      twitterUsername: { value: 'alice-x', provenance: {
        epistemicState: 'observed', schema: 'account_json',
        source: { host: 'dev.to' }, fetchedUrl: 'https://other.example/private',
        tier: 'follow_up', identityVerification: 'spoofed',
      } },
    },
  } }] }).results[0];
  assert.deepEqual(result.enrichment.fields.githubUsername.provenance, {
    epistemicState: 'observed', schema: 'account_json', observedAt: '2026-12-25T10:00:00Z',
    source: { host: 'dev.to' }, tier: 'follow_up', identityVerification: 'verified-identity',
    visibilityVerification: 'unverified-visibility', fetchedUrl: 'https://dev.to/api/users/alice',
  });
  assert.equal(result.enrichment.fields.twitterUsername.provenance.fetchedUrl, undefined);
  assert.equal(result.enrichment.fields.twitterUsername.provenance.identityVerification, undefined);
});

test('distinct states are counted separately and never collapsed into unknown', () => {
  const envelope = buildPartnerEnvelope({ results: [
    { status: 'timeout' }, { status: 'error' }, { status: 'auth_required' },
    { status: 'manual' }, { status: 'link' }, { status: 'unknown' },
    { status: 'blocked' }, { status: 'not_found' },
  ] });
  assert.deepEqual(envelope.results.map(r => r.verdict),
    ['timeout', 'error', 'auth_required', 'manual', 'manual', 'unknown', 'blocked', 'not_found']);
  assert.deepEqual(envelope.results.map(r => r.state),
    ['timeout', 'error', 'auth_required', 'manual', 'link', 'unknown', 'blocked', 'not_found']);
  assert.equal(envelope.counts.unknown, 1);
  assert.equal(envelope.counts.timeout + envelope.counts.error +
    envelope.counts.auth_required + envelope.counts.manual, 5);
  assert.equal(Object.values(envelope.counts).reduce((a, b) => a + b), envelope.results.length);
  assert.equal(envelope.results[2].access, 'auth_required');
});
