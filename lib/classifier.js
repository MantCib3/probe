'use strict';

const crypto = require('crypto');
const { URL } = require('url');
const sourceRequestAdapter = require('../source-request-adapter');
const { normalizeHandle, actorProfile, isActorNotFound } = require('./bluesky-plc');
const {
  EVIDENCE_SCHEMA_VERSION, CONFIDENCE_KIND, CLASSIFIER_VERSION, attachEvidenceEnvelope,
} = require('./evidence-envelope');

// These signals mean the observed response is materially ambiguous, not merely
// incomplete; browser rendering or archive history must not turn them into found.
const INTEGRITY_ABSTENTION_REASONS = new Set([
  'redirect_location_missing',
  'redirect_location_invalid',
  'redirect_hop_limit',
  'redirect_requires_follow',
  'redirect_profile_identity_lost',
  'redirect_auth_login',
  'redirect_bot_challenge',
  'cloudflare_or_challenge_detected',
  'title_blocked_pattern',
  'body_blocked_pattern',
  'body_authentication_required',
  'body_rate_limited',
  'site_marker_conflict',
  'site_positive_message_missing',
  'site_positive_message_missing_incomplete_body',
  'site_absence_unconfirmed_incomplete_body',
  'site_absence_unconfirmed_read_ceiling',
  'adapter_predicate_conflict',
  'adapter_json_inconclusive',
  'adapter_json_invalid',
  'adapter_head_status_unexpected',
  'stackexchange_multiple_exact_matches',
  'stackexchange_results_truncated',
  'stackexchange_quota_exceeded',
  'stackexchange_api_error',
  'stackexchange_response_invalid',
  'wikipedia_local_account_inconclusive',
  'wikimedia_global_account_inconclusive',
]);

function hasIntegrityAbstention(result) {
  return Array.isArray(result && result.reasonCodes) &&
    result.reasonCodes.some(reason => INTEGRITY_ABSTENTION_REASONS.has(reason));
}

// Known authentication/login redirect path fragments; redirects are ambiguous by default.
const AUTH_REDIRECT_PATTERNS = [
  '/login', '/signin', '/sign-in', '/signup', '/sign-up', '/register',
  '/auth', 'accounts/login', 'account/login', 'users/sign_in',
  'login?', 'signin?', '?redirect=', '?returnurl=', '?next=',
  '?returnto=', '?redirecturi=', 'session/new',
];

// HTML title substrings that indicate a 200 page is actually a "not found" error
const NOT_FOUND_TITLE_PATTERNS = [
  'page not found', 'user not found', 'profile not found',
  'account not found', '404', 'nothing here', 'does not exist',
  "doesn't exist", 'no such user', 'not available',
];

// Title/body patterns that mean a bot-protection wall is blocking us
const BLOCKED_TITLE_PATTERNS = [
  'client challenge', 'just a moment', 'attention required',
  'ddos-guard', 'enable javascript and cookies', 'checking your browser',
  'one more step', 'please wait', 'security check', 'sina visitor system',
  "making sure you're not a bot", 'making sure you&#39;re not a bot',
];

// Body patterns that indicate JS-challenge / bot-protection pages (no title available)
const BLOCKED_BODY_PATTERNS = [
  'please enable js and disable any ad blocker',
  'please enable javascript and cookies to continue',
  'this process is automatic',
  'checking if the site connection is secure',
  'cf-challenge-running',
  'cf-chl-',
  // Cloudflare managed/JS challenge bootstrap; never present on a served page
  'window._cf_chl_opt',
];

const AUTH_BODY_PATTERNS = [
  'authorization required',
  'authentication required',
  'sign in to continue',
  'log in to continue',
  'please sign in to view this profile',
  'you must be logged in to view this page',
];

const RATE_LIMIT_BODY_PATTERNS = [
  'rate limit exceeded',
  'too many requests',
  'you are being rate limited',
];

// Exact library constants that quote a rate-limit message on ordinary pages.
// Only these literal strings are ignored; any other occurrence still counts.
const BENIGN_RATE_LIMIT_SNIPPETS = [
  // New Relic browser agent (session replay) error-message table
  'too_many:{message:"429: too many requests",sm:"too-many"}',
];

function hasRateLimitText(lowerBody) {
  const text = BENIGN_RATE_LIMIT_SNIPPETS.reduce((body, snippet) => body.split(snippet).join(''), lowerBody);
  return RATE_LIMIT_BODY_PATTERNS.some(pattern => text.includes(pattern));
}

// Body-text substrings that reliably indicate a missing profile (case-insensitive)
const NOT_FOUND_BODY_PATTERNS = [
  "this account doesn't exist",
  "this user doesn't exist",
  "this profile doesn't exist",
  "sorry, this account doesn't exist",
  "sorry, this page isn't available",
  "the specified profile could not be found",
  "profile could not be found",
  "no such user",
  "we couldn't find this user",
  "we can't find this account",
  "we couldn't find that user",
  "couldn't find that user",
  "user not found",
  "profile not found",
  "account not found",
  "member not found",
  "this username is not registered",
  "username is not available",
  "there is currently no user",
  "the user you requested",
  "page you requested does not exist",
  "the page you're looking for doesn't exist",
  "the page you are looking for isn't here",
  "the page you are looking for isn&#39;t here",
  "the requested page could not be found",
  "hmm, the page you were looking for",
  "oops! that page doesn't exist",
  "there's nothing here.",
  "that page doesn't exist",
  "we can't find this page",
  "this content isn't available",
  "this page isn't available",
  "no user with that username",
  "this page could not be found",
];

/* Phrases that indicate the account existed but is now gone (suspended/banned/deleted) */
const DELETED_BODY_PATTERNS = [
  "no longer exists",
  "account has been suspended",
  "account is suspended",
  "account was suspended",
  "this account has been suspended",
  "has been permanently suspended",
  "account has been deactivated",
  "account was deactivated",
  "this account has been deactivated",
  "account has been deleted",
  "account was deleted",
  "this account has been deleted",
  "account has been terminated",
  "account has been banned",
  "account was banned",
  "this account has been banned",
  "account has been closed",
  "account was closed",
  "user has been suspended",
  "user is suspended",
  "user has been deactivated",
  "user has been banned",
  "account has been withheld",
  "this account has been withheld",
];

/* ── Response classifier ─────────────────────────────────────────────── */
function hashBodySample(body) {
  return crypto.createHash('sha256').update(String(body || '').slice(0, 2048)).digest('hex');
}

function makeClassifiedResult(base, status, reasonCodes, confidence, extra = {}) {
  return {
    ...base,
    status,
    confidence,
    confidenceKind: CONFIDENCE_KIND,
    reasonCodes,
    evidence: {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      classifierVersion: CLASSIFIER_VERSION,
      checkedAt: new Date().toISOString(),
      method: base.detectionMethod,
      statusCode: base.statusCode,
      bodyHash: base.bodyHash,
      reasons: reasonCodes,
    },
    ...extra,
  };
}

function normalizeResult(result, context = {}) {
  if (result.status === 'manual') {
    const reasonCodes = Array.isArray(result.reasonCodes) && result.reasonCodes.length
      ? result.reasonCodes : ['manual_check_required'];
    const evidence = {
      ...(result.evidence || {}),
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      classifierVersion: result.evidence?.classifierVersion || CLASSIFIER_VERSION,
      method: null,
      statusCode: result.statusCode || 0,
      bodyHash: result.bodyHash || null,
      reasons: reasonCodes,
    };
    delete evidence.checkedAt;
    return attachEvidenceEnvelope({
      ...result,
      detectionMethod: null,
      confidence: typeof result.confidence === 'number' ? result.confidence : 0.5,
      reasonCodes,
      evidence,
    }, context);
  }

  if (typeof result.confidence === 'number' && Array.isArray(result.reasonCodes) && result.evidence) {
    return attachEvidenceEnvelope(result, context);
  }

  const fallbackReason = result.status === 'timeout' ? 'request_timeout'
    : result.status === 'error' ? 'request_error'
    : result.status === 'unknown' ? 'inconclusive_result'
    : `status_${result.status}`;

  const confidenceByStatus = {
    found: 0.72,
    deleted: 0.8,
    not_found: 0.9,
    unknown: 0.3,
    timeout: 0.12,
    error: 0.1,
  };

  const reasonCodes = Array.isArray(result.reasonCodes) && result.reasonCodes.length
    ? result.reasonCodes
    : [fallbackReason];

  return attachEvidenceEnvelope({
    ...result,
    confidence: confidenceByStatus[result.status] ?? 0.5,
    reasonCodes,
    evidence: result.evidence || {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      classifierVersion: CLASSIFIER_VERSION,
      checkedAt: new Date().toISOString(),
      method: result.resolvedBy === 'browser' ? 'browser' : 'http',
      statusCode: result.statusCode || 0,
      bodyHash: result.bodyHash || null,
      reasons: reasonCodes,
    },
  }, context);
}

function positiveMarkerMatches(site, username, body) {
  if (site.positiveMsg && !body.includes(site.positiveMsg)) return false;
  if (site.positiveIdentityMarkers) {
    if (!username) return false;
    const lowerBody = body.toLowerCase();
    return site.positiveIdentityMarkers.some(marker =>
      lowerBody.includes(marker.replace('{}', username).toLowerCase()));
  }
  return Boolean(site.positiveMsg);
}

function exactXenForoMemberLinkMatches(username, body, responseUrl) {
  if (!username) return false;
  const $ = require('./html-query').load(body);
  const containers = $('.memberHeader-content, .profilePage');
  if (!containers.length) return false;
  const target = username.toLowerCase();
  let baseUrl;
  try { baseUrl = new URL(responseUrl, 'https://xenforo.invalid'); }
  catch (_) { return false; }
  return containers.find('a[href]').toArray().some(anchor => {
    let href = $(anchor).attr('href');
    if (!href) return false;
    try {
      const link = new URL(href, baseUrl);
      if (link.origin !== baseUrl.origin) return false;
      const path = link.pathname;
      const match = path.match(/(?:^|\/)members\/([^/?#]+)/i);
      if (!match) return false;
      const slug = decodeURIComponent(match[1]).toLowerCase();
      return slug === target ||
        (slug.startsWith(`${target}.`) && /^\d+$/.test(slug.slice(target.length + 1)));
    } catch (_) {
      return false;
    }
  });
}

// The Stack Exchange `inname` filter matches partial display names, so only a
// whole-name (case-insensitive) match counts. Display names are not unique.
function classifyStackExchangeUsers(username, base, sc, body) {
  let data = null;
  try { data = JSON.parse(body); } catch (_) { /* handled below */ }
  if (sc === 429 || sc === 403 || data?.error_name === 'throttle_violation') {
    return makeClassifiedResult(base, 'blocked', ['stackexchange_quota_exceeded'], 0.9);
  }
  if (sc !== 200 || data?.error_id !== undefined) {
    return makeClassifiedResult(base, 'unknown', ['stackexchange_api_error'], 0.3);
  }
  if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean' ||
      data.items.some(item => typeof item?.display_name !== 'string')) {
    return makeClassifiedResult(base, 'unknown', ['stackexchange_response_invalid'], 0.3);
  }
  const target = username.toLowerCase();
  const exact = data.items.filter(item => item.display_name.toLowerCase() === target);
  const candidates = exact.map(item => ({ name: item.display_name, url: String(item.link) }))
    .filter(candidate => candidate.url.startsWith('https://stackoverflow.com/users/'));
  if (exact.length > 1) {
    return makeClassifiedResult(base, 'unknown', ['stackexchange_multiple_exact_matches'], 0.3, { candidates });
  }
  if (data.has_more) {
    return makeClassifiedResult(base, 'unknown', ['stackexchange_results_truncated'], 0.3, { candidates });
  }
  if (!exact.length) {
    return makeClassifiedResult(base, 'not_found', ['stackexchange_no_exact_display_name'], 0.9);
  }
  if (!candidates.length) {
    return makeClassifiedResult(base, 'unknown', ['stackexchange_response_invalid'], 0.3);
  }
  return makeClassifiedResult(base, 'found', ['stackexchange_exact_display_name'], 0.9, { url: candidates[0].url });
}

// MediaWiki canonicalizes underscores and whitespace, then capitalizes only
// the first character. The remaining characters are case-sensitive.
function normalizeWikimediaName(name) {
  if (typeof name !== 'string') return '';
  const cleaned = name.replace(/_/g, ' ').replace(/ +/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length ? chars[0].toUpperCase() + chars.slice(1).join('') : '';
}

function classifyWikimediaAccount(site, username, base, sc, body, bodyIncomplete) {
  const local = site.name === 'Wikipedia';
  const prefix = local ? 'wikipedia_local_account' : 'wikimedia_global_account';
  const inconclusive = () => makeClassifiedResult(base, 'unknown', [`${prefix}_inconclusive`], 0.3);
  if (sc === 403 || sc === 429) {
    return makeClassifiedResult(base, 'blocked', [`${prefix}_inconclusive`], 0.9);
  }
  if (sc !== 200 || bodyIncomplete) return inconclusive();
  let data;
  try { data = JSON.parse(body); } catch (_) { return inconclusive(); }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.hasOwn(data, 'error') || Object.hasOwn(data, 'errors') ||
      Object.hasOwn(data, 'warnings') || Object.hasOwn(data, 'continue')) return inconclusive();
  let row;
  if (local) {
    if (!Array.isArray(data.query?.users) || data.query.users.length !== 1) return inconclusive();
    [row] = data.query.users;
  } else {
    row = data.query?.globaluserinfo;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.hasOwn(row, 'invalid')) {
    return inconclusive();
  }
  const requested = normalizeWikimediaName(username);
  const name = normalizeWikimediaName(row.name);
  if (!requested || (local && !name) ||
      (Object.hasOwn(row, 'name') && !name) || (name && name !== requested)) return inconclusive();
  const id = local ? row.userid : row.id;
  if (row.missing === true && (id === undefined || id === 0)) {
    return makeClassifiedResult(base, 'not_found', [`${prefix}_missing`], 0.9);
  }
  if (Object.hasOwn(row, 'missing') || !name || !Number.isSafeInteger(id) || id <= 0) {
    return inconclusive();
  }
  return makeClassifiedResult(base, 'found', [`${prefix}_match`], 0.9);
}

function classifyEngineResponse(site, username, base, sc, headers, body) {
  const policy = site.enginePolicy;
  if (!policy) return null;
  const lowerBody = String(body || '').toLowerCase();
  const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].toLowerCase().trim() : '';

  if ((headers && headers['x-amzn-waf-action']) ||
      BLOCKED_TITLE_PATTERNS.some(pattern => title.includes(pattern)) ||
      BLOCKED_BODY_PATTERNS.some(pattern => lowerBody.includes(pattern)) ||
      hasRateLimitText(lowerBody) || sc === 429) {
    return makeClassifiedResult(base, 'blocked', ['engine_response_blocked'], 0.9);
  }

  const matchesAny = markers => Array.isArray(markers) &&
    markers.some(marker => lowerBody.includes(marker.toLowerCase()));
  if (matchesAny(policy.loginWallMarkers)) {
    return makeClassifiedResult(base, 'unknown', ['engine_login_wall'], 0.3);
  }
  if ((sc === 401 || sc === 403) && matchesAny(policy.errorMarkers)) {
    return makeClassifiedResult(base, 'unknown', ['engine_error_marker'], 0.3);
  }

  if (policy.identity === 'discourse-json-username') {
    if (policy.ambiguousAbsenceStatuses.includes(sc)) {
      return makeClassifiedResult(base, 'unknown', ['engine_ambiguous_absence'], 0.3);
    }
    if (sc !== 200) return null;
    if (matchesAny(policy.errorMarkers)) {
      return makeClassifiedResult(base, 'unknown', ['engine_error_marker'], 0.3);
    }
    let parsed;
    try { parsed = JSON.parse(body); }
    catch (_) { return makeClassifiedResult(base, 'unknown', ['engine_json_invalid'], 0.3); }
    const pointer = policy.positiveJsonPointer.slice(1).split('/');
    let current = parsed;
    for (const rawPart of pointer) {
      const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
        current = undefined;
        break;
      }
      current = current[part];
    }
    if (typeof current === 'string' && current.toLowerCase() === username.toLowerCase()) {
      return makeClassifiedResult(base, 'found', ['engine_json_identity_match'], 0.9);
    }
    return makeClassifiedResult(base, 'unknown', ['engine_json_identity_missing'], 0.3);
  }

  if (policy.identity === 'xenforo-member-link' && sc === 200) {
    if (matchesAny(policy.errorMarkers)) {
      return makeClassifiedResult(base, 'unknown', ['engine_error_marker'], 0.3);
    }
    const positive = matchesAny(policy.positiveMarkers);
    const negative = matchesAny(policy.absenceMarkers);
    if (positive && negative) {
      return makeClassifiedResult(base, 'unknown', ['engine_marker_conflict'], 0.3);
    }
    if (negative) return makeClassifiedResult(base, 'not_found', ['engine_absence_marker'], 0.92);
    if (positive && exactXenForoMemberLinkMatches(username, body, site.urlMain || base.url)) {
      return makeClassifiedResult(base, 'found', ['engine_exact_member_link'], 0.9);
    }
    return makeClassifiedResult(base, 'unknown', ['engine_identity_unproven'], 0.3);
  }
  return null;
}

function peerlistAbsentUserBody(body) {
  let payload;
  try { payload = JSON.parse(body); }
  catch (_) { return false; }
  return payload !== null && typeof payload === 'object' &&
    payload.success === false &&
    payload.error !== null && typeof payload.error === 'object' &&
    payload.error.message === 'User Not found';
}

function classify200Patterns(site, base, title, lowerBody) {
  if (NOT_FOUND_TITLE_PATTERNS.some(p => title.includes(p))) {
    return makeClassifiedResult(base, 'not_found', ['title_not_found_pattern'], 0.9);
  }
  if (DELETED_BODY_PATTERNS.some(p => lowerBody.includes(p))) {
    return makeClassifiedResult(base, 'deleted', ['body_deleted_pattern'], 0.86);
  }
  if (NOT_FOUND_BODY_PATTERNS.some(p => lowerBody.includes(p))) {
    return makeClassifiedResult(base, 'not_found', ['body_not_found_pattern'], 0.87);
  }
  if (site.abstainOn200) {
    return makeClassifiedResult(base, 'unknown', ['site_200_abstention'], 0.3);
  }
  return null;
}

// Presence may decide early; absence must abstain (Brief D, F-3c-01).
// bodyIncomplete means the body may yet contain a negative marker, so any
// verdict that rests on a marker NOT being there is unconfirmed. Presence
// signals (positive/identity marker, errorMsg, blocked/auth/rate patterns,
// generic not-found/deleted patterns, definitive statuses) still decide.
// ceilingReached distinguishes a safety-ceiling stop from ordinary
// incomplete abstention in the reason code.
function classify(site, username, url, sc, headers, body, detectionMethod = 'http', bodyIncomplete = false, expectedStatus = 0, ceilingReached = false) {
  const absenceReason = ceilingReached
    ? 'site_absence_unconfirmed_read_ceiling'
    : 'site_absence_unconfirmed_incomplete_body';
  const base = {
    name: site.name,
    category: site.category,
    url,
    statusCode: sc,
    detectionMethod,
    bodyHash: hashBodySample(body),
  };

  // Keep the fetched body hash honest while making the optional Keybase proof
  // summary irrelevant to every verdict decision.
  if (site.name === 'Keybase' && typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed.them) && parsed.them[0] && typeof parsed.them[0] === 'object') {
        delete parsed.them[0].proofs_summary;
        body = JSON.stringify(parsed);
      }
    } catch (_) { /* Invalid JSON follows the existing adapter decision path. */ }
  }

  if (site.identityList === 'stackexchange-users') {
    return classifyStackExchangeUsers(username, base, sc, body || '');
  }

  if (site.name === 'Wikipedia' || site.name === 'Meta-Wiki (Wikimedia)') {
    return classifyWikimediaAccount(site, username, base, sc, body || '', bodyIncomplete);
  }

  const engineResult = classifyEngineResponse(site, username, base, sc, headers || {}, body || '');
  if (engineResult) return engineResult;

  if (site.name === 'community.norton.com forum' && sc === 503) {
    return makeClassifiedResult(base, 'blocked', ['blocked_http_503'], 0.9);
  }

  if (site.name === 'Peerlist' && site.notFoundStatus === 500 && sc === 500) {
    if (peerlistAbsentUserBody(body)) {
      return makeClassifiedResult(base, 'not_found', ['peerlist_structured_not_found_500'], 0.94);
    }
    return makeClassifiedResult(base, 'unknown', ['peerlist_500_absence_unconfirmed'], 0.3);
  }

  if (site.notFoundStatus !== undefined && sc === site.notFoundStatus) {
    return makeClassifiedResult(base, 'not_found', ['site_specific_not_found_status'], 0.94);
  }

  if (sc >= 301 && sc <= 308) {
    const rawLocation = headers && headers.location;
    const redirect = sourceRequestAdapter.inspectRedirectLocation(rawLocation, url);
    if (!redirect.valid) return makeClassifiedResult(base, 'unknown', [redirect.reason], 0.3);
    const loc = redirect.url.toLowerCase();
    if (loc.includes('.within.website') || /\/cdn-cgi\/challenge(?:[/?#]|$)/.test(loc) ||
        loc.includes('/_/challenge') || loc.includes('verify-browser') || loc.includes('bot-check')) {
      return makeClassifiedResult(base, 'blocked', ['redirect_bot_challenge'], 0.9);
    }
    if (AUTH_REDIRECT_PATTERNS.some(p => loc.includes(p))) {
      const authStatus = site.authRedirectMeansFound === true ? 'found'
        : site.authRedirectMeansNotFound === true ? 'not_found' : 'unknown';
      const reason = authStatus === 'found' ? 'site_auth_redirect_found'
        : authStatus === 'not_found' ? 'site_auth_redirect_not_found' : 'redirect_auth_login';
      return makeClassifiedResult(base, authStatus, [reason], authStatus === 'unknown' ? 0.3 : 0.92);
    }
    return makeClassifiedResult(base, 'unknown', ['redirect_requires_follow'], 0.3);
  }

  if (sc === 404 || sc === 410) {
    return makeClassifiedResult(base, 'not_found', [sc === 404 ? 'http_404' : 'http_410'], 0.98);
  }

  if (sc === 403 || sc === 401 || sc === 429 || sc === 999) {
    return makeClassifiedResult(base, 'blocked', [`blocked_http_${sc}`], 0.9);
  }

  if (headers && headers['x-amzn-waf-action']) {
    return makeClassifiedResult(base, 'blocked', ['blocked_aws_waf_challenge'], 0.9);
  }

  if (site.name === 'Bluesky' && sc === 400) {
    return normalizeHandle(username) && isActorNotFound(body)
      ? makeClassifiedResult(base, 'not_found', ['bluesky_actor_not_found'], 0.94)
      : makeClassifiedResult(base, 'unknown', ['bluesky_400_unconfirmed'], 0.3);
  }

  if (sc === 202 && (body.includes('token.awswaf.com') || body.includes('aws-waf') || body.includes('challenge.js'))) {
    return makeClassifiedResult(base, 'blocked', ['blocked_aws_waf_challenge'], 0.9);
  }

  if (site.requestAdapter && site.requestAdapter.method === 'HEAD') {
    const expected = site.requestAdapter.response.expectedStatus;
    if (sc === expected) return makeClassifiedResult(base, 'found', ['adapter_head_expected_status'], 0.9);
    return makeClassifiedResult(base, 'unknown', ['adapter_head_status_unexpected'], 0.3);
  }

  // The catalog's expected status is the status that means "account exists".
  // Definitive statuses above (404/410, 403/401/429, WAF, HEAD) already won;
  // any other status that is not the expected one is evidence of nothing, not
  // of absence — abstain instead of letting the generic ladder decide.
  if (expectedStatus && sc !== expectedStatus) {
    return makeClassifiedResult(base, 'unknown', ['site_expected_status_missing'], 0.3);
  }

  if (expectedStatus && sc === expectedStatus) {
    const lowerBody = body.toLowerCase();
    const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/&#039;/g, "'").replace(/&amp;/g, '&').toLowerCase().trim() : '';
    if (BLOCKED_TITLE_PATTERNS.some(pattern => title.includes(pattern))) {
      return makeClassifiedResult(base, 'blocked', ['title_blocked_pattern'], 0.9);
    }
    if (BLOCKED_BODY_PATTERNS.some(pattern => lowerBody.includes(pattern))) {
      return makeClassifiedResult(base, 'blocked', ['body_blocked_pattern'], 0.9);
    }
    if (AUTH_BODY_PATTERNS.some(pattern => lowerBody.includes(pattern))) {
      return makeClassifiedResult(base, 'unknown', ['body_authentication_required'], 0.3);
    }
    if (hasRateLimitText(lowerBody)) {
      return makeClassifiedResult(base, 'blocked', ['body_rate_limited'], 0.9);
    }
    // JSON adapter evidence is decided here too, not only in the 200 path:
    // 28 catalog sites carry both a requestAdapter and an expectedStatus, and
    // the adapter's verdict (e.g. Fotolog's empty-archive negative) must not
    // be bypassed by the status match below.
    const jsonVerdict = sourceRequestAdapter.classifyJsonResponse(site.requestAdapter, body);
    if (jsonVerdict) {
      const confidence = jsonVerdict.status === 'found' ? 0.9
        : jsonVerdict.status === 'not_found' ? 0.92 : 0.3;
      return makeClassifiedResult(base, jsonVerdict.status, [jsonVerdict.reason], confidence);
    }
    const hasPositiveMarker = Boolean(site.positiveMsg || site.positiveIdentityMarkers);
    const positive = hasPositiveMarker && positiveMarkerMatches(site, username, body);
    const negative = site.errorMsg ? body.includes(site.errorMsg) : false;
    if (positive && negative) return makeClassifiedResult(base, 'unknown', ['site_marker_conflict'], 0.3);
    if (negative) return makeClassifiedResult(base, 'not_found', ['site_error_message'], 0.92);
    if (hasPositiveMarker && !positive) {
      if (bodyIncomplete) {
        return makeClassifiedResult(base, 'unknown',
          [ceilingReached ? absenceReason : 'site_positive_message_missing_incomplete_body'], 0.3);
      }
      const missingStatus = site.positiveMissingStatus === 'not_found' ? 'not_found' : 'unknown';
      return makeClassifiedResult(base, missingStatus,
        [missingStatus === 'unknown' ? 'site_positive_message_missing' : 'site_positive_message'],
        missingStatus === 'unknown' ? 0.3 : 0.9);
    }
    if (sc === 200 && !positive) {
      const patternResult = classify200Patterns(site, base, title, lowerBody);
      if (patternResult) return patternResult;
      if (site.usernameInBody && !lowerBody.includes(username.toLowerCase())) {
        return bodyIncomplete
          ? makeClassifiedResult(base, 'unknown', [absenceReason], 0.3)
          : makeClassifiedResult(base, 'not_found', ['username_missing_in_body'], 0.85);
      }
    }
    // No positive marker configured: reaching here means only that no
    // error/blocked/auth pattern has appeared YET. On an incomplete body
    // that absence decides nothing — abstain so the read continues.
    if (bodyIncomplete) {
      return makeClassifiedResult(base, 'unknown', [absenceReason], 0.3);
    }
    return makeClassifiedResult(base, 'found', ['site_expected_status'], 0.9);
  }

  if (sc === 200) {
    const lbody = body.toLowerCase();
    const tm = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = tm ? tm[1].replace(/&#039;/g, "'").replace(/&amp;/g, '&').toLowerCase().trim() : '';

    if (BLOCKED_TITLE_PATTERNS.some(p => title.includes(p))) {
      return makeClassifiedResult(base, 'blocked', ['title_blocked_pattern'], 0.9);
    }

    if (BLOCKED_BODY_PATTERNS.some(p => lbody.includes(p))) {
      return makeClassifiedResult(base, 'blocked', ['body_blocked_pattern'], 0.9);
    }

    if (AUTH_BODY_PATTERNS.some(p => lbody.includes(p))) {
      return makeClassifiedResult(base, 'unknown', ['body_authentication_required'], 0.3);
    }

    if (hasRateLimitText(lbody)) {
      return makeClassifiedResult(base, 'blocked', ['body_rate_limited'], 0.9);
    }

    if (site.name === 'Bluesky') {
      if (/token\.awswaf\.com|aws-waf|challenge\.js/i.test(body)) {
        return makeClassifiedResult(base, 'blocked', ['blocked_aws_waf_challenge'], 0.9);
      }
      return actorProfile(body, username)
        ? makeClassifiedResult(base, 'found', ['bluesky_exact_handle_match'], 0.94)
        : makeClassifiedResult(base, 'unknown', ['bluesky_identity_unconfirmed'], 0.3);
    }

    const jsonVerdict = sourceRequestAdapter.classifyJsonResponse(site.requestAdapter, body);
    if (jsonVerdict) {
      const confidence = jsonVerdict.status === 'found' ? 0.9
        : jsonVerdict.status === 'not_found' ? 0.92 : 0.3;
      return makeClassifiedResult(base, jsonVerdict.status, [jsonVerdict.reason], confidence);
    }

    if (site.requestAdapter && site.requestAdapter.method === 'HEAD') {
      return makeClassifiedResult(base, 'unknown', ['adapter_head_without_body_evidence'], 0.3);
    }

    if (site.positiveMsg || site.positiveIdentityMarkers) {
      const found = positiveMarkerMatches(site, username, body);
      const negative = site.errorMsg ? body.includes(site.errorMsg) : false;
      if (found && negative) {
        return makeClassifiedResult(base, 'unknown', ['site_marker_conflict'], 0.3);
      }
      if (found) return makeClassifiedResult(base, 'found', ['site_positive_message'], 0.9);
      if (negative) return makeClassifiedResult(base, 'not_found', ['site_error_message'], 0.92);
      if (bodyIncomplete) {
        return makeClassifiedResult(base, 'unknown',
          [ceilingReached ? absenceReason : 'site_positive_message_missing_incomplete_body'], 0.3);
      }
      // A missing marker on a complete body is evidence of nothing: the site
      // may have redesigned and moved the text. Default to unknown; a site
      // opts back into a confident not_found only by explicitly setting
      // positiveMissingStatus to 'not_found'.
      const missingStatus = site.positiveMissingStatus === 'not_found' ? 'not_found' : 'unknown';
      return makeClassifiedResult(base, missingStatus,
        [missingStatus === 'unknown' ? 'site_positive_message_missing' : 'site_positive_message'],
        missingStatus === 'unknown' ? 0.3 : 0.9);
    }

    if (site.errorMsg && body.includes(site.errorMsg)) {
      return makeClassifiedResult(base, 'not_found', ['site_error_message'], 0.92);
    }

    const patternResult = classify200Patterns(site, base, title, lbody);
    if (patternResult) return patternResult;

    if (site.usernameInBody) {
      const found = lbody.includes(username.toLowerCase());
      if (!found && bodyIncomplete) {
        return makeClassifiedResult(base, 'unknown', [absenceReason], 0.3);
      }
      const displayName = found ? extractDisplayName(title, username) : null;
      return makeClassifiedResult(
        base,
        found ? 'found' : 'not_found',
        [found ? 'username_present_in_body' : 'username_missing_in_body'],
        found ? 0.9 : 0.85,
        displayName ? { displayName } : {}
      );
    }

    // checkMethod 'status_code' means the verdict is decided by the status,
    // not the body: a 200 is a found. It sits here — after the marker logic,
    // the generic not-found patterns, abstainOn200 and usernameInBody — so
    // every more specific signal still wins, including a site's own error
    // message (handled above). It replaces only the generic
    // username-substring fallback below. Placing it any earlier would let a
    // bare 200 overrule an explicit abstention (PSN Profiles) or a
    // username-presence requirement (Odysee).
    if (site.checkMethod === 'status_code') {
      // A bare 200 here is found-by-absence (no error/not-found pattern seen
      // yet); on an incomplete body the negative pattern may still arrive.
      if (bodyIncomplete) {
        return makeClassifiedResult(base, 'unknown', [absenceReason], 0.3);
      }
      return makeClassifiedResult(base, 'found', ['site_status_code_200'], 0.68);
    }

    if (!site.skipBodyCheck) {
      const found = lbody.includes(username.toLowerCase());
      const displayName = found ? extractDisplayName(title, username) : null;
      return makeClassifiedResult(
        base,
        found ? 'found' : 'unknown',
        [found ? 'body_guard_username_match' : 'body_guard_no_username_match'],
        found ? 0.74 : 0.35,
        displayName ? { displayName } : {}
      );
    }

    // skipBodyCheck skips only the username-substring guard; it is not
    // catalogue evidence that status alone is the signal (7 of 21 such
    // sources carry an errorMsg whose absence is load-bearing). Abstain
    // while incomplete like every other absence branch.
    if (bodyIncomplete) {
      return makeClassifiedResult(base, 'unknown', [absenceReason], 0.3);
    }
    const displayName = extractDisplayName(title, username);
    return makeClassifiedResult(base, 'found', ['skip_body_check_enabled'], 0.68, displayName ? { displayName } : {});
  }

  return makeClassifiedResult(base, 'unknown', [`unhandled_status_${sc}`], 0.3);
}

function classifyVerifyResponse({
  url,
  checkMethod,
  positiveMsg,
  errorMsg,
  notFoundStatus,
  expectedStatus,
  status,
  body,
  redirects = [],
  redirectError = null,
  redirectHopLimitReached = false,
  complete = true,
}) {
  const site = {
    name: 'Verification target',
    category: 'verify',
    positiveMsg,
    errorMsg,
    positiveMissingStatus: 'unknown',
    ...(notFoundStatus ? { notFoundStatus } : {}),
  };
  const unknown = reason => ({ status: 'unknown', reasonCodes: [reason] });

  if (notFoundStatus && (status === notFoundStatus ||
      redirects.some(redirect => redirect.status === notFoundStatus))) {
    return { status: 'not_found', reasonCodes: ['site_specific_not_found_status'] };
  }
  if (redirectError) return unknown(redirectError);

  for (const redirect of redirects) {
    const inspected = sourceRequestAdapter.inspectRedirectLocation(redirect.location, redirect.fromUrl || url);
    if (!inspected.valid) return unknown(inspected.reason);
    const verdict = classify(site, '', url, redirect.status, { location: redirect.location }, '', 'http');
    if (verdict.status === 'not_found' || verdict.status === 'blocked' ||
        (verdict.status === 'unknown' &&
         (verdict.reasonCodes[0] !== 'redirect_requires_follow' || status === redirect.status))) {
      return { status: verdict.status, reasonCodes: verdict.reasonCodes };
    }
  }
  if (redirectHopLimitReached) return unknown('redirect_hop_limit');

  if (expectedStatus > 0 && status !== expectedStatus) {
    if (status === 404 || status === 410 || status === 401 || status === 403 || status === 429 ||
        (notFoundStatus && status === notFoundStatus)) {
      const verdict = classify(site, '', url, status, {}, body, 'http', !complete);
      return { status: verdict.status, reasonCodes: verdict.reasonCodes };
    }
    return unknown('site_expected_status_missing');
  }

  const statusEvidence = expectedStatus || (checkMethod === 'status_code' ? 200 : 0);
  const verdict = classify(site, '', url, status, {}, body, 'http', !complete, statusEvidence);
  if (verdict.status === 'found' && redirects.length) {
    const last = redirects[redirects.length - 1];
    const destination = sourceRequestAdapter.inspectRedirectLocation(last.location, last.fromUrl || url);
    if (!redirectRetainsProfileIdentity(url, destination.url)) return unknown('redirect_profile_identity_lost');
  }
  return { status: verdict.status, reasonCodes: verdict.reasonCodes };
}

/* ── Display name extractor (optional field on 'found' results) ────────── */
function extractDisplayName(title, username) {
  if (!title) return null;
  const uLow = username.toLowerCase();
  const t = title.trim();

  // "Full Name (@handle)" or "Full Name (@handle) on Platform"
  let m = t.match(/^(.+?)\s*\(@?[a-zA-Z0-9._\-]+\)/);
  if (m) {
    const name = m[1].trim();
    if (name.toLowerCase() !== uLow && name.length > 1 && name.length < 60) return name;
  }

  // "handle (Full Name) · Platform" — GitHub style
  m = t.match(/^@?[a-zA-Z0-9._\-]+ \((.+?)\)/);
  if (m) {
    const name = m[1].trim();
    if (name.toLowerCase() !== uLow && name.length > 1 && name.length < 60) return name;
  }

  // "Full Name | Platform" or "Full Name · Platform" or "Full Name — Platform" or "Full Name - Platform"
  m = t.match(/^(.+?)\s*[|·\u2013\u2014]\s*.+$/);
  if (m) {
    const name = m[1].trim();
    if (name.toLowerCase() !== uLow && name.length > 1 && name.length < 60
        && name.includes(' ')) return name;
  }

  return null;
}

function redirectRetainsProfileIdentity(originalUrl, finalUrl, username = '') {
  const original = new URL(originalUrl);
  const final = new URL(finalUrl);
  const host = url => url.hostname.toLowerCase().replace(/^www\./, '');
  if (host(original) !== host(final)) return false;
  const pathname = url => url.pathname.replace(/\/+$/, '');
  if (pathname(original) === pathname(final) && original.search === final.search) return true;
  if (!username) return false;
  const target = username.toLowerCase();
  // Hostname-label sources (alice.example.com): staying on that exact host
  // keeps identity even when the path changes (e.g. to a featured page).
  if (host(final).split('.')[0] === target && host(final).split('.').length > 2) return true;
  const segments = final.pathname.split('/').map(segment => {
    try { return decodeURIComponent(segment).replace(/^[@~]/, '').toLowerCase(); }
    catch (_) { return ''; }
  });
  return segments.includes(target) ||
    [...final.searchParams.values()].some(value => value.toLowerCase() === target);
}

// A reviewed per-source marker (e.g. `<meta property="profile:username" content="{}">`)
// proves that a page reached through an ID-based or other-host redirect belongs
// to the requested account. Only the first `limit` characters are examined.
function redirectIdentityMarkerMatches(site, username, body, limit = Infinity) {
  const template = site && site.redirectIdentityMarker;
  if (typeof template !== 'string' || !template.includes('{}') || !username) return false;
  const marker = template.split('{}').join(username).toLowerCase();
  return String(body || '').slice(0, limit).toLowerCase().includes(marker);
}

module.exports = { hasIntegrityAbstention, AUTH_REDIRECT_PATTERNS, hashBodySample,
  CLASSIFIER_VERSION, EVIDENCE_SCHEMA_VERSION,
  makeClassifiedResult, normalizeResult, classify, classifyVerifyResponse,
  redirectRetainsProfileIdentity, redirectIdentityMarkerMatches, exactXenForoMemberLinkMatches,
  NOT_FOUND_TITLE_PATTERNS, NOT_FOUND_BODY_PATTERNS, BLOCKED_TITLE_PATTERNS,
  BLOCKED_BODY_PATTERNS, AUTH_BODY_PATTERNS, RATE_LIMIT_BODY_PATTERNS, hasRateLimitText };
