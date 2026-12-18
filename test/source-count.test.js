'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const { spawnSync } = require('node:child_process');
const { activeSourceCounts } = require('../lib/source-counts');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const sites = JSON.parse(read('sites.json'));
const counts = activeSourceCounts(Object.values(sites), []);
const { total, automatic, manual } = counts;

// Every place the live site states the current source count. Historical
// campaign write-ups intentionally keep the counts that were true at the time.
const references = {
  'index.html': [`across ${total} functional`, `<span id="siteCount">${total}</span>`, `<strong id="heroCount">${total}</strong>`],
  'script.js': [`el.textContent = '${total}';`],
  'script.min.js': [`textContent="${total}"`],
  'llms.txt': [`across ${total} functional`, `Maintaining ${total} sources`, `${automatic} automatic checks and ${manual} manual-only`, `coverage is ${total} sources`],
  'package.json': [`across ${total} functional`],
  'roadmap.html': [`${total} active sources: ${automatic} automatic checks and ${manual} deliberate`],
  'blog/index.html': [`with ${total} active sources`, `its ${total} functional`, `Maintaining ${total} Active Sources`, `<strong>${total}</strong>`],
  'blog/maintaining-a-source-catalog.html': [
    `Maintaining ${total} Active Sources`,
    `maintains ${total} functional`,
    `<strong>${total}</strong><span>functional`,
    `<strong>${automatic}</strong><span>automatic`,
    `<strong>${manual}</strong><span>manual`,
    `currently has ${automatic} automatic sources and ${manual} that must be opened manually, for ${total} functional`,
  ],
};

describe('published source counts', () => {
  test('count synchronization is independent of engine egress and policies', () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('PROBE_ENGINE_')) delete env[key];
    delete env.SYNC_ROOT;
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-counts.js'), '--check'],
      { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`${total} total, ${automatic} automatic, ${manual} manual`));
  });
  test('runtime hero count derives from active sites, never the catalogued total', () => {
    const script = read('script.js');
    assert.ok(script.includes('const count = activeSites.length;'),
      'hero/site/step counts must derive from the active regular catalogue');
    assert.ok(!script.includes('sources?.catalogued'),
      'frontend must not overwrite the active count with the catalogued (engine-inclusive) total');
  });
  for (const [file, expected] of Object.entries(references)) {
    test(`${file} matches sites.json (${total} total, ${automatic} automatic, ${manual} manual)`, () => {
      const content = read(file);
      for (const snippet of expected) assert.ok(content.includes(snippet), `${file} is missing "${snippet}"`);
    });
  }
  for (const [file, pattern] of [
    ['blog/index.html', /with (\d+) active sources: (\d+) automatic checks and (\d+) manual-only links/g],
    ['blog/maintaining-a-source-catalog.html', /Maintaining (\d+) active sources: (\d+) automatic checks and (\d+) manual-only links/g],
  ]) {
    test(`${file} social image alt text matches the catalogue`, () => {
      const matches = [...read(file).matchAll(pattern)];
      assert.equal(matches.length, 2);
      for (const match of matches) {
        assert.deepEqual(match.slice(1).map(Number), [total, automatic, manual]);
      }
    });
  }
});
