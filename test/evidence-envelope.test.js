'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { classify, makeClassifiedResult, normalizeResult, CLASSIFIER_VERSION, EVIDENCE_SCHEMA_VERSION, LAB_RUNTIME_FINGERPRINT } = require('../server');
const {
  CONFIDENCE_KIND, canonicalJson, evidenceHashFor, buildProvenance, attachEvidenceEnvelope, stripClues, verdictProjection,
} = require('../lib/evidence-envelope');

const context = { catalogueHash: 'a'.repeat(64), sourceId: 'fixture-source' };
const checkedAt = '2026-10-02T00:00:00.000Z';
const source = { name: 'Example', category: 'social', positiveMsg: 'Profile owner' };

test('legacy v2 hash verifies unchanged with additive bridge fields and detects tampering', () => {
  const { presentResult } = require('../lib/evidence-grade');
  const inputs = { status: 'not_found', confidence: 0.98, reasonCodes: ['http_404'],
    method: 'http', statusCode: 404, bodyHash: null, sourceId: 'fixture-source',
    handle: null, classifierVersion: '1.0.0', catalogueHash: 'a'.repeat(64) };
  const legacyHash = 'a21d95d8e8a03634aac0f5e653f070f9f79c524c16518e36c7247ecf0dc08f03';
  assert.equal(evidenceHashFor(inputs), legacyHash);
  const result = normalizeResult({ name: 'Example', status: inputs.status, confidence: inputs.confidence,
    reasonCodes: inputs.reasonCodes, evidence: { method: inputs.method, statusCode: inputs.statusCode, bodyHash: null } }, context);
  const bridged = presentResult(result);
  assert.equal(bridged.provenance.evidenceHash, legacyHash);
  assert.equal(evidenceHashFor({ ...inputs, ...bridged.provenance.decision }), legacyHash);
  assert.notEqual(evidenceHashFor({ ...inputs, confidence: 0.9 }), legacyHash);
  assert.notEqual(evidenceHashFor({ ...inputs, reasonCodes: ['http_410'] }), legacyHash);
});

test('bridge preserves verdicts and ordering for numeric ranking branches', () => {
  const { presentResult } = require('../lib/evidence-grade');
  const results = [[0.9, 'site_positive_message'], [0.72, 'site_redirect_found'], [0.68, 'site_status_code_200']]
    .map(([confidence, reason]) => normalizeResult({ status: 'found', confidence, reasonCodes: [reason],
      evidence: { method: 'http', statusCode: 200 } }, context));
  const before = results.map(({ status, confidence, reasonCodes, evidence }) => ({ status, confidence, reasonCodes, evidence }));
  const bridged = results.map(presentResult);
  assert.deepEqual(bridged.map(({ status, confidence, reasonCodes, evidence }) =>
    ({ status, confidence, reasonCodes, evidence })), before);
  assert.deepEqual(bridged.slice().sort((a, b) => b.confidence - a.confidence).map(r => r.reasonCodes[0]),
    results.slice().sort((a, b) => b.confidence - a.confidence).map(r => r.reasonCodes[0]));
});
function assertNumericConfidenceIsLabeled(value, path = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNumericConfidenceIsLabeled(item, `${path}[${index}]`));
  } else if (value && typeof value === 'object') {
    if (typeof value.confidence === 'number') {
      assert.equal(value.confidenceKind, CONFIDENCE_KIND, `${path}.confidenceKind`);
    }
    for (const [key, item] of Object.entries(value)) {
      assertNumericConfidenceIsLabeled(item, `${path}.${key}`);
    }
  }
}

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
      schemaVersion: 2, classifierVersion: '1.0.0', catalogueHash: context.catalogueHash,
      handle: typeof input.username === 'string' ? input.username : null, metadataHintsHash: null,
      evidenceHash: result.evidence.evidenceHash, observedAt: result.evidence.checkedAt,
      captureId: null, caseId: null,
      source: { sourceId: context.sourceId, name: 'Example',
        url: typeof input.url === 'string' ? input.url : null,
        host: typeof input.url === 'string' ? 'example.test' : null },
      decision: { status, confidence: result.confidence, confidenceKind: CONFIDENCE_KIND, reasonCodes: result.reasonCodes },
    });
    assert.equal(result.confidenceKind, CONFIDENCE_KIND);
    assert.deepEqual(input, before);
    assert.notEqual(result, input);
    assert.notEqual(result.evidence, input.evidence);
    assert.deepEqual(attachEvidenceEnvelope(result, context), result);
  });
}

test('raw results and verdict projections label evidence-strength buckets without changing decision data', () => {
  const bucketFixtures = [
    { status: 'found', confidence: 0.9, reasonCodes: ['site_positive_message'], bodyHash: 'body-09' },
    { status: 'found', confidence: 0.72, reasonCodes: ['fixture_found_default'], bodyHash: 'body-072' },
    { status: 'found', confidence: 0.68, reasonCodes: ['site_status_code_200'], bodyHash: 'body-068' },
  ];
  const results = bucketFixtures.map(fixture => normalizeResult({
    name: 'Example', status: fixture.status, confidence: fixture.confidence,
    reasonCodes: fixture.reasonCodes,
    evidence: { schemaVersion: 2, checkedAt, method: 'http', statusCode: 200,
      bodyHash: fixture.bodyHash, reasons: fixture.reasonCodes },
  }, context));

  assert.deepEqual(results.map(({ status, confidence, reasonCodes }) => ({ status, confidence, reasonCodes })),
    bucketFixtures.map(({ status, confidence, reasonCodes }) => ({ status, confidence, reasonCodes })));
  for (const [index, result] of results.entries()) {
    const fixture = bucketFixtures[index];
    const expectedHash = evidenceHashFor({
      status: fixture.status, confidence: fixture.confidence, reasonCodes: fixture.reasonCodes,
      method: 'http', statusCode: 200, bodyHash: fixture.bodyHash,
      sourceId: context.sourceId, classifierVersion: CLASSIFIER_VERSION,
      catalogueHash: context.catalogueHash,
    });
    assert.deepEqual(result.evidence, {
      schemaVersion: 2, checkedAt, method: 'http', statusCode: 200,
      bodyHash: fixture.bodyHash, reasons: fixture.reasonCodes,
      classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
      evidenceHash: expectedHash,
    });
    assert.equal(result.provenance.evidenceHash, expectedHash);
    assertNumericConfidenceIsLabeled({ result, projection: verdictProjection(result) });
  }

  const direct = makeClassifiedResult({}, 'found', ['fixture'], 0.9);
  assertNumericConfidenceIsLabeled(direct);
});

test('hash uses exactly the documented fields with explicit nulls for missing values', () => {
  const expected = '{"bodyHash":null,"catalogueHash":null,"classifierVersion":null,"confidence":null,"handle":null,"method":null,"reasonCodes":null,"sourceId":null,"status":null,"statusCode":null}';
  assert.equal(evidenceHashFor(), crypto.createHash('sha256').update(expected).digest('hex'));
  assert.equal(evidenceHashFor({ checkedAt, clues: ['ignored'] }), evidenceHashFor());
  assert.equal(evidenceHashFor({
    status: 'not_found', confidence: 0.98, reasonCodes: ['http_404'], method: 'http',
    statusCode: 404, bodyHash: null, sourceId: 'fixture-source',
    classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
  }), 'a21d95d8e8a03634aac0f5e653f070f9f79c524c16518e36c7247ecf0dc08f03');
});

test('composite catalogue and metadata hints fingerprints identify their inputs', () => {
  const fp = LAB_RUNTIME_FINGERPRINT;
  assert.equal(fp.catalogueHash, crypto.createHash('sha256').update(canonicalJson({
    engineCatalog: fp.engineCatalogSha256, sites: fp.catalogSha256,
  })).digest('hex'));
  assert.notEqual(fp.catalogueHash, fp.catalogSha256);
  assert.match(fp.metadataHintsSha256, /^[a-f0-9]{64}$/);
});

test('handle is exact hash identity and metadata hints are retained but excluded', () => {
  const input = { name: 'Example', status: 'found', username: ' Fixture ' };
  const first = normalizeResult(input, { ...context, metadataHintsHash: 'hints-a' });
  const other = normalizeResult(input, { ...context, handle: 'fixture', metadataHintsHash: 'hints-b' });
  assert.equal(first.provenance.handle, ' Fixture ');
  assert.notEqual(first.evidence.evidenceHash, other.evidence.evidenceHash);
  const retained = attachEvidenceEnvelope(first);
  assert.equal(retained.provenance.metadataHintsHash, 'hints-a');
  assert.equal(retained.provenance.handle, ' Fixture ');
  const hintsChanged = attachEvidenceEnvelope(first, { metadataHintsHash: 'hints-b' });
  assert.equal(hintsChanged.evidence.evidenceHash, first.evidence.evidenceHash);
  const cleared = attachEvidenceEnvelope(first, { handle: null, metadataHintsHash: null });
  assert.equal(cleared.provenance.handle, null);
  assert.equal(cleared.provenance.metadataHintsHash, null);
  assert.notEqual(cleared.evidence.evidenceHash, first.evidence.evidenceHash);
  assert.equal(attachEvidenceEnvelope(first, { handle: 42 }).provenance.handle, null);
  const priorOnly = attachEvidenceEnvelope({ ...first, username: undefined });
  assert.equal(priorOnly.provenance.handle, ' Fixture ');
});

test('capture and local-case context never affects evidence hash or verdict projection', () => {
  const input = classifyFixture();
  const without = normalizeResult(input, context);
  for (const localContext of [
    { captureId: 'capture-local-1' },
    { caseId: 'case-local-1' },
    { captureId: 'capture-local-2', caseId: 'case-local-2' },
    { captureId: null, caseId: null },
  ]) {
    const withContext = normalizeResult(input, { ...context, ...localContext });
    assert.equal(withContext.provenance.captureId, localContext.captureId ?? null);
    assert.equal(withContext.provenance.caseId, localContext.caseId ?? null);
    assert.equal(withContext.evidence.evidenceHash, without.evidence.evidenceHash);
    assert.equal(JSON.stringify(verdictProjection(withContext)), JSON.stringify(verdictProjection(without)));
    assert.deepEqual(attachEvidenceEnvelope(withContext, { ...context, ...localContext }), withContext);
  }
});

test('reattachment preserves provenance identity unless context explicitly overrides it', () => {
  const originalContext = { ...context, captureId: 'capture-1', caseId: 'case-1' };
  const result = normalizeResult(classifyFixture(), originalContext);
  for (const refreshed of [attachEvidenceEnvelope(result), normalizeResult(result, {})]) {
    assert.equal(refreshed.provenance.catalogueHash, originalContext.catalogueHash);
    assert.equal(refreshed.provenance.captureId, originalContext.captureId);
    assert.equal(refreshed.provenance.caseId, originalContext.caseId);
    assert.equal(refreshed.provenance.source.sourceId, originalContext.sourceId);
    assert.equal(refreshed.evidence.evidenceHash, result.evidence.evidenceHash);
  }
  const override = { catalogueHash: 'b'.repeat(64), captureId: 'capture-2', caseId: 'case-2', sourceId: 'other' };
  const refreshed = normalizeResult(result, override);
  assert.equal(refreshed.provenance.catalogueHash, override.catalogueHash);
  assert.equal(refreshed.provenance.captureId, override.captureId);
  assert.equal(refreshed.provenance.caseId, override.caseId);
  assert.equal(refreshed.provenance.source.sourceId, override.sourceId);
  assert.notEqual(refreshed.evidence.evidenceHash, result.evidence.evidenceHash);
  const cleared = attachEvidenceEnvelope(result, { catalogueHash: null, captureId: null, caseId: null, sourceId: null });
  assert.equal(cleared.provenance.catalogueHash, null);
  assert.equal(cleared.provenance.captureId, null);
  assert.equal(cleared.provenance.caseId, null);
  assert.equal(cleared.provenance.source.sourceId, null);
  assert.equal(attachEvidenceEnvelope({ ...result, provenance: undefined }).provenance.catalogueHash, context.catalogueHash);
  const stale = { ...result, provenance: { ...result.provenance, decision: {}, evidenceHash: 'stale',
    observedAt: 'stale', classifierVersion: 'stale' } };
  assert.deepEqual(attachEvidenceEnvelope(stale).provenance, result.provenance);
});

test('unknown future fields are preserved but do not influence attachment or verdicts', () => {
  const input = classifyFixture();
  const baseline = attachEvidenceEnvelope(input, context);
  const decorated = { ...input, futureField: { arbitrary: ['data'] },
    evidence: { ...input.evidence, futureEvidence: { value: 42 } } };
  const original = structuredClone(decorated);
  const attached = attachEvidenceEnvelope(decorated, context);
  assert.deepEqual(decorated, original);
  assert.deepEqual(attached.futureField, decorated.futureField);
  assert.deepEqual(attached.evidence.futureEvidence, decorated.evidence.futureEvidence);
  assert.equal(JSON.stringify(verdictProjection(attached)), JSON.stringify(verdictProjection(baseline)));
  assert.deepEqual(attachEvidenceEnvelope(attached, context), attached);
  const future = { ...attached, provenance: { ...attached.provenance, futureProvenance: { value: 'extra' } } };
  const refreshed = attachEvidenceEnvelope(future, context);
  assert.deepEqual(refreshed.provenance.futureProvenance, { value: 'extra' });
  assert.equal(JSON.stringify(verdictProjection(refreshed)), JSON.stringify(verdictProjection(baseline)));
  assert.deepEqual(attachEvidenceEnvelope(refreshed, context), refreshed);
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
    confidenceKind: CONFIDENCE_KIND,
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
  const provenance = buildProvenance(result, { catalogueHash: context.catalogueHash, observedAt: checkedAt });
  assert.deepEqual(provenance.source, { sourceId: 'direct', name: 'Source name', url: null, host: null });
  assert.equal(provenance.observedAt, checkedAt);
  assert.equal(provenance.evidenceHash, evidenceHashFor({
    ...provenance.decision, method: 'http', statusCode: 0, bodyHash: 'body',
    sourceId: 'direct', classifierVersion: CLASSIFIER_VERSION, catalogueHash: context.catalogueHash,
  }));
  assert.equal(buildProvenance(result, context).source.sourceId, context.sourceId);
  assert.equal(buildProvenance({}).observedAt, null);
  assert.deepEqual(buildProvenance({}).source, { sourceId: null, name: null, url: null, host: null });
  assert.equal(makeClassifiedResult({}, 'unknown', ['fixture'], 0.3).evidence.schemaVersion, 2);
});

const cluePayload = {
  clue: { kind: 'link' }, clues: [{ kind: 'bio', value: 'x' }],
  enrichment: { fields: {
    captured: { value: 'page text', origin: 'captured', extraction: { schema: 'page_dom' } },
    extracted: { value: 'Alice', origin: 'extracted', extraction: { schema: 'open_graph' } },
    inferred: { value: 'lead', origin: 'inferred', extraction: { schema: 'fixture_rule' } },
  } }, profile: { bio: 'x' },
  profileMetadata: { name: 'x' }, metadataHints: ['x'],
  entityLinks: [{ target: 'other-result', assertedBy: 'human', timestamp: checkedAt, rationale: 'manual review' }],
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
    assert.equal(JSON.stringify(verdictProjection(result)), JSON.stringify(verdictProjection(withClues)));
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

test('provenance source carries URL/host additively without changing the hash', () => {
  const base = { name: 'Example', status: 'found', confidence: 0.9, reasonCodes: ['ok'] };
  const noUrl = attachEvidenceEnvelope(base, context);
  const withUrl = attachEvidenceEnvelope(
    { ...base, url: 'https://user:secret@www.example.test/alice' }, context);
  assert.deepEqual(withUrl.provenance.source, { sourceId: context.sourceId, name: 'Example',
    url: 'https://www.example.test/alice', host: 'www.example.test' });
  // URL/host are not hash inputs: v2 hashes and v1 bundles are unaffected.
  assert.equal(withUrl.provenance.evidenceHash, noUrl.provenance.evidenceHash);
  assert.equal(JSON.stringify(verdictProjection(withUrl)), JSON.stringify(verdictProjection(noUrl)));
  // Context URL wins; prior provenance is retained on re-attachment.
  const ctx = attachEvidenceEnvelope(base, { ...context, sourceUrl: 'https://ctx.example.test/a' });
  assert.equal(ctx.provenance.source.host, 'ctx.example.test');
  assert.deepEqual(attachEvidenceEnvelope(withUrl).provenance.source, withUrl.provenance.source);
  // Host-only fallback, and non-http(s)/invalid URLs are never recorded.
  assert.deepEqual(buildProvenance({ ...base, host: 'example.test' }, context).source,
    { sourceId: context.sourceId, name: 'Example', url: null, host: 'example.test' });
  for (const url of ['javascript:alert(1)', 'ftp://example.test/a', 'not a url', 42]) {
    assert.deepEqual(buildProvenance({ ...base, url }, context).source.url, null, String(url));
  }
  // Suppressed results never resurrect a source URL from prior provenance.
  const suppressed = attachEvidenceEnvelope({ ...withUrl, url: null,
    reasonCodes: ['suppressed_by_request'] }, context);
  assert.deepEqual([suppressed.provenance.source.url, suppressed.provenance.source.host], [null, null]);
});
