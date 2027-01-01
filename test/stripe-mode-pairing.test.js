'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolvePaidIdentity } = require('../lib/deployment-identity');
const { Store } = require('../lib/billing/store');
const { sweepPacks } = require('../scripts/billing-pack-sweep');
const { createStripe, checkSandboxConfiguration, cardOnlyConfiguration, startPackPurchase,
  completePack, processWebhook, refundParkedPack } = require('../lib/billing/stripe');

const envs = [
  { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1' },
  { PROBE_ENVIRONMENT: 'production', RENDER: '1', RENDER_SERVICE_NAME: 'probe' },
];
const packId = 'c78b408d-1f93-4a05-ac77-9c8773a61e16';

for (const env of envs) {
  const identity = resolvePaidIdentity(env);
  const live = identity.expectedLivemode;
  const prepaid = { identity, origin: identity.origin, consentText: 'terms' };
  test(`${identity.stripeMode}: key pairing, account and card configuration`, async () => {
    const key = `sk_${identity.stripeMode}_fixture`;
    const stripe = createStripe({ ...env, STRIPE_SECRET_KEY: key }, identity);
    assert.equal(stripe.paidIdentity, identity);
    assert.throws(() => createStripe({ ...env, STRIPE_SECRET_KEY: key }), /deployment_identity_required/);
    for (const bad of ['', `sk_${live ? 'test' : 'live'}_fixture`, `pk_${identity.stripeMode}_fixture`, `rk_${identity.stripeMode}_fixture`]) {
      assert.throws(() => createStripe({ ...env, STRIPE_SECRET_KEY: bad }, identity),
        error => error.publicCode === 'sandbox_key_required' && error.message.includes(identity.stripeMode));
    }
    let created;
    const fake = {
      accounts: { retrieve: async () => ({ country: 'AU', default_currency: 'aud' }) },
      paymentMethodConfigurations: {
        list: async () => ({ data: [{ is_default: true, livemode: live,
          card: { display_preference: { value: 'on' } },
          link: { display_preference: { value: 'on' } } }], has_more: false }),
        create: async (params, options) => {
          created = { params, options };
          return { id: 'pmc', livemode: live, active: true,
            card: { available: true, display_preference: { value: 'on' } },
            link: { display_preference: { value: 'off' } } };
        },
      },
    };
    assert.equal((await checkSandboxConfiguration(fake, {}, identity)).mode, identity.stripeMode);
    assert.equal(await cardOnlyConfiguration(fake, identity), 'pmc');
    assert.equal(created.params.link.display_preference.preference, 'off');
    assert.equal(created.options.idempotencyKey, live
      ? 'probe-production-card-only-setup-config-v1' : 'probe-sandbox-card-only-setup-config-v1');
    fake.paymentMethodConfigurations.create = async () => ({ livemode: !live, active: true });
    await assert.rejects(cardOnlyConfiguration(fake, identity), /card_configuration_required/);
    await assert.rejects(checkSandboxConfiguration(fake, {}), /deployment_identity_required/);
    fake.accounts.retrieve = async () => ({ country: 'US', default_currency: 'usd' });
    await assert.rejects(checkSandboxConfiguration(fake, {}, identity), /australian_aud_account_required/);
  });

  test(`${identity.stripeMode}: purchase and webhook reject cross-mode objects`, async () => {
    const config = { id: 'config', name: live ? 'PROBE production card-only setup v1' : 'PROBE sandbox card-only setup v1',
      livemode: live, active: true, card: { available: true, display_preference: { value: 'on' } } };
    let checkoutLive = live;
    let forwarded;
    const store = {
      preparePackPurchase: async (...args) => { forwarded = args; return { id: packId, credits: 100, amount_cents: 500, selected_country: 'AU' }; },
      packReady: async () => {}, packUncertain: async () => {},
      grantPack: async () => ({ granted: true }),
      revokePackCredits: async () => ({ revoked: true }),
    };
    const checkout = { id: 'cs_fixture', livemode: live, url: 'https://checkout.stripe.com/pay/fixture',
      mode: 'payment', status: 'complete', payment_status: 'paid', currency: 'usd',
      payment_intent: 'pi_fixture', metadata: { probe_pack: packId, probe_guest: 'guest' } };
    const intent = { id: 'pi_fixture', livemode: live, status: 'succeeded', amount: 500,
      amount_received: 500, currency: 'usd', metadata: checkout.metadata };
    const stripe = { accounts: { retrieve: async () => ({ country: 'AU', default_currency: 'aud' }) },
      paymentMethodConfigurations: { list: async () => ({ data: [config] }) },
      checkout: { sessions: { create: async () => ({ ...checkout, livemode: checkoutLive }),
        retrieve: async () => checkout } },
      paymentIntents: { retrieve: async () => intent } };
    const options = { inviteHash: 'fixture', admissionEnabled: false, country: 'AU' };
    assert.equal(await startPackPurchase(store, stripe, 'guest', prepaid, 'ip', options), checkout.url);
    assert.deepEqual(forwarded, ['guest', prepaid, 'ip', options]);
    checkoutLive = !live;
    await assert.rejects(startPackPurchase(store, stripe, 'guest', prepaid, null, { country: 'AU' }), /invalid_hosted_checkout/);
    await assert.rejects(startPackPurchase(store, stripe, 'guest', {}), /deployment_identity_required/);
    const event = { id: 'evt', livemode: live, type: 'checkout.session.completed',
      data: { object: { id: checkout.id, metadata: checkout.metadata } } };
    assert.deepEqual(await processWebhook(store, stripe, event, prepaid), { granted: true });
    await assert.rejects(processWebhook(store, stripe, { ...event, livemode: !live }, prepaid), /sandbox_event_required/);
    await assert.rejects(processWebhook(store, stripe, event, {}), /deployment_identity_required/);
    await assert.rejects(completePack(store, stripe, event, { ...checkout, livemode: !live }, prepaid), /pack_not_verified/);
    intent.livemode = !live;
    await assert.rejects(completePack(store, stripe, event, checkout, prepaid), /pack_not_verified/);
    const closeout = { id: 'evt_refund', livemode: live, type: 'charge.refunded',
      data: { object: { id: 'ch', payment_intent: 'pi_fixture', amount_refunded: 500 } } };
    assert.deepEqual(await processWebhook(store, null, closeout, { identity, enabled: false }), { revoked: true });
    for (const type of ['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed']) {
      const object = { ...closeout.data.object, livemode: live, status: 'won' };
      assert.deepEqual(await processWebhook(store, null, { ...closeout, type, data: { object } }, prepaid), { revoked: true });
      await assert.rejects(processWebhook(store, null, { ...closeout, type,
        data: { object: { ...object, livemode: !live } } }, prepaid), /stripe_mode_mismatch/);
    }
    const refundEvent = { ...closeout, type: 'refund.failed',
      data: { object: { id: 're', livemode: live, status: 'pending' } } };
    assert.deepEqual(await processWebhook(store, null, refundEvent, prepaid), { ignored: true, status: 'pending' });
    await assert.rejects(processWebhook(store, null, { ...refundEvent,
      data: { object: { ...refundEvent.data.object, livemode: !live } } }, prepaid), /stripe_mode_mismatch/);
  });

  test(`${identity.stripeMode}: refund and Store identity forwarding`, async () => {
    let recorded = false;
    let refundLive = live;
    const store = { queuePackOperatorAlert: async () => {}, claimPackOperatorAlert: async () => null,
      claimPackRefund: async () => ({ key: 'key', attempt: 1 }),
      recordPackRefund: async () => { recorded = true; } };
    const stripe = { refunds: { create: async () => ({ id: 're', livemode: refundLive,
      payment_intent: 'pi', amount: 500, currency: 'usd', status: 'succeeded' }) } };
    const result = { purchaseId: packId, amountCents: 500 };
    const intent = { id: 'pi', amount: 500, livemode: live };
    assert.equal((await refundParkedPack(store, stripe, result, intent, { identity })).refundId, 're');
    assert.equal(recorded, true);
    refundLive = !live;
    await assert.rejects(refundParkedPack(store, stripe, result, intent, { identity, notify: async () => {} }), /cap_refund_failed/);
    await assert.rejects(refundParkedPack(store, stripe, result, intent), /deployment_identity_required/);
    const db = new Store(null, { identity });
    let delegated;
    db.prepaid = { preparePackPurchase: (...args) => { delegated = args; },
      hasPackHistory: id => id === 'guest' };
    const options = { admissionEnabled: false };
    db.preparePackPurchase('guest', prepaid, 'ip', options);
    assert.deepEqual(delegated, ['guest', prepaid, 'ip', options]);
    assert.equal(db.hasPackHistory('guest'), true);
    await assert.rejects(new Store(null).paymentResult('id', {}), /deployment_identity_required/);
    await assert.rejects(new Store(null).confirmRecovery({}, {}, {}, {}), /deployment_identity_required/);
  });

  test(`${identity.stripeMode}: stored refund and collection ownership checks`, async () => {
    let storedLive = live;
    const refundStore = { queuePackOperatorAlert: async () => {}, claimPackOperatorAlert: async () => null,
      claimPackRefund: async () => ({ refundId: 're' }) };
    const refundStripe = { refunds: { retrieve: async () => ({ id: 're',
      livemode: storedLive, payment_intent: 'pi', status: 'pending' }) } };
    const intent = { id: 'pi', amount: 500, livemode: live };
    const result = { purchaseId: packId, amountCents: 500 };
    assert.equal((await refundParkedPack(refundStore, refundStripe, result, intent, { identity })).refundId, 're');
    storedLive = !live;
    await assert.rejects(refundParkedPack(refundStore, refundStripe, result, intent,
      { identity, notify: async () => {} }), /cap_refund_failed/);
    await assert.rejects(refundParkedPack(refundStore, { refunds: {} }, result, intent,
      { identity, notify: async () => {} }), /cap_refund_failed/);
    await assert.rejects(refundParkedPack(refundStore, refundStripe, result, { ...intent, livemode: !live },
      { identity }), /cap_refund_verification_failed/);

    const guest = { id: 'guest', currency: 'usd', customer_id: 'cus', payment_method_id: 'pm' };
    const collection = { id: 'collection', guest_id: 'guest', state: 'succeeded',
      payment_intent_id: 'pi', payment_method_id: 'pm', amount_cents: 500 };
    const client = {
      async query(sql) {
        if (sql.includes('SELECT guest_id FROM probe_billing.collections')) return { rows: [{ guest_id: guest.id }] };
        if (sql.includes('SELECT * FROM probe_billing.guests')) return { rows: [guest] };
        if (sql.includes('SELECT * FROM probe_billing.collections')) return { rows: [collection] };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const store = new Store({ connect: async () => client }, { identity });
    const payment = { id: 'pi', livemode: live, currency: 'usd', customer: 'cus', amount: 500,
      payment_method: 'pm', metadata: { probe_guest: 'guest', probe_collection: 'collection' } };
    await store.paymentResult(collection.id, payment);
    await assert.rejects(store.paymentResult(collection.id, { ...payment, livemode: !live }), /payment_ownership_mismatch/);
    await assert.rejects(store.paymentResult(collection.id, { ...payment, livemode: undefined }), /payment_ownership_mismatch/);
  });

  test(`${identity.stripeMode}: setup and recovery require matching checkout, intent and card`, async () => {
    const checkout = { id: 'cs', livemode: live, mode: 'setup', currency: 'usd', status: 'complete',
      setup_intent: 'seti', metadata: { probe_setup: packId } };
    const intent = { id: 'seti', livemode: live, status: 'succeeded', usage: 'off_session', payment_method: 'pm' };
    const method = { id: 'pm', livemode: live, type: 'card' };
    let confirmed = 0;
    const store = { setupForCheckout: async () => ({}), confirmSetup: async () => { confirmed++; },
      confirmRecovery: async () => { confirmed++; } };
    const stripe = { checkout: { sessions: { retrieve: async () => checkout } },
      setupIntents: { retrieve: async () => intent }, paymentMethods: { retrieve: async () => method },
      paymentIntents: { retrieve: async () => intent } };
    const event = { id: 'evt', livemode: live, type: 'checkout.session.completed',
      data: { object: { id: checkout.id, metadata: checkout.metadata } } };
    await processWebhook(store, stripe, event, prepaid);
    assert.equal(confirmed, 1);
    for (const object of [checkout, intent, method]) {
      object.livemode = !live;
      await assert.rejects(processWebhook(store, stripe, event, prepaid));
      object.livemode = live;
    }
    Object.assign(checkout, { mode: 'payment', payment_status: 'paid', payment_intent: 'pi',
      metadata: { probe_recovery: packId } });
    event.data.object.metadata = checkout.metadata;
    Object.assign(intent, { currency: 'usd', amount: 500, amount_received: 500, setup_future_usage: 'off_session' });
    await processWebhook(store, stripe, event, prepaid);
    assert.equal(confirmed, 2);
    for (const object of [checkout, intent, method]) {
      object.livemode = !live;
      await assert.rejects(processWebhook(store, stripe, event, prepaid));
      object.livemode = live;
    }
  });

  test(`${identity.stripeMode}: sweep retries only same-mode parked payments`, async () => {
    let intentLive = live;
    const purchase = { id: packId, payment_intent_id: 'pi', amount_cents: 500 };
    const store = { stalePackPurchases: async () => ({ staleOpen: [], parked: [purchase] }),
      pendingStateMonitoringAlerts: async () => [], pendingPackOperatorAlerts: async () => [],
      queuePackOperatorAlert: async () => {}, claimPackOperatorAlert: async () => null, usStateSalesCounts: async () => [],
      claimPackRefund: async () => ({ key: 'key', attempt: 1 }), recordPackRefund: async () => {} };
    const stripe = { paymentIntents: { retrieve: async () => ({ id: 'pi', amount: 500, livemode: intentLive }) },
      refunds: { create: async () => ({ id: 're', livemode: live, payment_intent: 'pi',
        amount: 500, currency: 'usd', status: 'pending' }) } };
    const args = { store, stripe, prepaid, apply: true, notify: async () => {} };
    assert.deepEqual((await sweepPacks(args)).refundRetried, [packId]);
    intentLive = !live;
    assert.deepEqual((await sweepPacks(args)).failed, [packId]);
    await assert.rejects(sweepPacks({ ...args, prepaid: {} }), /deployment_identity_required/);
  });
}
