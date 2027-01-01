'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const test = require('node:test');
const { createBillingHandler } = require('../lib/routes/billing');
const { resolvePaidIdentity } = require('../lib/deployment-identity');
const { acceptanceAllowed, runSetupAcceptance, runPaymentAcceptance, runRecoveryAcceptance,
  RECOVERY_GUEST } = require('../lib/billing/acceptance');
const { tick } = require('../scripts/billing-worker');

const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
  PAID_INFRA_ENABLED: '0', PAID_WORKER_ENABLED: '0', PAID_MONEY_PATH_VERIFIED: '0',
  STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' };
const identity = resolvePaidIdentity(env);

async function webhook(handler, event) {
  const raw = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET)
    .update(`${timestamp}.`).update(raw).digest('hex');
  const req = Readable.from([raw]);
  req.method = 'POST';
  req.headers = { 'stripe-signature': `t=${timestamp},v1=${signature}` };
  const res = {
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); this.writableEnded = true; },
  };
  await handler('/api/paid/webhook', req, res);
  return res;
}

test('signed legacy checkout and collection events cannot reach Stripe or storage after shutdown', async () => {
  assert.equal(acceptanceAllowed(env), true);
  const forbidden = new Proxy({}, { get(_target, name) { throw new Error(`unexpected access: ${String(name)}`); } });
  const events = [
    ['checkout.session.completed', 'probe_setup'],
    ['checkout.session.async_payment_succeeded', 'probe_setup'],
    ['checkout.session.expired', 'probe_setup'],
    ['checkout.session.completed', 'probe_recovery'],
    ['checkout.session.expired', 'probe_recovery'],
    ['payment_intent.succeeded', 'probe_recovery'],
    ['payment_intent.succeeded', 'probe_collection'],
    ['payment_intent.payment_failed', 'probe_collection'],
  ];
  for (const enabled of [false, true]) {
    for (const prepaidEnabled of [false, true]) {
      const handler = createBillingHandler({ env, config: { identity, enabled,
        prepaid: { enabled: prepaidEnabled, identity } },
      store: forbidden, stripe: forbidden, acceptancePool: forbidden });
      for (const [type, key] of events) {
        const response = await webhook(handler, { id: 'evt_old', livemode: false, type,
          data: { object: { id: 'old_object', metadata: { [key]: randomUUID() } } } });
        assert.equal(response.status, 503, `${enabled}/${prepaidEnabled} ${type} ${key}`);
        assert.equal(response.body.error, 'paid_disabled');
      }
    }
  }
});

test('prepaid-only worker releases reservations without inspecting or charging saved collections', async () => {
  for (const enabled of [false, undefined, '1']) {
    const calls = [];
    const store = {
      async releaseStaleReservations(...args) { calls.push(['release', ...args]); },
      async recover() { calls.push(['recover']); },
      async openCollections() { calls.push(['open']); return [{ id: randomUUID() }]; },
      async claimCollection() { calls.push(['claim']); return { id: randomUUID() }; },
      async claimJob() { calls.push(['job']); },
    };
    const stripe = new Proxy({}, { get() { throw new Error('Stripe must not be used'); } });
    await tick(store, stripe, { enabled, prepaid: { enabled: true } }, () => {
      throw new Error('job must not execute');
    });
    assert.deepEqual(calls, [['release', 15, 60]]);
  }
});

test('acceptance cannot initiate or repair collections or start recovery checkout', async () => {
  const pool = new Proxy({}, { get(_target, key) { throw new Error(`unexpected database access: ${String(key)}`); } });
  const stripe = new Proxy({ paidIdentity: identity }, { get(target, key) {
    if (key === 'paidIdentity') return target[key];
    throw new Error(`unexpected Stripe access: ${String(key)}`);
  } });
  for (const action of ['pay', 'repair-rejected']) {
    for (const scenario of ['success', 'decline', 'authentication', 'unknown']) {
      const input = { guestId: randomUUID(), action, scenario, confirmation: 'stripe-test-payments-v1' };
      for (const run of [runSetupAcceptance, runPaymentAcceptance]) {
        await assert.rejects(run(pool, stripe, input, env), { publicCode: 'postpaid_disabled', status: 503 });
      }
    }
  }
  const recovery = { guestId: RECOVERY_GUEST, action: 'recovery-start',
    confirmation: 'stripe-test-recovery-one-checkout-v1' };
  for (const run of [runSetupAcceptance, runRecoveryAcceptance]) {
    await assert.rejects(run(pool, stripe, recovery, env), { publicCode: 'postpaid_disabled', status: 503 });
  }
});

test('payment acceptance status remains read-only and available through both entry points', async () => {
  const id = randomUUID();
  const guest = { id, currency: 'usd', state: 'action_required', customer_id: 'cus_fixture',
    payment_method_id: 'pm_fixture', debt_micros: '1000000', paid_micros: '0' };
  const intent = { id: 'pi_fixture', livemode: false, currency: 'usd', amount: 100,
    customer: guest.customer_id, payment_method: guest.payment_method_id,
    metadata: { probe_guest: id }, status: 'requires_action' };
  const queries = [];
  const client = { async query(sql) {
    queries.push(sql);
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('FROM probe_billing.guests')) return { rows: [guest] };
    if (sql.includes('FROM probe_billing.jobs')) return { rows: [{ rate: { scenario: 'authentication', synthetic: true } }] };
    if (sql.includes('FROM probe_billing.collections')) return { rows: [{ state: 'pending', payment_intent_id: intent.id }] };
    if (sql.includes('count(*)')) return { rows: [{ n: 0 }] };
    return { rows: [] };
  }, release() {} };
  const pool = { async connect() { return client; }, query: (...args) => client.query(...args) };
  const stripe = { paidIdentity: identity, paymentIntents: { async retrieve(id) {
    assert.equal(id, intent.id); return intent;
  } } };
  const input = { guestId: id, action: 'payment-status', scenario: 'authentication',
    confirmation: 'stripe-test-payments-v1' };
  for (const run of [runSetupAcceptance, runPaymentAcceptance]) {
    const result = await run(pool, stripe, input, env);
    assert.equal(result.stripeStatus, 'requires_action');
    assert.equal(result.collectionState, 'pending');
    assert.equal(result.stripeOwnership.methodMatches, true);
  }
  assert.ok(queries.length);
  assert.ok(queries.every(sql => !/\b(?:insert|update|delete)\b/i.test(sql)));
});
