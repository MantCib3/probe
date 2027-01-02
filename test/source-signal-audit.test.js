'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { auditSources } = require('../scripts/source-signal-audit');

const root = path.join(__dirname, '..');
const script = path.join(root, 'scripts', 'source-signal-audit.js');
const fixture = [
  { name: 'Zulu', checkMethod: 'status_code', url: 'https://z.test/{}' },
  { name: 'alpha', checkMethod: 'status_code', url: 'https://a.test/{}' },
  { name: 'Status', checkMethod: 'status_code', notFoundStatus: 404, url: 'https://s.test/{}' },
  { name: 'API', checkMethod: 'status_code', apiUrl: 'https://api.test/{}', url: 'https://a.test/{}' },
  { name: 'Check', checkMethod: 'status_code', checkUrl: 'https://check.test/{}' },
  { name: 'Message', checkMethod: 'message', errorMsg: 'missing', expectedStatus: 200, url: 'https://m.test/{}' },
  { name: 'Retired', checkMethod: 'status_code', defunct: true },
  { name: 'Manual', checkMethod: 'status_code', undetectable: true },
  { name: 'Positive', checkMethod: 'message', errorMsg: 'missing', positiveMsg: 'yes', expectedStatus: 200 },
  { name: 'Identity', checkMethod: 'message', errorMsg: 'missing', positiveIdentityMarkers: ['yes'], expectedStatus: 200 },
  { name: 'Other status', checkMethod: 'message', errorMsg: 'missing', expectedStatus: 201 },
  ...['errorMsg', 'positiveMsg', 'positiveIdentityMarkers', 'usernameInBody', 'abstainOn200', 'requestAdapter', 'redirectIdentityMarker']
    .map(field => ({ name: field, checkMethod: 'status_code', [field]: field === 'positiveIdentityMarkers' ? ['yes'] : true })),
];

function assertUniqueAutomaticUrls(sites) {
  const seen = new Map();
  for (const site of sites.filter(site => !site.defunct && !site.undetectable)) {
    const url = site.url.replace(/\/+$/, '');
    assert.ok(!seen.has(url), `${site.name} and ${seen.get(url)} share ${url}`);
    seen.set(url, site.name);
  }
}

test('automatic URL templates are unique, ignoring trailing slashes', () => {
  const first = { name: 'First', url: 'https://example.test/{}' };
  const duplicate = { name: 'Duplicate', url: 'https://example.test/{}/' };
  assert.throws(() => assertUniqueAutomaticUrls([first, duplicate]), /Duplicate and First share/);
  assert.doesNotThrow(() => assertUniqueAutomaticUrls([
    first, { ...duplicate, defunct: true }, { ...duplicate, undetectable: true },
  ]));
  assertUniqueAutomaticUrls(JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8')));
});

test('active sources have non-templated main URLs', () => {
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  for (const site of sites.filter(site => !site.defunct)) {
    assert.ok(!site.urlMain.includes('{}'), `${site.name} has a templated urlMain`);
  }
});

test('active source probe URLs use HTTPS except for robots-blocked Xanga', () => {
  // Xanga's robots.txt disallows all paths, so HTTPS verification is blocked.
  const httpAllowlist = new Map([['Xanga', 'http://{}.xanga.com/']]);
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  for (const site of sites.filter(site => !site.defunct)) {
    assert.ok(!/^http:\/\//i.test(site.url) || httpAllowlist.get(site.name) === site.url,
      `${site.name} has an unapproved HTTP probe URL: ${site.url}`);
  }
  assert.equal(sites.find(site => site.name === 'Wikidot').url, 'https://www.wikidot.com/user:info/{}');
  assert.equal(sites.find(site => site.name === 'Blogspot').url, 'https://{}.blogspot.com');
});

test('audits distinct cohorts and orders by tier then name without mutating input', () => {
  const original = JSON.stringify(fixture);
  const audit = auditSources(fixture);
  assert.equal(JSON.stringify(fixture), original);
  assert.deepEqual({ active: audit.active, automatic: audit.automatic, manual: audit.manual },
    { active: 17, automatic: 16, manual: 1 });
  assert.deepEqual(audit.tiers, { 1: 2, 2: 3, 3: 1 });
  assert.deepEqual(audit.rows.map(row => [row.tier, row.name]),
    [[1, 'alpha'], [1, 'Zulu'], [2, 'API'], [2, 'Check'], [2, 'Status'], [3, 'Message']]);
  assert.equal(audit.rows[2].url, 'https://api.test/{}');
  assert.equal(audit.rows[3].url, 'https://check.test/{}');
  assert.equal(audit.rows[4].notFoundStatus, 404);
  assert.deepEqual(audit.rows[5].signals, ['errorMsg']);
  assert.deepEqual(auditSources([...fixture].reverse()), audit);
});

test('CLI reads an explicit fixture, emits deterministic Markdown, and writes only on request', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-signal-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'sites.json');
  const output = path.join(dir, 'register.md');
  fs.writeFileSync(input, JSON.stringify([...fixture, {
    name: 'Pipe|name', checkMethod: 'message', errorMsg: 'missing', expectedStatus: 200,
    url: 'https://example.test/{}?a=1|2',
  }]));
  const run = args => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
  const first = run([input]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Tier 1: 2 \| Tier 2: 3 \| Tier 3: 2/);
  assert.match(first.stdout, /Pipe\\\|name.*https:\/\/example\.test\/\{\}\?a=1\\\|2/);
  assert.deepEqual(fs.readdirSync(dir), ['sites.json']);
  assert.equal(run([input]).stdout, first.stdout);
  const written = run([input, '--out', output]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout, '');
  assert.equal(fs.readFileSync(output, 'utf8'), first.stdout);
  assert.notEqual(run([input, '--out']).status, 0);
});

test('real catalogue parses and tiers do not exceed automatic sources', () => {
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  const audit = auditSources(sites);
  assert.ok(audit.tiers[1] + audit.tiers[2] + audit.tiers[3] <= audit.automatic);
  assert.equal(audit.rows.length, audit.tiers[1] + audit.tiers[2] + audit.tiers[3]);
  assert.equal(audit.active, audit.automatic + audit.manual);
  assert.deepEqual({ active: audit.active, automatic: audit.automatic, manual: audit.manual },
    { active: 425, automatic: 368, manual: 57 });
  assert.deepEqual(audit.tiers, { 1: 0, 2: 36, 3: 140 });
  assert.equal(audit.rows.some(row => row.name === 'Codecademy'), false);
  assert.equal(audit.rows.some(row => row.name === 'Wikimapia'), false);
  assert.deepEqual(audit.rows.filter(row => row.tier === 1).map(row => row.name), []);
  const exercism = sites.filter(site => site.name === 'Exercism');
  assert.equal(exercism.length, 1);
  assert.equal(exercism[0].defunct, undefined);
  assert.equal(exercism[0].undetectable, true);
  assert.equal(exercism[0].caveat,
    'Manual check: no verified absence/presence signal; robots.txt disallows automated probing of /profiles/ (checked 17 Dec 2026). Demoted pending a verified marker via a permitted route.');
  assert.equal(audit.rows.some(row => row.name === 'Exercism'), false);
  for (const name of ['YouTube', 'Freelancer', 'WordPress.org', 'Packagist']) {
    const matches = sites.filter(site => site.name === name);
    assert.equal(matches.length, 1, name);
    assert.equal(matches[0].notFoundStatus, 404, name);
  }
  assert.deepEqual(audit.rows.filter(row => ['Carrd', 'Mastodon'].includes(row.name)).map(row => [row.name, row.tier]),
    [['Carrd', 3], ['Mastodon', 3]]);
  assert.equal(audit.rows.some(row => row.name === 'Goodreads'), false);
});
