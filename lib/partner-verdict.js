'use strict';

const { validHttpsUrl, FIELDS } = require('./enrichment');
const { hasIntegrityAbstention } = require('./classifier');
const { createClue } = require('./clues');
const { isManualLane, manualAttemptSummary } = require('./manual-summary');

const PARTNER_API_VERSION = '1';
const RETRYABLE_REASONS = new Set(['request_timeout', 'probe_timeout', 'timeout',
  'request_error', 'network_error', 'engine_error_marker']);

function mapVerdict(result) {
  const r = result && typeof result === 'object' ? result : {};
  const reasons = Array.isArray(r.reasonCodes) ? r.reasonCodes.filter(code => typeof code === 'string') : [];
  // Distinct internal states stay distinct: timeout, error, auth_required and
  // manual are never collapsed into 'unknown' (nor into blocked/not_found).
  // Only a genuinely inconclusive or unrecognised status maps to 'unknown',
  // and `state` always records the internal status that produced the verdict.
  let verdict = 'unknown';
  let nextAction = 'manual_check';
  let retryable = false;
  switch (r.status) {
    case 'found': case 'not_found': case 'deleted':
      verdict = r.status; nextAction = 'none'; break;
    case 'blocked': verdict = 'blocked'; nextAction = 'retry_later'; retryable = true; break;
    case 'timeout': case 'error':
      verdict = r.status; nextAction = 'retry_later'; retryable = true; break;
    case 'auth_required': verdict = 'auth_required'; break;
    case 'manual': case 'link': verdict = 'manual'; break;
    case 'unknown': retryable = reasons.some(code => RETRYABLE_REASONS.has(code)); break;
    case 'skipped':
      verdict = 'not_checked';
      nextAction = !reasons.includes('suppressed_by_request') &&
        (reasons.includes('username_format_incompatible') || r.formatReason) ? 'fix_handle' : 'none';
      break;
    case 'not_checked':
      verdict = 'not_checked'; nextAction = 'none';
      if (reasons.includes('deadline_exceeded') || reasons.includes('capacity')) {
        nextAction = 'retry_later'; retryable = true;
      } else if (reasons.includes('entitlement_required')) nextAction = 'use_paid_source';
      break;
  }
  const mapping = { verdict, state: typeof r.status === 'string' && r.status ? r.status : 'unknown',
    nextAction, retryable };
  if (r.status === 'auth_required') mapping.access = 'auth_required';
  return mapping;
}

function scalar(value) {
  return typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ? value : null;
}

function source(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key))
    .map(key => [key, scalar(value[key])]));
}

function enrichmentEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const key of ['schemaVersion', 'kind', 'verdictContribution', 'metadataHintsHash', 'fetchedAt']) {
    if (Object.hasOwn(value, key)) output[key] = scalar(value[key]);
  }
  if (Object.hasOwn(value, 'source')) {
    output.source = source(value.source, ['sourceId', 'name', 'host', 'profileUrl', 'fetchedUrl']);
    if (output.source) {
      for (const key of ['profileUrl', 'fetchedUrl']) {
        if (Object.hasOwn(output.source, key)) {
          output.source[key] = typeof output.source[key] === 'string' ? validHttpsUrl(output.source[key]) : null;
        }
      }
    }
  }
  if (value.fields && typeof value.fields === 'object' && !Array.isArray(value.fields)) {
    output.fields = {};
    for (const key of FIELDS) {
      const field = value.fields[key];
      if (!field || typeof field !== 'object' || Array.isArray(field)) continue;
      const clean = {};
      if (Object.hasOwn(field, 'value')) {
        if (key === 'picture') {
          clean.value = typeof field.value === 'string' ? validHttpsUrl(field.value) : null;
        } else if (key === 'links') {
          clean.value = Array.isArray(field.value)
            ? field.value.filter(item => typeof item === 'string').map(validHttpsUrl).filter(Boolean) : [];
        } else if (key === 'mastodonFields') {
          clean.value = Array.isArray(field.value) ? field.value.slice(0, 10).flatMap(item =>
            item && typeof item.name === 'string' && typeof item.value === 'string'
              ? [{ name: item.name.slice(0, 80), value: item.value.slice(0, 500),
                urls: Array.isArray(item.urls) ? item.urls.map(validHttpsUrl).filter(Boolean).slice(0, 10) : [],
                verifiedAt: scalar(item.verifiedAt) }] : []) : [];
        } else {
          clean.value = Array.isArray(field.value) ? field.value.map(scalar).filter(item => item !== null) : scalar(field.value);
        }
      }
      if (field.provenance && typeof field.provenance === 'object' && !Array.isArray(field.provenance)) {
        const p = field.provenance;
        clean.provenance = source(p, ['epistemicState', 'schema', 'observedAt', 'fetchedAt',
          'tier', 'identityVerification', 'visibilityVerification']);
        if (clean.provenance.tier !== 'follow_up') delete clean.provenance.tier;
        if (!['verified-identity', 'unverified-identity'].includes(clean.provenance.identityVerification)) {
          delete clean.provenance.identityVerification;
        }
        if (!['verified-public', 'unverified-visibility'].includes(clean.provenance.visibilityVerification)) {
          delete clean.provenance.visibilityVerification;
        }
        if (Object.hasOwn(p, 'source')) clean.provenance.source = source(p.source, ['sourceId', 'name', 'host']);
        const fieldUrl = typeof p.fetchedUrl === 'string' ? validHttpsUrl(p.fetchedUrl) : null;
        const sourceHost = clean.provenance.source?.host;
        if (fieldUrl && sourceHost) {
          try {
            const parsed = new URL(fieldUrl);
            if (parsed.hostname === sourceHost && !parsed.port) clean.provenance.fetchedUrl = fieldUrl;
          } catch (_) { /* invalid provenance URL */ }
        }
      }
      output.fields[key] = clean;
    }
  }
  return output;
}

function buildPartnerEnvelope(options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  const checkedAt = scalar(o.checkedAt);
  const results = (Array.isArray(o.results) ? o.results : []).map(input => {
    const r = input && typeof input === 'object' ? input : {};
    const mapping = mapVerdict(r);
    const suppressed = r.status === 'skipped' && Array.isArray(r.reasonCodes) &&
      r.reasonCodes.includes('suppressed_by_request');
    const reasons = suppressed ? ['not_checked'] :
      Array.isArray(r.reasonCodes) ? r.reasonCodes.filter(code => typeof code === 'string') : [];
    const confidence = typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? r.confidence : 0;
    const confidenceBand = hasIntegrityAbstention({ reasonCodes: reasons }) ? 'low'
      : confidence >= 0.85 ? 'high' : confidence >= 0.6 ? 'medium' : 'low';
    const result = {
      sourceId: scalar(r.sourceId), sourceName: scalar(r.sourceName ?? r.name ?? r.source),
      category: scalar(r.category), verdict: mapping.verdict, state: mapping.state,
      reasonCodes: reasons, confidenceBand,
      httpStatus: typeof r.statusCode === 'number' && Number.isFinite(r.statusCode) ? r.statusCode : null,
      profileUrl: !suppressed && typeof r.url === 'string' ? validHttpsUrl(r.url) : null,
      checkedAt: r.status === 'manual' ? null : scalar(r.evidence?.checkedAt) ?? checkedAt,
      retryable: mapping.retryable, nextAction: mapping.nextAction,
      evidenceHash: scalar(r.provenance?.evidenceHash ?? r.evidence?.evidenceHash),
    };
    if (isManualLane(r)) {
      result.lane = 'manual';
      result.outcome = scalar(r.outcome) || r.status;
      result.attempted = r.attempted === true;
      result.attemptedAt = scalar(r.attemptedAt);
      result.finalUrl = typeof r.finalUrl === 'string' ? validHttpsUrl(r.finalUrl) : null;
      result.reason = scalar(r.reason);
      result.controlProbe = source(r.controlProbe, ['eligible', 'outcome', 'demoted']);
    }
    if (mapping.access) result.access = mapping.access;
    if (typeof r.retryAfterSeconds === 'number' && Number.isFinite(r.retryAfterSeconds)) {
      result.retryAfterSeconds = r.retryAfterSeconds;
    }
    if (mapping.verdict === 'found') {
      const enrichment = enrichmentEnvelope(r.enrichment);
      if (enrichment) result.enrichment = enrichment;
    }
    if (Array.isArray(r.clues)) {
      const clues = r.clues.map(createClue).filter(Boolean);
      if (clues.length) result.clues = clues;
    }
    return result;
  });
  const counts = { found: 0, not_found: 0, unknown: 0, blocked: 0, deleted: 0, not_checked: 0,
    timeout: 0, error: 0, auth_required: 0, manual: 0 };
  for (const result of results) counts[result.lane === 'manual' ? 'manual' : result.verdict]++;
  const envelope = {
    apiVersion: PARTNER_API_VERSION, requestKey: scalar(o.requestKey), username: scalar(o.username),
    checkedAt, catalogueHash: scalar(o.catalogueHash), classifierVersion: scalar(o.classifierVersion),
    classifierHash: scalar(o.classifierHash), evidenceSchemaVersion: scalar(o.evidenceSchemaVersion),
    complete: o.complete !== false && !results.some(result => result.verdict === 'not_checked' &&
      result.reasonCodes.includes('deadline_exceeded')),
    counts, results,
  };
  if (results.some(result => result.lane === 'manual')) {
    envelope.manualAttempts = manualAttemptSummary(results.map(result => ({
      ...result, status: result.state,
    })));
  }
  if (o.billing && typeof o.billing === 'object' && !Array.isArray(o.billing)) {
    envelope.billing = {};
    for (const key of ['creditsCharged', 'creditsRefunded']) {
      if (typeof o.billing[key] === 'number' && Number.isFinite(o.billing[key])) envelope.billing[key] = o.billing[key];
    }
  }
  return envelope;
}

module.exports = { PARTNER_API_VERSION, mapVerdict, buildPartnerEnvelope };
