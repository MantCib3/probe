'use strict';

const crypto = require('node:crypto');
const { canonicalJson } = require('./evidence-envelope');
const { validHttpsUrl, validIso } = require('./enrichment');
const { traceFields } = require('./trace-presentation');

const CLUE_SCHEMA_VERSION = 1;
const CLUE_KINDS = Object.freeze(['former_username', 'account_state', 'activity_trace',
  'handle_lead', 'profile_link', 'shared_link', 'friend_list_member',
  'image_hash_match', 'bio_text_overlap', 'archived_snapshot', 'indexed_authored', 'indexed_mention',
  'public_account_claim', 'ssh_key_match']);
const EPISTEMIC_STATES = Object.freeze(['observed', 'extracted', 'inferred', 'verified']);
const HANDLE = /^[A-Za-z0-9._-]{1,50}$/;

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const url = validHttpsUrl(value);
  return url && new URL(url).hostname.replace(/\.$/, '').includes('.') ? url : null;
}

function text(value, max = 280) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
  return clean.trim() ? clean : null;
}

function createClue(input) {
  try {
    if (!input || typeof input !== 'object' || !CLUE_KINDS.includes(input.kind) ||
        !EPISTEMIC_STATES.includes(input.epistemicState)) return null;
    const target = input.target;
    const p = input.provenance;
    const raw = input.payload;
    if (!target || typeof target.handle !== 'string' || !HANDLE.test(target.handle) ||
        typeof target.sourceId !== 'string' || !target.sourceId.trim() || target.sourceId.length > 100 ||
        !p || typeof p !== 'object' || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const sourceUrl = httpsUrl(p.sourceUrl);
    const observedAt = validIso(p.observedAt);
    if (!sourceUrl || !observedAt || typeof p.extractionMethod !== 'string' ||
        !p.extractionMethod.trim() || p.extractionMethod.length > 100) return null;
    const provenance = { sourceUrl, observedAt, extractionMethod: p.extractionMethod,
      evidenceHash: null, classifierVersion: null, catalogueHash: null, validFrom: null, validTo: null };
    if (['public_account_claim', 'ssh_key_match'].includes(input.kind)) {
      if (p.sourceTier !== 'first_party_public') return null;
      provenance.sourceTier = p.sourceTier;
    }
    for (const key of ['evidenceHash', 'classifierVersion', 'catalogueHash']) {
      if (p[key] != null) {
        if (typeof p[key] !== 'string' || p[key].length > 128) return null;
        provenance[key] = p[key];
      }
    }
    for (const key of ['validFrom', 'validTo']) {
      if (p[key] != null) {
        provenance[key] = validIso(p[key]);
        if (!provenance[key]) return null;
      }
    }
    if (provenance.validFrom && provenance.validTo &&
        provenance.validFrom > provenance.validTo) return null;
    const payload = {};
    function required(key, validate) {
      const value = validate(raw[key]);
      if (value === null || value === false) throw new TypeError('Invalid payload');
      payload[key] = value;
    }
    function optional(key, validate) {
      if (raw[key] != null) required(key, validate);
    }
    const handle = value => typeof value === 'string' && HANDLE.test(value) ? value : null;
    const choice = choices => value => choices.includes(value) ? value : null;
    const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
    switch (input.kind) {
      case 'former_username':
        required('formerHandle', value => handle(value) ||
          (typeof value === 'string' && value.length <= 253 &&
          /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value) ? value : null));
        required('proofLevel', choice(['F1', 'F2', 'F3', 'F4', 'count_only', 'redirect_only', 'snippet_only']));
        optional('renameCount', value => Number.isSafeInteger(value) && value >= 0 ? value : null);
        optional('sourceName', value => text(value, 100));
        optional('fieldPath', value => text(value, 200));
        optional('profileUrl', httpsUrl);
        optional('did', value => typeof value === 'string' && /^did:plc:[a-z2-7]{24}$/.test(value) ? value : null);
        optional('firstSeen', validIso);
        optional('superseded', validIso);
        optional('changedAt', validIso);
        optional('firstCid', value => typeof value === 'string' && /^[a-zA-Z0-9]{1,128}$/.test(value) ? value : null);
        optional('supersededCid', value => typeof value === 'string' && /^[a-zA-Z0-9]{1,128}$/.test(value) ? value : null);
        optional('caveat', text);
        break;
      case 'account_state':
        required('state', choice(['deleted', 'suspended', 'deactivated', 'private', 'reassigned', 'verified']));
        required('marker', text);
        break;
      case 'activity_trace':
        required('activity', choice(['authored', 'mentioned', 'quoted']));
        optional('authorMarker', text);
        optional('timestamp', validIso);
        optional('corroborationUrl', httpsUrl);
        break;
      case 'handle_lead': required('leadHandle', handle); break;
      case 'public_account_claim':
        required('service', value => typeof value === 'string' && /^[a-z0-9_-]{1,40}$/.test(value) ? value : null);
        required('linkUrl', httpsUrl);
        optional('linkedHandle', handle);
        required('assertion', choice(['self_asserted']));
        break;
      case 'ssh_key_match':
        required('fingerprint', value => typeof value === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value) ? value : null);
        required('peerHandle', handle);
        required('peerSourceId', value => choice(['GitHub', 'GitLab', 'Codeberg'])(value));
        required('peerUrl', httpsUrl);
        break;
      case 'profile_link':
      case 'shared_link':
        optional('linkedHandle', handle);
        optional('linkedSourceId', value => text(value, 100));
        required('linkUrl', httpsUrl);
        break;
      case 'friend_list_member': required('memberHandle', handle); break;
      case 'image_hash_match':
        required('hashDistance', value => finite(value) !== null && value >= 0 ? value : null);
        required('threshold', value => finite(value) !== null && value > 0 ? value : null);
        break;
      case 'bio_text_overlap': required('overlapText', text); break;
      case 'archived_snapshot':
        required('originalUrl', httpsUrl);
        required('archivedUrl', httpsUrl);
        required('timestamp', validIso);
        required('source', value => text(value, 100));
        required('label', text);
        required('tier', choice(['archive_capture']));
        required('coverage', text);
        optional('captureStatus', value => typeof value === 'string' && /^[1-5]\d\d$/.test(value) ? value : null);
        break;
      case 'indexed_authored':
      case 'indexed_mention':
        required('url', httpsUrl);
        required('source', value => text(value, 100));
        required('label', text);
        required('tier', choice([input.kind === 'indexed_authored' ? 'explicit_author' : 'mention']));
        required('coverage', text);
        optional('timestamp', validIso);
        optional('excerpt', text);
        break;
    }
    const cleanTarget = { handle: target.handle, sourceId: target.sourceId };
    const id = crypto.createHash('sha256').update(canonicalJson({
      kind: input.kind, target: cleanTarget, payload,
      provenance: { sourceUrl, extractionMethod: p.extractionMethod },
    })).digest('hex');
    const clue = { schemaVersion: CLUE_SCHEMA_VERSION, id, kind: input.kind,
      epistemicState: input.epistemicState, vettingState: 'unvetted',
      ...(['former_username', 'public_account_claim', 'ssh_key_match'].includes(input.kind)
        ? { verdictContribution: 'none' } : {}),
      target: cleanTarget, payload, provenance };
    if (['archived_snapshot', 'indexed_authored', 'indexed_mention'].includes(input.kind)) {
      clue.verdictContribution = 'none';
      if (input.kind !== 'archived_snapshot') {
        optional('engine', value => text(value, 100));
        optional('originalUrl', httpsUrl);
        optional('captureDate', validIso);
      }
      if (raw.presentation && typeof raw.presentation === 'object' && !Array.isArray(raw.presentation)) {
        payload.presentation = traceFields(clue);
      }
    }
    return clue;
  } catch (_) {
    return null;
  }
}

function assessCluePromotion(clue) {
  const valid = createClue(clue);
  if (!valid) return { eligible: false, reasons: ['invalid_clue'] };
  const { kind, payload: p, provenance } = valid;
  const reasons = [];
  switch (kind) {
    case 'former_username':
      if (!['F1', 'F2', 'F3', 'F4'].includes(p.proofLevel)) reasons.push(`${p.proofLevel}_insufficient`);
      if (!provenance.validFrom && !provenance.validTo) reasons.push('validity_window_required');
      break;
    case 'activity_trace':
      if (p.activity !== 'authored') reasons.push('not_authorship');
      else {
        if (!p.authorMarker) reasons.push('author_marker_required');
        if (!p.timestamp) reasons.push('timestamp_required');
        if (!p.corroborationUrl || p.corroborationUrl === provenance.sourceUrl) reasons.push('distinct_corroboration_required');
      }
      break;
    case 'profile_link':
    case 'shared_link':
      if (!p.linkedHandle || !p.linkedSourceId) reasons.push('linked_target_required');
      break;
    case 'friend_list_member':
    case 'handle_lead':
    case 'public_account_claim':
    case 'ssh_key_match':
    case 'bio_text_overlap': reasons.push('human_vetting_required'); break;
    case 'archived_snapshot':
    case 'indexed_authored':
    case 'indexed_mention': reasons.push('human_vetting_required'); break;
    case 'image_hash_match':
      if (p.hashDistance > p.threshold) reasons.push('distance_exceeds_threshold');
      break;
  }
  return { eligible: reasons.length === 0, reasons };
}

module.exports = { CLUE_SCHEMA_VERSION, CLUE_KINDS, EPISTEMIC_STATES, createClue, assessCluePromotion };
