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
  test('staging runtime keeps active source counts separate from the published catalog split', () => {
    const env = { ...process.env, PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' };
    delete env.RENDER_SERVICE_NAME;
    delete env.PROBE_SITES_PATH;
    const result = require('node:child_process').spawnSync(process.execPath, ['-e', `
      const { getScanSites, getCataloguedCount } = require('./lib/config');
      const now = Date.parse('2027-01-01T00:00:00Z');
      const sites = getScanSites(now);
      console.log(JSON.stringify({
        ids: sites.map(site => site.sourceId || site.name),
        automatic: sites.filter(site => !site.undetectable).length,
        manual: sites.filter(site => site.undetectable).length,
        catalogued: getCataloguedCount(now),
        stackOverflow: sites.find(site => site.name === 'StackOverflow').undetectable,
      }));
    `], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const staging = JSON.parse(result.stdout);
    assert.equal(staging.ids.length, 425);
    assert.equal(new Set(staging.ids).size, staging.ids.length);
    assert.equal(staging.automatic, 369);
    assert.equal(staging.manual, 56);
    assert.equal(staging.catalogued, 2984);
    assert.equal(staging.stackOverflow, false);
    assert.deepEqual({ total, automatic, manual }, { total: 425, automatic: 368, manual: 57 });
    assert.equal(sites.find(site => site.name === 'StackOverflow').undetectable, true);
  });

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
