'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { classify, makeClassifiedResult, normalizeResult, CLASSIFIER_VERSION, EVIDENCE_SCHEMA_VERSION } = require('../server');
const {
  canonicalJson, evidenceHashFor, buildProvenance, attachEvidenceEnvelope, stripClues, verdictProjection,
} = require('../lib/evidence-envelope');

const context = { catalogueHash: 'a'.repeat(64), sourceId: 'fixture-source' };
const checkedAt = '2026-10-02T00:00:00.000Z';
const source = { name: 'Example', category: 'social', positiveMsg: 'Profile owner' };
function classifyFixture(overrides = {}, statusCode = 200, body = 'Profile owner: alice') {
  return classify({ ...source, ...overrides }, 'alice', 'https://example.test/alice', statusCode, {}, body, 'http');
}
const fixtures = [
  ['found', () => classifyFixture()],
  ['not_found', () => classifyFixture({}, 404, '')],
  ['unknown', () => classifyFixture({}, 200, 'Directory')],
  ['blocked', () => classifyFixture({}, 200, '<title>Just a moment</title>')],
  ['deleted', () => classifyFixture({ positiveMsg: undefined }, 200, 'This account has been deleted')],
  ['timeout', () => ({ name: 'Example', status: 'timeout', statusCode: 0 })],
  ['error', () => ({ name: 'Example', status: 'error', statusCode: 0 })],
];

test('canonical JSON sorts recursively, preserves arrays and drops undefined', () => {
  assert.equal(canonicalJson({ z: undefined, b: [3, undefined, { z: 1, a: 2 }], a: null }),
    '{"a":null,"b":[3,{"a":2,"z":1}]}');
  assert.equal(canonicalJson({ 2: 'two', 10: 'ten' }), '{"10":"ten","2":"two"}');
  assert.equal(canonicalJson(undefined), undefined);
  for (const value of [NaN, Infinity, -Infinity, () => {}, { nested: () => {} }, [NaN]]) {
    assert.throws(() => canonicalJson(value), TypeError);
  }
});

for (const [status, fixture] of fixtures) {
  test(`envelope mirrors the ${status} verdict and is immutable/idempotent`, () => {
    const input = fixture();
    const before = structuredClone(input);
    const result = normalizeResult(input, context);
    assert.equal(result.status, status);
    assert.equal(result.evidence.schemaVersion, EVIDENCE_SCHEMA_VERSION);
    assert.equal(result.evidence.classifierVersion, CLASSIFIER_VERSION);
    assert.equal(result.evidence.catalogueHash, context.catalogueHash);
    assert.match(result.evidence.evidenceHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.provenance, {
      schemaVersion: 1, classifierVersion: '1.0.0', catalogueHash: context.catalogueHash,
      evidenceHash: result.evidence.evidenceHash, observedAt: result.evidence.checkedAt,
      source: { sourceId: context.sourceId, name: 'Example' },
      decision: { status, confidence: result.confidence, reasonCodes: result.reasonCodes },
    });
    assert.deepEqual(input, before);
    assert.notEqual(result, input);
    assert.notEqual(result.evidence, input.evidence);
    assert.deepEqual(attachEvidenceEnvelope(result, context), result);
  });
}

test('hash uses exactly the documented fields with explicit nulls for missing values', () => {
  const expected = '{"bodyHash":null,"catalogueHash":null,"classifierVersion":null,"confidence":null,"method":null,"reasonCodes":null,"sourceId":null,"status":null,"statusCode":null}';
  assert.equal(evidenceHashFor(), crypto.createHash('sha256').update(expected).digest('hex'));
  assert.equal(evidenceHashFor({ checkedAt, clues: ['ignored'] }), evidenceHashFor());
  assert.equal(evidenceHashFor({
    status: 'not_found', confidence: 0.98, reasonCodes: ['http_404'], method: 'http',
    statusCode: 404, bodyHash: null, sourceId: 'fixture-source',
    classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
  }), '0c7f3de8d3ec1447fe2a173c09c7d901ca665aae106e2962700717ffffcfc7fa');
});

test('timestamps do not affect hashes; every decision/evidence identity input does', () => {
  const input = classifyFixture();
  const first = normalizeResult({ ...input, evidence: { ...input.evidence, checkedAt } }, context);
  const second = normalizeResult({ ...input, evidence: { ...input.evidence, checkedAt: '2026-10-03T00:00:00.000Z' } }, context);
  assert.equal(first.provenance.evidenceHash, second.provenance.evidenceHash);
  assert.equal(canonicalJson(first.provenance.decision), canonicalJson(second.provenance.decision));
  const fields = {
    ...first.provenance.decision,
    method: first.evidence.method, statusCode: first.evidence.statusCode, bodyHash: first.evidence.bodyHash,
    sourceId: context.sourceId, classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
  };
  for (const [key, value] of Object.entries({
    status: 'unknown', confidence: 0.1, reasonCodes: ['different_reason'], method: 'browser',
    statusCode: 201, bodyHash: 'changed', sourceId: 'other', classifierVersion: '2.0.0', catalogueHash: 'b'.repeat(64),
  })) {
    assert.notEqual(evidenceHashFor({ ...fields, [key]: value }), first.provenance.evidenceHash, key);
  }
});

test('normalization preserves legacy fields and refreshes hashes after reason rewrites', () => {
  const expected = {
    name: 'Example', status: 'found', confidence: 0.9, reasonCodes: ['site_positive_message'],
    evidence: { checkedAt, method: 'http', statusCode: 200, bodyHash: 'abc', reasons: ['site_positive_message'] },
    extra: { retained: true },
  };
  const result = normalizeResult(expected);
  assert.equal(result.evidence.catalogueHash, null);
  assert.equal(result.provenance.catalogueHash, null);
  const legacy = { ...result, evidence: Object.fromEntries(Object.keys(expected.evidence).map(key => [key, result.evidence[key]])) };
  delete legacy.provenance;
  assert.deepEqual(legacy, expected);
  const reasonCodes = [...result.reasonCodes, 'site_redirect_identity_marker'];
  const rewritten = normalizeResult({
    ...result, reasonCodes, evidence: { ...result.evidence, reasons: reasonCodes },
  }, context);
  assert.notEqual(rewritten.evidence.evidenceHash, normalizeResult(expected, context).evidence.evidenceHash);
  assert.deepEqual(rewritten.provenance.decision.reasonCodes, reasonCodes);
});

test('provenance falls back to top-level evidence fields and context without I/O', () => {
  const result = { sourceId: 'direct', source: 'Source name', status: 'unknown', confidence: 0.3,
    reasonCodes: ['fixture'], detectionMethod: 'http', statusCode: 0, bodyHash: 'body' };
  const provenance = buildProvenance(result, { ...context, observedAt: checkedAt });
  assert.deepEqual(provenance.source, { sourceId: 'direct', name: 'Source name' });
  assert.equal(provenance.observedAt, checkedAt);
  assert.equal(provenance.evidenceHash, evidenceHashFor({
    ...provenance.decision, method: 'http', statusCode: 0, bodyHash: 'body',
    sourceId: 'direct', classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
  }));
  assert.equal(buildProvenance({}).observedAt, null);
  assert.deepEqual(buildProvenance({}).source, { sourceId: null, name: null });
  assert.equal(makeClassifiedResult({}, 'unknown', ['fixture'], 0.3).evidence.schemaVersion, 1);
});

const cluePayload = {
  clue: { kind: 'link' }, clues: [{ kind: 'bio', value: 'x' }],
  enrichment: { label: 'unverified' }, profile: { bio: 'x' },
  profileMetadata: { name: 'x' }, metadataHints: ['x'],
};
function assertNoClues(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    assert.ok(!Object.hasOwn(cluePayload, key), key);
    assertNoClues(item);
  }
}
for (const [status, fixture] of fixtures) {
  test(`clues cannot alter the ${status} verdict projection or recomputed hash`, () => {
    const result = normalizeResult(fixture(), context);
    const withClues = attachEvidenceEnvelope({
      ...result, ...cluePayload,
      evidence: { ...result.evidence, adjacent: { ...cluePayload, keep: true } },
      adjacent: [{ ...cluePayload, keep: 'retained' }],
    }, context);
    const before = structuredClone(withClues);
    const stripped = stripClues(withClues);
    assert.equal(JSON.stringify(verdictProjection(withClues)), JSON.stringify(verdictProjection(stripped)));
    assert.equal(JSON.stringify(verdictProjection(result)), JSON.stringify(verdictProjection(normalizeResult(stripped, context))));
    assert.deepEqual(withClues, before);
    assertNoClues(stripped);
    assert.equal(stripped.evidence.adjacent.keep, true);
    assert.equal(stripped.adjacent[0].keep, 'retained');
    assert.notEqual(stripped.provenance, withClues.provenance);
  });
}

test('classify ignores site clue/enrichment payloads across HTTP verdict fixtures', () => {
  for (const [statusCode, body, overrides] of [
    [200, 'Profile owner: alice', {}], [404, '', {}], [200, 'Directory', {}],
    [200, '<title>Just a moment</title>', {}],
    [200, 'This account has been deleted', { positiveMsg: undefined }],
  ]) {
    const plain = classifyFixture(overrides, statusCode, body);
    const decorated = classifyFixture({ ...overrides, ...cluePayload }, statusCode, body);
    assert.equal(JSON.stringify(verdictProjection(plain)), JSON.stringify(verdictProjection(decorated)));
    assert.equal(JSON.stringify(verdictProjection(normalizeResult(plain, context))),
      JSON.stringify(verdictProjection(normalizeResult(decorated, context))));
  }
});
