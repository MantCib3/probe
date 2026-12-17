'use strict';

// Operator sweep for stranded prepaid pack purchases (Brief E).
// Dry-run by default: lists stale open purchases (>25 hours, past the
// Checkout lifetime) and parked purchases still unrefunded >1 hour
// after parking, and changes nothing. With --apply it expires stale
// open purchases (completing any that Stripe shows as paid, which
// parks and auto-refunds an expired-but-paid pack), retries parked
// refunds, and alerts the operator for every action taken.
// Paid execution stays disabled; this script never enables it and
// refuses a live Stripe key via createStripe.

const { createPool } = require('../lib/billing/db');
const { Store, problem } = require('../lib/billing/store');
const { createStripe, completePack, refundParkedPack, alertOperator } = require('../lib/billing/stripe');
const { loadConfig } = require('../lib/billing/config');
const { SITES } = require('../lib/config');

async function sweepPacks({ store, stripe, prepaid = { enabled: false }, notify,
  now = new Date(), apply = false } = {}) {
  const { staleOpen, parked } = await store.stalePackPurchases(now);
  const summary = {
    dryRun: !apply,
    staleOpen: staleOpen.map(purchase => purchase.id),
    parked: parked.map(purchase => purchase.id),
    expired: [], completed: [], refundRetried: [], failed: [],
  };
  if (!apply) return summary;
  const options = notify ? { notify } : {};
  for (const purchase of staleOpen) {
    try {
      let completed = false;
      if (purchase.checkout_id && stripe?.checkout?.sessions?.retrieve) {
        const checkout = await stripe.checkout.sessions.retrieve(purchase.checkout_id);
        if (checkout.status === 'complete' && checkout.payment_status === 'paid') {
          await completePack(store, stripe,
            { id: `evt_pack_sweep_${purchase.id}`, type: 'checkout.session.completed' },
            checkout, prepaid, options);
          completed = true;
          summary.completed.push(purchase.id);
        }
      }
      if (!completed && await store.expireStalePack(purchase.id)) {
        summary.expired.push(purchase.id);
      }
      await alertOperator(options, 'PROBE stale pack purchase swept',
        `Purchase ${purchase.id} was open for over 25 hours and has been ${completed ? 'completed from Stripe (grant or park-and-refund)' : 'expired locally'}. A late paid completion will park and auto-refund.`);
    } catch (error) {
      summary.failed.push(purchase.id);
      console.error(`[billing:pack-sweep] stale open sweep failed purchase=${purchase.id} error=${error.publicCode || error.name || 'error'}`);
      await alertOperator(options, 'PROBE stale pack sweep failed',
        `Purchase ${purchase.id} could not be swept automatically; review it manually.`);
    }
  }
  for (const purchase of parked) {
    try {
      const intent = await stripe.paymentIntents.retrieve(purchase.payment_intent_id,
        { expand: ['latest_charge'] });
      if (intent.livemode !== false || intent.id !== purchase.payment_intent_id) {
        throw problem('cap_refund_verification_failed', 502);
      }
      await alertOperator(options, 'PROBE parked pack refund retried by sweep',
        `Purchase ${purchase.id} amount_cents=${Number(purchase.amount_cents)} was still unrefunded over an hour after parking; the sweep is retrying its refund.`);
      await refundParkedPack(store, stripe, {
        parked: true, newlyParked: false, purchaseId: purchase.id,
        paymentIntentId: purchase.payment_intent_id,
        amountCents: Number(purchase.amount_cents), refundId: purchase.refund_id,
      }, intent, options);
      summary.refundRetried.push(purchase.id);
    } catch (error) {
      summary.failed.push(purchase.id);
      console.error(`[billing:pack-sweep] parked refund retry failed purchase=${purchase.id} error=${error.publicCode || error.name || 'error'}`);
      await alertOperator(options, 'PROBE parked pack sweep failed',
        `Purchase ${purchase.id} refund retry failed; refund the payment intent in Stripe manually.`);
    }
  }
  return summary;
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  if (argv.some(arg => arg !== '--apply')) throw problem('unknown_argument', 400);
  if (env.PROBE_STAGING !== '1' ||
      (env.RENDER && env.RENDER_SERVICE_NAME !== 'probe-staging')) {
    throw problem('pack_sweep_staging_required', 503);
  }
  const pool = createPool(env);
  try {
    const store = new Store(pool);
    const stripe = apply ? createStripe(env) : null;
    const prepaid = loadConfig(env, SITES).prepaid;
    const summary = await sweepPacks({ store, stripe, prepaid, apply });
    console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
    return summary;
  } finally { await pool.end(); }
}
if (require.main === module) main().catch(error => {
  console.error(`[billing:pack-sweep] ${error.publicCode || 'failed'}; details withheld.`);
  process.exitCode = 1;
});
module.exports = { sweepPacks, main };
