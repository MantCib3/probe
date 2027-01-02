'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const metadata = require('../profile-metadata');
const enrichment = require('../lib/enrichment');
const { stripClues, verdictProjection } = require('../lib/evidence-envelope');
const { withProfile, mergeFollowUpProfile } = require('../lib/probe-engine');

function hints(t, fields, extra = {}) {
  metadata.setHints({ sites: { Example: { fields, ...extra } } });
  t.after(() => metadata.setHints({ sites: {} }));
}

test('provenance variant keeps winning schema and removes bio provenance when bio equals name', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}', sourceId: 'example-id' };
  hints(t, {
    name: [{ schema: 'open_graph' }, { schema: 'html_title' }],
    bio: [{ schema: 'meta' }],
  });
  const body = '<html><head><title>Wrong title</title><meta property="og:title" content="Alice Smith"><meta name="description" content="Alice Smith"></head></html>';
  const result = metadata.extractProfileWithProvenance(site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.deepEqual(result.profile, { name: 'Alice Smith' });
  assert.deepEqual(result.fields, { name: { schema: 'open_graph', epistemicState: 'extracted' } });

  hints(t, { name: [{ schema: 'json_api' }], bio: [{ schema: 'json_api' }] });
  const observed = metadata.extractProfileWithProvenance(
    { ...site, name: 'Example' }, 'alice',
    '{"username":"alice","name":"Alice Smith","bio":"Painter"}',
    'application/json', 'https://example.com/u/alice',
  );
  assert.equal(observed.profile.name, 'Alice Smith');
  assert.deepEqual(observed.fields.name, { schema: 'json_api', epistemicState: 'observed' });

  const mismatched = metadata.extractProfileWithProvenance(
    { ...site, name: 'Example' }, 'alice',
    '{"username":"bob","name":"Bob Jones"}',
    'application/json', 'https://example.com/u/alice',
  );
  assert.equal(mismatched.profile.name, 'Bob Jones');
  assert.deepEqual(mismatched.fields.name, { schema: 'json_api', epistemicState: 'observed' });
});

test('allowlisted microdata records provenance without an extra identity signal', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, { name: [{ schema: 'microdata' }] });
  const body = '<html><body><div itemscope itemtype="https://schema.org/Person"><span itemprop="name">Bob Jones</span></div></body></html>';
  const result = metadata.extractProfileWithProvenance(site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.equal(result.profile.name, 'Bob Jones');
  assert.deepEqual(result.fields.name, { schema: 'microdata', epistemicState: 'observed' });
});

test('allowlisted JSON-LD records provenance without an extra identity signal', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, { name: [{ schema: 'json_ld' }] });
  const body = '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Bob Jones","@id":"https://example.com/users/bob"}</script></head></html>';
  const result = metadata.extractProfileWithProvenance(site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.equal(result.profile.name, 'Bob Jones');
  assert.deepEqual(result.fields.name, { schema: 'json_ld', epistemicState: 'extracted' });

  const matched = '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Alice Smith","username":"alice","@id":"https://example.com/users/alice"}</script></head></html>';
  const matchedResult = metadata.extractProfileWithProvenance(site, 'alice', matched, 'text/html', 'https://example.com/u/alice');
  assert.equal(matchedResult.profile.name, 'Alice Smith');
  assert.deepEqual(matchedResult.fields.name, { schema: 'json_ld', epistemicState: 'extracted' });
});

test('provenance records the first hint that produces an accepted value', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, { name: [{ schema: 'open_graph' }, { schema: 'html_title' }] });
  const body = '<html><head><meta property="og:title" content="alice"><title>Alice Smith</title></head></html>';
  assert.deepEqual(metadata.extractProfileWithProvenance(site, 'alice', body, 'text/html', site.url), {
    profile: { name: 'Alice Smith' },
    fields: { name: { schema: 'html_title', epistemicState: 'extracted' } },
  });
});

test('every supported winning schema records provenance for its emitted field', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  const cases = [
    ['open_graph', 'name', '<meta property="og:title" content="Alice Smith">', 'extracted'],
    ['twitter_card', 'name', '<meta name="twitter:title" content="Alice Smith">', 'extracted'],
    ['meta', 'bio', '<meta name="description" content="Painter">', 'extracted'],
    ['html_title', 'name', '<title>Alice Smith</title>', 'extracted'],
    ['json_ld', 'name', '<script type="application/ld+json">{"@type":"Person","name":"Alice Smith"}</script>', 'extracted'],
    ['microdata', 'name', '<div itemscope itemtype="https://schema.org/Person"><span itemprop="name">Alice Smith</span></div>', 'observed'],
    ['embedded_json', 'name', '<script id="__NEXT_DATA__" type="application/json">{"username":"alice","name":"Alice Smith"}</script>', 'observed'],
    ['json_api', 'name', '{"name":"Alice Smith"}', 'observed'],
    ['account_json', 'name', '{"username":"alice","name":"Alice Smith"}', 'observed',
      { accountObject: { path: [], identityKey: 'username', fields: { name: 'name' } } }],
    ['page_dom', 'name', '<span id="user">alice</span><span id="name">Alice Smith</span>', 'observed',
      { page: { identity: { selector: '#user' }, fields: { name: { selector: '#name' } } } }],
    ['link_rel', 'links', '<a rel="me" href="https://elsewhere.example/alice">Link</a>', 'extracted'],
  ];
  for (const [schema, field, body, epistemicState, extra] of cases) {
    hints(t, { [field]: [{ schema }] }, extra);
    const extracted = metadata.extractProfileWithProvenance(site, 'alice', body, '', site.url);
    assert.ok(extracted?.profile[field] !== undefined, schema);
    assert.deepEqual(extracted.fields, { [field]: { schema, epistemicState,
      ...(schema === 'account_json' ? { endpoint: 'account_json' } : {}) } }, schema);
    assert.deepEqual(metadata.extractProfile(site, 'alice', body, '', site.url), extracted.profile, schema);
  }
});

test('enrichment envelope is exact, capped, and rejects unknown or unsafe inputs', () => {
  const profile = {
    name: 'Alice',
    bio: '<script>bad</script> ' + 'x'.repeat(300),
    picture: '******cdn.example/a.jpg',
    links: [
      'https://example.com/a', 'https://127.0.0.1/x',
      'http://example.com/x', 'https://[::1]/x',
      'https://192.168.1.1/x',
    ],
  };
  const fields = {
    name: { schema: 'open_graph', epistemicState: 'extracted' },
    bio: { schema: 'meta', epistemicState: 'extracted' },
    picture: { schema: 'open_graph', epistemicState: 'extracted' },
    links: { schema: 'link_rel', epistemicState: 'extracted' },
    other: { schema: 'open_graph', epistemicState: 'extracted' },
  };
  const envelope = enrichment.buildEnrichment({
    site: { name: 'Example', sourceId: 'example-id', url: 'https://www.example.com/u/{}' },
    username: 'alice',
    profile,
    fields,
    fetchedUrl: 'https://www.example.com/u/alice',
    evidence: { checkedAt: '2026-12-18T05:43:39.054Z' },
  });
  assert.equal(envelope.kind, 'profile_enrichment');
  assert.equal(envelope.verdictContribution, 'none');
  assert.equal(envelope.fetchedAt, '2026-12-18T05:43:39.054Z');
  assert.deepEqual(Object.keys(envelope).sort(), ['schemaVersion', 'kind', 'verdictContribution', 'metadataHintsHash', 'observedAt', 'fetchedAt', 'source', 'fields'].sort());
  assert.equal(envelope.metadataHintsHash, null);
  const withHints = enrichment.buildEnrichment({
    profile, fields, fetchedAt: envelope.fetchedAt, metadataHintsHash: 'fixture-hints',
  });
  assert.equal(withHints.metadataHintsHash, 'fixture-hints');
  assert.deepEqual(withHints.fields.name.value, envelope.fields.name.value);
  assert.equal(envelope.observedAt, envelope.fetchedAt);
  assert.equal(envelope.fields.name.provenance.observedAt, envelope.fetchedAt);
  assert.equal(envelope.source.sourceId, 'example-id');
  assert.equal(envelope.source.host, 'www.example.com');
  assert.equal(envelope.fields.name.value, 'Alice');
  assert.equal(envelope.fields.bio.value, profile.bio);
  assert.equal(envelope.fields.picture, undefined);
  assert.deepEqual(envelope.fields.links.value, ['https://example.com/a']);
  assert.equal(envelope.fields.other, undefined);
});

test('enrichment preserves captured bio and link limits', () => {
  const bio = 'x'.repeat(1000);
  const links = Array.from({ length: 13 }, (_, i) => `https://example.com/${i}`);
  const build = value => enrichment.buildEnrichment({
    profile: { bio: value, links },
    fields: {
      bio: { schema: 'meta', epistemicState: 'extracted' },
      links: { schema: 'link_rel', epistemicState: 'extracted' },
    },
    fetchedUrl: 'https://example.com/alice',
  });
  const envelope = build(bio);
  assert.equal(envelope.fields.bio.value, bio);
  assert.deepEqual(envelope.fields.links.value, links.slice(0, 12));
  assert.equal(build(`${bio}extra`).fields.bio.value, `${'x'.repeat(999)}…`);
});

test('URL, schema, and epistemic allowlists reject unsafe values and missing fields stay absent', () => {
  for (const picture of [
    '******host.example/a.jpg',
    'https://127.0.0.1/a.jpg',
    'https://[::1]/a.jpg',
    'https://192.168.1.1/a.jpg',
    'http://host.example/a.jpg',
  ]) {
    assert.equal(enrichment.validHttpsUrl(picture), null);
  }
  assert.equal(enrichment.validHttpsUrl('https://cdn.example/a.jpg'), 'https://cdn.example/a.jpg');
  assert.equal(enrichment.validIso('not-a-date'), null);
  assert.equal(enrichment.validIso('2026-12-18'), null);
  assert.equal(enrichment.validIso('2026-12-18T05:43:39.054Z'), '2026-12-18T05:43:39.054Z');

  const envelope = enrichment.buildEnrichment({
    site: { name: 'Example', sourceId: 'x', url: 'https://example.com/u/{}' },
    username: 'alice',
    profile: { name: 'Alice', followers: 0, bio: '' },
    fields: {
      name: { schema: 'open_graph', epistemicState: 'inferred' },
      followers: { schema: 'unknown', epistemicState: 'observed' },
      bio: { schema: 'meta', epistemicState: 'extracted' },
    },
    fetchedUrl: 'https://example.com/u/alice',
  });
  assert.equal(envelope, null);
});

test('captured zero counters require valid provenance and missing or unsupported values remain absent', () => {
  const site = { name: 'Example', sourceId: 'example', url: 'https://example.com/u/{}' };
  const observed = { schema: 'json_api', epistemicState: 'observed' };
  const fields = { followers: observed, following: observed, posts: observed, verified: observed };
  const build = profile => enrichment.buildEnrichment({
    site, username: 'alice', profile, fields, fetchedAt: '2026-01-02T03:04:05Z',
  });
  const envelope = build({ followers: 0, following: 0, posts: 0, verified: false });
  for (const field of ['followers', 'following', 'posts']) {
    assert.equal(envelope.fields[field].value, 0);
    assert.deepEqual(envelope.fields[field].provenance, {
      epistemicState: 'observed', schema: 'json_api',
      source: { sourceId: 'example', name: 'Example', host: 'example.com' },
      observedAt: '2026-01-02T03:04:05.000Z',
      fetchedAt: '2026-01-02T03:04:05.000Z',
    });
  }
  assert.equal(envelope.fields.verified, undefined);
  for (const value of [undefined, null, '', false, NaN, Infinity, {}, []]) {
    assert.equal(build({ followers: value }), null);
  }
  assert.equal(build({ verified: 0 }), null);
  assert.equal(enrichment.buildEnrichment({ site, profile: { followers: 0 }, fields: {} }), null);
  assert.equal(enrichment.buildEnrichment({
    site, profile: { followers: 0 },
    fields: { followers: { schema: 'unsupported', epistemicState: 'observed' } },
  }), null);
});

test('new enrichment fields enforce types, bounds, and endpoint provenance', () => {
  const observed = { schema: 'account_json', epistemicState: 'observed', endpoint: 'account_json' };
  const fields = Object.fromEntries(['lastPosted', 'trustLevel', 'badgeCount', 'groups', 'pronouns', 'timezone', 'title', 'profileViews', 'timeRead', 'isAdmin', 'isModerator'].map(field => [field, observed]));
  const build = profile => enrichment.buildEnrichment({ site: { url: 'https://example.com/{}' }, username: 'alice', profile, fields });
  const result = build({ lastPosted: '2020-02-29', trustLevel: 0, badgeCount: 4, groups: ['one', 'one', 'two\u0000'],
    pronouns: 'they/them', timezone: 'UTC', isAdmin: false });
  assert.deepEqual(result.fields.groups.value, ['one', 'two']);
  assert.equal(result.fields.trustLevel.value, 0);
  assert.equal(result.fields.isAdmin.value, false);
  assert.equal(result.fields.lastPosted.provenance.endpoint, 'account_json');
  for (const [field, values] of Object.entries({ lastPosted: ['2021-02-29', 5], trustLevel: [-1, 11, 1.5, '2'],
    badgeCount: [-1, 1.5, Infinity, '3'], groups: ['staff', ['valid', 5]], pronouns: [1], timezone: [{}] })) {
    for (const value of values) assert.equal(build({ [field]: value }), null, `${field}: ${value}`);
  }
});

test('thrown enrichment cannot alter a found verdict', () => {
  const original = metadata.extractProfileWithProvenance;
  const result = { status: 'found', statusCode: 200, reasonCodes: ['fixture'] };
  try {
    metadata.extractProfileWithProvenance = () => { throw new Error('fixture'); };
    assert.equal(withProfile(result, { url: 'https://example.com/{}' }, 'alice', '{}', 'application/json'), result);
  } finally {
    metadata.extractProfileWithProvenance = original;
  }
});

test('captured zero counters from a JSON response retain their winning provenance', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, {
    followers: [{ schema: 'json_api' }],
    following: [{ schema: 'json_api' }],
    posts: [{ schema: 'json_api' }],
  });
  const result = withProfile({ status: 'found' }, site, 'alice',
    '{"followers":0,"following":0,"postsCount":0}', 'application/json', 'https://example.com/u/alice');
  for (const field of ['followers', 'following', 'posts']) {
    assert.equal(result.profile[field], 0);
    assert.equal(result.enrichment.fields[field].value, 0);
    assert.equal(result.enrichment.fields[field].provenance.schema, 'json_api');
  }
});

test('withProfile is synchronous, found-only, and never mutates verdict fields', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}', sourceId: 'example-id' };
  hints(t, { name: [{ schema: 'html_title' }] });
  const body = '<html><head><title>Alice Smith</title></head></html>';
  const original = {
    status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { checkedAt: '2026-12-18T05:43:39.054Z' },
    sourceId: 'example-id',
  };
  const before = structuredClone(original);
  const enriched = withProfile(original, site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.deepEqual(original, before);
  assert.equal(enriched.status, original.status);
  assert.equal(enriched.confidence, original.confidence);
  assert.deepEqual(enriched.reasonCodes, original.reasonCodes);
  assert.deepEqual(enriched.profile, { name: 'Alice Smith' });
  assert.equal(enriched.enrichment.fields.name.provenance.epistemicState, 'extracted');
  assert.equal(enriched.enrichment.metadataHintsHash, require('../lib/config').LAB_RUNTIME_FINGERPRINT.metadataHintsSha256);

  for (const status of ['not_found', 'unknown', 'blocked', 'deleted']) {
    const result = { status, confidence: 0.2, reasonCodes: [status], evidence: { checkedAt: '2026-12-18T05:43:39.054Z' } };
    assert.equal(withProfile(result, site, 'alice', body, 'text/html', 'https://example.com/u/alice'), result);
  }
});

test('reviewed links keep their own provenance when generic links are added', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, { links: [{ schema: 'link_rel' }] }, {
    followUp: { url: 'https://example.com/u/{}', fields: { name: [{ schema: 'html_title' }] } },
  });
  const body = `<meta property="profile:username" content="alice">
    <a rel="me" href="https://reviewed.example/alice"></a>
    <script type="application/ld+json">{"@type":"Person","alternateName":"alice","sameAs":["https://generic.example/alice"]}</script>`;
  const original = { status: 'found', confidence: 0.9, reasonCodes: ['fixture'], evidence: { bodyHash: 'hash' } };
  const before = structuredClone(original);
  const captured = withProfile(original, site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.deepEqual(captured.profile.links, ['https://reviewed.example/alice', 'https://generic.example/alice']);
  assert.deepEqual(captured.enrichment.fields.links.value, ['https://reviewed.example/alice']);
  assert.equal(captured.enrichment.fields.links.provenance.schema, 'link_rel');
  assert.equal(captured.profileProvenance.links.schema, 'rel_me_same_as');
  assert.deepEqual(verdictProjection(captured), verdictProjection(before));
  assert.deepEqual(original, before);

  const merged = mergeFollowUpProfile(captured, site, 'alice', {
    body: '<title>Alice Smith</title>', contentType: 'text/html', url: 'https://example.com/u/alice',
  });
  assert.equal(merged.profile.name, 'Alice Smith');
  assert.deepEqual(merged.enrichment.fields.links.value, ['https://reviewed.example/alice']);
  assert.equal(merged.enrichment.fields.links.provenance.schema, 'link_rel');
  assert.deepEqual(verdictProjection(merged), verdictProjection(before));
});

test('clues and enrichment cannot change verdict projections or evidence bytes', () => {
  for (const status of ['found', 'not_found', 'unknown', 'blocked', 'deleted']) {
    const plain = { status, confidence: 0.5, reasonCodes: ['fixture'], evidence: { method: 'http', statusCode: 200 } };
    const withClues = { ...plain, profile: { name: 'Alice' }, enrichment: {
      schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none', metadataHintsHash: null,
      fields: { name: { value: 'Alice', provenance: { epistemicState: 'extracted', schema: 'html_title' } } },
    } };
    assert.equal(JSON.stringify(stripClues(withClues)), JSON.stringify(stripClues(plain)));
    assert.deepEqual(verdictProjection(withClues), verdictProjection(plain));
  }
});

test('scan path defers general follow-ups and public extractAll shape is unchanged', () => {
  const engineSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'probe-engine.js'), 'utf8');
  assert.match(engineSource, /result = await withBlueskyPlcClues\(result, site, username, controller\.signal, options\.plcFetch\)/);
  assert.match(engineSource, /return withArchiveTrace\(reason \? \{ \.\.\.clean, captureEmptyReason: reason \} : clean\)/);
  assert.doesNotMatch(engineSource, /return options\.requestGuard\s*\?\s*result\s*:\s*withFollowUpProfile/);
  assert.doesNotMatch(engineSource, /\.then\(result =>[\s\S]*withFollowUpProfile\(result/);

  const extracted = metadata.extractAll(
    '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Person","name":"Alice","username":"alice"}</script></head></html>',
    'text/html', 'alice', 'example.com');
  assert.ok(extracted.signals);
  assert.equal(Object.hasOwn(extracted.signals, 'jsonLdMatchedFields'), false);
  assert.equal(Object.hasOwn(extracted.signals, 'jsonLdUserMatched'), false);
  assert.deepEqual(Object.keys(extracted.signals).sort(), [
    'isJson', 'ogType', 'profileUsername', 'jsonLdTypes', 'embeddedStateIds',
    'embeddedUserMatched', 'oembed', 'unparsedStateMarkers', 'usernameInBody',
    'scriptCount', 'textLength',
  ].sort());
  assert.deepEqual(metadata.extractAll('{"name":"Alice Smith"}', 'application/json', 'alice').signals,
    { isJson: true, userObjectMatched: false });
});

test('invalid URL and impossible ISO cases are rejected', () => {
  for (const url of [
    '******host.example/a.jpg',
    'https://[::ffff:127.0.0.1]/a.jpg',
    'https://[::ffff:7f00:1]/a.jpg',
    'https://[64:ff9b::1]/a.jpg',
  ]) assert.equal(enrichment.validHttpsUrl(url), null);
  for (const date of [
    '2026-02-31T05:43:39.054Z',
    '2026-12-18T24:00:00Z',
    '2026-12-18T05:60:00Z',
  ]) assert.equal(enrichment.validIso(date), null);
  assert.equal(enrichment.validIso('2026-12-18T05:43:39.123456Z'), '2026-12-18T05:43:39.123Z');
});

test('URL length cap applies after URL normalization to pictures and links', () => {
  const prefix = 'https://example.com/';
  const max = prefix + 'a'.repeat(2048 - prefix.length);
  const oversized = `${max}a`;
  const expanded = prefix + 'é'.repeat(400);
  assert.equal(enrichment.validHttpsUrl(max), max);
  assert.equal(enrichment.validHttpsUrl(oversized), null);
  assert.ok(expanded.length < 2048);
  assert.equal(enrichment.validHttpsUrl(expanded), null);
  const envelope = enrichment.buildEnrichment({
    site: { name: 'Example', url: 'https://example.com/u/{}' }, username: 'alice',
    profile: { picture: oversized, links: [expanded, 'https://example.com/safe'] },
    fields: {
      picture: { schema: 'open_graph', epistemicState: 'extracted' },
      links: { schema: 'link_rel', epistemicState: 'extracted' },
    },
  });
  assert.equal(envelope.fields.picture, undefined);
  assert.deepEqual(envelope.fields.links.value, ['https://example.com/safe']);
});

test('JSON-LD provenance describes the schema of the winning field', t => {
  const site = { name: 'Example', category: 'test', url: 'https://example.com/u/{}' };
  hints(t, { name: [{ schema: 'json_ld' }] });
  const body = '<html><head><script type="application/ld+json">[{"@type":"Person","name":"Bob Jones","@id":"https://example.com/users/bob"},{"@type":"Person","name":"Alice Smith","username":"alice","@id":"https://example.com/users/alice"}]</script></head></html>';
  const result = metadata.extractProfileWithProvenance(site, 'alice', body, 'text/html', 'https://example.com/u/alice');
  assert.equal(result.profile.name, 'Bob Jones');
  assert.deepEqual(result.fields.name, { schema: 'json_ld', epistemicState: 'extracted' });
});

test('frontend provenance, export, CSV, and hostile Markdown source protections are present', () => {
  const script = [
    'client/util.js', 'client/profile-fields.js', 'client/profile-model.js', 'script.js',
  ].map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
  const minified = fs.readFileSync(path.join(__dirname, '..', 'script.min.js'), 'utf8');
  for (const source of [script, minified]) {
    assert.match(source, /profile-provenance/);
    assert.match(source, /Where each detail came from \(field provenance\) · clues only, not proof of identity/);
    assert.match(source, /provenance unavailable/);
    assert.match(source, /saved before source tracking began/);
    assert.match(source, /Escaped Markdown|markdownText|escHtml/);
    assert.match(source, /Enrichment fetched,Field provenance/);
    assert.match(source, /captured/);
    assert.match(source, /observedAt/);
  }
  assert.match(script, /function csvCell\(value(?:,\s*maxLength\s*=\s*1000)?\)/);
  assert.ok(script.includes('[=+\\-@]'));
  assert.match(script, /p\.status === 'found' && p\.profile \? profileView\(p\) : null/);
  assert.match(script, /function profileView\(resultOrPin\)/);
  assert.ok(script.includes("replace(/:/g, '&#58;')"));
  const markdownHelper = script.slice(script.indexOf('function markdownText'), script.indexOf('function exportMarkdown'));
  assert.ok(markdownHelper.includes(".replace(/&/g, '&amp;')"));
  assert.ok(markdownHelper.includes(".replace(/:/g, '&#58;')"));
  assert.ok(markdownHelper.includes("replace(/([`*_{}"));
  assert.match(script, /markdownText\(value\)/);
  assert.match(script, /mdUrl\(link\)/);
  assert.match(script, /mdUrl\(p\.url/);
});
