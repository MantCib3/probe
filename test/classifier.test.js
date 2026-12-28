'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { classify, makeClassifiedResult, normalizeResult } = require('../server');
const sites = require('../sites.json');

const username = 'alice';
const url = 'https://example.test/alice';

function site(overrides = {}) {
  return { name: 'Example', category: 'social', ...overrides };
}

function classifyCase({ source = site(), statusCode = 200, headers = {}, body = '', method = 'http', bodyIncomplete = false, expectedStatus = 0 }) {
  return classify(source, username, url, statusCode, headers, body, method, bodyIncomplete, expectedStatus);
}

describe('classify', () => {
  const cases = [
    {
      name: 'abstains on a generic authentication redirect',
      input: { statusCode: 302, headers: { location: '/login?next=/alice' } },
      expected: ['unknown', 'redirect_auth_login', 0.3],
    },
    {
      name: 'treats a challenge redirect as blocked',
      input: { statusCode: 302, headers: { location: '/cdn-cgi/challenge' } },
      expected: ['blocked', 'redirect_bot_challenge', 0.9],
    },
    {
      name: 'abstains on an unresolved redirect',
      input: { statusCode: 301, headers: { location: '/users/alice' } },
      expected: ['unknown', 'redirect_requires_follow', 0.3],
    },
    {
      name: 'abstains on a redirect with no Location',
      input: { statusCode: 302 },
      expected: ['unknown', 'redirect_location_missing', 0.3],
    },
    {
      name: 'allows validated source-specific auth redirects to mean found',
      input: { source: site({ authRedirectMeansFound: true }), statusCode: 302, headers: { location: '/login' } },
      expected: ['found', 'site_auth_redirect_found', 0.92],
    },
    {
      name: 'allows explicit source-specific auth redirect absence semantics',
      input: { source: site({ authRedirectMeansNotFound: true }), statusCode: 302, headers: { location: '/login' } },
      expected: ['not_found', 'site_auth_redirect_not_found', 0.92],
    },
    {
      name: 'preserves configured not-found evidence before redirect classification',
      input: { source: site({ notFoundStatus: 302 }), statusCode: 302, headers: { location: '/login' } },
      expected: ['not_found', 'site_specific_not_found_status', 0.94],
    },
    {
      name: 'treats 404 as not found',
      input: { statusCode: 404 },
      expected: ['not_found', 'http_404', 0.98],
    },
    {
      name: 'treats 410 as not found',
      input: { statusCode: 410 },
      expected: ['not_found', 'http_410', 0.98],
    },
    {
      name: 'treats generic access failures as blocked',
      input: { statusCode: 403 },
      expected: ['blocked', 'blocked_http_403', 0.9],
    },
    {
      name: 'treats an AWS WAF challenge header as blocked',
      input: { statusCode: 202, headers: { 'x-amzn-waf-action': 'challenge' } },
      expected: ['blocked', 'blocked_aws_waf_challenge', 0.9],
    },
    {
      name: 'treats an AWS WAF challenge body on status 202 as blocked',
      input: { statusCode: 202, body: '<script src="https://token.awswaf.com/challenge.js"></script>' },
      expected: ['blocked', 'blocked_aws_waf_challenge', 0.9],
    },
    {
      name: 'honors the StreamLabs 401 not-found status before generic blocking',
      input: { source: site({ name: 'StreamLabs', notFoundStatus: 401 }), statusCode: 401 },
      expected: ['not_found', 'site_specific_not_found_status', 0.94],
    },
    {
      name: 'uses a non-blocked site-specific not-found status',
      input: { source: site({ notFoundStatus: 400 }), statusCode: 400 },
      expected: ['not_found', 'site_specific_not_found_status', 0.94],
    },
    {
      name: 'recognizes a configured positive message',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Profile owner: alice</p>' },
      expected: ['found', 'site_positive_message', 0.9],
    },
    {
      name: 'recognizes a canonical marker for the requested identity',
      input: { source: site({ positiveIdentityMarkers: ['<link href="https://example.test/u/{}" rel="canonical">', '<link href="https://example.test/p/{}" rel="canonical">'] }),
        body: '<link href="https://example.test/p/Alice" rel="canonical">' },
      expected: ['found', 'site_positive_message', 0.9],
    },
    {
      name: 'does not promote a reflected username or a different canonical identity',
      input: { source: site({ positiveIdentityMarkers: ['<link href="https://example.test/u/{}" rel="canonical">'] }),
        body: '<link href="https://example.test/u/other" rel="canonical"><p>alice</p>', bodyIncomplete: true },
      expected: ['unknown', 'site_positive_message_missing_incomplete_body', 0.3],
    },
    {
      name: 'requires an identity marker even with an expected status',
      input: { source: site({ positiveIdentityMarkers: ['<link href="https://example.test/u/{}" rel="canonical">'] }),
        body: '<link href="https://example.test/login" rel="canonical"><p>alice</p>', expectedStatus: 200 },
      expected: ['unknown', 'site_positive_message_missing', 0.3],
    },
    // Task 1 (P0-3): the default for a missing positive message flipped from
    // a confident not_found at 0.90 to unknown at 0.3. A missing marker on a
    // complete body is evidence of nothing — the site may have redesigned —
    // so the old expectation below is the failure being fixed, not a
    // regression. A site opts back into not_found explicitly (next case).
    {
      name: 'treats a missing configured positive message as unknown by default',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Directory</p>' },
      expected: ['unknown', 'site_positive_message_missing', 0.3],
    },
    {
      name: 'honors an explicit not_found default for a missing positive message',
      input: { source: site({ positiveMsg: 'Profile owner', positiveMissingStatus: 'not_found' }), body: '<p>Directory</p>' },
      expected: ['not_found', 'site_positive_message', 0.9],
    },
    {
      name: 'honors explicit unknown semantics for a missing positive message',
      input: { source: site({ positiveMsg: 'Profile owner', positiveMissingStatus: 'unknown' }), body: '<p>Directory</p>' },
      expected: ['unknown', 'site_positive_message_missing', 0.3],
    },
    {
      name: 'abstains when a truncated detection body lacks its positive marker',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Directory</p>', bodyIncomplete: true },
      expected: ['unknown', 'site_positive_message_missing_incomplete_body', 0.3],
    },
    {
      name: 'recognizes a configured error message',
      input: { source: site({ errorMsg: 'No such member' }), body: '<p>No such member</p>' },
      expected: ['not_found', 'site_error_message', 0.92],
    },
    {
      name: 'abstains when positive and negative source markers conflict',
      input: { source: site({ positiveMsg: 'Profile owner', errorMsg: 'No such member' }), body: 'Profile owner; No such member' },
      expected: ['unknown', 'site_marker_conflict', 0.3],
    },
    {
      name: 'recognizes a blocked title',
      input: { body: '<title>Just a moment</title>' },
      expected: ['blocked', 'title_blocked_pattern', 0.9],
    },
    {
      name: 'challenge interstitial evidence takes precedence over a positive marker',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<title>Just a moment</title><p>Profile owner</p>' },
      expected: ['blocked', 'title_blocked_pattern', 0.9],
    },
    {
      name: 'challenge body evidence takes precedence over a positive marker',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Checking if the site connection is secure. Profile owner</p>' },
      expected: ['blocked', 'body_blocked_pattern', 0.9],
    },
    {
      name: 'authentication interstitial evidence takes precedence over a positive marker',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Authentication required. Profile owner</p>' },
      expected: ['unknown', 'body_authentication_required', 0.3],
    },
    {
      name: 'rate-limit evidence takes precedence over a positive marker',
      input: { source: site({ positiveMsg: 'Profile owner' }), body: '<p>Too many requests. Profile owner</p>' },
      expected: ['blocked', 'body_rate_limited', 0.9],
    },
    {
      name: 'ignores the New Relic recorder error-message constant on an ordinary page',
      input: { body: '<script>var e={TOO_MANY:{message:"429: Too Many Requests",sm:"Too-Many"}};</script><h1>alice</h1>' },
      expected: ['found', 'body_guard_username_match', 0.74],
    },
    {
      name: 'still reports rate limiting when real text accompanies the New Relic constant',
      input: { body: '<script>var e={TOO_MANY:{message:"429: Too Many Requests",sm:"Too-Many"}};</script><h1>Too many requests</h1><p>alice</p>' },
      expected: ['blocked', 'body_rate_limited', 0.9],
    },
    {
      name: 'still reports rate limiting for a quoted 429 message outside the exact constant',
      input: { body: '<script>var e={message:"429: Too Many Requests"};</script><p>alice</p>' },
      expected: ['blocked', 'body_rate_limited', 0.9],
    },
    {
      name: 'treats a Cloudflare challenge bootstrap as blocked even when it echoes the username',
      input: { source: site({ positiveMsg: 'alice' }), body: '<title>example.test</title><script>window._cf_chl_opt={cUPMDTk:"/search/alice?__cf_chl_tk=x"};</script>' },
      expected: ['blocked', 'body_blocked_pattern', 0.9],
    },
    {
      name: 'uses only configured JSON evidence for adapter responses',
      input: {
        source: site({
          requestAdapter: {
            method: 'GET',
            response: { json: { positive: { path: '/id', op: 'exists' } } },
          },
        }),
        body: '{"username":"alice"}',
      },
      expected: ['unknown', 'adapter_json_inconclusive', 0.3],
    },
    {
      name: 'does not treat an embedded captcha widget as a challenge interstitial',
      input: { body: '<script src="https://www.google.com/recaptcha/api.js"></script><h1>alice</h1>' },
      expected: ['found', 'body_guard_username_match', 0.74],
    },
    {
      name: 'does not treat a Cloudflare Ray ID footer alone as a challenge interstitial',
      input: { body: '<p>alice</p><footer>Ray ID: 12345</footer>' },
      expected: ['found', 'body_guard_username_match', 0.74],
    },
    {
      name: 'recognizes a deleted account body',
      input: { body: '<p>This account has been suspended</p>' },
      expected: ['deleted', 'body_deleted_pattern', 0.86],
    },
    {
      name: 'requires the username when usernameInBody is enabled',
      input: { source: site({ usernameInBody: true }), body: '<p>Different profile</p>' },
      expected: ['not_found', 'username_missing_in_body', 0.85],
    },
    {
      name: 'uses the generic body guard for a username match',
      input: { body: '<h1>Alice</h1>' },
      expected: ['found', 'body_guard_username_match', 0.74],
    },
    {
      name: 'abstains when a generic 200 response lacks the username',
      input: { body: '<h1>Generic landing page</h1>' },
      expected: ['unknown', 'body_guard_no_username_match', 0.35],
    },
    {
      name: 'allows a source to abstain on an ambiguous 200 response',
      input: { source: site({ abstainOn200: true }), body: '<h1>Alice</h1>' },
      expected: ['unknown', 'site_200_abstention', 0.3],
    },
    {
      name: 'accepts a 200 response when body checks are explicitly skipped',
      input: { source: site({ skipBodyCheck: true }), body: '<h1>Profile</h1>' },
      expected: ['found', 'skip_body_check_enabled', 0.68],
    },
    {
      name: 'abstains on an unhandled status',
      input: { statusCode: 418 },
      expected: ['unknown', 'unhandled_status_418', 0.3],
    },
    {
      name: 'honors a matching expected status over the generic ladder',
      input: { source: site({ expectedStatus: 201 }), statusCode: 201, body: 'created', expectedStatus: 201 },
      expected: ['found', 'site_expected_status', 0.9],
    },
    {
      name: 'abstains when the status is not the expected status',
      input: { source: site({ expectedStatus: 201 }), statusCode: 200, body: '<p>alice</p>', expectedStatus: 201 },
      expected: ['unknown', 'site_expected_status_missing', 0.3],
    },
    {
      name: 'abstains when the status is not the expected status and the body is silent',
      input: { source: site({ expectedStatus: 201 }), statusCode: 200, body: '<p>Welcome</p>', expectedStatus: 201 },
      expected: ['unknown', 'site_expected_status_missing', 0.3],
    },
    {
      name: 'lets a definitive 404 win over an expected status',
      input: { source: site({ expectedStatus: 200 }), statusCode: 404, expectedStatus: 200 },
      expected: ['not_found', 'http_404', 0.98],
    },
    {
      name: 'abstains when a matching expected status lacks the positive marker',
      input: { source: site({ expectedStatus: 200, positiveMsg: 'Profile owner' }), body: '<p>Directory</p>', expectedStatus: 200 },
      expected: ['unknown', 'site_positive_message_missing', 0.3],
    },
    {
      name: 'recognizes a not-found title with an expected 200',
      input: { body: '<title>Page not found</title>', expectedStatus: 200 },
      expected: ['not_found', 'title_not_found_pattern', 0.9],
    },
    {
      name: 'recognizes a deleted account with an expected 200',
      input: { body: '<p>This account has been suspended</p>', expectedStatus: 200 },
      expected: ['deleted', 'body_deleted_pattern', 0.86],
    },
    {
      name: 'recognizes a not-found body with an expected 200',
      input: { body: '<p>There is currently no user</p>', expectedStatus: 200 },
      expected: ['not_found', 'body_not_found_pattern', 0.87],
    },
    ...[
      "The page you are looking for isn't here",
      'The page you are looking for isn&#39;t here',
      'The requested page could not be found',
    ].flatMap(phrase => [
      {
        name: `recognizes generic absence: ${phrase}`,
        input: { body: `<p>${phrase}</p>`, expectedStatus: 200 },
        expected: ['not_found', 'body_not_found_pattern', 0.87],
      },
      {
        name: `preserves a positive marker over generic absence: ${phrase}`,
        input: { source: site({ positiveMsg: 'Profile owner' }), body: `<p>Profile owner</p><p>${phrase}</p>`, expectedStatus: 200 },
        expected: ['found', 'site_expected_status', 0.9],
      },
    ]),
    {
      name: 'recognizes the missing profile phrase on a plain 200',
      input: { body: '<p>This profile could not be found</p>' },
      expected: ['not_found', 'body_not_found_pattern', 0.87],
    },
    {
      name: 'recognizes the missing profile phrase for a Codecademy-shaped source',
      input: { source: site({ checkMethod: 'message', errorMsg: '"type":"UserNotFound"', expectedStatus: 200 }), body: '<p>This profile could not be found</p>', expectedStatus: 200 },
      expected: ['not_found', 'body_not_found_pattern', 0.87],
    },
    {
      name: 'recognizes the Codecademy-shaped source error marker',
      input: { source: site({ checkMethod: 'message', errorMsg: '"type":"UserNotFound"', expectedStatus: 200 }), body: '{"type":"UserNotFound"}', expectedStatus: 200 },
      expected: ['not_found', 'site_error_message', 0.92],
    },
    {
      name: 'preserves found by absence for a synthetic Codecademy-shaped source',
      input: { source: site({ checkMethod: 'message', errorMsg: '"type":"UserNotFound"', expectedStatus: 200 }), body: '<p>Welcome</p>', expectedStatus: 200 },
      expected: ['found', 'site_expected_status', 0.9],
    },
    {
      name: 'abstains on an incomplete body for a Codecademy-shaped source',
      input: { source: site({ checkMethod: 'message', errorMsg: '"type":"UserNotFound"', expectedStatus: 200 }), body: '<p>Welcome</p>', bodyIncomplete: true, expectedStatus: 200 },
      expected: ['unknown', 'site_absence_unconfirmed_incomplete_body', 0.3],
    },
    {
      name: 'preserves a matched positive marker over a generic not-found body with an expected 200',
      input: {
        source: site({ positiveMsg: 'Profile owner' }),
        body: '<p>Profile owner</p><p>There is currently no user</p>',
        expectedStatus: 200,
      },
      expected: ['found', 'site_expected_status', 0.9],
    },
    {
      name: 'prefers not-found title over deleted body with an expected 200',
      input: { body: '<title>Page not found</title><p>Account has been suspended</p>', expectedStatus: 200 },
      expected: ['not_found', 'title_not_found_pattern', 0.9],
    },
    {
      name: 'prefers deleted body over not-found body with an expected 200',
      input: { body: '<p>Account has been suspended; there is currently no user</p>', expectedStatus: 200 },
      expected: ['deleted', 'body_deleted_pattern', 0.86],
    },
    {
      name: 'honors 200 abstention before username matching with an expected 200',
      input: { source: site({ abstainOn200: true, usernameInBody: true }), body: '<p>alice</p>', expectedStatus: 200 },
      expected: ['unknown', 'site_200_abstention', 0.3],
    },
    {
      name: 'requires the username in a complete body with an expected 200',
      input: { source: site({ usernameInBody: true }), body: '<p>Different profile</p>', expectedStatus: 200 },
      expected: ['not_found', 'username_missing_in_body', 0.85],
    },
    {
      name: 'accepts the username in a complete body with an expected 200',
      input: { source: site({ usernameInBody: true }), body: '<p>Alice</p>', expectedStatus: 200 },
      expected: ['found', 'site_expected_status', 0.9],
    },
    {
      name: 'abstains on an incomplete body missing the username with an expected 200',
      input: { source: site({ usernameInBody: true }), body: '<p>Profile</p>', bodyIncomplete: true, expectedStatus: 200 },
      expected: ['unknown', 'site_absence_unconfirmed_incomplete_body', 0.3],
    },
    {
      name: 'abstains on an incomplete body containing the username with an expected 200',
      input: { source: site({ usernameInBody: true }), body: '<p>alice</p>', bodyIncomplete: true, expectedStatus: 200 },
      expected: ['unknown', 'site_absence_unconfirmed_incomplete_body', 0.3],
    },
    {
      name: 'recognizes a not-found pattern in an incomplete body with an expected 200',
      input: { body: '<p>There is currently no user</p>', bodyIncomplete: true, expectedStatus: 200 },
      expected: ['not_found', 'body_not_found_pattern', 0.87],
    },
    {
      name: 'accepts a clean status_code response with an expected 200',
      input: { source: site({ checkMethod: 'status_code' }), body: '<p>Welcome</p>', expectedStatus: 200 },
      expected: ['found', 'site_expected_status', 0.9],
    },
    {
      name: 'recognizes a configured error message with an expected 200',
      input: { source: site({ errorMsg: 'No such member' }), body: '<p>No such member</p>', expectedStatus: 200 },
      expected: ['not_found', 'site_error_message', 0.92],
    },
    {
      name: 'abstains on an incomplete body without markers with an expected 200',
      input: { body: '<p>Welcome</p>', bodyIncomplete: true, expectedStatus: 200 },
      expected: ['unknown', 'site_absence_unconfirmed_incomplete_body', 0.3],
    },
    {
      name: 'treats a 200 as found for a status_code source with no body evidence',
      input: { source: site({ checkMethod: 'status_code' }), body: '<p>Welcome to the site</p>' },
      expected: ['found', 'site_status_code_200', 0.68],
    },
    {
      name: 'lets a configured error message win for a status_code source',
      input: { source: site({ checkMethod: 'status_code', errorMsg: 'No such member' }), body: '<p>No such member</p>' },
      expected: ['not_found', 'site_error_message', 0.92],
    },
    {
      name: 'lets a challenge title win for a status_code source',
      input: { source: site({ checkMethod: 'status_code' }), body: '<title>Just a moment</title>' },
      expected: ['blocked', 'title_blocked_pattern', 0.9],
    },
    {
      name: 'lets an explicit 200 abstention win for a status_code source',
      input: { source: site({ checkMethod: 'status_code', abstainOn200: true }), body: '<p>alice</p>' },
      expected: ['unknown', 'site_200_abstention', 0.3],
    },
    {
      name: 'lets a username-presence requirement win for a status_code source',
      input: { source: site({ checkMethod: 'status_code', usernameInBody: true }), body: '<p>Welcome</p>' },
      expected: ['not_found', 'username_missing_in_body', 0.85],
    },
    {
      name: 'lets JSON adapter evidence win over a matching expected status',
      input: {
        source: site({
          expectedStatus: 200,
          requestAdapter: {
            method: 'GET',
            headers: { Accept: 'application/json' },
            response: { json: { negative: { path: '/archived_snapshots', op: 'empty' } } },
          },
        }),
        body: '{"url": "https://www.fotolog.com/alice", "archived_snapshots": {}}',
        expectedStatus: 200,
      },
      expected: ['not_found', 'adapter_json_negative', 0.92],
    },
  ];

  for (const entry of cases) {
    test(entry.name, () => {
      const result = classifyCase(entry.input);
      const [status, reason, confidence] = entry.expected;

      assert.equal(result.status, status);
      assert.deepEqual(result.reasonCodes, [reason]);
      assert.equal(result.confidence, confidence);
      assert.equal(result.evidence.method, entry.input.method || 'http');
      assert.equal(result.evidence.statusCode, entry.input.statusCode ?? 200);
      assert.equal(result.evidence.reasons, result.reasonCodes);
      assert.match(result.evidence.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(result.evidence.bodyHash, /^[a-f0-9]{64}$/);
    });
  }

  test('Carrd and Mastodon catalogue entries retain their configured absence signals', () => {
    for (const [name, errorMsg] of [
      ['Carrd', 'Sorry, the requested page could not be found.'],
      ['Mastodon', "The page you are looking for isn't here."],
    ]) {
      const source = sites.find(entry => entry.name === name);
      assert.ok(source);
      assert.deepEqual(
        { checkMethod: source.checkMethod, errorMsg: source.errorMsg, expectedStatus: source.expectedStatus, notFoundStatus: source.notFoundStatus },
        { checkMethod: 'message', errorMsg, expectedStatus: 200, notFoundStatus: 404 }
      );
    }
  });

  test('Peerlist 500 requires its exact structured absent-user response', () => {
    const peerlist = site({ name: 'Peerlist', notFoundStatus: 500 });
    const absent = classifyCase({
      source: peerlist,
      statusCode: 500,
      body: '{"success":false,"error":{"message":"User Not found"}}',
    });
    assert.equal(absent.status, 'not_found');
    assert.deepEqual(absent.reasonCodes, ['peerlist_structured_not_found_500']);

    for (const body of [
      '',
      'User Not found',
      '{"success":true,"error":{"message":"User Not found"}}',
      '{"success":false,"error":{"message":"Internal Server Error"}}',
      '{"success":false,"message":"User Not found"}',
    ]) {
      const outage = classifyCase({ source: peerlist, statusCode: 500, body });
      assert.equal(outage.status, 'unknown');
      assert.deepEqual(outage.reasonCodes, ['peerlist_500_absence_unconfirmed']);
    }

    const unchangedGeneric = classifyCase({
      source: site({ name: 'Other source', notFoundStatus: 500 }),
      statusCode: 500,
      body: '',
    });
    assert.equal(unchangedGeneric.status, 'not_found');
    assert.deepEqual(unchangedGeneric.reasonCodes, ['site_specific_not_found_status']);
  });
});

describe('classification result helpers', () => {
  test('makeClassifiedResult keeps additional result details', () => {
    const result = makeClassifiedResult(
      { name: 'Example', detectionMethod: 'browser', statusCode: 200, bodyHash: 'abc' },
      'found',
      ['browser_match'],
      0.88,
      { displayName: 'Alice' }
    );

    assert.equal(result.displayName, 'Alice');
    assert.deepEqual(result.evidence, {
      schemaVersion: 2,
      classifierVersion: '1.0.0',
      checkedAt: result.evidence.checkedAt,
      method: 'browser',
      statusCode: 200,
      bodyHash: 'abc',
      reasons: ['browser_match'],
    });
  });

  test('normalizeResult supplies evidence and conservative timeout defaults', () => {
    const result = normalizeResult({ name: 'Example', status: 'timeout', statusCode: 0 });

    assert.equal(result.confidence, 0.12);
    assert.deepEqual(result.reasonCodes, ['request_timeout']);
    assert.equal(result.evidence.method, 'http');
    assert.equal(result.evidence.statusCode, 0);
    assert.equal(result.evidence.bodyHash, null);
  });

  test('normalizeResult preserves a complete classified result', () => {
    const original = classifyCase({ body: '<p>alice</p>' });
    const normalized = normalizeResult(original);
    assert.notEqual(normalized, original);
    for (const [key, value] of Object.entries(original)) {
      if (key !== 'evidence') assert.deepEqual(normalized[key], value);
    }
    for (const [key, value] of Object.entries(original.evidence)) {
      assert.deepEqual(normalized.evidence[key], value);
    }
  });
});