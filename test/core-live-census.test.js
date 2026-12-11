'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { test } = require('node:test');
const { probeGuardedLive } = require('../lib/probe-engine');
const { createGuard, MAX_REQUESTS } = require('./helpers/core-live-guard');

const enabled = process.env.PROBE_CORE_LIVE_TEST === '1' &&
  process.env.PROBE_CORE_LIVE_CONFIRMATION === 'I AUTHORIZE GUARDED PUBLIC GET TESTS';

test('LIVE core catalogue search from GitHub Actions', { skip: !enabled, timeout: 35 * 60 * 1000 }, async () => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Live census requires GitHub Actions');
  const expectedCommit = process.env.PROBE_CORE_STAGING_COMMIT;
  assert.match(expectedCommit || '', /^[a-f0-9]{40}$/);
  assert.ok(process.env.PROBE_CORE_CENSUS_REPORT, 'Report path is required');

  const catalogBytes = fs.readFileSync(require.resolve('../sites.json'));
  const catalogSha256 = crypto.createHash('sha256').update(catalogBytes).digest('hex');
  const response = await fetch('https://probe-staging.onrender.com/version.json', {
    redirect: 'manual', signal: AbortSignal.timeout(90000),
  });
  assert.equal(response.status, 200);
  const identity = await response.json();
  assert.equal(identity.commit, expectedCommit, 'Staging deployment differs from pinned commit');
  assert.equal(identity.catalogSha256, catalogSha256, 'Staging catalogue differs from test catalogue');

  const sites = JSON.parse(catalogBytes).filter(site => !site.defunct);
  const state = createGuard({ deadline: Date.now() + 30 * 60 * 1000 });
  const results = [];
  for (const site of sites) {
    let holdReason = null;
    const result = await probeGuardedLive(site, 'example', async (url, options) => {
      try { await state.guard(url, options); }
      catch (error) { holdReason = error.message; throw error; }
    });
    results.push({
      source: site.name,
      status: result.status,
      statusCode: result.statusCode,
      reasons: result.reasonCodes || [],
      holdReason,
    });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    stagingCommit: identity.commit,
    catalogSha256,
    egress: 'github-actions',
    username: 'example',
    requestCap: MAX_REQUESTS,
    requests: state.requestCount(),
    limitations: [
      'GitHub Actions egress differs from staging egress.',
      'Manual, incompatible, login, credentialed, and robots-held sources are not measured.',
      'No cookies are retained; results are not a complete staging search.',
    ],
    results,
  };
  fs.writeFileSync(process.env.PROBE_CORE_CENSUS_REPORT, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(`Core census: ${results.length} sources; ${results.filter(row => row.status === 'blocked').length} blocked; ${state.requestCount()} requests.`);
});
