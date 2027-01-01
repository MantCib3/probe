'use strict';

const { resolvePaidIdentity, samePaidIdentity } = require('../lib/deployment-identity');
// Operator sweep for stranded prepaid pack purchases (Brief E).
// Dry-run by default: lists pending state-monitoring alerts, stale open
// purchases (>25 hours, past the Checkout lifetime) and parked purchases
// still unrefunded >1 hour after parking, and changes nothing. With --apply it expires stale
// open purchases only when Stripe confirms expiry and no payment;
// completed paid purchases are processed, while open, unpaid-complete,
// and unverifiable sessions stay locked for operator review. It retries parked
// refunds, and alerts the operator for every action taken.
// Paid execution stays disabled; this script never enables it and
// pairs its Stripe key with the deployment identity.

const { createPool } = require('../lib/billing/db');
const { Store, problem, requirePaidIdentity } = require('../lib/billing/store');
const { createStripe, completePack, refundParkedPack, alertOperator, deliverStateMonitoringAlert, deliverPackOperatorAlert } = require('../lib/billing/stripe');
const { loadConfig } = require('../lib/billing/config');
const { SITES } = require('../lib/config');

async function sweepPacks({ store, stripe, prepaid = { enabled: false }, notify,
  now = new Date(), apply = false } = {}) {
  const identity = apply ? requirePaidIdentity(prepaid?.identity) : null;
  if (apply && stripe?.paidIdentity && !samePaidIdentity(identity, stripe.paidIdentity)) {
    throw problem('deployment_identity_mismatch', 503);
  }
  const { staleOpen, parked } = await store.stalePackPurchases(now);
  const pendingAlerts = await store.pendingStateMonitoringAlerts();
  const pendingPackAlerts = await store.pendingPackOperatorAlerts();
  const usStateSales = await store.usStateSalesCounts();
  const summary = {
    dryRun: !apply,
    usStateSales,
    stateSalesThreshold: 150,
    stateSalesAlerts: usStateSales.filter(({ count }) => count >= 150),
    staleOpen: staleOpen.map(purchase => purchase.id),
    parked: parked.map(purchase => purchase.id),
    stateMonitoringAlerts: pendingAlerts.map(purchase => purchase.id),
    packOperatorAlerts: pendingPackAlerts,
    packOperatorAlertsRetried: [],
    stateMonitoringAlertRetried: [], expired: [], completed: [], refundRetried: [], failed: [],
  };
  if (!apply) return summary;
  const options = notify ? { identity, notify } : { identity };
  for (const { kind, target } of pendingPackAlerts) {
    if (await deliverPackOperatorAlert(store, kind, target, options)) {
      summary.packOperatorAlertsRetried.push({ kind, target });
    }
  }
  for (const purchase of pendingAlerts) {
    if (await deliverStateMonitoringAlert(store, purchase.id, options)) {
      summary.stateMonitoringAlertRetried.push(purchase.id);
    }
  }
  for (const { state, count } of usStateSales) {
    if (count >= 150) console.error(`[billing:state-sales] ALERT state=${state} cumulative_gross_count=${count} threshold=150 action=operator_review`);
  }
  for (const purchase of staleOpen) {
    try {
      let completed = false;
      let verifiedExpired = false;
      if (purchase.checkout_id && stripe?.checkout?.sessions?.retrieve) {
        const checkout = await stripe.checkout.sessions.retrieve(purchase.checkout_id);
        if (checkout.livemode !== identity.expectedLivemode || checkout.id !== purchase.checkout_id ||
            checkout.mode !== 'payment' || checkout.metadata?.probe_pack !== purchase.id ||
            checkout.metadata?.probe_guest !== purchase.guest_id) throw problem('invalid_hosted_checkout', 400);
        if (checkout.status === 'complete' && checkout.payment_status === 'paid') {
          await completePack(store, stripe,
            { id: `evt_pack_sweep_${purchase.id}`, type: 'checkout.session.completed' },
            checkout, prepaid, options);
          completed = true;
          summary.completed.push(purchase.id);
        }
        verifiedExpired = checkout.status === 'expired' && checkout.payment_status === 'unpaid';
      }
      const expired = verifiedExpired && await store.expireStalePack(purchase.id);
      if (expired) {
        summary.expired.push(purchase.id);
      }
      await alertOperator(options, 'PROBE stale pack purchase swept',
        `Purchase ${purchase.id} was open for over 25 hours and was ${completed ? 'processed from Stripe (grant or park-and-refund)' : expired ? 'expired locally after Stripe confirmed expiry without payment' : 'left unchanged; review its Stripe session before releasing it'}. A late paid completion after local expiry will park and auto-refund.`);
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
      if (intent.livemode !== identity.expectedLivemode || intent.id !== purchase.payment_intent_id) {
        throw problem('cap_refund_verification_failed', 502);
      }
      await refundParkedPack(store, stripe, {
        parked: true, newlyParked: false, purchaseId: purchase.id,
        paymentIntentId: purchase.payment_intent_id,
        amountCents: Number(purchase.amount_cents), refundId: purchase.refund_id,
        parkReason: purchase.review_reason,
      }, intent, options);
      summary.refundRetried.push(purchase.id);
    } catch (error) {
      summary.failed.push(purchase.id);
      console.error(`[billing:pack-sweep] parked refund retry failed purchase=${purchase.id} error=${error.publicCode || error.name || 'error'}`);
      await store.queuePackOperatorAlert('refund_failure', purchase.id);
      await deliverPackOperatorAlert(store, 'refund_failure', purchase.id, options);
    }
  }
  return summary;
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  if (argv.some(arg => arg !== '--apply')) throw problem('unknown_argument', 400);
  const identity = resolvePaidIdentity(env);
  if (!identity) {
    throw problem('pack_sweep_identity_required', 503);
  }
  const pool = createPool(env);
  try {
    const store = new Store(pool, { identity });
    const stripe = apply ? createStripe(env, identity) : null;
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
