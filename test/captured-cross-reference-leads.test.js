'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { isPrivateHost } = require('../lib/net-guard');
const expansion = require('../lib/recursive-expansion');

const root = path.join(__dirname, '..');
const load = name => fs.readFileSync(path.join(root, name), 'utf8');
function pivotContext() {
  const core = load('client/analyst-core.js');
  const ctx = vm.createContext({ URL, isPrivateProfileHost: isPrivateHost });
  vm.runInContext(`${load('client/util.js')}
    function httpsUrl(value) {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password &&
          !isPrivateProfileHost(url.hostname) ? url.href : null;
      } catch (_) { return null; }
    }
    function compareCodeUnits(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
    ${load('client/profile-fields.js')}
    ${load('client/profile-model.js')}
    ${core.slice(core.indexOf('function assessHandleRarity('), core.indexOf('function contentNormText('))}
  `, ctx);
  ctx.buildLinkMatchers([
    { name: 'GitHub', url: 'https://github.com/{}' },
    { name: 'Example', url: 'https://example.test/{}' },
  ]);
  return ctx;
}

const sites = [
  { name: 'Fixture', sourceId: 'fixture', category: 'test', url: 'https://origin.test/{}' },
  { name: 'GitHub', sourceId: 'github', category: 'test', url: 'https://github.com/{}' },
  { name: 'Twitter', sourceId: 'twitter', category: 'test', url: 'https://x.com/{}' },
  { name: 'Example', sourceId: 'example', category: 'test', url: 'https://example.test/{}' },
];
const stamp = '2026-01-01T00:00:00.000Z';
const field = value => ({ value, provenance: { schema: 'account_json', epistemicState: 'observed',
  source: { sourceId: 'fixture', host: 'origin.test' }, observedAt: stamp } });
const fields = {
  twitterUsername: field('other_x'),
  githubUsername: field('other-gh'),
  keybaseProofs: field([{ service: 'GitHub', nametag: 'claimed', url: 'https://proof.test/post/1' }]),
  mastodonFields: field([{ name: 'Site', value: 'Example', urls: ['https://example.test/linked'] }]),
  contactEmail: field('private@publisher.test'),
  bio: field('Hello @mentioned and https://example.test/bio-link'),
};
const result = { name: 'Fixture', sourceId: 'fixture', status: 'found', url: 'https://origin.test/seed',
  profile: Object.fromEntries(Object.entries(fields).map(([name, entry]) => [name, entry.value])),
  enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
    source: { host: 'origin.test', fetchedUrl: 'https://origin.test/seed' }, observedAt: stamp, fields } };

test('pivot leads surface captured fields without exposing the email local part or claiming identity', () => {
  const ctx = pivotContext();
  const pin = { ...result, localId: 'pin', username: 'seed' };
  const leads = ctx.computePivotLeads([pin]).leads;
  for (const [key, source] of [
    ['linked_handle:other_x', 'twitterUsername'], ['linked_handle:other-gh', 'githubUsername'],
    ['linked_handle:claimed', 'keybaseProofs'], ['linked_handle:linked', 'mastodonFields'],
    ['external_domain:publisher.test', 'contactEmail'], ['bio_mention:mentioned', 'bio'],
  ]) {
    const lead = leads.find(item => item.key === key);
    assert.ok(lead, key);
    assert.equal(lead.sources[0].field, source);
    assert.equal(lead.sources[0].provenance.schema, 'account_json');
    assert.equal(lead.vettingState, 'unreviewed');
    assert.equal(lead.verdictContribution, 'none');
  }
  assert.ok(!JSON.stringify(leads).includes('private@publisher.test'));
  assert.equal(ctx.computePivotLeads([{ ...pin, status: 'unknown' }]).totalLeads, 0);
});

test('pivot link provenance applies only to URLs in the captured subset', () => {
  const ctx = pivotContext();
  const captured = 'https://example.test/recorded';
  const added = 'https://example.test/generic';
  const pin = { ...result, localId: 'pin', username: 'seed',
    profile: { links: [captured, added] },
    enrichment: { ...result.enrichment, fields: { links: field([captured]) } } };
  const leads = ctx.computePivotLeads([pin]).leads;
  assert.equal(leads.find(lead => lead.handle === 'recorded').sources[0].provenance.schema, 'account_json');
  assert.equal(leads.find(lead => lead.handle === 'generic').sources[0].provenance, null);
});

test('recursive discoveries use captured fields and exact safe profile paths only', () => {
  const leads = expansion.discoveries(result, sites);
  for (const [value, fieldName] of [['other_x', 'twitterUsername'], ['other-gh', 'githubUsername'],
    ['claimed', 'keybaseProofs'], ['linked', 'mastodonFields'], ['mentioned', 'bio'], ['bio-link', 'bio']]) {
    const lead = leads.find(item => item.value === value);
    assert.ok(lead, value);
    assert.equal(lead.provenance.field, fieldName);
    assert.equal(lead.provenance.observedAt, stamp);
  }
  assert.ok(!leads.some(item => item.value.includes('publisher')));
  const hostile = { ...result, enrichment: { ...result.enrichment, fields: {
    githubUsername: field('bad/handle'),
    keybaseProofs: field([{ service: 'GitHub', nametag: 'badproof', url: 'https://127.0.0.1/x' }]),
    mastodonFields: field([{ urls: ['https://example.test.evil/x', 'https://forum.breastcancernow.org/a'] }]),
    bio: field('test\u202e @badmention'),
  } } };
  assert.deepEqual(expansion.discoveries(hostile, sites), []);
});

test('fetched-body former handles retain source attribution in recursive leads', () => {
  const former = {
    ...result,
    username: 'seed-handle',
    clues: [{
      kind: 'former_username',
      target: { handle: 'seed-handle', sourceId: 'fixture' },
      payload: { formerHandle: 'old-handle', sourceName: 'Fixture Source',
        fieldPath: 'profile.previousUsername' },
      provenance: { sourceUrl: 'https://origin.test/seed', observedAt: stamp,
        extractionMethod: 'profile_body:profile.previousUsername' },
    }],
  };
  const lead = expansion.discoveries(former, sites)[0];
  assert.equal(lead.value, 'old-handle');
  assert.equal(lead.label, 'Former handle shown by Fixture Source for @seed-handle');
  assert.equal(lead.provenance.sourceUrl, former.clues[0].provenance.sourceUrl);
});

test('recursive bio discovery accepts at most 1000 characters and rejects unsafe text', () => {
  const suffix = ' @longbio https://example.test/long-link';
  const bio = 'a'.repeat(1000 - suffix.length) + suffix;
  const discoverBio = value => expansion.discoveries({ ...result,
    enrichment: { ...result.enrichment, fields: { bio: field(value) } } }, sites);
  assert.deepEqual(discoverBio(bio).map(lead => lead.value), ['long-link', 'longbio']);
  assert.deepEqual(discoverBio(bio + 'x'), []);
  assert.deepEqual(discoverBio(bio.slice(0, -1) + '\u202e'), []);
});

test('new recursive leads remain unprobed until individually confirmed and respect suppression', async () => {
  const events = [], calls = [];
  const summary = await expansion.runExpansion({
    username: 'original', seeds: [{ value: 'seed', confirmed: true }],
    limits: expansion.parseLimits({ maxDepth: 2, maxNodes: 10, maxBreadth: 10, requests: 20, perHost: 5 }),
    sites: [sites[0], sites[1], sites[2], sites[3]], signal: new AbortController().signal,
    send: event => events.push(event),
    suppressed: (value, source) => value === 'other-gh' && source === 'github',
    startProbe(site, value) {
      calls.push(value);
      return { promise: Promise.resolve({ ...result, name: site.name }), cancel() {} };
    },
  });
  assert.deepEqual(calls, ['seed', 'seed', 'seed', 'seed']);
  assert.ok(!events.some(event => event.node?.value === 'other-gh'));
  const lead = events.find(event => event.type === 'node' && event.node.value === 'other_x').node;
  assert.equal(lead.vetting, 'unvetted');
  assert.equal(lead.explicitlyConfirmed, false);
  assert.equal(lead.verdictContribution, 'none');
  assert.match(lead.warning, /different person/);
  assert.ok(summary.reasons.includes('confirmation_required'));
  assert.ok(summary.reasons.includes('suppressed_by_request'));
});
