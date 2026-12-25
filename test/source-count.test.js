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
  'index.html': [
    `across ${automatic} sources automatically, with ${manual} more manual-check links`,
    `<span id="siteCount">${automatic}</span>`,
    `<strong id="heroCount">${automatic}</strong>`,
    `<span class="step-count">${automatic}</span>`,
    `<span class="manual-count">${manual}</span>`,
    `<strong class="manual-count">${manual}</strong>`,
  ],
  'script.js': [`el.textContent = '${automatic}';`, `el.textContent = '${manual}';`],
  'script.min.js': [`textContent="${automatic}"`, `textContent="${manual}"`],
  'llms.txt': [`across ${total} functional`, `${automatic} automatic checks and ${manual} manual-only`, `coverage is ${total} sources`],
  'package.json': [`across ${total} functional`],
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
    assert.ok(script.includes('const manualCount = activeSites.filter(s => s.undetectable).length;'),
      'manual count must derive from active sites');
    assert.ok(script.includes('const automaticCount = activeSites.length - manualCount;'),
      'automatic count must derive from active sites');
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
