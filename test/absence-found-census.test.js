'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const fixture = require('./fixtures/absence-found-census.json');
const { census, classifySite, report, validateImplementation, parseEvidence, runGit } = require('../scripts/absence-found-census');
const { classify } = require('../lib/classifier');

const row = (data, name) => data.rows.find(item => item.name === name);
const source = name => fixture.find(item => item.name === name);
const actual = (name, status, body, incomplete = false) => {
  const site = source(name);
  return classify(site, 'alice', site.url.replace('{}', 'alice'), status, {}, body, 'http', incomplete, site.expectedStatus);
};

test('fixture covers decision precedence, risks, eligibility and categories', () => {
  const data = census(fixture);
  assert.deepEqual(data.denominators, { catalogued: 18, active: 17, automatic: 16, manualOnly: 1 });
  assert.equal(Object.values(data.counts).reduce((a, b) => a + b, 0), 16);
  for (const [name, category, reason] of [
    ['Positive', 'positive-evidence', 'site_expected_status'],
    ['Negative', 'absence-Found', 'site_expected_status'],
    ['Username', 'positive-evidence', 'site_expected_status'],
    ['Guard', 'positive-evidence', 'body_guard_username_match'],
    ['Generic', 'absence-Found', 'site_status_code_200'],
    ['Skip', 'absence-Found', 'skip_body_check_enabled'],
    ['Head', 'absence-Found', 'adapter_head_expected_status'],
    ['Json', 'positive-evidence', 'adapter_json_positive'],
    ['Negative only', 'cannot-decide', null],
    ['Abstain', 'cannot-decide', null],
    ['Redirect', 'mixed/conditional', 'site_auth_redirect_found'],
    ['Unreachable', 'cannot-decide', null],
    ['Credential', 'mixed/conditional', 'adapter_json_positive'],
    ['Auth', 'cannot-decide', null],
    ['Unknown engine', 'unclassified', null],
  ]) {
    const item = row(data, name);
    assert.equal(item.category, category, name);
    if (reason) assert.ok(item.foundReasons.includes(reason), name);
  }
  assert.equal(row(data, 'Generic').riskTier, 'generic absence');
  assert.equal(row(data, 'Head').riskTier, 'generic absence');
  assert.equal(row(data, 'Head').variants[0].errorType, 'specific');
  assert.deepEqual(row(data, 'Auth').redirectFoundReasons, []);
  assert.equal(row(data, 'Shellsite').riskTier, 'shell-prone absence');
  assert.equal(row(data, 'Negative').riskTier, 'specific-marker absence');
  assert.match(row(data, 'Credential').controlProbeEligibility, /ineligible/);
  assert.match(row(data, 'Json').controlProbeEligibility, /ineligible/);
  assert.match(row(data, 'Guard').controlProbeEligibility, /body_guard_username_match/);
});

test('model agrees with classifier on expected-status, positive, JSON, guard and incomplete cases', () => {
  assert.equal(actual('Positive', 200, 'profile').reasonCodes[0], 'site_expected_status');
  assert.equal(actual('Positive', 200, 'nothing').status, 'unknown');
  assert.equal(actual('Negative', 200, 'other').reasonCodes[0], 'site_expected_status');
  assert.equal(actual('Negative', 200, 'other', true).status, 'unknown');
  assert.equal(actual('Username', 200, 'alice').reasonCodes[0], 'site_expected_status');
  assert.equal(actual('Username', 200, 'other').status, 'not_found');
  assert.equal(actual('Guard', 200, 'alice').reasonCodes[0], 'body_guard_username_match');
  assert.equal(actual('Head', 204, '').reasonCodes[0], 'adapter_head_expected_status');
  assert.equal(actual('Json', 200, '{"id":1}').reasonCodes[0], 'adapter_json_positive');
  assert.equal(actual('Negative only', 200, '{}').status, 'unknown');
});

test('determinism, changed-input diff, empty denominators and fail-closed provenance', () => {
  const meta = { head: 'fixture', time: 'fixture', hashes: {}, version: 'fixture' };
  const one = census(fixture);
  assert.equal(JSON.stringify(one), JSON.stringify(census(fixture)));
  assert.equal(report(one, meta), report(census(fixture), meta));
  const changed = census([...fixture, { name: 'Added', url: 'https://added.example/{}', expectedStatus: 200 }]);
  assert.notEqual(report(one, meta), report(changed, meta));
  assert.match(report(changed, meta), /Added/);
  assert.match(report(census([]), meta), /0 \/ 0 \(not applicable\)/);
  assert.throws(() => census([{ name: 'Promoted', engineProvenance: {} }]), /eligibility review/);
  assert.equal(classifySite({ name: 'Unknown', credential: { env: 'TEST', overrides: { surprise: true } } }).category, 'unclassified');
  assert.throws(() => validateImplementation('lib/classifier.js', 'unsupported'), /code drift/);
});

test('report escapes untrusted source names in tables and summary lists', () => {
  const name = 'A\\|B\r\n<script>*[x]</script>';
  const mixedName = 'Mixed\\|name\n[next]';
  const unknownName = 'Unknown\\|name\u2028<script>';
  const data = census([
    { name, expectedStatus: 200 },
    { name: mixedName, expectedStatus: 200, redirectMeansFound: true },
    { name: unknownName, engineId: 'unknown' },
  ]);
  const output = report(data, { head: 'fixture', time: 'fixture', hashes: {}, version: 'fixture' });
  const expected = String.raw`A\\\|B &lt;script&gt;\*\[x\]&lt;/script&gt;`;
  assert.ok(output.includes(`| ${row(data, name).riskRank} | ${expected} | absence-Found | generic absence | site_expected_status |`));
  assert.ok(output.includes(String.raw`Mixed\\\|name \[next\]`));
  assert.ok(output.includes(String.raw`Unknown\\\|name &lt;script&gt;`));
  assert.equal(output.split('\n').filter(line => line.startsWith('| ')).length, 3);
  assert.ok(!output.includes('<script>'));
});

test('dated alerts are parsed from offline evidence and ranked ahead of unmeasured paths', () => {
  const file = 'docs/briefs/move-probe-nightly-to-github-actions/probe-nightly-2026-12-06-run.json';
  const bytes = fs.readFileSync(file);
  const records = parseEvidence(bytes, '2026-12-27T00:00:00Z');
  assert.equal(records.length, 1);
  assert.equal(records[0].denominator, 3);
  assert.equal(records[0].state, 'measured');
  assert.deepEqual(parseEvidence(bytes, '2026-11-01T00:00:00Z'), []);
  const data = census([
    { name: records[0].name, expectedStatus: 200, errorMsg: '{}' },
    { name: 'A unmeasured', expectedStatus: 200 },
  ], records);
  assert.equal(row(data, records[0].name).riskRank, 1);
  assert.equal(row(data, records[0].name).evidence.date, '2026-11-30T15:54:19.351Z');
  assert.equal(row(data, 'A unmeasured').riskRank, 2);
});

test('Git reads disable lazy fetching and propagate missing-object failures', () => {
  const missing = new Error('missing object');
  assert.throws(() => runGit(['show', 'HEAD:sites.json'], (command, args, options) => {
    assert.equal(command, 'git');
    assert.deepEqual(args, ['show', 'HEAD:sites.json']);
    assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
    assert.equal(options.env.PATH, process.env.PATH);
    throw missing;
  }), error => error === missing);
});

test('named head reports preserve redirect and credential exceptions and sums', () => {
  for (const head of ['2aafe0ecca5d388f380ad492759e168e93afc3da', '1619d784707f1f3cae4ead0f73d6ab17ed4e3c33']) {
    const data = require(`../docs/absence-found/${head}.json`);
    assert.equal(data.head, head);
    let catalogue;
    try { catalogue = runGit(['show', `${head}:sites.json`], (command, args, options) =>
      execFileSync(command, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'] })); }
    catch (_) { /* Shallow CI checkouts may not contain the historical object. */ }
    if (catalogue) assert.deepEqual(census(JSON.parse(catalogue)).counts, data.counts);
    const automatic = head.startsWith('2aafe0e') ? 373 : 372;
    assert.equal(data.denominators.automatic, automatic);
    assert.equal(Object.values(data.counts).reduce((a, b) => a + b, 0), automatic);
    assert.deepEqual(row(data, 'Replit').foundReasons, ['site_auth_redirect_found']);
    assert.equal(row(data, 'Strava').category, 'cannot-decide');
    assert.ok(row(data, 'Substack').foundReasons.includes('site_redirect_found'));
    if (head.startsWith('2aafe0e')) assert.equal(row(data, 'Codecademy').category, 'absence-Found');
    else assert.equal(row(data, 'Codecademy'), undefined);
    assert.equal(row(data, 'Last.fm').category, 'mixed/conditional');
    assert.equal(row(data, 'osu!').category, 'mixed/conditional');
    assert.equal(row(data, 'Trakt.tv').category, 'positive-evidence');
  }
});

test('unsupported adapters are unclassified and do not receive a risk rank', () => {
  const site = { name: 'Unsupported', expectedStatus: 200, requestAdapter: {
    method: 'HEAD', response: { expectedStatus: 200, json: { positive: { path: '/id', op: 'exists' } } },
  }, redirectMeansFound: true };
  const item = classifySite(site);
  assert.equal(item.category, 'unclassified');
  assert.equal(item.riskTier, null);
});
