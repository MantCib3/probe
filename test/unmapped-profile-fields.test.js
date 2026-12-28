'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const metadata = require('../profile-metadata');
const { withProfile, mergeFollowUpProfile } = require('../lib/probe-engine');

const site = name => ({ name, url: 'https://profiles.example/{}' });
const json = value => JSON.stringify(value);
const follow = (name, value, profile = {}) => mergeFollowUpProfile(
  { status: 'found', profile }, site(name), 'alice',
  { body: json(value), contentType: 'application/json', url: 'https://api.example/alice' });

test('GitHub captures twitter username without inventing a URL or changing verdict', () => {
  const result = withProfile({ status: 'found' }, site('GitHub'), 'alice',
    json({ login: 'alice', twitter_username: 'alice_dev', email: 'alice@example.com' }), 'application/json', 'https://api.github.com/users/alice');
  assert.equal(result.profile.twitterUsername, 'alice_dev');
  assert.equal(result.profile.contactEmail, 'alice@example.com');
  assert.equal(result.profile.links, undefined);
  assert.equal(result.enrichment.verdictContribution, 'none');
  assert.equal(result.enrichment.fields.twitterUsername.provenance.epistemicState, 'observed');
  assert.equal(withProfile({ status: 'found' }, site('GitHub'), 'alice', json({ login: 'bob', twitter_username: 'bob' }), 'application/json').profile, undefined);
});

test('Dev.to captures both usernames from the matching account', () => {
  const result = follow('Dev.to', { username: 'alice', twitter_username: 'alice_x', github_username: 'alice-gh' });
  assert.equal(result.profile.twitterUsername, 'alice_x');
  assert.equal(result.profile.githubUsername, 'alice-gh');
  for (const field of ['twitterUsername', 'githubUsername']) {
    assert.equal(result.enrichment.fields[field].provenance.source.host, 'api.example');
  }
  assert.deepEqual(follow('Dev.to', { username: 'bob', twitter_username: 'alice' }).profile, {});
});

test('Mastodon fields preserve link verification as a field property, not account verification', () => {
  const result = follow('Mastodon', { username: 'alice', fields: [
    { name: 'Site\u0085   links', value: '<a href="https://alice.example/">Alice</a> <a href="https://two.example/">site</a>', verified_at: '2024-01-02T03:04:05Z' },
    { name: 'Note', value: 'Writer', verified_at: '2024-02-02T03:04:05Z' },
  ] });
  assert.deepEqual(result.profile.mastodonFields, [
    { name: 'Site links', value: 'Alice site', urls: ['https://alice.example/', 'https://two.example/'], verifiedAt: '2024-01-02T03:04:05.000Z' },
    { name: 'Note', value: 'Writer', urls: [], verifiedAt: '2024-02-02T03:04:05.000Z' },
  ]);
  assert.deepEqual(result.enrichment.fields.mastodonFields.value, result.profile.mastodonFields);
  assert.equal(result.profile.links, undefined);
  assert.equal(result.profile.verified, undefined);
  assert.equal(result.enrichment.fields.mastodonFields.provenance.schema, 'account_json');
  assert.deepEqual(follow('Mastodon', { username: 'alice', suspended: true, fields: [{ name: 'X', value: 'Y' }] }).profile, {});
});

test('Lichess captures profile.links, respecting identity and disabled flag', () => {
  const body = { username: 'alice', profile: { links: 'https://one.example/\nhttps://two.example/ http://bad.example/ https://127.0.0.1/ javascript:bad' } };
  const result = withProfile({ status: 'found' }, site('Lichess'), 'alice', json(body), 'application/json', 'https://lichess.org/api/user/alice');
  assert.deepEqual(result.profile.links, ['https://one.example/', 'https://two.example/']);
  assert.equal(result.enrichment.fields.links.provenance.source.host, 'lichess.org');
  for (const account of [{ ...body, username: 'bob' }, { ...body, disabled: true }]) {
    assert.equal(withProfile({ status: 'found' }, site('Lichess'), 'alice', json(account), 'application/json').profile, undefined);
  }
});

test('Gravatar captures reviewed profile fields without widening email', () => {
  const entry = { preferredUsername: 'alice', displayName: 'Alice Smith', aboutMe: 'Writer', currentLocation: 'Paris',
    thumbnailUrl: 'https://cdn.example/alice.png', urls: [{ value: 'https://alice.example/' }],
    accounts: [{ url: 'https://social.example/alice', username: 'alice' }],
    id: '123', emails: [{ value: 'alice@example.com' }] };
  const result = follow('Gravatar', { entry: [entry] });
  assert.deepEqual(result.profile, { picture: 'https://cdn.example/alice.png', name: 'Alice Smith', bio: 'Writer',
    location: 'Paris', links: ['https://alice.example/', 'https://social.example/alice'], accountId: '123', contactEmail: 'alice@example.com' });
  for (const field of Object.keys(result.profile)) assert.equal(result.enrichment.fields[field].provenance.epistemicState, 'observed');
  assert.deepEqual(follow('Gravatar', { entry: [{ ...entry, preferredUsername: 'bob' }] }).profile, {});
});

test('engine follow-up preserves per-field provenance and existing fields win', () => {
  const result = withProfile({ status: 'found' }, site('GitHub'), 'alice',
    json({ login: 'alice', name: 'Alice Smith' }), 'application/json', 'https://api.github.com/users/alice');
  const merged = mergeFollowUpProfile(result, site('Dev.to'), 'alice', {
    body: json({ username: 'alice', name: 'Other Name', github_username: 'alice-gh' }),
    contentType: 'application/json', url: 'https://dev.to/api/users/by_username?url=alice',
  });
  assert.equal(merged.profile.name, 'Alice Smith');
  assert.equal(merged.enrichment.fields.name.provenance.source.host, 'api.github.com');
  assert.equal(merged.enrichment.fields.githubUsername.provenance.source.host, 'dev.to');
  assert.equal(merged.enrichment.verdictContribution, 'none');
});

test('already-captured reviewed API bodies are extracted without a follow-up fetch', () => {
  for (const [name, body, field] of [
    ['Dev.to', { username: 'alice', github_username: 'alice-gh' }, 'githubUsername'],
    ['Mastodon', { username: 'alice', fields: [{ name: 'Site', value: 'Writer' }] }, 'mastodonFields'],
    ['Gravatar', { entry: [{ preferredUsername: 'alice', displayName: 'Alice Smith' }] }, 'name'],
  ]) {
    const result = withProfile({ status: 'found' }, site(name), 'alice', json(body), 'application/json', 'https://api.example/alice');
    assert.ok(result.profile[field], name);
    assert.equal(result.enrichment.fields[field].provenance.source.host, 'api.example');
    assert.equal(result.enrichment.verdictContribution, 'none');
  }
});
