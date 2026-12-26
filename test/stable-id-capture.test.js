'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const metadata = require('../profile-metadata');
const { buildEnrichment } = require('../lib/enrichment');
const { withProfile, mergeFollowUpProfile } = require('../lib/probe-engine');
const { verdictProjection } = require('../lib/evidence-envelope');
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../sites.json');
const shippedHints = require('../metadata-hints.json');

const site = name => catalog.find(entry => entry.name === name);
const found = { status: 'found', sourceId: 'fixture', evidence: { checkedAt: '2026-01-01T00:00:00Z' } };
const capture = (source, body, url = source.apiUrl || source.checkUrl) =>
  withProfile(found, source, 'alice', body, 'application/json', url?.replace('{}', 'alice'));

const deliveryFixtures = [
  { name: 'GitHub', body: '{"login":"alice","id":900719925474099312345,"followers":12}', value: '900719925474099312345', path: 'id', host: 'github.com', endpoint: 'account_json', stability: 'stable' },
  { name: 'Codeberg', body: '{"login":"alice","id":"000123"}', value: '000123', path: 'id', host: 'codeberg.org', endpoint: 'account_json', stability: 'stable' },
  { name: 'Discourse', body: '{"users":[{"username":"bob","id":2},{"username":"alice","id":9007199254740993}]}', value: '9007199254740993', path: 'users.1.id', host: 'meta.discourse.org', endpoint: 'account_json', stability: 'stable' },
  { name: 'discuss.python.org forum', body: '{"user":{"username":"alice","id":9007199254740993}}', value: '9007199254740993', path: 'user.id', host: 'discuss.python.org', endpoint: 'discourse:/u/{}.json', stability: 'stable' },
  { name: 'Lichess', body: '{"username":"alice","id":"alice"}', value: 'alice', path: 'id', host: 'lichess.org', endpoint: 'account_json', stability: 'derived' },
  { name: 'Arduino (Forum)', host: 'forum.arduino.cc', body: '{"user":{"username":"alice","id":123}}', value: '123', path: 'user.id', endpoint: 'discourse:/u/{}.json', stability: 'unverified' },
];
for (const fixture of deliveryFixtures) {
  test(`synthetic delivering source: ${fixture.host}`, () => {
    const source = site(fixture.name);
    assert.ok(source);
    const result = capture(source, fixture.body);
    const id = result.enrichment.fields.accountId;
    assert.equal(id.value, fixture.value);
    assert.equal(result.profile.accountId, fixture.value);
    assert.deepEqual({ fieldPath: id.provenance.fieldPath, namespace: id.provenance.namespace,
      endpoint: id.provenance.endpoint, stability: id.provenance.stability },
    { fieldPath: fixture.path, namespace: fixture.host, endpoint: fixture.endpoint, stability: fixture.stability });
    assert.deepEqual(verdictProjection(result), verdictProjection(found));
    if (fixture.name === 'GitHub') {
      assert.equal(result.profile.followers, 12);
      assert.equal(id.provenance.source.host, 'api.github.com');
    }
  });
}

test('fixture-proven inventory agrees with documented source names', () => {
  const docs = fs.readFileSync(path.join(__dirname, '../docs/enrichment-cards.md'), 'utf8');
  const inventory = /Synthetic normal-body fixtures cover delivery for\s+([\s\S]*?)\.\s+The first four/.exec(docs);
  assert.ok(inventory);
  const names = inventory[1].replace(/\s*\(meta\.discourse\.org\)/, '').replace(/\s+and\s+/, ', ')
    .split(/,\s*/).map(name => name.trim());
  assert.deepEqual(names, deliveryFixtures.filter(fixture => fixture.stability !== 'unverified').map(fixture => fixture.name));
  assert.match(docs, /\bLichess `accountId` is derived from the handle/);
  assert.deepEqual(deliveryFixtures.filter(fixture => fixture.stability === 'derived').map(fixture => fixture.name), ['Lichess']);
  assert.match(docs, /Arduino \(Forum\) and Itch\.io also have fixture-proven normal-body delivery, but\s+their ID stability is unverified/);
  assert.deepEqual([...deliveryFixtures.filter(fixture => fixture.stability === 'unverified').map(fixture => fixture.name), 'Itch.io'],
    ['Arduino (Forum)', 'Itch.io']);
});

test('IDs stay opaque and unsafe or unmatched captures fail closed', () => {
  const github = site('GitHub');
  for (const id of ['  zero  ', 'é:0001', '1e+20', 'a <opaque> b']) {
    assert.equal(capture(github, JSON.stringify({ login: 'alice', id })).profile.accountId, id);
  }
  for (const id of ['', 'x\u0000y', 'x'.repeat(65), {}, null]) {
    assert.equal(capture(github, JSON.stringify({ login: 'alice', id })).enrichment?.fields.accountId, undefined);
  }
  assert.equal(capture(github, '{"login":"bob","id":9007199254740993}').enrichment?.fields.accountId, undefined);
  assert.equal(capture(github, '{"login":"alice","id":1e+21}').profile.accountId, '1e+21');
});

test('enrichment strictly validates ID, namespace, field path, schema, endpoint and stability', () => {
  const source = site('GitHub');
  const meta = { schema: 'account_json', epistemicState: 'observed', endpoint: 'account_json',
    fieldPath: 'id', namespace: 'github.com', stability: 'stable' };
  const build = (value, fields = meta, selected = source) => buildEnrichment({
    site: selected, username: 'alice', profile: { accountId: value }, fields: { accountId: fields },
  });
  assert.equal(build('0001').fields.accountId.value, '0001');
  for (const bad of [
    { ...meta, namespace: 'api.github.com' }, { ...meta, stability: 'unverified' },
    { ...meta, fieldPath: '' }, { ...meta, fieldPath: 'user..id' },
    { ...meta, fieldPath: '__proto__.id' }, { ...meta, endpoint: 'other' },
    { ...meta, schema: 'page_dom' }, { ...meta, epistemicState: 'extracted' },
  ]) assert.equal(build('123', bad), null);
  assert.equal(build(9007199254740992), null);
  assert.equal(build('123', meta, { ...source, apiUrl: 'https://attacker.example/{}' }), null);
});

test('already captured embedded JSON, reviewed HTML source, and nested paths preserve exact literals', t => {
  t.after(() => metadata.setHints(shippedHints));
  const source = { name: 'Fixture', url: 'https://example.com/{}', urlMain: 'https://example.com' };
  const fields = { accountId: [{ schema: 'embedded_json' }], followers: [{ schema: 'embedded_json' }] };
  metadata.setHints({ sites: { Fixture: { fields } } });
  const html = '<script id="__NEXT_DATA__" type="application/json">{"page":{"account":{"username":"alice","id":9007199254740993123,"followers":4}}}</script>';
  const embedded = withProfile(found, source, 'alice', html, 'text/html', 'https://example.com/alice');
  assert.equal(embedded.profile.accountId, '9007199254740993123');
  assert.equal(embedded.profile.followers, 4);
  assert.equal(embedded.enrichment.fields.accountId.provenance.fieldPath, 'page.account.id');
  assert.equal(embedded.enrichment.fields.accountId.provenance.stability, 'unverified');

  const accountObject = { source: { script: '#state' }, path: ['data', 'users'], identityKey: 'username',
    fields: { accountId: 'account.id', followers: 'followers' } };
  const accountFields = { accountId: [{ schema: 'account_json' }], followers: [{ schema: 'account_json' }] };
  metadata.setHints({ sites: { Fixture: { fields: {}, followUp: { url: 'https://example.com/{}',
    accountObject, fields: accountFields } } } });
  const page = { url: 'https://example.com/alice', contentType: 'text/html',
    body: '<script id="state" type="application/json">{"data":{"users":[{"username":"alice","account":{"id":900719925474099312345},"followers":7}]}}</script>' };
  const result = mergeFollowUpProfile(found, source, 'alice', page);
  assert.equal(result.profile.accountId, '900719925474099312345');
  assert.equal(result.profile.followers, 7);
  assert.equal(result.enrichment.fields.accountId.provenance.fieldPath, 'data.users.0.account.id');
  assert.deepEqual(verdictProjection(result), verdictProjection(found));

  accountObject.source = { assignment: 'window.state' };
  const json = '{"data":{"users":[{"username":"alice","account":{"id":900719925474099312345},"followers":7}]}}';
  const assignment = mergeFollowUpProfile(found, source, 'alice', {
    ...page, body: `<script>window.state = JSON.parse(${JSON.stringify(json)});</script>`,
  });
  assert.equal(assignment.profile.accountId, '900719925474099312345');
  assert.equal(assignment.profile.followers, 7);
});

test('generic JSON ID captures exact lexical value and refuses ambiguous path keys', t => {
  t.after(() => metadata.setHints(shippedHints));
  const source = { name: 'Fixture', url: 'https://example.com/{}' };
  metadata.setHints({ sites: { Fixture: { fields: { accountId: [{ schema: 'json_api' }] } } } });
  const ok = capture(source, '{"data":{"username":"alice","id":9007199254740993}}');
  assert.equal(ok.enrichment.fields.accountId.value, '9007199254740993');
  assert.equal(ok.enrichment.fields.accountId.provenance.fieldPath, 'data.id');
  const ambiguous = capture(source, '{"data.user":{"username":"alice","id":9007199254740993}}');
  assert.equal(ambiguous.profile?.accountId, undefined);
});

test('numeric IDs retain existing user-object ranking without using rounded values', t => {
  t.after(() => metadata.setHints(shippedHints));
  const source = { name: 'Fixture', url: 'https://example.com/{}' };
  metadata.setHints({ sites: { Fixture: { fields: {
    bio: [{ schema: 'json_api' }], followers: [{ schema: 'json_api' }], accountId: [{ schema: 'json_api' }],
  } } } });
  const result = capture(source, '{"first":{"username":"alice","bio":"first"},"second":{"username":"alice","followers":4,"id":9007199254740993}}');
  assert.equal(result.profile.followers, 4);
  assert.equal(result.profile.bio, undefined);
  assert.equal(result.profile.accountId, '9007199254740993');
  assert.equal(result.enrichment.fields.accountId.provenance.fieldPath, 'second.id');
});

test('existing Itch.io DOM mapping preserves captured ID with selector provenance', () => {
  const source = site('Itch.io');
  const html = '<a class="internal_link" href="https://itch.io/profile/alice">alice</a><div class="user_links"><a class="internal_link" href="https://itch.io/profile/alice">alice</a></div><meta name="itch:path" content="users/000123">';
  const result = withProfile(found, source, 'alice', html, 'text/html', 'https://alice.itch.io/');
  assert.equal(result.profile.accountId, '000123');
  assert.equal(result.enrichment.fields.accountId.provenance.fieldPath, `dom:${encodeURIComponent("meta[name='itch:path']")}@attr:content`);
  assert.equal(result.enrichment.fields.accountId.provenance.stability, 'unverified');
});

test('withProfile suppresses denied, engine, and non-found captures', () => {
  const source = site('GitHub');
  const body = '{"login":"alice","id":123}';
  for (const selected of [
    { ...source, engineId: 'fixture' },
    { ...source, url: 'https://forum.breastcancernow.org/u/{}' },
  ]) assert.equal(withProfile(found, selected, 'alice', body, 'application/json', 'https://api.github.com/users/alice'), found);
  const missing = { status: 'not_found' };
  assert.equal(withProfile(missing, source, 'alice', body, 'application/json'), missing);
});
