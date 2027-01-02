'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classify } = require('../lib/classifier');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { withProfile } = require('../lib/probe-engine');

const templates = loadEngineCatalog().templates;

function discourse(overrides = {}) {
  return {
    name: 'DiscourseJson fixture',
    category: 'forum',
    enginePolicy: templates['discourse-json'],
    ...overrides,
  };
}

function xenforo(overrides = {}) {
  return {
    name: 'XenForo fixture',
    category: 'forum',
    enginePolicy: templates.xenforo,
    ...overrides,
  };
}

test('DiscourseJson maps ambiguous absence to unknown and requires an exact JSON username', () => {
  const site = discourse({ notFoundStatus: 404 });
  assert.equal(classify(site, 'alice', '/u/alice.json', 404, {}, '').status, 'unknown');
  assert.equal(classify(site, 'alice', '/u/alice.json', 200, {},
    '{"user":{"username":"alice"}}').status, 'found');
  const mismatch = classify(site, 'alice', '/u/alice.json', 200, {},
    '{"user":{"username":"another-user"}}');
  assert.equal(mismatch.status, 'unknown');
  assert.deepEqual(mismatch.reasonCodes, ['engine_json_identity_missing']);
  assert.equal(classify(site, 'alice', '/u/alice.json', 200, {}, '<html>alice</html>').status, 'unknown');
});

test('malformed JSON and broken profile markup cannot establish identity', () => {
  const malformedJson = classify(discourse(), 'alice', '/u/alice.json', 200, {},
    '{"user":{"username":"alice"}');
  assert.equal(malformedJson.status, 'unknown');
  assert.deepEqual(malformedJson.reasonCodes, ['engine_json_invalid']);

  const brokenMarkup = classify(xenforo(), 'alice', '/members/?username=alice', 200, {},
    '<div class="memberHeader-content"><a href="/members/alice.123/"');
  assert.equal(brokenMarkup.status, 'unknown');
  assert.deepEqual(brokenMarkup.reasonCodes, ['engine_identity_unproven']);
});

test('XenForo login walls and configured errors abstain before status or marker evidence', () => {
  const login = classify(xenforo(), 'alice', '/members/?username=alice', 403, {},
    'You must be logged in to do that.');
  assert.equal(login.status, 'unknown');
  assert.deepEqual(login.reasonCodes, ['engine_login_wall']);
  const errorSite = xenforo({
    enginePolicy: { ...templates.xenforo, errorMarkers: ['Search temporarily unavailable'] },
  });
  const error = classify(errorSite, 'alice', '/members/?username=alice', 200, {},
    '<div>Search temporarily unavailable</div>');
  assert.equal(error.status, 'unknown');
  assert.deepEqual(error.reasonCodes, ['engine_error_marker']);
  assert.equal(classify(xenforo(), 'alice', '/members/?username=alice', 403, {}, 'Forbidden').status, 'blocked');
});

test('XenForo uses alternative markers but still requires an exact member link', () => {
  const matched = classify(xenforo(), 'alice', '/members/?username=alice', 200, {},
    '<div class="memberHeader-content"><a href="/members/alice.123/">Alice</a></div>');
  assert.equal(matched.status, 'found');
  const alternate = classify(xenforo(), 'alice', '/members/?username=alice', 200, {},
    '<main class="profilePage"><a href="/members/alice.123/">Alice</a></main>');
  assert.equal(alternate.status, 'found');
  const mismatch = classify(xenforo(), 'alice', '/members/?username=alice', 200, {},
    '<div class="memberHeader-content"><a href="/members/alicia.123/">Alice</a></div>');
  assert.equal(mismatch.status, 'unknown');
  assert.deepEqual(mismatch.reasonCodes, ['engine_identity_unproven']);
  const similarName = classify(xenforo(), 'alice', '/members/?username=alice', 200, {},
    '<div class="memberHeader-content"><a href="/members/alice.evil/">Alice Evil</a></div>');
  assert.equal(similarName.status, 'unknown');
  const externalLink = classify(xenforo({ urlMain: 'https://forum.example.test' }), 'alice',
    'https://forum.example.test/members/?username=alice', 200, {},
    '<div class="memberHeader-content"><a href="https://other.example/members/alice.123/">Alice</a></div>');
  assert.equal(externalLink.status, 'unknown');
});

test('XenForo explicit absence text maps to not_found', () => {
  const result = classify(xenforo(), 'absent', '/members/?username=absent', 200, {},
    '<main>The requested page could not be found.</main>');
  assert.equal(result.status, 'not_found');
  assert.deepEqual(result.reasonCodes, ['engine_absence_marker']);
});

test('engine-backed results emit no unreviewed profile metadata', () => {
  const result = { status: 'found', name: 'DiscourseJson fixture' };
  const unchanged = withProfile(result, discourse({ engineId: 'discourse-json' }), 'alice',
    '<meta property="og:title" content="Alice"><meta name="description" content="Public bio">',
    'text/html', 'https://forum.example.test/u/alice');
  assert.deepEqual(unchanged, result);
});

test('Discourse metadata is extracted only from the classifier-identified account', () => {
  const site = discourse({ engineId: 'discourse-json', url: 'https://forum.example.test/u/{}' });
  const body = JSON.stringify({ user: { username: 'Alice', name: 'Alice Smith',
    bio_raw: 'Artist', avatar_template: 'https://cdn.example.test/alice/{size}.png' },
  suggested: { username: 'bob', name: 'Bob' } });
  const result = { status: 'found', reasonCodes: ['engine_json_identity_match'] };
  const found = withProfile(result, site, 'alice', body, 'application/json', 'https://forum.example.test/u/alice.json');
  assert.deepEqual(found.profile, { name: 'Alice Smith', bio: 'Artist', picture: 'https://cdn.example.test/alice/120.png' });
  assert.equal(found.profileProvenance.name.schema, 'discourse_json');
  assert.deepEqual(withProfile(result, site, 'bob', body, 'application/json', site.url), result);
  assert.deepEqual(withProfile({ status: 'found' }, site, 'alice', body, 'application/json', site.url), { status: 'found' });
});
