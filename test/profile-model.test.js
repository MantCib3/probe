'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { FIELD_REGISTRY } = require('../lib/enrichment');
const { profileFieldsSource } = require('../build-assets');

const root = path.join(__dirname, '..');
const profileFieldsPath = path.join(root, 'client', 'profile-fields.js');
const profileFields = fs.readFileSync(profileFieldsPath, 'utf8');
const profileModel = fs.readFileSync(path.join(root, 'client', 'profile-model.js'), 'utf8');
const util = fs.readFileSync(path.join(root, 'client', 'util.js'), 'utf8');

test('committed client fields are generated from the server registry', () => {
  assert.equal(profileFields, profileFieldsSource());
  const context = vm.createContext({});
  vm.runInContext(profileFields, context);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('PROFILE_FIELDS', context))), FIELD_REGISTRY);
  assert.deepEqual(Array.from(vm.runInContext('PROFILE_FIELD_NAMES', context)), Object.keys(FIELD_REGISTRY));
});

function modelContext() {
  const context = vm.createContext({
    URL,
    isPrivateProfileHost: () => false,
    httpsUrl(value) {
      try {
        const url = new URL(String(value));
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
      } catch (_) { return null; }
    },
  });
  vm.runInContext(`${util}\n${profileFields}\n${profileModel}`, context);
  return context;
}

test('registry-driven normalization retains profile shape and legacy value rules', () => {
  const context = modelContext();
  const profile = context.normaliseProfile({
    picture: 'https://cdn.example.test/alice.png',
    name: '  Alice  ',
    followers: 1.6,
    trustLevel: 0,
    verified: false,
    groups: [' one ', 'one', 'two\u0000'],
    pronouns: ' they/them\u0000',
    contactEmail: 'alice@example.test',
    lastPosted: '2026-02-30',
    isAdmin: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(profile)), {
    picture: 'https://cdn.example.test/alice.png',
    name: 'Alice',
    bio: null,
    location: null,
    links: [],
    joined: null,
    followers: 2,
    following: null,
    posts: null,
    verified: false,
    accountId: null,
    lastActive: null,
    contactEmail: 'alice@example.test',
    lastPosted: null,
    trustLevel: 0,
    badgeCount: null,
    groups: ['one', 'two'],
    pronouns: 'they/them',
    timezone: null,
    title: null,
    profileViews: null,
    timeRead: null,
    isAdmin: false,
    isModerator: null,
    twitterUsername: null,
    githubUsername: null,
    mastodonFields: null,
    keybaseProofs: null,
    linkedAccounts: [],
  });

  assert.equal(context.normaliseProfile({ verified: false }), null);
  assert.equal(context.normaliseProfile({ isAdmin: false }).isAdmin, false);
  assert.equal(context.normaliseProfile({ name: 'Only a name', accountId: 'invalid\u0000id' }).accountId, null);
});

test('captured handles and Mastodon field verification survive normalization and provenance', () => {
    const context = modelContext();
    const fields = [{ name: 'Site', value: 'Alice', urls: ['https://alice.example/'], verifiedAt: '2024-01-02T03:04:05.000Z' }];
    const observedAt = '2026-12-22T13:00:00Z';
    const provenance = { epistemicState: 'observed', schema: 'account_json',
      source: { host: 'mastodon.social' }, observedAt };
    const view = context.profileView({
      profile: { twitterUsername: 'alice', mastodonFields: fields },
      enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none', observedAt,
        source: { host: 'mastodon.social' }, fields: {
          mastodonFields: { value: fields, provenance },
          twitterUsername: { value: 'alice', provenance },
        } },
    });
    assert.equal(view.profile.mastodonFields[0].verifiedAt, fields[0].verifiedAt);
    assert.ok(view.enrichment.fields.mastodonFields);
    assert.match(context.profileProvenanceHtml(view.profile, view.enrichment), /Mastodon profile fields — seen on the page \(captured\)/);
    assert.equal(view.profile.verified, false);
    assert.equal(view.profile.links.length, 0);
});

test('per-field capture URL survives normalization and renders safely for its own host', () => {
  const context = modelContext();
  const observedAt = '2026-12-22T13:00:00Z';
  const raw = url => ({
    profile: { githubUsername: 'alice-gh' },
    enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none', observedAt,
      source: { host: 'dev.to', fetchedUrl: 'https://dev.to/alice' },
      fields: { githubUsername: { value: 'alice-gh', provenance: {
        epistemicState: 'observed', schema: 'account_json', source: { host: 'dev.to' }, observedAt, fetchedUrl: url, tier: 'follow_up',
        identityVerification: 'unverified-identity', visibilityVerification: 'unverified-visibility',
      } } } },
  });
  const url = 'https://dev.to/api/users/by_username?url=alice&x=1';
  const view = context.profileView(raw(url));
  assert.equal(view.enrichment.source.fetchedUrl, 'https://dev.to/alice');
  assert.equal(view.enrichment.fields.githubUsername.provenance.fetchedUrl, url);
  assert.equal(view.enrichment.fields.githubUsername.provenance.tier, 'follow_up');
  assert.equal(view.enrichment.fields.githubUsername.provenance.identityVerification, 'unverified-identity');
  assert.equal(view.enrichment.fields.githubUsername.provenance.visibilityVerification, 'unverified-visibility');
  assert.match(context.profileProvenanceHtml(view.profile, view.enrichment), /follow-up/);
  assert.match(context.profileProvenanceHtml(view.profile, view.enrichment), /unverified-identity/);
  assert.match(context.profileProvenanceHtml(view.profile, view.enrichment), /href="https:\/\/dev\.to\/api\/users\/by_username\?url=alice&amp;x=1"/);
  for (const bad of ['https://other.example/x', 'https://dev.to:444/x', 'javascript:alert(1)', 'https://user@dev.to/x']) {
    const invalid = context.profileView(raw(bad));
    assert.equal(invalid.enrichment.fields.githubUsername.provenance.fetchedUrl, undefined);
    assert.equal(invalid.enrichment.fields.githubUsername.provenance.tier, undefined);
  }
});

test('profileView normalizes containers without imposing a status policy', () => {
  const context = modelContext();
  assert.equal(context.profileView({ status: 'found', profile: { name: 'Alice' } }).profile.name, 'Alice');
  assert.equal(context.profileView({ status: 'not_found', profile: { name: 'Alice' } }).profile.name, 'Alice');
  assert.equal(context.profileView({ profile: { name: 'Alice' } }).profile.name, 'Alice');
  const observedAt = '2026-12-22T13:00:00Z';
  const view = context.profileView({
    profile: { name: 'Alice' },
    enrichment: {
      schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none', observedAt,
      source: { host: 'origin.example.test' },
      fields: { name: { value: 'Alice', provenance: {
        epistemicState: 'extracted', schema: 'meta', source: { host: 'origin.example.test' }, observedAt,
      } } },
    },
  });
  assert.equal(view.enrichment.fields.name.value, 'Alice');
  assert.deepEqual(JSON.parse(JSON.stringify(context.profileView({ status: 'found' }))),
    { profile: null, enrichment: null });
  assert.deepEqual(JSON.parse(JSON.stringify(context.profileView(null))),
    { profile: null, enrichment: null });
  const array = [];
  array.name = 'Array object';
  assert.equal(context.normaliseProfile(array).name, 'Array object');
});

test('enrichment mismatch is dropped and provenance labels keep their historical order', () => {
  const context = modelContext();
  const profile = context.normaliseProfile({
    picture: 'https://cdn.example.test/p.png',
    name: 'Alice',
    contactEmail: 'alice@example.test',
    links: ['https://example.test/alice'],
  });
  const provenance = {
    epistemicState: 'extracted',
    schema: 'meta',
    source: { sourceId: 'fixture', name: 'Fixture', host: 'origin.example.test' },
    observedAt: '2026-12-22T13:00:00Z',
  };
  const fields = Object.fromEntries(['picture', 'name', 'contactEmail', 'links'].map(field => [
    field, { value: profile[field], provenance },
  ]));
  const normalized = context.normaliseEnrichment({
    schemaVersion: 1,
    kind: 'profile_enrichment',
    verdictContribution: 'none',
    observedAt: '2026-12-22T13:00:00Z',
    source: { host: 'origin.example.test' },
    fields: {
      ...fields,
      bio: { value: 'does not match', provenance },
    },
  }, profile);
  assert.deepEqual(Object.keys(normalized.fields), ['picture', 'name', 'contactEmail', 'links']);
  const html = context.profileProvenanceHtml(profile, normalized, true);
  assert.deepEqual([...html.matchAll(/<li>(.*?) —/g)].map(match => match[1]),
    ['Picture', 'Name', 'Public email', 'Links']);
});
