'use strict';

// Post-deploy verification: waits until the deployed service reports the
// expected commit, then checks catalog identity and core routes.
//   node scripts/verify-deploy.js <origin> <commit> [--timeout-min 20]

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runtimeCodeSha256 } = require('../lib/runtime-fingerprint');
const { countableInstances, loadEngineCatalog } = require('../lib/engine-catalog');
const { activeSourceCounts } = require('../lib/source-counts');

const [origin, commit] = process.argv.slice(2);
const timeoutIndex = process.argv.indexOf('--timeout-min');
const timeoutMs = (timeoutIndex > 0 ? Number(process.argv[timeoutIndex + 1]) : 20) * 60000;
const reportIndex = process.argv.indexOf('--report');
const reportPath = reportIndex > 0 ? process.argv[reportIndex + 1] : null;
if (!origin || !/^[0-9a-f]{7,40}$/.test(commit || '')) {
  console.error('usage: verify-deploy.js <origin> <commit-sha>');
  process.exit(2);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Identify the checker honestly. The default Node fetch fingerprint
// (user-agent: node) from GitHub Actions egress is what Cloudflare's bot
// management returned 403 for on the custom domain; a named checker agent
// is also what a narrow Cloudflare allowlist rule should match, never a
// broad automation exemption.
const CHECKER_HEADERS = {
  'user-agent': 'PROBE-deploy-check/1.0 (+https://usernameprobe.com)',
  accept: 'application/json, text/html;q=0.9, */*;q=0.8',
};
const get = async (route, init = {}) => {
  const url = new URL(route, origin);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(90000), redirect: 'manual', ...init,
      headers: { ...CHECKER_HEADERS, ...(init.headers || {}) },
    });
    console.log(`${init.method || 'GET'} ${url.href} HTTP ${response.status}` +
      ` (server=${response.headers.get('server') || 'unknown'}, cf-ray=${response.headers.get('cf-ray') || 'none'})`);
    return response;
  } catch (error) {
    console.log(`${init.method || 'GET'} ${url.href} unreachable (${error.cause?.code || error.name}); cf-ray=none`);
    throw error;
  }
};
function report(result) {
  const output = { generatedAt: new Date().toISOString(), origin, expectedCommit: commit, ...result };
  console.log(JSON.stringify(output, null, 2));
  if (reportPath) fs.writeFileSync(reportPath, `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx' });
}

(async () => {
  const started = Date.now();
  let identity = null;
  let lastStatus = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await get('/version.json');
      lastStatus = response.status;
      if (response.ok) {
        identity = await response.json();
        if (identity.commit && identity.commit.startsWith(commit.slice(0, 7))) break;
        console.log(`live commit ${identity.commit || 'unknown'}; waiting for ${commit.slice(0, 7)}`);
      } else {
        console.log('Waiting for deployment identity');
      }
    } catch (error) {
      lastStatus = null;
      console.log(`unreachable (${error.cause?.code || error.name}); waiting`);
    }
    identity = null;
    await sleep(Math.max(0, Math.min(20000, timeoutMs - (Date.now() - started))));
  }
  if (!identity) {
    const blocked = lastStatus === 403;
    const message = blocked ? 'Checker blocked by HTTP 403 while waiting for /version.json; deployment state unknown'
      : `deploy of ${commit} not live within ${timeoutMs / 60000} min`;
    report({ status: blocked ? 'checker-blocked' : 'failed', failures: [message] });
    process.exitCode = 1;
    return;
  }

  const failures = [];
  const source = fs.readFileSync(path.join(__dirname, '..', 'sites.json'));
  if (identity.catalogSha256 !== crypto.createHash('sha256').update(source).digest('hex')) failures.push('catalog hash differs from the committed sites.json');
  if (identity.classifierSha256 !== runtimeCodeSha256(path.join(__dirname, '..'))) failures.push('runtime code hash differs from the committed application');
  const catalogued = activeSourceCounts(JSON.parse(source.toString('utf8')), countableInstances(loadEngineCatalog())).total;
  if (identity.sources?.catalogued !== catalogued) failures.push(`catalogued source count ${identity.sources?.catalogued} != ${catalogued}`);
  for (const route of ['/', '/blog/', '/sites.json', '/roadmap', '/llms.txt']) {
    const status = (await get(route)).status;
    if (status !== 200) failures.push(`${route} HTTP ${status}, expected 200`);
  }
  // Without the staging key, staging routes must never answer successfully.
  for (const route of ['/api/staging-health', '/api/staging-billing-health', '/api/staging-billing-accounting', '/api/staging-billing-recovery', '/api/staging-billing-stripe-health', '/api/staging-billing-stripe-setup', '/api/staging-billing-supplier-trial', '/api/staging-billing-supplier-acceptance', '/api/staging-lab-report']) {
    const method = /-(accounting|setup|trial|acceptance|report)$/.test(route) ? 'POST' : 'GET';
    const status = (await get(route, { method })).status;
    if (![401, 404].includes(status)) failures.push(`${route} HTTP ${status} without authentication, expected 401/404`);
  }

  report({ status: failures.length ? 'failed' : 'completed', commit: identity.commit,
    catalogSha256: identity.catalogSha256, classifierSha256: identity.classifierSha256,
    node: identity.node, sources: identity.sources, failures });
  if (failures.length) process.exitCode = 1;
})().catch(error => {
  console.error(error.message);
  if (reportPath && !fs.existsSync(reportPath)) report({ status: 'failed', failures: [error.message] });
  process.exitCode = 1;
});
