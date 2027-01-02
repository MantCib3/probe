(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ProbeEvidenceGrade = factory();
})(globalThis, function () {
'use strict';

// The v2 bridge adds a reason-code grade and calibration state at response
// boundaries while retaining the labelled numeric hash input in both decisions.
// Verdicts and hash inputs are unchanged. A future v3 may remove the number
// with versioned hashes and dual-read support for v2.

const DECIDED = {
  found: {
    stackexchange_exact_display_name: ['weak', 'One API user matches the display name; display names are not unique handles'],
    bluesky_exact_handle_match: ['strong', "Bluesky's public profile API returned this exact handle"],
    instagram_profile_identity_match: ['strong', "Instagram's public profile response contained an identity marker matching the requested handle"],
    wikipedia_local_account_match: ['strong', 'The API returned the matching English Wikipedia local account; this does not establish a user page'],
    wikimedia_global_account_match: ['strong', 'The API returned the matching Wikimedia global account; this does not establish a user page'],
    engine_json_identity_match: ['strong', "The site's data feed returned an account matching the username"],
    adapter_json_positive: ['strong', "The site's data feed showed the account exists"],
    engine_exact_member_link: ['strong', 'The page linked to this exact member profile'],
    manual_identity_marker: ['strong', 'The manually checked public profile response contained an identity marker matching the exact handle'],
    site_positive_message: ['strong', 'Profile page returned and the account marker matched in page content'],
    username_present_in_body: ['strong', 'Profile page returned and username matched in page content'],
    body_guard_username_match: ['moderate', 'Username appeared in the returned page, without a site-specific account marker'],
    site_auth_redirect_found: ['moderate', 'Sign-in redirect that this source uses for existing accounts'],
    site_redirect_found: ['moderate', 'Redirect that this source uses for existing accounts'],
    site_expected_status: ['weak', 'Only the expected HTTP status, no profile content matched'],
    site_status_code_200: ['weak', 'Only an HTTP 200 status, no profile content matched'],
    skip_body_check_enabled: ['weak', 'Only an HTTP 200 status, no profile content matched'],
    adapter_head_expected_status: ['weak', 'Only the expected HTTP status, no profile content was read'],
  },
  not_found: {
    stackexchange_no_exact_display_name: ['weak', 'The complete API result contained no exact display-name match'],
    wikipedia_local_account_missing: ['strong', 'The API reported no English Wikipedia local account'],
    wikimedia_global_account_missing: ['strong', 'The API reported no Wikimedia global account'],
    http_404: ['strong', 'The site returned profile not found (HTTP 404)'],
    http_410: ['strong', 'The site returned profile gone (HTTP 410)'],
    site_specific_not_found_status: ['strong', 'The site returned its known not-found status'],
    peerlist_structured_not_found_500: ['strong', 'The site returned its structured not-found response'],
    adapter_json_negative: ['strong', "The site's data feed showed the account does not exist"],
    site_error_message: ['strong', "The site's missing-account message matched"],
    engine_absence_marker: ['strong', "The site's missing-account marker matched"],
    title_not_found_pattern: ['moderate', 'The page title says the account was not found'],
    body_not_found_pattern: ['moderate', 'The page content says the account was not found'],
    username_missing_in_body: ['moderate', 'Username was missing from the returned page'],
    site_positive_message: ['moderate', 'The required account marker was missing from the page'],
    site_auth_redirect_not_found: ['moderate', 'Sign-in redirect that this source uses for missing accounts'],
    redirect_to_site_root: ['moderate', 'The profile address redirected to the site home page'],
    redirect_to_not_found_path: ['moderate', 'The profile address redirected to a not-found page'],
  },
};

const SOURCE_DECIDED = {
  Threads: {
    site_expected_status: ['strong', "Threads returned HTTP 200 with its og:type=profile marker; this identifies a profile page, not who controls the account"],
    site_positive_message: ['strong', "Threads' returned page included the og:type=profile marker; this identifies a profile page, not who controls the account"],
  },
};

const UNDECIDED = {
  blocked: 'Platform blocked the check, no evidence either way',
  deleted: 'The page reports a deleted or suspended account',
  manual: 'This source has no automated verdict; check it manually',
  skipped: 'This source was not checked',
};

function evidenceGrade(result) {
  const reasonCode = result.reasonCodes?.[0];
  const sourceName = result.name || result.provenance?.source?.name;
  const sourceDecided = result.status === 'found' && sourceName === 'Threads' &&
    result.evidenceSignal === 'threads_og_type_profile' ? SOURCE_DECIDED.Threads : null;
  const decided = DECIDED[result.status];
  const [evidenceStrengthBucket, evidenceStrengthReason] = decided
    ? sourceDecided?.[reasonCode] || decided[reasonCode] || ['weak', 'The deciding signal has no specific description']
    : result.status === 'unknown' && reasonCode === 'stackexchange_multiple_exact_matches'
      ? ['none', 'Several exact display-name matches prevent choosing one profile']
    : ['none', UNDECIDED[result.status] || 'The check could not decide, no evidence either way'];
  return { evidenceStrengthBucket, evidenceStrengthReason };
}

function evidenceGradeForDecision(result, decision) {
  const same = decision.status === result.status && decision.reasonCodes?.[0] === result.reasonCodes?.[0];
  if (same) return evidenceGrade(result);
  const name = result.provenance?.source?.name;
  const reasonCode = decision.reasonCodes?.[0];
  if (['site_expected_status', 'site_positive_message'].includes(reasonCode) &&
      (!name || name === 'Threads') && typeof decision.evidenceSignal !== 'string') {
    return {
      evidenceStrengthBucket: ['found', 'not_found'].includes(decision.status) ? 'weak' : 'none',
      evidenceStrengthReason: 'Historical decision: source-specific evidence unavailable; specific grade unavailable',
    };
  }
  return evidenceGrade({ ...decision, name });
}

return { evidenceGrade, evidenceGradeForDecision };
});
