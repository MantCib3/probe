'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const { activeSourceCounts } = require('../lib/source-counts');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const sites = JSON.parse(read('sites.json'));
const { total, automatic, manual } = activeSourceCounts(Object.values(sites), []);

const references = {
  'llms.txt': [`across ${total} functional`, `${automatic} automatic checks and ${manual} manual-only`, `coverage is ${total} sources`],
  'package.json': [`across ${total} functional`],
};

describe('published source counts', () => {
  test('count synchronization is independent of engine egress and policies', () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('PROBE_ENGINE_')) delete env[key];
    delete env.SYNC_ROOT;
    const result = require('node:child_process').spawnSync(process.execPath,
      [path.join(root, 'scripts', 'sync-counts.js'), '--check'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`${total} total, ${automatic} automatic, ${manual} manual`));
  });
  test('homepage does not display catalogue counts', () => {
    assert.doesNotMatch(read('index.html'), /id="(?:siteCount|heroCount)"|class="(?:step-count|manual-count)"/);
    assert.doesNotMatch(read('script.js'), /\b(?:automaticCount|manualCount)\b|searchHint\.innerHTML/);
  });
  for (const [file, expected] of Object.entries(references)) {
    test(`${file} matches sites.json (${total} total, ${automatic} automatic, ${manual} manual)`, () => {
      const content = read(file);
      for (const snippet of expected) assert.ok(content.includes(snippet), `${file} is missing "${snippet}"`);
    });
  }
});
