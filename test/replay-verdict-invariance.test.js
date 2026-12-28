'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classify } = require('../lib/classifier');
const { loadEngineCatalog } = require('../lib/engine-catalog');
const { withProfile } = require('../lib/probe-engine');
const sites = require('../sites.json');

const username = 'fixture_probe_206';
const site = name => {
  const found = sites.find(entry => entry.name === name);
  assert.ok(found, `missing source ${name}`);
  return found;
};
const discourse = site('Arduino (Forum)');
const discourseBody = JSON.stringify({ user: {
  username, name: 'Synthetic Profile', bio_excerpt: 'Synthetic biography', trust_level: 2,
} });
const html = '<html><head><title>Synthetic Profile</title></head><body>Fixture profile</body></html>';
const engine = {
  ...discourse, name: 'Synthetic engine', engineId: 'discourse-json',
  enginePolicy: loadEngineCatalog().templates['discourse-json'],
};

const fixtures = [
  { name: 'Discourse found', site: discourse, statusCode: 200, body: discourseBody, status: 'found',
    fields: { name: 'Synthetic Profile', trustLevel: 2 } },
  { name: 'Discourse not found', site: discourse, statusCode: 404, body: '{"errors":["not found"]}', status: 'not_found' },
  { name: 'GitHub found', site: site('GitHub'), statusCode: 200,
    body: JSON.stringify({ login: username, twitter_username: 'fixture_social_206' }), status: 'found',
    fields: { twitterUsername: 'fixture_social_206' } },
  { name: 'Lichess found', site: site('Lichess'), statusCode: 200,
    body: JSON.stringify({ username, profile: { links: 'https://fixture.example/profile' } }), status: 'found',
    fields: { links: ['https://fixture.example/profile'] } },
  { name: 'Mastodon HTML', site: site('Mastodon'), statusCode: 200, body: html, contentType: 'text/html',
    status: 'found', absentFields: ['mastodonFields'] },
  { name: 'Dev.to HTML', site: site('Dev.to'), statusCode: 200, body: html, contentType: 'text/html',
    status: 'found', absentFields: ['twitterUsername', 'githubUsername'] },
  { name: 'Gravatar HTML', site: site('Gravatar'), statusCode: 200, body: html, contentType: 'text/html',
    status: 'found', absentFields: ['accountId', 'contactEmail'] },
  { name: 'Engine Discourse found', site: engine, statusCode: 200, body: discourseBody, status: 'found',
    expectedEngineProfile: { name: 'Synthetic Profile', bio: 'Synthetic biography' } },
  { name: 'Blocked', site: discourse, statusCode: 403, body: 'Forbidden', status: 'blocked' },
  { name: 'Unknown', site: discourse, statusCode: 500, body: 'Temporary error', status: 'unknown' },
];

function replay(fixture) {
  const { site: source, body, statusCode } = fixture;
  const url = (source.apiUrl || source.checkUrl || source.url).replace('{}', username);
  const result = classify(source, username, url, statusCode, {}, body, 'http', false, source.expectedStatus || 0);
  const before = structuredClone(result);
  const captured = withProfile(result, source, username, body, fixture.contentType || 'application/json', url);
  const verdict = value => JSON.stringify({
    status: value.status, confidence: value.confidence, reasonCodes: value.reasonCodes, evidence: value.evidence,
  });
  assert.equal(result.status, fixture.status);
  assert.equal(verdict(captured), verdict(before));
  assert.deepEqual(result, before);
  return captured;
}

for (const fixture of fixtures) {
  test(`offline replay: ${fixture.name} preserves verdict and evidence`, () => {
    const result = replay(fixture);
    for (const [field, value] of Object.entries(fixture.fields || {})) {
      assert.deepEqual(result.profile?.[field], value);
      assert.deepEqual(result.enrichment?.fields[field]?.value, value);
    }
    for (const field of fixture.absentFields || []) {
      assert.equal(result.profile?.[field], undefined);
      assert.equal(result.enrichment?.fields[field], undefined);
    }
    if (fixture.expectedEngineProfile) {
      assert.deepEqual(result.profile, fixture.expectedEngineProfile);
      assert.deepEqual(result.profileProvenance, {
        name: { kind: 'extracted', schema: 'discourse_json' },
        bio: { kind: 'extracted', schema: 'discourse_json' },
      });
      assert.equal(result.enrichment, undefined);
    }
    if (fixture.noProfile || fixture.status !== 'found') {
      assert.equal(result.profile, undefined);
      assert.equal(result.enrichment, undefined);
    }
  });
}

for (const name of ['forum.breastcancernow.org forum', 'www.sextfun.com forum']) {
  test(`offline replay: ${name} suppresses profile capture`, () => {
    const source = site(name);
    const result = replay({ site: source, statusCode: 200, body: discourseBody, status: 'found' });
    assert.equal(result.profile, undefined);
    assert.equal(result.enrichment, undefined);

    const redirected = withProfile({ status: 'found' }, source, username, discourseBody,
      'application/json', 'https://elsewhere.example/u/fixture.json');
    assert.equal(redirected.profile, undefined);
    assert.equal(redirected.enrichment, undefined);

    const incoming = withProfile({ status: 'found' }, discourse, username, discourseBody,
      'application/json', `${source.urlMain.toUpperCase()}./u/fixture.json`);
    assert.equal(incoming.profile, undefined);
    assert.equal(incoming.enrichment, undefined);
  });
}
