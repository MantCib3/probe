'use strict';

const { safeDatabaseError } = require('./billing-check');
const { resolvePaidIdentity } = require('../lib/deployment-identity');

async function runScrub(env = process.env) {
  const identity = resolvePaidIdentity(env);
  if (!identity) throw new Error('Paid identity required.');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  const { connectionOptions } = require('./billing-check');
  const options = connectionOptions(env);
  const url = new URL(options.connectionString);
  const database = decodeURIComponent(url.pathname.slice(1));
  const overrides = new Set(['host', 'hostaddr', 'port', 'dbname', 'database', 'user', 'password', 'service']);
  if (!url.hostname || !/^[A-Za-z0-9_.-]+$/.test(database) ||
      [...url.searchParams.keys()].some(name => overrides.has(name.toLowerCase()))) {
    throw new Error('Database host and name cannot be safely identified.');
  }
  console.log(`[billing:scrub] host=${url.hostname} database=${database}`);
  const { createPool } = require('../lib/billing/db');
  const { Store } = require('../lib/billing/store');
  const pool = createPool(env);
  try {
    const counts = await new Store(pool, { identity }).scrubExpiredJobs();
    console.log(`[billing:scrub] terminal=${counts.terminal} ceiling=${counts.ceiling} delayed=${counts.delayed} identity_pending=${counts.identity?.pending ?? 0} identity_tokens=${counts.identity?.tokens ?? 0} identity_rate=${counts.identity?.rateLimits ?? 0} pending_codes=${counts.pendingCodes ?? 0} checkout_urls=${counts.checkoutUrls ?? 0}`);
    return counts;
  } finally {
    await pool.end();
  }
}

function startScheduledScrub(env = process.env) {
  if (!resolvePaidIdentity(env) || !env.DATABASE_URL) {
    console.log('[billing:scrub] off; DATABASE_URL not configured');
    return;
  }
  const run = async () => {
    try { await runScrub(env); }
    catch (error) { console.error(`[billing:scrub] scheduled pass failed: ${safeDatabaseError(error)}`); }
    const timer = setTimeout(run, 24 * 60 * 60 * 1000);
    timer.unref();
  };
  const timer = setTimeout(run, 5 * 60 * 1000);
  timer.unref();
}

if (require.main === module) runScrub().catch(() => {
  console.error('[billing:scrub] failed; verify DATABASE_URL and database access; details withheld');
  process.exitCode = 1;
});
module.exports = { runScrub, startScheduledScrub };
