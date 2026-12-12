'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classifyObservation, fieldInventory, instanceFacts } = require('../lib/engine-pilot-observation');

test('one-pass taxonomy detects supported response signals without treating blocks as absence', () => {
  const cases = [
    ['clean_found', { statusCode: 200, verdict: 'found', text: 'profile' }],
    ['clean_absent', { statusCode: 404, verdict: 'not_found', text: 'missing' }],
    ['soft_404', { statusCode: 200, text: 'User not found' }],
    ['identical_200', { statusCode: 200, text: 'same content', identicalDistinctControls: true }],
    ['login_wall', { statusCode: 200, text: 'You must be logged in to view this page' }],
    ['guest_hidden_profile', { statusCode: 200, text: 'Profile is hidden to guests' }],
    ['challenge', { statusCode: 200, text: 'cf-chl-verify' }],
    ['captcha', { statusCode: 200, text: 'Please complete captcha' }],
    ['rate_limit', { statusCode: 429, text: 'too many requests' }],
    ['rate_limit', { statusCode: 200, text: 'Flood control' }],
    ['waf_block', { statusCode: 403, text: 'Forbidden', verdict: 'not_found' }],
    ['ip_or_region_block', { statusCode: 403, text: 'Blocked in your country' }],
    ['redirect_to_login', { statusCode: 302, headers: { location: '/login' } }],
    ['off_host_redirect', { statusCode: 302, headers: { location: 'https://other.invalid/' },
      requestUrl: 'https://source.invalid/' }],
    ['parked_or_wildcard', { statusCode: 200, text: 'This domain is for sale' }],
    ['maintenance_or_5xx', { statusCode: 503, text: 'unavailable' }],
    ['json_error', { statusCode: 200, headers: { 'content-type': 'application/json' }, text: '{"errors":["bad"]}' }],
    ['empty_or_truncated', { statusCode: 200, text: '' }],
    ['empty_or_truncated', { statusCode: 200, text: 'part', truncated: true }],
    ['tls_or_dns_failure', { errorCode: 'ENOTFOUND' }],
    ['timeout', { errorCode: 'ETIMEDOUT' }],
    ['robots_disallowed', { robotsOutcome: 'disallowed' }],
    ['robots_unavailable', { robotsOutcome: 'unavailable' }],
    ['unclassified', { statusCode: 200, text: 'unrecognized body' }],
  ];
  for (const [expected, { text = '', ...options }] of cases) {
    const observed = classifyObservation({ body: Buffer.from(text), ...options });
    assert.equal(observed.type, expected);
    assert.match(observed.rule, /^[a-z0-9_]+$/);
    if (expected === 'unclassified') assert.match(observed.fingerprint, /^[a-f0-9]{64}$/);
  }
});

test('metadata inventories JSON and HTML field presence and types without retaining values', () => {
  const secret = 'private-personal-value';
  const json = fieldInventory({
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify({ user: {
      display_name: secret, avatar_url: secret, bio: secret, location: secret,
      created_at: secret, last_seen_at: secret, post_count: 7, links: [secret],
      badges: [], groups: [], email: secret, ip_address: secret,
      birthday: secret, real_name: secret, private_messages: true, membership_visibility: false,
    } })),
  });
  assert.equal(json.fields.displayName.types[0], 'string');
  assert.equal(json.fields.postCount.types[0], 'number');
  assert.equal(json.fields.email.sensitive, true);
  assert.equal(json.fields.realName.sensitive, true);
  assert.equal(json.fields.membershipVisibility.sensitive, true);
  assert.equal(JSON.stringify(json).includes(secret), false);

  const html = fieldInventory({
    contentType: 'text/html',
    body: Buffer.from(`<html><head><title>${secret}</title><meta property="og:image" content="${secret}">
      <script type="application/ld+json">{"email":"${secret}","description":"${secret}"}</script>
      </head><body><span itemprop="location">${secret}</span></body></html>`),
  });
  assert.equal(html.signals.title, true);
  assert.equal(html.signals.structuredData, true);
  assert.equal(html.fields.avatar.types[0], 'string');
  assert.equal(html.fields.location.types[0], 'html');
  assert.equal(html.fields.email.sensitive, true);
  assert.equal(JSON.stringify(html).includes(secret), false);
  assert.equal(fieldInventory({ contentType: 'application/json', body: Buffer.from('{') }).parseError,
    'invalid_or_truncated_json');
});

test('instance facts expose only normalized software, version and CDN hints', () => {
  const facts = instanceFacts({
    body: Buffer.from('<html><meta name="generator" content="Discourse 3.2.1"></html>'),
    headers: { server: 'cloudflare', 'x-private': 'private-host.invalid' },
  });
  assert.deepEqual(facts, { software: 'discourse', version: '3.2.1', cdn: 'cloudflare' });
  assert.equal(JSON.stringify(facts).includes('private-host.invalid'), false);
});
