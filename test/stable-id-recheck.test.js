'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const script = read('script.js');
const slice = (start, end) => script.slice(script.indexOf(`function ${start}(`), script.indexOf(`\nfunction ${end}(`));

function context() {
  const c = vm.createContext({
    URL, Blob, console, pinnedItems: [], captures: {},
    httpsUrl(value) {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
      } catch (_) { return null; }
    },
    isPrivateProfileHost: () => false,
    localId: prefix => `${prefix}-new`,
    ensureCurrentCaseId: () => 'case-test',
    $: () => null,
  });
  vm.runInContext(['client/util.js', 'client/profile-fields.js', 'client/profile-model.js',
    'client/analyst-core.js'].map(read).join('\n'), c);
  vm.runInContext(script.slice(script.indexOf('const REASON_LABEL'), script.indexOf('\nlet results')) +
    script.slice(script.indexOf('function humanizeReasons('), script.indexOf('\nfunction pushCaseEvent(')), c);
  vm.runInContext(slice('stableIdRecheckHtml', 'makeCard') +
    slice('csvCell', 'exportCsv') + slice('exportScanResult', 'exportJson'), c);
  return c;
}

const sources = {
  github: ['GitHub', 'github.com', '', 'api.github.com', '/users/', 'account_json', 'id'],
  codeberg: ['Codeberg', 'codeberg.org', '', 'codeberg.org', '/api/v1/users/', 'account_json', 'id'],
  meta: ['Discourse', 'meta.discourse.org', '/u', 'meta.discourse.org', '/u/', 'account_json', 'users.0.id'],
  python: ['discuss.python.org forum', 'discuss.python.org', '/u', 'discuss.python.org', '/u/', 'discourse:/u/{}.json', 'user.id'],
};
function fixture(source = 'github', id = '98765432101', handle = 'alice') {
  const [name, host, prefix, captureHost, capturePath, endpoint, fieldPath] = sources[source];
  const observedAt = '2026-12-24T12:00:00Z';
  const url = `https://${host}${prefix}/${handle}`;
  const suffix = source === 'meta' ? '/summary.json' : source === 'python' ? '.json' : '';
  return {
    name, url, status: 'found', username: handle, localId: `pin-${handle}`,
    profile: { accountId: id }, evidence: { method: 'synthetic', evidenceHash: 'evidence' },
    enrichment: { schemaVersion: 1, kind: 'profile_enrichment', verdictContribution: 'none',
      observedAt, source: { host: captureHost, profileUrl: url,
        fetchedUrl: `https://${captureHost}${capturePath}${handle}${suffix}` },
      fields: { accountId: { value: id, provenance: { schema: 'account_json', epistemicState: 'observed',
        source: { host: captureHost }, observedAt, endpoint, fieldPath, namespace: host, stability: 'stable' } } } },
  };
}
const outcomes = (c, current, pins) => Array.from(c.recheckStableAccountIds(current, pins), row => row.outcome);

test('all specifically tested source contracts compare handles without mutation', () => {
  const c = context();
  for (const source of Object.keys(sources)) {
    const saved = fixture(source);
    const current = fixture(source, '98765432101', 'bob');
    const before = JSON.stringify([saved, current]);
    assert.deepEqual(outcomes(c, current, [saved]), ['same-id'], source);
    current.profile.accountId = current.enrichment.fields.accountId.value = '87654321098';
    const changed = JSON.stringify([saved, current]);
    assert.deepEqual(outcomes(c, current, [saved]), ['different-id'], source);
    assert.equal(JSON.stringify([saved, current]), changed);
    assert.notEqual(changed, before);
  }
});

test('separate pin outcomes include absent and unverified IDs and never cross instances', () => {
  const c = context();
  const same = fixture(), different = fixture('github', '87654321098', 'carol');
  const unverified = fixture('github', '78901234567', 'dave');
  unverified.enrichment.fields.accountId.provenance.stability = 'unverified';
  const current = fixture('github', '98765432101', 'bob');
  assert.deepEqual(outcomes(c, current, [same, different, unverified, fixture('python')]),
    ['same-id', 'different-id', 'no-saved-id']);
  const html = c.stableIdRecheckHtml(current, [same, different, unverified]);
  assert.match(html, /same platform account/);
  assert.match(html, /<strong>Warning: different/);
  assert.doesNotMatch(html, /absent or unknown/);
  assert.doesNotMatch(html, /98765432101|87654321098|78901234567/);
  assert.deepEqual(outcomes(c, fixture('python'), [fixture('meta')]), ['no-saved-id']);
  current.enrichment.fields.accountId.provenance.stability = 'derived';
  assert.deepEqual(outcomes(c, current, [same, unverified]), ['id-absent', 'id-absent']);
  current.status = 'not_found';
  assert.deepEqual(outcomes(c, current, [same]), ['id-absent']);
});

test('injected and malformed provenance cannot establish stability', () => {
  const c = context();
  const mutations = [
    p => { p.namespace = 'codeberg.org'; },
    p => { p.namespace = 'GitHub.com'; },
    p => { p.fieldPath = 'username'; },
    p => { p.fieldPath = 'id\nfake'; },
    p => { p.endpoint = 'discourse:/u/{}.json'; },
    p => { p.schema = 'meta'; p.epistemicState = 'extracted'; },
    p => { delete p.stability; },
    p => { p.stability = 'derived'; },
    p => { p.source.host = 'evil.example'; },
  ];
  for (const mutate of mutations) {
    const current = fixture();
    mutate(current.enrichment.fields.accountId.provenance);
    assert.deepEqual(outcomes(c, current, [fixture()]), ['id-absent']);
  }
  for (const mutate of [
    x => { x.name = 'Other'; },
    x => { x.url = 'https://other.example/alice'; },
    x => { x.enrichment.source.fetchedUrl = 'https://api.github.com/users/other'; },
    x => { x.enrichment.fields.accountId.value = 'different'; },
    x => { delete x.enrichment; },
  ]) {
    const current = fixture();
    mutate(current);
    assert.notEqual(c.stableAccountId(current), '98765432101');
  }
});

test('derived Lichess IDs remain unknown and cluster suggestions require exact stable IDs', () => {
  const c = context();
  const lichess = handle => {
    const value = fixture('github', ' 001 ', handle);
    value.name = 'Lichess';
    value.url = `https://lichess.org/@/${handle}`;
    value.enrichment.fields.accountId.provenance.stability = 'derived';
    return value;
  };
  const saved = lichess('alice'), current = lichess('bob');
  assert.deepEqual(outcomes(c, current, [saved]), ['id-absent']);
  assert.equal(c.stableIdRecheckHtml(current, [saved]), '');
  const suggestions = pins => c.computeClusterSuggestions(pins, c.emptyAnalystState())
    .filter(item => item.basis === 'shared_account_id');
  assert.equal(suggestions([saved, current]).length, 0);
  const first = fixture('github', ' 001 ', 'alice');
  const same = fixture('github', ' 001 ', 'bob');
  const different = fixture('github', '001', 'carol');
  assert.equal(suggestions([first, same]).length, 1);
  assert.equal(suggestions([first, different]).length, 0);
  same.enrichment.fields.accountId.provenance.stability = 'unverified';
  assert.equal(suggestions([first, same]).length, 0);
  assert.equal(suggestions([fixture('meta'), fixture('python')]).length, 0);
});

test('Gravatar follow-up-only ID and a later HTML scan report unknown rather than a difference', () => {
  const c = context();
  const saved = fixture();
  saved.name = 'Gravatar';
  saved.url = 'https://en.gravatar.com/alice';
  saved.enrichment.fields.accountId.provenance.stability = 'unverified';
  const later = { name: 'Gravatar', url: 'https://en.gravatar.com/bob', status: 'found',
    profile: { name: 'Bob' } };
  assert.deepEqual(outcomes(c, later, [saved]), ['id-absent']);
  assert.equal(c.stableIdRecheckHtml(later, [saved]), '');
  c.buildLinkMatchers([{ name: 'Example', url: 'https://example.test/{}', urlMain: 'https://example.test' }]);
  saved.name = later.name = 'Example';
  saved.url = 'https://example.test/alice';
  later.url = 'https://example.test/bob';
  assert.deepEqual(outcomes(c, later, [saved]), ['id-absent']);
  later.profile.accountId = 'different';
  assert.notEqual(outcomes(c, later, [saved])[0], 'different-id');
  c.buildLinkMatchers([{ name: 'Itch.io', url: 'https://{}.itch.io/', urlMain: 'https://itch.io' }]);
  saved.name = later.name = 'Itch.io';
  saved.url = 'https://alice.itch.io/';
  later.url = 'https://bob.itch.io/';
  delete later.profile.accountId;
  assert.deepEqual(outcomes(c, later, [saved]), ['id-absent']);
  later.url = 'https://bob.evil-itch.io/';
  assert.deepEqual(outcomes(c, later, [saved]), []);
});

test('case bundle roundtrip preserves only sanitised provenance and recheck behavior', () => {
  const c = context();
  const opaque = ' 00 <Ab>\u202eZ ';
  c.pinnedItems = [fixture('github', opaque)];
  c.pinnedItems[0].enrichment.fields.accountId.provenance.extra = '<unsafe>';
  const bundle = c.buildCaseBundle();
  const imported = c.parseCaseBundle(JSON.stringify(bundle));
  const p = imported.pins[0];
  assert.equal(p.profile.accountId, opaque);
  assert.equal(p.enrichment.fields.accountId.value, opaque);
  assert.equal(p.enrichment.fields.accountId.provenance.fieldPath, 'id');
  assert.equal(p.enrichment.fields.accountId.provenance.namespace, 'github.com');
  assert.equal(p.enrichment.fields.accountId.provenance.stability, 'stable');
  assert.equal(p.enrichment.fields.accountId.provenance.extra, undefined);
  assert.deepEqual(outcomes(c, fixture('github', opaque, 'bob'), [p]), ['same-id']);
  assert.deepEqual(outcomes(c, fixture('github', ' 00 <ab>\u202eZ ', 'bob'), [p]), ['different-id']);
  assert.deepEqual(outcomes(c, fixture('github', '00 <Ab>\u202eZ', 'bob'), [p]), ['different-id']);
  const bad = fixture();
  bad.enrichment.fields.accountId.provenance.namespace = 'evil.example';
  c.pinnedItems = [bad];
  const unsafe = c.parseCaseBundle(JSON.stringify(c.buildCaseBundle())).pins[0];
  assert.deepEqual(outcomes(c, fixture(), [unsafe]), ['no-saved-id']);
});

test('DOM-mapped provenance roundtrips as unverified, never as a stable comparison', () => {
  const c = context();
  const pin = fixture();
  const provenance = pin.enrichment.fields.accountId.provenance;
  provenance.schema = 'page_dom';
  provenance.fieldPath = `dom:${encodeURIComponent("meta[property='profile:id']")}@attr:content`;
  provenance.stability = 'unverified';
  delete provenance.endpoint;
  c.pinnedItems = [pin];
  const imported = c.parseCaseBundle(JSON.stringify(c.buildCaseBundle())).pins[0];
  assert.equal(imported.enrichment.fields.accountId.provenance.fieldPath, provenance.fieldPath);
  assert.equal(imported.enrichment.fields.accountId.provenance.stability, 'unverified');
  assert.deepEqual(outcomes(c, fixture(), [imported]), ['no-saved-id']);
  provenance.fieldPath = 'dom:%ZZ@text';
  const bad = c.parseCaseBundle(JSON.stringify(c.buildCaseBundle())).pins[0];
  assert.equal(bad.enrichment.fields.accountId.provenance.fieldPath, undefined);
});

test('scan exports omit account ID values while case bundle keeps them', () => {
  const c = context();
  const pin = fixture();
  assert.doesNotMatch(c.buildCsvRows([pin]), /98765432101/);
  assert.doesNotMatch(JSON.stringify(c.exportScanResult(pin)), /98765432101/);
  assert.equal(c.exportResult(pin).profile.accountId, '98765432101');
  assert.doesNotMatch(slice('exportMarkdown', 'exportAllCaptures'), /\['accountId', 'Account ID'\]/);
});
