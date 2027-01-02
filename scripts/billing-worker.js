'use strict';

const { loadConfig } = require('../lib/billing/config');
const { createPool } = require('../lib/billing/db');
const { Store } = require('../lib/billing/store');
const { createStripe, collect } = require('../lib/billing/stripe');
const { execute } = require('../lib/billing/zyte');
const { SITES } = require('../lib/config');
const { paidSuppressionBlock, currentSuppression } = require('../lib/suppression');
const { resolvePaidIdentity } = require('../lib/deployment-identity');

async function tick(store, stripe, config, executeJob) {
  if (!config.enabled && !config.prepaid?.enabled) throw new Error('Paid execution disabled.');
  // Stale capture reservations are released on every tick, including
  // prepaid-only operation; aged or parked rows alert in the store.
  if (typeof store.releaseStaleReservations === 'function') {
    await store.releaseStaleReservations(15, 60);
  }
  if (config.enabled !== true) return;
  await store.recover();
  for (const collection of await store.openCollections()) await collect(store, stripe, collection);
  const collection = await store.claimCollection(config);
  if (collection) await collect(store, stripe, collection);
  const job = await store.claimJob(config);
  if (job) {
    // Recheck at execution time (Brief G): suppression added after
    // claim, or a list that became unavailable/unconfigured, must
    // not execute. Absorbed as a PROBE-side error, never charged.
    const block = paidSuppressionBlock(job.username, job.rate?.sourceId || null,
      store.suppression || currentSuppression());
    const outcome = block
      ? { state: 'probe_error', result: { status: 'skipped', reasonCodes: ['suppressed_by_request'] } }
      : await executeJob(job);
    await store.finishJob(job, outcome);
  }
}
async function main(env = process.env) {
  const identity = resolvePaidIdentity(env);
  const config = loadConfig(env, SITES);
  if (identity?.environment !== 'staging' || (!config.enabled && !config.prepaid?.enabled) || env.PAID_WORKER_ENABLED !== '1') {
    throw new Error('Disabled worker.');
  }
  const pool = createPool(env);
  let stopped = false;
  process.once('SIGTERM', () => { stopped = true; });
  process.once('SIGINT', () => { stopped = true; });
  try {
    const store = new Store(pool, { identity });
    const stripe = config.enabled ? createStripe(env, identity) : null;
    do {
      try {
        await tick(store, stripe, config, job =>
          execute(job, SITES.find(s => s.sourceId === job.rate.sourceId), env.ZYTE_API_KEY,
            undefined, undefined, evidence => store.authorizeAttempt(job, config, evidence),
            evidence => store.recordAttemptResponse(job, evidence)));
      } catch (_) {
        console.error('[billing:worker] tick failed; details withheld. Durable uncertain work needs review.');
        if (process.argv.includes('--once')) throw new Error('Worker failed.');
      }
      if (process.argv.includes('--once') || stopped) break;
      await new Promise(resolve => setTimeout(resolve, 5000));
    } while (!stopped);
  } finally { await pool.end(); }
}
if (require.main === module) main().catch(() => {
  console.error('[billing:worker] stopped or disabled; check private staging configuration.');
  process.exitCode = 1;
});
module.exports = { tick };
