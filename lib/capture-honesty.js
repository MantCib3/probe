(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CaptureHonesty = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const REASON_MESSAGES = Object.freeze({
    blocked: 'The source blocked or challenged the request, so profile details could not be captured.',
    not_found: 'The source did not return a profile to capture.',
    fetch_error: 'The request failed or timed out before profile details could be captured.',
    unknown: 'The probe was inconclusive, so profile details were not captured.',
    engine_resolved: 'The engine resolved the account without an eligible profile extraction.',
    unsupported_content: 'The response content type is not supported for this capture.',
    not_attempted: 'Profile extraction was not attempted; the specific cause is unavailable.',
    suppressed: 'Capture was not attempted because the request was suppressed.',
    privacy_restricted: 'Profile extraction is restricted for this source.',
    no_body: 'The response had no body to extract.',
    extraction_error: 'Profile extraction could not be completed.',
    metadata_only: 'Free capture extracts page metadata, not profile fields.',
    capture_failed: 'Capture failed before profile extraction could be completed.',
    request_rejected: 'The capture request was rejected before fetching.',
    skipped: 'The source was skipped before profile extraction.',
    body_truncated: 'The response body was truncated before profile fields could be captured.',
    no_extraction_rules: 'No applicable profile extraction rules are available for this response.',
    no_fields_matched: 'Extraction was attempted, but no meaningful profile fields matched.',
    manual_prohibited: 'The manual source was not attempted because automated access is prohibited.',
    manual_deadline: 'The manual source was not attempted before the scan deadline.',
    manual_robots_unverified: 'The manual source was not attempted because its robots rules could not be verified.',
    manual_start_error: 'The manual attempt could not be started, so no profile details were captured.',
    manual_metadata_only: 'The manual attempt collected page metadata but did not extract profile fields.',
  });

  function sanitizeCaptureEmptyReason(value) {
    const code = value && value.code;
    return typeof code === 'string' && Object.hasOwn(REASON_MESSAGES, code)
      ? { code, message: REASON_MESSAGES[code] } : undefined;
  }

  function withArchiveTrace(result) {
    if (Object.hasOwn(result, 'archiveTrace')) return result;
    return { ...result, archiveTrace: { items: [], checks: [], message: 'archive traces not checked' } };
  }

  function meaningful(value, field) {
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'boolean') return value || field === 'isAdmin' || field === 'isModerator';
    if (Array.isArray(value)) return value.some(item => meaningful(item, field));
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([key, item]) => meaningful(item, key));
    }
    return false;
  }

  function captureEmptyReason(result) {
    result = result || {};
    if (meaningful(result.profile)) return undefined;
    const attempt = result.captureAttempt || {};
    const status = result.status || result.verdict;
    const error = result.error || '';
    const codes = Array.isArray(result.reasonCodes) ? result.reasonCodes.slice() : [];
    if (typeof result.reason === 'string') codes.push(result.reason);
    const reason = code => ({ code, message: REASON_MESSAGES[code] });

    if (status === 'blocked' || status === 'auth_required' || error === 'capture_blocked' ||
        codes.some(code => ['blocked', 'body_authentication_required', 'engine_login_wall'].includes(code)) ||
        (error === 'capture_upstream_status' && [401, 403, 429].includes(result.statusCode))) {
      return reason('blocked');
    }
    if (status === 'not_found' || status === 'deleted' || error === 'capture_not_found' || codes.includes('not_found') ||
        (error === 'capture_upstream_status' && [404, 410].includes(result.statusCode))) {
      return reason('not_found');
    }
    if (status === 'timeout' || status === 'error' || attempt.fetchError === true ||
        codes.some(code => ['fetch_error', 'request_timeout', 'probe_timeout', 'request_error', 'network_error', 'probe_rejected'].includes(code))) {
      return reason('fetch_error');
    }
    if (attempt.attempted === false && attempt.reason === 'metadata_only') {
      return reason('metadata_only');
    }
    if (attempt.truncated === true || result.truncated === true ||
        codes.some(code => ['body_truncated', 'site_positive_message_missing_incomplete_body',
          'site_absence_unconfirmed_incomplete_body', 'site_absence_unconfirmed_read_ceiling'].includes(code))) {
      return reason('body_truncated');
    }
    if (codes.includes('suppressed_by_request')) {
      return reason('suppressed');
    }
    if (result.lane === 'manual') {
      const manualReasons = {
        not_attempted_prohibited: 'manual_prohibited',
        not_attempted_deadline: 'manual_deadline',
        not_attempted_robots_unverified: 'manual_robots_unverified',
        not_attempted_error: 'manual_start_error',
        not_attempted_suppressed: 'suppressed',
      };
      if (Object.hasOwn(manualReasons, result.outcome)) return reason(manualReasons[result.outcome]);
      if (result.attempted === true && status === 'found') return reason('manual_metadata_only');
    }
    if (status === 'skipped') {
      return reason('skipped');
    }
    if (attempt.attempted === false) {
      if (attempt.reason === 'engine_resolved') {
        return reason('engine_resolved');
      }
      if (attempt.reason === 'unsupported_content') {
        return reason('unsupported_content');
      }
      return reason(['no_body', 'privacy_restricted', 'request_rejected', 'suppressed',
        'extraction_error', 'capture_failed'].includes(attempt.reason) ? attempt.reason : 'not_attempted');
    }
    if (attempt.rulesAvailable === false) {
      return reason('no_extraction_rules');
    }
    if (attempt.attempted === true) {
      return reason('no_fields_matched');
    }
    if (status === 'unknown') {
      return reason('unknown');
    }
    return sanitizeCaptureEmptyReason(result.captureEmptyReason) ||
      reason('not_attempted');
  }

  return { captureEmptyReason, sanitizeCaptureEmptyReason, withArchiveTrace, REASON_MESSAGES };
}));
