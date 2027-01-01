'use strict';

const crypto = require('node:crypto');
const Stripe = require('stripe');
const { problem, requirePaidIdentity, intentPaymentMethodId } = require('./store');
const { notifyByEmail } = require('../mail');
const { resolvePaidIdentity, samePaidIdentity } = require('../deployment-identity');
const { COUNTRIES } = require('./billing-address');

// Operator alerts for the money path: first park, refund failure and
// shortfall. State-monitoring alerts persist and retry after delivery
// failure, after the refund path has had a chance to run.
async function alertOperator(options, subject, text) {
  const notify = options?.notify || options?.notifyOperator ||
    ((alertSubject, alertText) => notifyByEmail(alertSubject, alertText));
  try { await notify(subject, text); }
  catch (_) { console.error('[billing:alert] ALERT_EMAIL_FAILED operator alert is log-only'); }
}
// Delivery is at-least-once: a crash after the provider accepts mail but
// before acknowledgement can resend after the lease expires.
async function deliverPackOperatorAlert(store, kind, target, options = {}) {
  const token = crypto.randomUUID();
  try {
    if (!await store.claimPackOperatorAlert(kind, target, token)) return false;
    const notify = options.notify || options.notifyOperator || notifyByEmail;
    const subject = kind === 'state_threshold' ? 'PROBE US state sales threshold' : 'PROBE automatic refund failed — operator review';
    const text = kind === 'state_threshold'
      ? `State ${target} reached at least 150 lifetime paid purchases by customer-entered billing state, including refunded and disputed purchases. Review tax obligations.`
      : `Purchase ${target} had an automatic refund failure. Check Stripe before taking further action.`;
    try {
      await notify(subject, text);
    } catch (_) {
      await store.finishPackOperatorAlert(kind, target, token, false);
      console.error('[billing:alert] ALERT_EMAIL_FAILED operator alert remains pending');
      return false;
    }
    return await store.finishPackOperatorAlert(kind, target, token, true);
  } catch (_) {
    console.error('[billing:alert] operator alert remains pending');
    return false;
  }
}
async function deliverStateMonitoringAlert(store, purchaseId, options = {}) {
  const leaseToken = crypto.randomUUID();
  try {
    const claim = await store.claimStateMonitoringAlert(purchaseId, leaseToken);
    if (!claim) return false;
  } catch (_) {
    console.error('[billing:alert] ALERT_EMAIL_FAILED operator alert remains pending');
    return false;
  }
  console.error(`[billing:state-sales] ALERT incomplete billing country/state purchase=${purchaseId} action=operator_review`);
  const notify = options?.notify || options?.notifyOperator ||
    ((subject, text) => notifyByEmail(subject, text));
  try {
    await notify('PROBE state sales monitoring incomplete',
      `Purchase ${purchaseId} has a missing or invalid billing country or US state. State counts may be understated; review the payment in Stripe.`);
  } catch (_) {
    try { await store.releaseStateMonitoringAlert(purchaseId, leaseToken); } catch (_) {}
    console.error('[billing:alert] ALERT_EMAIL_FAILED operator alert remains pending');
    return false;
  }
  try {
    await store.acknowledgeStateMonitoringAlert(purchaseId, leaseToken);
    return true;
  } catch (_) {
    console.error('[billing:alert] ALERT_EMAIL_FAILED operator alert remains pending');
    return false;
  }
}
// Stripe webhook signature verification (t=...,v1=... HMAC-SHA256
// over "<timestamp>.<raw body>", 5-minute tolerance). Verified
// locally so signature checking is mandatory even when paid
// execution is disabled and no Stripe API key is configured; the
// signed event still has to pass processWebhook's own checks.
function verifyWebhookSignature(raw, header, secret) {
  if (typeof header !== 'string' || !header) throw problem('signature_required', 400);
  if (!/^whsec_[A-Za-z0-9]+$/.test(secret || '')) throw problem('invalid_signature', 400);
  const fields = header.split(',').map(part => part.trim().split('='));
  const timestamp = fields.find(([key]) => key === 't')?.[1];
  const signatures = fields.filter(([key]) => key === 'v1').map(([, value]) => value);
  const seconds = Number(timestamp);
  if (!timestamp || !Number.isFinite(seconds) || !signatures.length ||
      Math.abs(Date.now() / 1000 - seconds) > 300) {
    throw problem('invalid_signature', 400);
  }
  const expected = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.`).update(raw).digest();
  const valid = signatures.some(signature => {
    try {
      const supplied = Buffer.from(signature, 'hex');
      return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
    } catch (_) { return false; }
  });
  if (!valid) throw problem('invalid_signature', 400);
  try { return JSON.parse(Buffer.from(raw).toString('utf8')); }
  catch (_) { throw problem('invalid_event', 400); }
}
function assertIdentity(identity, stripe) {
  requirePaidIdentity(identity);
  if (stripe?.paidIdentity && !samePaidIdentity(identity, stripe.paidIdentity)) {
    throw problem('deployment_identity_mismatch', 503);
  }
  return identity;
}
function createStripe(env = process.env, identity) {
  assertIdentity(identity);
  if (!samePaidIdentity(resolvePaidIdentity(env), identity)) throw problem('deployment_identity_mismatch', 503);
  const keyPattern = identity.sandbox ? /^sk_test_[A-Za-z0-9]+$/ : /^sk_live_[A-Za-z0-9]+$/;
  if (!keyPattern.test(env.STRIPE_SECRET_KEY || '')) {
    const error = problem('sandbox_key_required', 503);
    error.message = `Stripe ${identity.stripeMode} secret key required (sandbox_key_required)`;
    throw error;
  }
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, { maxNetworkRetries: 0, timeout: 15000,
    appInfo: { name: identity.sandbox ? 'PROBE staging accountless billing' : 'PROBE production prepaid billing' } });
  Object.defineProperty(stripe, 'paidIdentity', { value: identity });
  return stripe;
}
function checkoutUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'checkout.stripe.com' && !url.username && !url.password;
  } catch (_) { return false; }
}
async function readyCheckout(stripe, identity, record, mode, metadata, customerId) {
  try {
    if (typeof record.checkout_id !== 'string' || !record.checkout_id ||
        !checkoutUrl(record.checkout_url) || record.guest_id !== metadata.probe_guest ||
        Object.values(metadata).some(value => typeof value !== 'string' || !value) ||
        (customerId !== undefined && (typeof customerId !== 'string' || !customerId))) {
      throw new Error('invalid stored checkout');
    }
    const checkout = await stripe.checkout.sessions.retrieve(record.checkout_id);
    if (checkout.id !== record.checkout_id || checkout.livemode !== identity.expectedLivemode ||
        checkout.mode !== mode || checkout.status !== 'open' ||
        !checkoutUrl(checkout.url) || checkout.url !== record.checkout_url ||
        (customerId !== undefined && checkout.customer !== customerId) ||
        Object.entries(metadata).some(([key, value]) => checkout.metadata?.[key] !== value)) {
      throw new Error('checkout mismatch');
    }
    if (metadata.probe_pack && checkout.billing_address_collection !== 'required') {
      throw problem('pack_checkout_legacy_address');
    }
    return checkout.url;
  } catch (error) {
    if (error?.publicCode === 'pack_checkout_legacy_address') throw error;
    throw problem('invalid_hosted_checkout', 502);
  }
}
async function assertAustralianAccount(stripe) {
  const account = await stripe.accounts.retrieve();
  if (account.country !== 'AU' || account.default_currency !== 'aud') throw problem('australian_aud_account_required', 503);
}
async function checkSandboxConfiguration(stripe, env = process.env, identity = stripe?.paidIdentity) {
  identity = assertIdentity(identity, stripe);
  await assertAustralianAccount(stripe);
  return { country: 'AU', currency: 'usd', settlementCurrency: 'aud', mode: identity.stripeMode,
    webhookSecretConfigured: /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET || ''),
    stripeRequests: 1, paymentRequests: 0, providerRequests: 0,
    acceptanceVerified: false };
}
async function cardOnlyConfiguration(stripe, identity = stripe?.paidIdentity) {
  identity = assertIdentity(identity, stripe);
  const name = identity.sandbox ? 'PROBE sandbox card-only setup v1' : 'PROBE production card-only setup v1';
  const idempotencyKey = identity.sandbox ? 'probe-sandbox-card-only-setup-config-v1' : 'probe-production-card-only-setup-config-v1';
  const page = await stripe.paymentMethodConfigurations.list({ limit: 100 });
  if (page.has_more) throw problem('payment_configuration_operator_review', 503);
  let configuration = page.data.find(item => item.name === name && item.livemode === identity.expectedLivemode);
  if (!configuration) {
    const defaults = page.data.find(item => item.is_default && item.livemode === identity.expectedLivemode);
    if (!defaults?.card?.display_preference) throw problem('card_configuration_required', 503);
    const methods = Object.entries(defaults).filter(([, value]) =>
      value && typeof value === 'object' && value.display_preference);
    const params = { name, ...Object.fromEntries(methods.map(([method]) =>
      [method, { display_preference: { preference: method === 'card' ? 'on' : 'off' } }])) };
    configuration = await stripe.paymentMethodConfigurations.create(params,
      { idempotencyKey });
  }
  if (!configuration.active || configuration.livemode !== identity.expectedLivemode ||
      configuration.card?.available !== true || configuration.card.display_preference?.value !== 'on' ||
      Object.entries(configuration).some(([method, value]) =>
        method !== 'card' && value && typeof value === 'object' &&
        value.display_preference && value.display_preference.value !== 'off')) {
    throw problem('card_configuration_required', 503);
  }
  return configuration.id;
}
async function startSetup(store, stripe, guestId, config, replacement = false) {
  // Legacy setup has no customer-entered billing-country gate; disable it in
  // every environment until it can enforce the same territory policy.
  throw problem('postpaid_setup_unavailable', 503);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Prepaid credit pack purchase (Part A): one-time Checkout, no saved
// payment method, credits granted only by the verified webhook.
async function startPackPurchase(store, stripe, guestId, prepaid, ipHash = null, options = {}) {
  const identity = assertIdentity(prepaid?.identity, stripe);
  if (!COUNTRIES.has(options.country)) throw problem('invalid_billing_country', 400);
  const purchase = await store.preparePackPurchase(guestId, prepaid, ipHash, options);
  if (!COUNTRIES.has(purchase.selected_country)) throw problem('pack_checkout_legacy_country');
  if (purchase.selected_country !== options.country) {
    const error = problem('pack_checkout_country_mismatch');
    error.originalCountry = purchase.selected_country;
    throw error;
  }
  if (purchase.state === 'ready') {
    return readyCheckout(stripe, identity, purchase, 'payment', {
      probe_pack: purchase.id, probe_guest: guestId, probe_credits: String(purchase.credits),
    });
  }
  try {
    await assertAustralianAccount(stripe);
    const paymentConfiguration = await cardOnlyConfiguration(stripe, identity);
    const metadata = { probe_guest: guestId, probe_pack: purchase.id,
      probe_credits: String(purchase.credits) };
    const checkout = await stripe.checkout.sessions.create({
      mode: 'payment',
      billing_address_collection: 'required',
      payment_method_configuration: paymentConfiguration,
      line_items: [{ quantity: 1, price_data: { currency: 'usd',
        unit_amount: Number(purchase.amount_cents),
        product_data: { name: `PROBE prepaid credit pack (${purchase.credits} credits)` } } }],
      payment_intent_data: { metadata },
      metadata, success_url: `${prepaid.origin}/#paid`, cancel_url: `${prepaid.origin}/#paid`,
      custom_text: { submit: { message: prepaid.consentText } },
    }, { idempotencyKey: `probe-pack-checkout-${purchase.id}` });
    if (checkout.livemode !== identity.expectedLivemode || !checkoutUrl(checkout.url)) throw problem('invalid_hosted_checkout', 502);
    await store.packReady(purchase.id, checkout);
    return checkout.url;
  } catch (error) {
    await store.packUncertain(purchase.id);
    throw problem(error.publicCode || 'pack_purchase_uncertain_operator_review', 502);
  }
}
async function completePack(store, stripe, event, checkout, prepaid, options = {}) {
  const identity = assertIdentity(prepaid?.identity, stripe);
  if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' || checkout.status !== 'complete' ||
      checkout.payment_status !== 'paid' || checkout.currency !== 'usd' || !checkout.payment_intent ||
      !UUID.test(checkout.metadata?.probe_pack || '')) throw problem('pack_not_verified', 400);
  // Expand latest_charge so the already-refunded guard in
  // refundParkedPack can see amount_refunded (a Charge field; the
  // unexpanded PaymentIntent carries only the charge ID string).
  const intent = await stripe.paymentIntents.retrieve(checkout.payment_intent,
    { expand: ['latest_charge'] });
  if (intent.id !== checkout.payment_intent || intent.livemode !== identity.expectedLivemode || intent.status !== 'succeeded' ||
      intent.amount_received !== intent.amount || intent.currency !== 'usd' ||
      intent.metadata?.probe_pack !== checkout.metadata.probe_pack ||
      intent.metadata?.probe_guest !== checkout.metadata.probe_guest) {
    throw problem('pack_not_verified', 400);
  }
  const result = await store.grantPack(event, checkout, intent, prepaid);
  if (result?.parked) await refundParkedPack(store, stripe, result, intent, { ...options, identity });
  if (result?.stateMonitoringAlertNeeded) {
    await deliverStateMonitoringAlert(store, result.purchaseId, options);
  }
  if (result?.billingUsState) {
    await deliverPackOperatorAlert(store, 'state_threshold', result.billingUsState, options);
  }
  return result;
}
async function refundParkedPack(store, stripe, result, intent, options = {}) {
  const identity = assertIdentity(options.identity || stripe?.paidIdentity, stripe);
  if (intent.livemode !== identity.expectedLivemode) throw problem('cap_refund_verification_failed', 502);
  const paymentIntentId = result.paymentIntentId || intent.id;
  if (result.newlyParked) {
    console.error(`[billing:cap] pack parked reason=${result.parkReason || 'cap_exceeded'} purchase=${result.purchaseId} amount_cents=${result.amountCents} action=automatic_refund`);
    await alertOperator(options, 'PROBE pack parked — automatic refund started',
      `Purchase ${result.purchaseId} amount_cents=${result.amountCents} reason=${result.parkReason || 'cap_exceeded'}. No credits were granted; an automatic refund is being started. Check Stripe if no refund close-out follows.`);
  }
  // Already fully refunded: wait for charge.refunded close-out.
  const alreadyRefunded = intent.amount_refunded ?? intent.latest_charge?.amount_refunded;
  if (typeof alreadyRefunded === 'number' && alreadyRefunded >= intent.amount) {
    return { alreadyRefunded: true };
  }
  const expectedAmount = result.amountCents -
    (typeof alreadyRefunded === 'number' ? alreadyRefunded : 0);
  let failedRefundId = options.failedRefundId || null;
  let attempt;
  try {
    for (let loop = 0; loop < 3; loop++) {
      const claim = await store.claimPackRefund(result.purchaseId, failedRefundId);
      if (!claim || claim.closed) return { closed: true };
      attempt = claim.attempt;
      if (claim.refundId) {
        // Stored refund retrieved on redelivery: pending/succeeded
        // waits for close-out; failed/canceled is replaced under a
        // new idempotency key with an attempt suffix, with an alert.
        if (typeof stripe.refunds.retrieve !== 'function') throw problem('cap_refund_verification_failed', 502);
        const stored = await stripe.refunds.retrieve(claim.refundId);
        if (stored.livemode !== identity.expectedLivemode || stored.payment_intent !== paymentIntentId) {
          throw problem('cap_refund_verification_failed', 502);
        }
        if (!['failed', 'canceled'].includes(stored.status)) return { refundId: stored.id, status: stored.status };
        console.error(`[billing:cap] stored refund ${stored.status} purchase=${result.purchaseId} refund=${stored.id} action=retry_with_new_key`);
        await alertOperator(options, 'PROBE automatic refund failed — retrying',
          `Purchase ${result.purchaseId} amount_cents=${result.amountCents}. Refund ${stored.id} is ${stored.status}; a replacement refund is being started. Refund the payment intent in Stripe manually if this also fails.`);
        failedRefundId = stored.id;
        continue;
      }
      if (claim.replacedRefundId) {
        console.error(`[billing:cap] stored refund failed/canceled purchase=${result.purchaseId} refund=${claim.replacedRefundId} action=retry_with_new_key`);
        await alertOperator(options, 'PROBE automatic refund failed — retrying',
          `Purchase ${result.purchaseId} amount_cents=${result.amountCents}. Refund ${claim.replacedRefundId} failed or was canceled; a replacement refund is being started. Refund the payment intent in Stripe manually if this also fails.`);
      }
      if (expectedAmount <= 0) return { alreadyRefunded: true };
      const refund = await stripe.refunds.create(
        { payment_intent: paymentIntentId, amount: expectedAmount,
          metadata: { probe_pack: result.purchaseId, probe_reason: result.parkReason || 'cap_exceeded' } },
        { idempotencyKey: claim.key });
      if (refund.livemode !== identity.expectedLivemode || refund.payment_intent !== paymentIntentId ||
          refund.amount !== expectedAmount || refund.currency !== 'usd' ||
          !['pending', 'succeeded', 'requires_action'].includes(refund.status)) {
        throw problem('cap_refund_verification_failed', 502);
      }
      await store.recordPackRefund(result.purchaseId, refund.id);
      console.error(`[billing:cap] automatic refund requested purchase=${result.purchaseId} amount_cents=${expectedAmount} attempt=${attempt}`);
      if (refund.status === 'requires_action') {
        await alertOperator(options, 'PROBE automatic refund requires action',
          `Purchase ${result.purchaseId} amount_cents=${expectedAmount}. Refund ${refund.id} requires action in Stripe.`);
      }
      return { refundId: refund.id, status: refund.status, attempt };
    }
    throw problem('cap_refund_failed', 502);
  } catch (error) {
    console.error(`[billing:cap] automatic refund FAILED purchase=${result.purchaseId} amount_cents=${result.amountCents} attempt=${attempt} action=operator_manual_refund_required`);
    await store.queuePackOperatorAlert('refund_failure', result.purchaseId);
    await deliverPackOperatorAlert(store, 'refund_failure', result.purchaseId, options);
    throw problem('cap_refund_failed', 502);
  }
}
async function startRecovery(store, stripe, guestId, config) {
  const identity = assertIdentity(config?.identity || stripe?.paidIdentity, stripe);
  const recovery = await store.prepareRecovery(guestId, config);
  if (recovery.state === 'ready') {
    return readyCheckout(stripe, identity, recovery, 'payment', {
      probe_recovery: recovery.id, probe_collection: recovery.collection_id,
      probe_guest: guestId, probe_terms: recovery.terms_hash,
    }, recovery.customer_id);
  }
  try {
    await assertAustralianAccount(stripe);
    const paymentConfiguration = await cardOnlyConfiguration(stripe, identity);
    if (recovery.prior_payment_intent_id) {
      const prior = await stripe.paymentIntents.retrieve(recovery.prior_payment_intent_id);
      if (prior.id !== recovery.prior_payment_intent_id || prior.livemode !== identity.expectedLivemode ||
          prior.currency !== 'usd' || prior.customer !== recovery.customer_id ||
          prior.amount !== Number(recovery.amount_cents) ||
          prior.metadata?.probe_guest !== guestId || prior.metadata?.probe_collection !== recovery.collection_id ||
          (prior.status !== 'canceled' && intentPaymentMethodId(prior) !== recovery.payment_method_id)) {
        throw problem('payment_ownership_mismatch', 400);
      }
      if (prior.status === 'succeeded') {
        await store.paymentResult(recovery.collection_id, prior);
        await store.recoveryResolved(recovery.id);
        throw problem('payment_already_settled_refresh');
      }
      if (prior.status !== 'canceled') {
        if (!['requires_payment_method','requires_action','requires_confirmation'].includes(prior.status)) {
          throw problem('payment_uncertain_operator_review');
        }
        const canceled = await stripe.paymentIntents.cancel(prior.id, {},
          { idempotencyKey: `probe-recovery-cancel-${recovery.id}` });
        if (canceled.id !== prior.id || canceled.livemode !== identity.expectedLivemode || canceled.status !== 'canceled') {
          throw problem('payment_uncertain_operator_review');
        }
      }
    }
    const metadata = { probe_guest: guestId, probe_recovery: recovery.id,
      probe_collection: recovery.collection_id, probe_terms: recovery.terms_hash };
    const checkout = await stripe.checkout.sessions.create({
      mode: 'payment', customer: recovery.customer_id,
      payment_method_configuration: paymentConfiguration,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: Number(recovery.amount_cents),
        product_data: { name: 'PROBE sandbox outstanding infrastructure usage' } } }],
      payment_intent_data: { setup_future_usage: 'off_session', metadata },
      metadata, success_url: `${config.origin}/#paid`, cancel_url: `${config.origin}/#paid`,
      custom_text: { submit: { message: 'Settle existing sandbox debt and save this card for future USD postpaid usage. Spending stays paused until you explicitly resume; revocation remains in effect.' } },
    }, { idempotencyKey: `probe-recovery-checkout-${recovery.id}` });
    if (checkout.livemode !== identity.expectedLivemode || !checkoutUrl(checkout.url)) throw problem('invalid_hosted_checkout', 502);
    await store.recoveryReady(recovery.id, checkout);
    return checkout.url;
  } catch (error) {
    await store.recoveryUncertain(recovery.id);
    console.error('[billing:recovery] checkout not started or outcome uncertain; spending remains paused.');
    throw problem(error.publicCode || 'recovery_pending_operator_review', error.status || 502);
  }
}
async function completeRecovery(store, stripe, event, checkout, identity) {
  identity = assertIdentity(identity, stripe);
  if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' || checkout.status !== 'complete' ||
      checkout.payment_status !== 'paid' || checkout.currency !== 'usd' || !checkout.payment_intent ||
      !UUID.test(checkout.metadata?.probe_recovery || '')) throw problem('recovery_not_verified', 400);
  const intent = await stripe.paymentIntents.retrieve(checkout.payment_intent);
  if (intent.livemode !== identity.expectedLivemode || intent.status !== 'succeeded' || intent.currency !== 'usd' ||
      intent.amount_received !== intent.amount || intent.setup_future_usage !== 'off_session' ||
      !intent.payment_method) throw problem('recovery_not_verified', 400);
  const method = await stripe.paymentMethods.retrieve(intent.payment_method);
  if (method.livemode !== identity.expectedLivemode || method.type !== 'card') throw problem('sandbox_card_required', 400);
  await store.confirmRecovery(event, checkout, intent, method);
}
async function processWebhook(store, stripe, event, prepaid, options = {}) {
  const identity = assertIdentity(prepaid?.identity, stripe);
  if (event.livemode !== identity.expectedLivemode || !event.id || event.account) throw problem('sandbox_event_required', 400);
  const object = event.data?.object;
  if (!object?.id) throw problem('invalid_event', 400);
  if (Object.hasOwn(object, 'livemode') && object.livemode !== identity.expectedLivemode) {
    throw problem('stripe_mode_mismatch', 400);
  }
  if (['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed'].includes(event.type)) {
    const paymentIntentId = typeof object.payment_intent === 'string' ? object.payment_intent : null;
    if (!paymentIntentId) return { revoked: false };
    let result;
    if (event.type === 'charge.refunded') {
      // amount_refunded is cumulative on the charge.
      result = await store.revokePackCredits(event, paymentIntentId, 'refund',
        typeof object.amount_refunded === 'number' ? object.amount_refunded : null);
    } else if (event.type === 'charge.dispute.created') {
      result = await store.revokePackCredits(event, paymentIntentId, 'dispute',
        typeof object.amount === 'number' ? object.amount : null);
    } else if (object.status === 'won') {
      result = await store.revokePackCredits(event, paymentIntentId, 'dispute_won',
        typeof object.amount === 'number' ? object.amount : null);
    } else {
      // Lost/charge-refunded disputes were already revoked at
      // creation (or are handled by charge.refunded).
      return { revoked: false, disputeStatus: object.status || null };
    }
    if (result?.shortfallCredits > 0) {
      await alertOperator(options, 'PROBE credit shortfall after refund/dispute',
        `Purchase ${result.purchaseId} shortfall_credits=${result.shortfallCredits} total_shortfall_credits=${result.totalShortfallCredits}. Credits were already spent or reserved when the refund/dispute landed; the shortfall is persisted on the purchase.`);
    }
    return result;
  }
  if (event.type === 'refund.failed' || event.type === 'charge.refund.updated') {
    if (!['failed', 'canceled'].includes(object.status)) return { ignored: true, status: object.status || null };
    const purchase = await store.packForRefund({
      refundId: object.id,
      paymentIntentId: typeof object.payment_intent === 'string' ? object.payment_intent : null,
      purchaseId: UUID.test(object.metadata?.probe_pack || '') ? object.metadata.probe_pack : null,
    });
    if (!purchase) return { revoked: false };
    if (!(purchase.state === 'uncertain' && ['cap_exceeded', 'billing_address_invalid', 'expired_paid', 'config_unavailable'].includes(purchase.review_reason))) {
      console.error(`[billing:cap] refund ${object.status} for non-parked purchase=${purchase.id} refund=${object.id} action=operator_review`);
      await alertOperator(options, 'PROBE refund failed — operator review',
        `Purchase ${purchase.id} refund ${object.id} is ${object.status}. The purchase is not parked, so no replacement refund was started automatically.`);
      return { refundFailed: true, purchaseId: purchase.id };
    }
    const intent = await stripe.paymentIntents.retrieve(purchase.payment_intent_id,
      { expand: ['latest_charge'] });
    if (intent.livemode !== identity.expectedLivemode || intent.id !== purchase.payment_intent_id) {
      throw problem('cap_refund_verification_failed', 502);
    }
    return refundParkedPack(store, stripe, {
      parked: true, newlyParked: false, purchaseId: purchase.id,
      paymentIntentId: purchase.payment_intent_id,
      amountCents: Number(purchase.amount_cents), refundId: purchase.refund_id,
      parkReason: purchase.review_reason,
    }, intent, { ...options, identity, failedRefundId: object.id });
  }
  if (event.type === 'checkout.session.expired') {
    if (UUID.test(object.metadata?.probe_pack || '')) {
      const checkout = await stripe.checkout.sessions.retrieve(object.id);
      if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' ||
          checkout.metadata?.probe_pack !== object.metadata.probe_pack) throw problem('invalid_expired_pack', 400);
      if (checkout.status === 'expired') await store.expirePack(event, checkout);
      else if (checkout.status === 'complete' && checkout.payment_status === 'paid') {
        // Expired-but-paid: park and auto-refund via completePack
        // when the purchase is already marked expired.
        return completePack(store, stripe, event, checkout, prepaid, options);
      }
      return;
    }
    if (UUID.test(object.metadata?.probe_recovery || '')) {
      const checkout = await stripe.checkout.sessions.retrieve(object.id);
      if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' ||
          checkout.metadata?.probe_recovery !== object.metadata.probe_recovery) throw problem('invalid_expired_recovery', 400);
      if (checkout.status === 'expired') await store.expireRecovery(event, checkout);
      return;
    }
    if (!UUID.test(object.metadata?.probe_setup || '')) return;
    const checkout = await stripe.checkout.sessions.retrieve(object.id);
    if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'setup' ||
        !UUID.test(checkout.metadata?.probe_setup || '')) throw problem('invalid_expired_setup', 400);
    if (checkout.status === 'expired') await store.expireSetup(event, checkout);
  } else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (UUID.test(object.metadata?.probe_pack || '')) {
      const checkout = await stripe.checkout.sessions.retrieve(object.id);
      if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' ||
          checkout.id !== object.id || checkout.metadata?.probe_pack !== object.metadata.probe_pack) {
        throw problem('pack_not_verified', 400);
      }
      if (checkout.status === 'complete' && checkout.payment_status === 'unpaid') {
        return { awaitingPayment: true };
      }
      return completePack(store, stripe, event, checkout, prepaid, options);
    }
    if (UUID.test(object.metadata?.probe_recovery || '')) {
      const checkout = await stripe.checkout.sessions.retrieve(object.id);
      await completeRecovery(store, stripe, event, checkout, identity);
      return;
    }
    if (!UUID.test(object.metadata?.probe_setup || '')) return;
    const setup = await store.setupForCheckout(object.metadata.probe_setup);
    if (!setup) throw problem('unowned_checkout', 400);
    // Signed notification triggers an authoritative retrieve; neither redirects nor payload assertions authorize.
    const checkout = await stripe.checkout.sessions.retrieve(object.id);
    if (checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'setup' || checkout.currency !== 'usd' || checkout.status !== 'complete' ||
        !checkout.setup_intent || !UUID.test(checkout.metadata?.probe_setup || '')) throw problem('setup_not_complete', 400);
    const intent = await stripe.setupIntents.retrieve(checkout.setup_intent);
    if (intent.livemode !== identity.expectedLivemode || intent.status !== 'succeeded' || intent.usage !== 'off_session' ||
        !intent.payment_method) throw problem('setup_not_verified', 400);
    const method = await stripe.paymentMethods.retrieve(intent.payment_method);
    if (method.livemode !== identity.expectedLivemode || method.type !== 'card') throw problem('sandbox_card_required', 400);
    await store.confirmSetup(event, checkout, intent, method);
  } else if (['payment_intent.succeeded','payment_intent.payment_failed','payment_intent.requires_action',
    'payment_intent.processing','payment_intent.canceled'].includes(event.type)) {
    if (UUID.test(object.metadata?.probe_recovery || '')) {
      const recovery = await store.recoveryForCheckout(object.metadata.probe_recovery);
      if (!recovery) throw problem('unowned_recovery', 400);
      const intent = await stripe.paymentIntents.retrieve(object.id);
      if (intent.livemode !== identity.expectedLivemode || intent.customer !== recovery.customer_id ||
          intent.metadata?.probe_recovery !== recovery.id ||
          intent.metadata?.probe_guest !== recovery.guest_id ||
          intent.metadata?.probe_collection !== recovery.collection_id ||
          intent.amount !== Number(recovery.amount_cents) || intent.currency !== 'usd') {
        throw problem('recovery_ownership_mismatch', 400);
      }
      if (intent.status !== 'succeeded') return;
      let checkoutId = recovery.checkout_id;
      if (!checkoutId) {
        const page = await stripe.checkout.sessions.list({ payment_intent: intent.id, limit: 2 });
        if (page.has_more || page.data.length !== 1) throw problem('recovery_pending_operator_review');
        checkoutId = page.data[0].id;
      }
      await completeRecovery(store, stripe, event, await stripe.checkout.sessions.retrieve(checkoutId), identity);
      return;
    }
    if (!UUID.test(object.metadata?.probe_collection || '')) return;
    const intent = await stripe.paymentIntents.retrieve(object.id);
    if (intent.livemode !== identity.expectedLivemode) throw problem('payment_ownership_mismatch', 400);
    await store.paymentResult(object.metadata.probe_collection, intent, event);
  }
}
async function collect(store, stripe, collection, requestKey = `probe-collection-${collection.id}`) {
  const identity = assertIdentity(store?.identity || stripe?.paidIdentity, stripe);
  if (collection.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
  let phase = 'retrieve';
  try {
    let intent;
    if (collection.payment_intent_id) {
      intent = await stripe.paymentIntents.retrieve(collection.payment_intent_id);
    } else {
      // Stripe idempotency expires; never recreate an unknown payment after the conservative 20h window.
      if (Date.now() - new Date(collection.created_at).getTime() >= 20 * 3600000) {
        await store.freezeCollection(collection.id);
        return;
      }
      phase = 'account';
      await assertAustralianAccount(stripe);
      const paymentConfiguration = await cardOnlyConfiguration(stripe, identity);
      phase = 'create';
      intent = await stripe.paymentIntents.create({
        amount: Number(collection.amount_cents), currency: 'usd', customer: collection.customer_id,
        payment_method: collection.payment_method_id, off_session: true, confirm: true,
        payment_method_configuration: paymentConfiguration,
        metadata: { probe_collection: collection.id, probe_guest: collection.guest_id },
        description: 'PROBE sandbox authoritative infrastructure usage',
      }, { idempotencyKey: requestKey });
    }
    phase = 'accounting';
    if (intent.livemode !== identity.expectedLivemode) throw problem('payment_ownership_mismatch', 400);
    await store.paymentResult(collection.id, intent);
  } catch (error) {
    const intent = error.payment_intent;
    if (intent && typeof intent === 'object') {
      try {
        if (intent.livemode !== identity.expectedLivemode) throw problem('payment_ownership_mismatch', 400);
        await store.paymentResult(collection.id, intent);
      } catch (accountingError) {
        await store.collectionUncertain(collection.id);
        await store.freezeCollection(collection.id);
        console.error('[billing:collection] failed-payment accounting rejected; collection frozen.');
        throw accountingError;
      }
      return;
    }
    await store.collectionUncertain(collection.id);
    // Suspend immediately on an unknown payment rather than accepting additional credit exposure.
    await store.freezeCollection(collection.id);
    const known = ['payment_ownership_mismatch', 'payment_amount_mismatch', 'unknown_collection'];
    const types = ['StripeInvalidRequestError', 'StripeIdempotencyError', 'StripeAuthenticationError', 'StripePermissionError',
      'StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'];
    const detail = known.includes(error.publicCode) ? error.publicCode :
      types.includes(error.type) ? error.type : 'provider_or_database_error';
    console.error(`[billing:collection] unknown outcome (${phase}/${detail}); collection frozen.`);
    const failure = problem('payment_uncertain_operator_review', 502);
    failure.safeDiagnostic = { phase, type: detail,
      parameter: ['amount', 'currency', 'payment_method', 'payment_method_types', 'customer', 'off_session', 'confirm'].includes(error.param) ? error.param : null };
    throw failure;
  }
}
module.exports = { createStripe, startSetup, startRecovery, startPackPurchase, processWebhook, collect, checkoutUrl, UUID, assertAustralianAccount, checkSandboxConfiguration, cardOnlyConfiguration, verifyWebhookSignature, alertOperator, deliverStateMonitoringAlert, deliverPackOperatorAlert, completePack, refundParkedPack };
