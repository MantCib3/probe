'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseRobotsTxt, robotsAllows } = require('../lib/engine-robots');

test('robots parser applies the longest matching rule and allow wins equal specificity', () => {
  const policy = parseRobotsTxt([
    'User-agent: *',
    'Disallow: /members/',
    'Allow: /members/public/',
    'Disallow: /same',
    'Allow: /same',
  ].join('\n'));
  assert.equal(policy.allows('/members/private/'), false);
  assert.equal(policy.allows('/members/public/alice'), true);
  assert.equal(policy.allows('/same'), true);
  assert.equal(policy.allows('/users/alice'), true);
});

test('robots parser prefers a PROBE-specific group over wildcard groups', () => {
  const policy = parseRobotsTxt([
    'User-agent: *',
    'Disallow: /all',
    'User-agent: PROBE',
    'Disallow: /probe',
  ].join('\n'));
  assert.equal(policy.allows('/probe/path'), false);
  assert.equal(policy.allows('/all/path'), true);
});

test('robots parser selects the most-specific matching user-agent group', () => {
  const policy = parseRobotsTxt([
    'User-agent: *',
    'Allow: /members/',
    'User-agent: pro',
    'Allow: /members/',
    'User-agent: probe',
    'Disallow: /members/',
  ].join('\n'));
  assert.equal(policy.allows('/members/alice'), false);
});

test('robots parser merges groups tied at the most-specific user-agent token', () => {
  const policy = parseRobotsTxt([
    'User-agent: probe',
    'Disallow: /members/',
    'User-agent: probe',
    'Allow: /members/public/',
  ].join('\n'));
  assert.equal(policy.allows('/members/private/'), false);
  assert.equal(policy.allows('/members/public/alice'), true);
});

test('cached robots policy is origin-bound, path-specific, and fails closed when expired', () => {
  const now = Date.parse('2026-12-06T12:00:00.000Z');
  const policy = {
    instanceId: 'forum-one',
    origin: 'https://forum.example.test',
    checkedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    redirected: false,
    rules: [{ allow: false, path: '/private/' }],
  };
  assert.equal(robotsAllows(policy, 'https://forum.example.test/members/alice', now), true);
  assert.equal(robotsAllows(policy, 'https://forum.example.test/private/alice', now), false);
  assert.equal(robotsAllows(policy, 'https://other.example.test/members/alice', now), false);
  assert.equal(robotsAllows(policy, 'https://forum.example.test/members/alice', now + 120_000), false);
  const redirected = {
    ...policy,
    redirected: true,
    redirectChain: [{
      url: 'https://cdn.example.test/robots.txt',
      destinationRobotsRedirected: false,
      destinationCheckedAt: new Date(now - 1000).toISOString(),
      destinationExpiresAt: new Date(now + 60_000).toISOString(),
      destinationRules: [{ allow: true, path: '/robots.txt' }],
    }],
  };
  assert.equal(robotsAllows(redirected, 'https://forum.example.test/members/alice', now), true);
  redirected.redirectChain[0].destinationRules = [{ allow: false, path: '/' }];
  assert.equal(robotsAllows(redirected, 'https://forum.example.test/members/alice', now), false);
});
