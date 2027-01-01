'use strict';

const crypto = require('node:crypto');

const EVIDENCE_SCHEMA_VERSION = 2;
const CONFIDENCE_KIND = 'uncalibrated_evidence_strength_bucket';
// Bump on any classifier decision-logic change; catalogue changes use catalogueHash.
const CLASSIFIER_VERSION = '1.0.0';

function canonicalJson(value) {
  if (value === undefined) return undefined;
  if (value === null) return 'null';
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite JSON number');
  if (['function', 'symbol', 'bigint'].includes(typeof value)) throw new TypeError('Unsupported JSON value');
  if (Array.isArray(value)) {
    return `[${value.filter(item => item !== undefined).map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function evidenceHashFor(input = {}) {
  const fields = ['status', 'confidence', 'reasonCodes', 'method', 'statusCode', 'bodyHash',
    'sourceId', 'handle', 'classifierVersion', 'catalogueHash'];
  const evidence = Object.fromEntries(fields.map(key => [key, input[key] ?? null]));
  return crypto.createHash('sha256').update(canonicalJson(evidence)).digest('hex');
}

// Source URL/host for provenance: additive identity context only. URLs are
// deliberately excluded from evidenceHash inputs (see docs/evidence-schema.md),
// so adding them changes no hash and needs no schema bump; v1 bundles without
// them stay readable. Only http(s) URLs are recorded, credentials stripped.
function sourceUrlAndHost(result, context, prior) {
  // A suppressed result must not resurrect a source URL from prior provenance.
  if ((result.reasonCodes || []).includes('suppressed_by_request')) return { url: null, host: null };
  const candidates = [context.sourceUrl, context.profileUrl, context.url,
    result.url, result.profileUrl, prior.source?.url, prior.source?.profileUrl];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      parsed.username = ''; parsed.password = '';
      return { url: parsed.href, host: parsed.hostname || null };
    } catch (_) { /* try the next candidate */ }
  }
  const host = [context.host, result.host, prior.source?.host]
    .find(value => typeof value === 'string' && value) || null;
  return { url: null, host };
}

function buildProvenance(result, context = {}) {
  const evidence = result.evidence || {};
  const prior = result.provenance || {};
  const classifierVersion = context.classifierVersion || CLASSIFIER_VERSION;
  const catalogueHash = context.catalogueHash !== undefined
    ? context.catalogueHash : prior.catalogueHash ?? evidence.catalogueHash ?? null;
  const sourceId = context.sourceId !== undefined
    ? context.sourceId : result.sourceId ?? prior.source?.sourceId ?? null;
  const handleValue = context.handle !== undefined
    ? context.handle : result.username ?? prior.handle ?? null;
  const handle = typeof handleValue === 'string' ? handleValue : null;
  const metadataHintsHash = context.metadataHintsHash !== undefined
    ? context.metadataHintsHash : prior.metadataHintsHash ?? null;
  const decision = {
    status: result.status ?? null,
    confidence: result.confidence ?? null,
    ...(typeof result.confidence === 'number' ? { confidenceKind: CONFIDENCE_KIND } : {}),
    reasonCodes: [...(result.reasonCodes || [])],
  };
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    classifierVersion,
    catalogueHash,
    handle,
    metadataHintsHash,
    evidenceHash: evidenceHashFor({
      ...decision,
      method: evidence.method ?? result.method ?? result.detectionMethod ?? null,
      statusCode: evidence.statusCode ?? result.statusCode ?? null,
      bodyHash: evidence.bodyHash ?? result.bodyHash ?? null,
      sourceId, handle, classifierVersion, catalogueHash,
    }),
    observedAt: result.status === 'manual' ? null : evidence.checkedAt || context.observedAt || null,
    captureId: context.captureId !== undefined ? context.captureId : prior.captureId ?? null,
    caseId: context.caseId !== undefined ? context.caseId : prior.caseId ?? null,
    source: { sourceId, name: result.source || result.name || prior.source?.name || null,
      ...sourceUrlAndHost(result, context, prior) },
    decision,
  };
}

function attachEvidenceEnvelope(result, context = {}) {
  const provenance = buildProvenance(result, context);
  return {
    ...result,
    ...(typeof result.confidence === 'number' ? { confidenceKind: CONFIDENCE_KIND } : {}),
    evidence: {
      ...result.evidence,
      schemaVersion: provenance.schemaVersion,
      classifierVersion: provenance.classifierVersion,
      catalogueHash: provenance.catalogueHash,
      evidenceHash: provenance.evidenceHash,
    },
    provenance: { ...result.provenance, ...provenance },
  };
}

const CLUE_KEYS = new Set(['clue', 'clues', 'enrichment', 'profile', 'profileMetadata', 'metadataHints', 'entityLinks']);

function stripClues(value) {
  if (Array.isArray(value)) return value.map(stripClues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !CLUE_KEYS.has(key))
      .map(([key, item]) => [key, stripClues(item)]));
  }
  return value;
}

function verdictProjection(result) {
  return {
    status: result.status,
    confidence: result.confidence,
    ...(typeof result.confidence === 'number' ? { confidenceKind: CONFIDENCE_KIND } : {}),
    reasonCodes: result.reasonCodes,
    evidenceHash: result.provenance?.evidenceHash ?? result.evidence?.evidenceHash ?? null,
    decision: result.provenance?.decision ?? null,
  };
}

module.exports = {
  EVIDENCE_SCHEMA_VERSION, CONFIDENCE_KIND, CLASSIFIER_VERSION, canonicalJson, evidenceHashFor,
  buildProvenance, attachEvidenceEnvelope, stripClues, verdictProjection,
};
