'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { activeSourceCounts } = require('../lib/source-counts');

const root = path.join(__dirname, '..');

test('staging runtime keeps active source counts separate from the published catalog split', () => {
  const sites = JSON.parse(fs.readFileSync(path.join(root, 'sites.json'), 'utf8'));
  const { total, automatic, manual } = activeSourceCounts(Object.values(sites), []);
  const env = { ...process.env, PROBE_STAGING: '1', PROBE_SERVICE_NAME: 'probe-staging' };
  delete env.RENDER_SERVICE_NAME;
  delete env.PROBE_SITES_PATH;
  const result = spawnSync(process.execPath, ['-e', `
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
