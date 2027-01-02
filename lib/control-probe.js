'use strict';

const crypto = require('node:crypto');
const { isValidUsername } = require('./validation');
const { incompatibleReason } = require('../username-rules');

const ABSENCE_FOUND_REASONS = Object.freeze([
  'site_expected_status',
  'site_status_code_200',
  'skip_body_check_enabled',
  'adapter_head_expected_status',
  'body_guard_username_match',
  'site_auth_redirect_found',
  'site_redirect_found',
]);

const STRONG_FOUND_REASONS = new Set([
  'site_positive_message',
  'username_present_in_body',
  'adapter_json_positive',
  'engine_json_identity_match',
  'engine_exact_member_link',
  'site_redirect_identity_marker',
]);

const CONTROL_REQUIRED_REASONS = new Set([
  'instagram_profile_identity_match',
  'wikipedia_local_account_match',
  'wikimedia_global_account_match',
]);

function requiresConclusiveControl(result) {
  return Array.isArray(result?.reasonCodes) &&
    result.reasonCodes.some(reason => CONTROL_REQUIRED_REASONS.has(reason));
}

function controlProbeEnabled(env = process.env) {
  return env.PROBE_STAGING === '1' && env.PROBE_CONTROL_PROBE !== '0';
}

function isControlProbeEligible(site, result) {
  if (result?.lane === 'manual') {
    return result.status === 'found' && result.attempted === true &&
      !site?.engineId && !site?.engineProvenance &&
      !site?.credential && !site?.resolvedCredential;
  }
  return result?.status === 'found' &&
    Array.isArray(result.reasonCodes) &&
    (requiresConclusiveControl(result) ||
      (result.reasonCodes.some(reason => ABSENCE_FOUND_REASONS.includes(reason)) &&
       !result.reasonCodes.some(reason => STRONG_FOUND_REASONS.has(reason)))) &&
    !site?.engineId && !site?.engineProvenance &&
    !site?.requiresAuth && !site?.undetectable &&
    !site?.credential && !site?.resolvedCredential;
}

function candidateFor(site, username, length, randomBytes) {
  const runs = [...username.matchAll(/[a-zA-Z0-9]+/g)];
  if (!runs.length) return null;
  const separators = username.length - runs.reduce((total, match) => total + match[0].length, 0);
  const targetLength = Math.max(length, separators + 1);
  if (targetLength > 50) return null;
  const lengths = runs.map(match => match[0].length);
  const longest = lengths.reduce((best, size, index) =>
    size > lengths[best] ? index : best, 0);
  lengths[longest] += targetLength - username.length;
  if (lengths[longest] < 1) return null;

  let runIndex = 0;
  let result = '';
  for (let index = 0; index < username.length;) {
    if (!/[a-zA-Z0-9]/.test(username[index])) {
      result += username[index++];
      continue;
    }
    const bytes = randomBytes(lengths[runIndex]);
    if (!bytes || bytes.length < lengths[runIndex]) return null;
    for (let offset = 0; offset < lengths[runIndex]; offset++) {
      const firstCharacter = result.length === 0;
      const alphabet = firstCharacter ? 'abcdefghijklmnopqrstuvwxyz' : 'abcdefghijklmnopqrstuvwxyz0123456789';
      result += alphabet[bytes[offset] % alphabet.length];
    }
    while (index < username.length && /[a-zA-Z0-9]/.test(username[index])) index++;
    runIndex++;
  }
  return isValidUsername(result) && incompatibleReason(site, result) === null &&
    result.toLowerCase() !== username.toLowerCase() ? result : null;
}

function generateControlUsername(site, username, randomBytes = crypto.randomBytes) {
  if (typeof username !== 'string' || typeof randomBytes !== 'function') return null;
  const preferredLength = Math.max(username.length, 12);
  // For short handles, extending the longest run reaches the entropy floor; entropy matters more than exact shape.
  const lengths = [...new Set([preferredLength, 16, 14, 12, 10, 8])];
  for (const length of lengths) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const candidate = candidateFor(site, username, length, randomBytes);
        if (candidate) return candidate;
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

function applyControlOutcome(result, controlStatus, unavailableOutcome) {
  const outcome = unavailableOutcome || (controlStatus === 'found' ? 'control_found'
    : controlStatus === 'not_found' ? 'control_not_found' : 'control_inconclusive');
  if (controlStatus === 'found' || (outcome !== 'control_not_found' && requiresConclusiveControl(result))) {
    const reason = outcome === 'control_found' ? 'control_probe_also_found'
      : outcome === 'cap_reached' ? 'control_probe_cap_reached'
        : outcome === 'control_unavailable' ? 'control_probe_unavailable' : 'control_probe_inconclusive';
    const reasonCodes = [...(result.reasonCodes || []), reason];
    const demoted = { ...result, status: 'unknown', confidence: 0.3,
      ...(outcome === 'control_found' ? { sourceNeedsFix: true } : {}),
      ...(result.lane === 'manual' ? {
        outcome: 'unknown', reason: outcome === 'control_found'
          ? 'The made-up control username also matched; this source needs a marker fix.'
          : 'The control probe did not provide a conclusive result.',
      } : {}),
      confidenceKind: 'uncalibrated_evidence_strength_bucket', reasonCodes,
      ...(result.evidence ? { evidence: { ...result.evidence, reasons: reasonCodes } } : {}),
      controlProbe: { eligible: true, outcome, demoted: true } };
    for (const key of ['profile', 'profileMetadata', 'profileProvenance', 'captureMetadata', 'enrichment', 'clues', 'entityLinks', 'displayName']) {
      if (key === 'captureMetadata' && result.lane === 'manual') continue;
      delete demoted[key];
    }
    return demoted;
  }
  return {
    ...result,
    controlProbe: {
      eligible: true,
      outcome,
      demoted: false,
    },
  };
}

function createControlProbeBudget({ priorityPending = false } = {}) {
  const limit = 40;
  // Demoted counts verdict changes, including inconclusive or unattempted controls.
  const counts = {
    enabled: true, eligible: 0, attempted: 0, demoted: 0, corroborated: 0,
    inconclusive: 0, unavailable: 0, capSkipped: 0,
  };
  let reserved = 0;
  let consumed = 0;
  return {
    releasePriority() {
      priorityPending = false;
    },
    noteDemotion() {
      counts.demoted++;
    },
    reserve(priority = false) {
      counts.eligible++;
      if (priority) priorityPending = false;
      if (consumed + reserved >= limit - (priorityPending ? 1 : 0)) {
        counts.capSkipped++;
        return null;
      }
      reserved++;
      let state = 'reserved';
      return {
        unavailable() {
          if (state !== 'reserved') return;
          state = 'unavailable';
          reserved--;
          counts.unavailable++;
        },
        start() {
          if (state !== 'reserved') return false;
          state = 'attempted';
          reserved--;
          consumed++;
          counts.attempted++;
          return true;
        },
        finish(outcome, demoted = outcome === 'demoted') {
          if (state !== 'attempted') return;
          state = 'finished';
          if (demoted) counts.demoted++;
          if (outcome === 'corroborated') counts.corroborated++;
          else if (outcome !== 'demoted') counts.inconclusive++;
        },
      };
    },
    summary() {
      return { ...counts };
    },
  };
}

module.exports = {
  ABSENCE_FOUND_REASONS, controlProbeEnabled, isControlProbeEligible,
  generateControlUsername, applyControlOutcome, createControlProbeBudget,
};
