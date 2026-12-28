'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startSetup, startPackPurchase, startRecovery } = require('../lib/billing/stripe');

const modes = [
  { environment: 'staging', serviceName: 'probe-staging', origin: 'https://staging.example.test',
    stripeMode: 'test', expectedLivemode: false, sandbox: true },
  { environment: 'production', serviceName: 'probe', origin: 'https://probe.example.test',
    stripeMode: 'live', expectedLivemode: true, sandbox: false },
];
const ids = {
  setup: 'c78b408d-1f93-4a05-ac77-9c8773a61e16',
  pack: 'd2beb446-b7ad-4b8c-89e1-1b00a3b670de',
  recovery: '8f01fadb-e1e7-4ee3-8db5-31a48aec7edb',
  collection: 'f359fb4b-6541-4144-9ed1-99186087e186',
};
const url = 'https://checkout.stripe.com/c/pay/cs_fixture#keep-fragment';

function fixture(kind, identity) {
  const guestId = 'guest_fixture';
  const record = {
    id: ids[kind], guest_id: guestId, state: 'ready', checkout_id: 'cs_fixture', checkout_url: url,
    credits: 100, selected_country: 'AU', customer_id: 'cus_fixture', collection_id: ids.collection, terms_hash: 'terms_fixture',
  };
  const metadata = kind === 'setup'
    ? { probe_setup: record.id, probe_guest: guestId, probe_terms: 'terms_fixture' }
    : kind === 'pack'
      ? { probe_pack: record.id, probe_guest: guestId, probe_credits: '100' }
      : { probe_recovery: record.id, probe_collection: record.collection_id,
        probe_guest: guestId, probe_terms: record.terms_hash };
  const checkout = {
    id: 'cs_fixture', livemode: identity.expectedLivemode, mode: kind === 'setup' ? 'setup' : 'payment',
    status: 'open', url, customer: 'cus_fixture', metadata, billing_address_collection: 'required',
  };
  const calls = [];
  const store = {
    prepareSetup: async () => record,
    preparePackPurchase: async () => record,
    prepareRecovery: async () => record,
  };
  const stripe = { checkout: { sessions: { retrieve: async id => {
    calls.push(id);
    return checkout;
  } } } };
  const invoke = () => kind === 'setup'
    ? startSetup(store, stripe, guestId, { identity, termsHash: 'terms_fixture' })
    : kind === 'pack'
      ? startPackPurchase(store, stripe, guestId, { identity }, null, { country: 'AU' })
      : startRecovery(store, stripe, guestId, { identity, termsHash: 'terms_fixture' });
  return { record, checkout, calls, invoke, stripe };
}

for (const identity of modes) {
  for (const kind of ['pack', 'recovery']) {
    test(`${identity.stripeMode} ${kind} reuse retrieves and verifies the stored checkout`, async () => {
      const f = fixture(kind, identity);
      assert.equal(await f.invoke(), url);
      assert.deepEqual(f.calls, ['cs_fixture']);
    });

    test(`${identity.stripeMode} ${kind} reuse fails closed on mismatched stored checkout`, async () => {
      const failures = [
        f => { f.checkout.livemode = !identity.expectedLivemode; },
        f => { f.checkout.mode = kind === 'setup' ? 'payment' : 'setup'; },
        f => { f.checkout.status = 'complete'; },
        f => { f.checkout.status = 'expired'; },
        f => { f.checkout.id = 'cs_other'; },
        f => { f.checkout.url = 'https://checkout.stripe.com/c/pay/other'; },
        f => { f.checkout.url = 'http://checkout.stripe.com/c/pay/cs_fixture'; },
        f => { f.checkout.url = 'https://checkout.stripe.com.evil.example/c/pay/cs_fixture'; },
        f => { f.checkout.metadata = {}; },
        f => { f.record.guest_id = 'guest_other'; },
        f => { f.record.checkout_id = null; },
        f => { f.record.checkout_url = 'https://attacker.example/leak'; },
      ];
      if (kind !== 'pack') {
        failures.push(
          f => { f.checkout.customer = 'cus_other'; },
          f => { f.record.customer_id = null; },
        );
      }
      for (const corrupt of failures) {
        const f = fixture(kind, identity);
        corrupt(f);
        await assert.rejects(f.invoke(), error => {
          assert.equal(error.publicCode, 'invalid_hosted_checkout');
          assert.equal(error.status, 502);
          assert.equal(error.message.includes('attacker.example'), false);
          return true;
        });
      }

      const failedRetrieval = fixture(kind, identity);
      failedRetrieval.stripe.checkout.sessions.retrieve = async () => {
        throw new Error('https://checkout.stripe.com/private-secret');
      };
      await assert.rejects(failedRetrieval.invoke(), error => {
        assert.equal(error.publicCode, 'invalid_hosted_checkout');
        assert.equal(error.message.includes('private-secret'), false);
        return true;
      });
    });
  }
}

test('legacy postpaid setup cannot create or reuse checkout in any environment', async () => {
  for (const identity of modes) {
    for (const replacement of [false, true]) {
      let prepared = false;
      await assert.rejects(startSetup({ prepareSetup: async () => { prepared = true; } },
        {}, 'guest_fixture', { identity }, replacement), { publicCode: 'postpaid_setup_unavailable', status: 503 });
      assert.equal(prepared, false);
    }
  }
});

test('old pack checkout without required address collection is not reused', async () => {
  const f = fixture('pack', modes[0]);
  for (const value of [undefined, 'auto']) {
    f.checkout.billing_address_collection = value;
    await assert.rejects(f.invoke(), { publicCode: 'pack_checkout_legacy_address', status: 409 });
  }
  f.checkout.metadata = {};
  await assert.rejects(f.invoke(), { publicCode: 'invalid_hosted_checkout', status: 502 });
});
