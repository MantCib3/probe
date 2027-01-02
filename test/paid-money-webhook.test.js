'use strict';

// Brief E paid money path: webhook gate, refund lifecycle,
// amount-aware revoke/shortfall, velocity, alerts, stranding,
// terminal duplicates and exact reconciliation. Offline only:
// PGlite fixtures and fake Stripe objects, no live provider calls.

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash, createHmac } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { Store } = require('../lib/billing/store');
const { PREPAID_CONSENT_VERSION, loadPrepaidConfig,
  PREPAID_CONSENT_TEXT, PREPAID_TERMS_REVISION } = require('../lib/billing/config');
const { processWebhook, startPackPurchase } = require('../lib/billing/stripe');
const { createBillingHandler, COOKIE, csrfFor, hash } = require('../lib/routes/billing');
const { sweepPacks } = require('../scripts/billing-pack-sweep');

const hashOf = value => createHash('sha256').update(value).digest('hex');
const TEST_IDENTITY = Object.freeze({ environment: 'staging', serviceName: 'probe-staging',
  origin: 'https://staging.example.test', stripeMode: 'test', expectedLivemode: false, sandbox: true });
const TEST_PREPAID_SWITCHES = {
  admissionEnabled: true, checkoutEnabled: true, captureEnabled: true, zyteEnabled: true,
};
const prepaid = { enabled: true, identity: TEST_IDENTITY, ...TEST_PREPAID_SWITCHES,
  consentVersion: PREPAID_CONSENT_VERSION, consentText: PREPAID_CONSENT_TEXT, creditsPerPack: 50,
  packPriceCents: 500, capCents: 1200, capMode: 'balance', newGuestMaxPacks24h: 2,
  origin: 'https://staging.example.test' };

async function fixtureDb(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const directory = path.join(__dirname, '..', 'migrations', 'billing');
  const migrations = (await fs.readdir(directory)).filter(f => /^\d+.*\.sql$/.test(f)).sort();
  assert.ok(migrations.includes('013-credit-purchase-money-path.sql'));
  for (const file of migrations) await db.exec(await fs.readFile(path.join(directory, file), 'utf8'));
  const client = {
    release() {},
    async query(sql, values) {
      const result = await db.query(sql, values);
      return { rows: result.rows, rowCount: /^\s*SELECT/i.test(sql) ? result.rows.length
        : result.affectedRows ?? result.rows.length };
    },
  };
  let queue = Promise.resolve();
  const pool = { query: client.query, async connect() {
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    const prior = queue;
    queue = prior.then(() => mine);
    await prior;
    return { query: client.query, release: () => release() };
  } };
  return { db, store: new Store(pool, { identity: TEST_IDENTITY }) };
}
async function newGuest(store) {
  return store.createGuest(hashOf(randomUUID()), hashOf(randomUUID()));
}
function checkoutFor(purchase, guestId) {
  return { id: `cs_${purchase.id}`, livemode: false, mode: 'payment', status: 'complete',
    payment_status: 'paid', currency: 'usd', payment_intent: `pi_${purchase.id}`,
    amount_total: 500, customer_details: { address: { country: 'AU' } },
    metadata: { probe_pack: purchase.id, probe_guest: guestId, probe_credits: '50' } };
}
function intentFor(purchase, guestId, extra = {}) {
  return { id: `pi_${purchase.id}`, livemode: false, status: 'succeeded', amount: 500,
    amount_received: 500, currency: 'usd',
    metadata: { probe_pack: purchase.id, probe_guest: guestId }, ...extra };
}
async function prepareReady(store, guestId, config = prepaid) {
  const purchase = await store.preparePackPurchase(guestId, config, null, { country: 'AU' });
  await store.packReady(purchase.id, { id: `cs_${purchase.id}`, url: 'https://checkout.stripe.com/x' });
  return purchase;
}
async function grantPack(store, guestId, config = prepaid) {
  const purchase = await prepareReady(store, guestId, config);
  const checkout = checkoutFor(purchase, guestId);
  const intent = intentFor(purchase, guestId);
  const result = await store.grantPack(
    { id: `evt_${randomUUID()}`, type: 'checkout.session.completed' }, checkout, intent, config);
  assert.equal(result.granted, true);
  return { purchase, checkout, intent };
}
function fakeStripe({ checkouts = new Map(), intents = new Map() } = {}) {
  const refundsByKey = new Map();
  const refundsById = new Map();
  const createCalls = [];
  let refundSeq = 0;
  const stripe = {
    paidIdentity: TEST_IDENTITY,
    checkout: { sessions: { retrieve: async id => checkouts.get(id) } },
    paymentIntents: { retrieve: async id => intents.get(id) },
    refunds: {
      create: async (params, opts) => {
        createCalls.push({ params, key: opts.idempotencyKey });
        if (refundsByKey.has(opts.idempotencyKey)) return refundsByKey.get(opts.idempotencyKey);
        const refund = { id: `re_${++refundSeq}`, livemode: false,
          payment_intent: params.payment_intent, amount: params.amount ?? 500,
          currency: 'usd', status: 'pending' };
        refundsByKey.set(opts.idempotencyKey, refund);
        refundsById.set(refund.id, refund);
        return refund;
      },
      retrieve: async id => refundsById.get(id),
    },
  };
  return { stripe, refundsByKey, refundsById, createCalls };
}
async function purchaseRow(db, id) {
  return (await db.query('SELECT * FROM probe_billing.credit_purchases WHERE id=$1', [id])).rows[0];
}
async function reconciliation(db, guestId) {
  const entries = (await db.query(`SELECT kind,COALESCE(sum(credits),0)::int AS credits
    FROM probe_billing.credit_entries WHERE guest_id=$1 GROUP BY kind`, [guestId])).rows;
  const byKind = Object.fromEntries(entries.map(row => [row.kind, row.credits]));
  const account = (await db.query(
    'SELECT balance_credits,reserved_credits FROM probe_billing.credit_accounts WHERE guest_id=$1',
    [guestId])).rows[0];
  const granted = (byKind.grant || 0) + (byKind.regrant || 0);
  const revoked = byKind.revoke || 0;
  const settled = byKind.settle || 0;
  assert.equal(granted - revoked, account.balance_credits + account.reserved_credits + settled,
    `entries-revokes reconciliation for ${guestId}: ${JSON.stringify({ byKind, account })}`);
  return { byKind, account };
}
function signedRequest(t, handler) {
  const server = http.createServer((req, res) => {
    void handler(new URL(req.url, 'http://localhost').pathname, req, res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise(done => server.close(done)));
    const port = server.address().port;
    resolve((pathname, { body, secret = 'whsec_fixture', signature, headers = {} } = {}) =>
      new Promise((done, reject) => {
        const raw = JSON.stringify(body);
        const timestamp = Math.floor(Date.now() / 1000);
        const signed = signature ?? `t=${timestamp},v1=${createHmac('sha256', secret)
          .update(`${timestamp}.${raw}`).digest('hex')}`;
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST',
          headers: { 'Content-Type': 'application/json', 'stripe-signature': signed, ...headers } },
        res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => done({ status: res.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString()) }));
        });
        req.on('error', reject);
        req.end(raw);
      }));
  }));
}

test('route: disabled prepaid webhook parks and refunds, refund closes, granted revokes', async t => {
  const { db, store } = await fixtureDb(t);
  const alerts = [];
  const checkouts = new Map();
  const intents = new Map();
  const { stripe, createCalls } = fakeStripe({ checkouts, intents });
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false, origin: prepaid.origin, rates: [],
    prepaid: { ...prepaid, enabled: false } };
  const handler = createBillingHandler({ config, sites: [], store, stripe,
    env: { STRIPE_WEBHOOK_SECRET: 'whsec_fixture' },
    notifyOperator: async (subject, text) => { alerts.push({ subject, text }); } });
  const request = await signedRequest(t, handler);

  // Completion while prepaid disabled: parked, refund requested, no grant.
  const guestA = await newGuest(store);
  const purchaseA = await prepareReady(store, guestA);
  checkouts.set(`cs_${purchaseA.id}`, checkoutFor(purchaseA, guestA));
  intents.set(`pi_${purchaseA.id}`, intentFor(purchaseA, guestA));
  const completion = { id: 'evt_disabled_complete', livemode: false,
    type: 'checkout.session.completed',
    data: { object: { id: `cs_${purchaseA.id}`,
      metadata: { probe_pack: purchaseA.id, probe_guest: guestA } } } };
  assert.equal((await request('/api/paid/webhook', { body: completion, signature: 'bad' })).status, 400);
  assert.equal(createCalls.length, 0);
  const parkedResponse = await request('/api/paid/webhook', { body: completion });
  assert.equal(parkedResponse.status, 200);
  let row = await purchaseRow(db, purchaseA.id);
  assert.equal(row.state, 'uncertain');
  assert.equal(row.review_reason, 'config_unavailable');
  assert.equal(row.refund_id, 're_1');
  assert.equal((await store.creditStatus(guestA)).balanceCredits, 0);
  assert.ok(alerts.some(alert => /pack parked/.test(alert.subject)));

  // charge.refunded while disabled closes the parked purchase.
  const refunded = { id: 'evt_disabled_refunded', livemode: false, type: 'charge.refunded',
    data: { object: { id: 'ch_a', payment_intent: `pi_${purchaseA.id}`, amount: 500,
      amount_refunded: 500 } } };
  assert.equal((await request('/api/paid/webhook', { body: refunded })).status, 200);
  row = await purchaseRow(db, purchaseA.id);
  assert.equal(row.state, 'refunded');
  assert.equal(row.refunded_cents, 500);

  // Granted purchase revokes amount-aware while disabled.
  const guestB = await newGuest(store);
  const { purchase: purchaseB } = await grantPack(store, guestB);
  const partial = { id: 'evt_disabled_partial', livemode: false, type: 'charge.refunded',
    data: { object: { id: 'ch_b', payment_intent: `pi_${purchaseB.id}`, amount: 500,
      amount_refunded: 250 } } };
  assert.equal((await request('/api/paid/webhook', { body: partial })).status, 200);
  assert.equal((await store.creditStatus(guestB)).balanceCredits, 25);
  assert.equal((await purchaseRow(db, purchaseB.id)).state, 'granted');
  const full = { ...partial, id: 'evt_disabled_full',
    data: { object: { ...partial.data.object, amount_refunded: 500 } } };
  assert.equal((await request('/api/paid/webhook', { body: full })).status, 200);
  assert.equal((await store.creditStatus(guestB)).balanceCredits, 0);
  assert.equal((await purchaseRow(db, purchaseB.id)).state, 'refunded');
  await reconciliation(db, guestB);
});

test('refund lifecycle: pending, failed, redelivery creates second refund with suffix and alert', async t => {
  const { db, store } = await fixtureDb(t);
  const alerts = [];
  const notify = async (subject, text) => { alerts.push({ subject, text }); };
  const guestId = await newGuest(store);
  const purchase = await prepareReady(store, guestId);
  await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=200 WHERE guest_id=$1', [guestId]);
  const checkout = checkoutFor(purchase, guestId);
  const intent = intentFor(purchase, guestId);
  const { stripe, refundsById, createCalls } = fakeStripe({
    checkouts: new Map([[checkout.id, checkout]]), intents: new Map([[intent.id, intent]]) });
  const completion = { id: 'evt_lifecycle_complete', livemode: false,
    type: 'checkout.session.completed',
    data: { object: { id: checkout.id, metadata: checkout.metadata } } };
  await processWebhook(store, stripe, completion, prepaid, { notify });
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].key, `probe-pack-cap-refund-${purchase.id}`);
  assert.equal((await purchaseRow(db, purchase.id)).refund_id, 're_1');
  assert.ok(alerts.some(alert => /pack parked/.test(alert.subject)));

  // The stored refund fails; the failure event retries under a new key.
  refundsById.get('re_1').status = 'failed';
  const failed = { id: 'evt_refund_failed', livemode: false, type: 'refund.failed',
    data: { object: { id: 're_1', payment_intent: intent.id, amount: 500, status: 'failed',
      metadata: { probe_pack: purchase.id } } } };
  await processWebhook(store, stripe, failed, prepaid, { notify });
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].key, `probe-pack-cap-refund-${purchase.id}-attempt-2`);
  assert.equal((await purchaseRow(db, purchase.id)).refund_id, 're_2');
  assert.ok(alerts.some(alert => /refund failed/i.test(alert.subject)));

  // Redelivering the same failure, and the completion, creates no third refund.
  await processWebhook(store, stripe, failed, prepaid, { notify });
  await processWebhook(store, stripe,
    { ...failed, id: 'evt_refund_updated', type: 'charge.refund.updated' }, prepaid, { notify });
  await processWebhook(store, stripe, completion, prepaid, { notify });
  assert.equal(createCalls.length, 2);

  // Partially refunded parked pack: auto-refund requests and verifies
  // only the remaining amount.
  const guest2 = await newGuest(store);
  const purchase2 = await prepareReady(store, guest2);
  const checkout2 = checkoutFor(purchase2, guest2);
  const intent2 = intentFor(purchase2, guest2,
    { latest_charge: { id: 'ch_2', amount: 500, amount_refunded: 200 } });
  const second = fakeStripe({ checkouts: new Map([[checkout2.id, checkout2]]),
    intents: new Map([[intent2.id, intent2]]) });
  await processWebhook(store, second.stripe,
    { id: 'evt_partial_park', livemode: false, type: 'checkout.session.completed',
      data: { object: { id: checkout2.id, metadata: checkout2.metadata } } },
    { ...prepaid, enabled: false }, { notify });
  assert.equal(second.createCalls.length, 1);
  assert.equal(second.createCalls[0].params.amount, 300);
  assert.equal((await purchaseRow(db, purchase2.id)).refund_id, 're_1');
});

test('amount-aware revoke: partial, dispute, shortfall, reservation cancel, dispute won re-grant', async t => {
  const { db, store } = await fixtureDb(t);
  const alerts = [];
  const notify = async (subject, text) => { alerts.push({ subject, text }); };
  const guestId = await newGuest(store);
  const { purchase, intent } = await grantPack(store, guestId);
  const settleKey = randomUUID();
  await store.reserveCredit(guestId, settleKey, 1, prepaid);
  await store.settleCredit(guestId, settleKey);
  const reserveKey = randomUUID();
  await store.reserveCredit(guestId, reserveKey, 2, prepaid);
  assert.deepEqual(await store.creditStatus(guestId),
    { balanceCredits: 47, reservedCredits: 2, consentVersion: PREPAID_CONSENT_VERSION, packPurchase: null });

  // Partial refund of half removes half the credits, stays granted.
  const partial = await store.revokePackCredits(
    { id: 'evt_partial_refund', type: 'charge.refunded' }, intent.id, 'refund', 250);
  assert.equal(partial.removedCredits, 25);
  assert.equal(partial.state, 'granted');
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 22);
  // Same event redelivered is a no-op.
  const duplicate = await store.revokePackCredits(
    { id: 'evt_partial_refund', type: 'charge.refunded' }, intent.id, 'refund', 250);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 22);

  // Dispute for the other half: balance first, then the open
  // reservation is cancelled; the settled credit is shortfall.
  const { stripe } = fakeStripe();
  const disputed = await processWebhook(store, stripe,
    { id: 'evt_dispute_created', livemode: false, type: 'charge.dispute.created',
      data: { object: { id: 'dp_1', payment_intent: intent.id, amount: 250 } } },
    prepaid, { notify });
  assert.equal(disputed.removedCredits, 24);
  assert.equal(disputed.cancelledReservationCredits, 2);
  assert.equal(disputed.shortfallCredits, 1);
  let row = await purchaseRow(db, purchase.id);
  assert.equal(row.shortfall_credits, 1);
  assert.equal(row.state, 'refunded');
  const reservation = (await db.query(
    'SELECT state FROM probe_billing.credit_reservations WHERE guest_id=$1 AND request_key=$2',
    [guestId, reserveKey])).rows[0];
  assert.equal(reservation.state, 'cancelled');
  const shortfallEntries = (await db.query(
    "SELECT credits FROM probe_billing.credit_entries WHERE guest_id=$1 AND kind='shortfall'",
    [guestId])).rows;
  assert.deepEqual(shortfallEntries.map(entry => entry.credits), [1]);
  assert.ok(alerts.some(alert => /shortfall/i.test(alert.subject)));
  await reconciliation(db, guestId);

  // Dispute won re-grants what was actually removed for it and
  // clears the shortfall; spent credits are not re-created.
  const won = await processWebhook(store, stripe,
    { id: 'evt_dispute_won', livemode: false, type: 'charge.dispute.closed',
      data: { object: { id: 'dp_1', payment_intent: intent.id, amount: 250, status: 'won' } } },
    prepaid, { notify });
  assert.equal(won.regrantedCredits, 24);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 24);
  row = await purchaseRow(db, purchase.id);
  assert.equal(row.shortfall_credits, 0);
  assert.equal(row.disputed_cents, 0);
  assert.equal(row.state, 'granted');
  await reconciliation(db, guestId);

  // Reserve everything, then revoke: reservations cancel, no shortfall.
  const guest2 = await newGuest(store);
  const second = await grantPack(store, guest2);
  const cancelledKey = randomUUID();
  await store.reserveCredit(guest2, cancelledKey, 50, prepaid);
  const revoked = await store.revokePackCredits(
    { id: 'evt_reserve_all_revoke', type: 'charge.refunded' }, second.intent.id, 'refund', 500);
  assert.equal(revoked.removedCredits, 50);
  assert.equal(revoked.shortfallCredits, 0);
  assert.deepEqual(await store.creditStatus(guest2),
    { balanceCredits: 0, reservedCredits: 0, consentVersion: PREPAID_CONSENT_VERSION, packPurchase: null });
  await assert.rejects(store.markCaptureDelivered(guest2, cancelledKey, 1), /reservation_not_open/);
  await assert.rejects(store.settleCapture(guest2, cancelledKey, 1), /reservation_not_open/);
  await reconciliation(db, guest2);

  // A partial revoke may trim a reservation, but F can still mark and
  // settle the charge that fits the remaining reserved credits.
  const guestTrimmed = await newGuest(store);
  const trimmedPack = await grantPack(store, guestTrimmed);
  const trimmedKey = randomUUID();
  await store.reserveCredit(guestTrimmed, trimmedKey, 2, prepaid, { costClass: 'hard' });
  const trimmed = await store.revokePackCredits(
    { id: 'evt_trimmed_reserve', type: 'charge.refunded' }, trimmedPack.intent.id, 'refund', 490);
  assert.equal(trimmed.cancelledReservationCredits, 1);
  await store.markCaptureDelivered(guestTrimmed, trimmedKey, 1);
  await store.settleCapture(guestTrimmed, trimmedKey, 1);
  assert.deepEqual(await store.creditStatus(guestTrimmed),
    { balanceCredits: 0, reservedCredits: 0, consentVersion: PREPAID_CONSENT_VERSION, packPurchase: null });
  await reconciliation(db, guestTrimmed);

  // Proportional floor: floor(50 x 333 / 500) = 33.
  const guest3 = await newGuest(store);
  const third = await grantPack(store, guest3);
  const floored = await store.revokePackCredits(
    { id: 'evt_floor_refund', type: 'charge.refunded' }, third.intent.id, 'refund', 333);
  assert.equal(floored.removedCredits, 33);
  assert.equal((await store.creditStatus(guest3)).balanceCredits, 17);
  await reconciliation(db, guest3);
});

test('velocity for all guests, per-IP limit, config bound, concurrent and stranded prepare', async t => {
  const { db, store } = await fixtureDb(t);
  // Old guest: velocity still applies, counting expired packs.
  const oldGuest = await newGuest(store);
  await db.query("UPDATE probe_billing.guests SET created_at=now()-interval '3 days' WHERE id=$1", [oldGuest]);
  for (let i = 0; i < 2; i++) {
    const purchase = await store.preparePackPurchase(oldGuest, prepaid, null, { country: 'AU' });
    await db.query("UPDATE probe_billing.credit_purchases SET state='expired' WHERE id=$1", [purchase.id]);
  }
  await assert.rejects(store.preparePackPurchase(oldGuest, prepaid, null, { country: 'AU' }), /pack_velocity_limit/);

  // Per-IP pack-start limit across guests.
  const ipHash = hashOf('203.0.113.7');
  for (let i = 0; i < 2; i++) {
    const guestId = await newGuest(store);
    const purchase = await store.preparePackPurchase(guestId, prepaid, ipHash, { country: 'AU' });
    assert.equal(purchase.start_ip_hash, ipHash);
    await db.query("UPDATE probe_billing.credit_purchases SET state='expired' WHERE id=$1", [purchase.id]);
  }
  const blockedGuest = await newGuest(store);
  await assert.rejects(store.preparePackPurchase(blockedGuest, prepaid, ipHash, { country: 'AU' }),
    /pack_velocity_limit/);
  const otherIp = await store.preparePackPurchase(blockedGuest, prepaid, hashOf('203.0.113.8'), { country: 'AU' });
  assert.ok(otherIp.id);

  // Concurrent prepare returns one purchase; creating/uncertain is
  // returned for idempotent Checkout re-creation with the same key.
  const guestId = await newGuest(store);
  const [first, second] = await Promise.all([
    store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' }), store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' })]);
  assert.equal(first.id, second.id);
  const rows = (await db.query(
    'SELECT count(*)::int AS count FROM probe_billing.credit_purchases WHERE guest_id=$1',
    [guestId])).rows[0];
  assert.equal(rows.count, 1);
  await store.packUncertain(first.id);
  const stranded = await store.preparePackPurchase(guestId, prepaid, null, { country: 'AU' });
  assert.equal(stranded.id, first.id);
  assert.equal(stranded.state, 'uncertain');
  const checkoutKeys = [];
  const stripe = {
    accounts: { retrieve: async () => ({ country: 'AU', default_currency: 'aud' }) },
    paymentMethodConfigurations: { list: async () => ({ has_more: false, data: [{
      id: 'pmc_fixture', name: 'PROBE sandbox card-only setup v1', active: true, livemode: false,
      card: { available: true, display_preference: { value: 'on' } },
      link: { display_preference: { value: 'off' } } }] }) },
    checkout: { sessions: { create: async (params, opts) => {
      assert.equal(params.billing_address_collection, 'required');
      checkoutKeys.push(opts.idempotencyKey);
      return { id: `cs_${first.id}`, livemode: false, url: 'https://checkout.stripe.com/x' };
    } } },
  };
  const url = await startPackPurchase(store, stripe, guestId, prepaid, null, { country: 'AU' });
  assert.equal(url, 'https://checkout.stripe.com/x');
  assert.deepEqual(checkoutKeys, [`probe-pack-checkout-${first.id}`]);
  assert.equal((await purchaseRow(db, first.id)).state, 'ready');

  // Config bound: more than 5 packs per 24 hours disables prepaid.
  const directory = path.join(__dirname, '..', 'billing-private', `fixture-${randomUUID()}`);
  await fs.mkdir(directory, { recursive: true });
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const ratePath = path.join(directory, 'rates.json');
  const sites = require('../sites.json').filter(site => site.sourceId === 'quora');
  const sources = sites.map(site => ({ sourceId: site.sourceId, mode: 'http',
    hosts: [new URL(site.url.replaceAll('{}', 'probe')).hostname],
    supplierMicros: 5000, marginMicros: 25000 }));
  const env = { NODE_ENV: 'test', PROBE_ENVIRONMENT: 'staging', PROBE_STAGING: '1',
    PAID_PREPAID_ENABLED: '1', STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', DATABASE_URL: 'postgres://fixture',
    PAID_ORIGIN: 'https://probe-staging.onrender.com', TURNSTILE_SECRET: 'fixture',
    RESEND_API_KEY: 'fixture', RESEND_FROM: 'probe@example.test',
    RESEND_TO: 'operator@example.test', PAID_PREPAID_MIGRATIONS_VERIFIED: '1',
    TURNSTILE_HOSTNAMES: 'probe-staging.onrender.com', PAID_RATE_CONFIG_PATH: ratePath,
    ZYTE_API_KEY: 'fixture' };
  await fs.writeFile(ratePath, JSON.stringify({ prepaidCreditsPerPack: 100,
    prepaidCapMode: 'balance', prepaidNewGuestMaxPacks24h: 6, sources }));
  assert.equal(loadPrepaidConfig(env, true, sites).enabled, false);
  await fs.writeFile(ratePath, JSON.stringify({ prepaidCreditsPerPack: 100,
    prepaidCapMode: 'balance', prepaidNewGuestMaxPacks24h: 5, sources }));
  const loaded = loadPrepaidConfig(env, true, sites);
  assert.equal(loaded.enabled, true);
  assert.equal(loaded.newGuestMaxPacks24h, 5);
});

test('terminal duplicates no-op, expired paid parks, cap race refunds exactly once and reconciles', async t => {
  const { db, store } = await fixtureDb(t);
  const alerts = [];
  const notify = async (subject, text) => { alerts.push({ subject, text }); };

  // Refunded purchase receiving a late completion: 200-style no-op.
  const guestId = await newGuest(store);
  const granted = await grantPack(store, guestId);
  await store.revokePackCredits(
    { id: 'evt_terminal_refund', type: 'charge.refunded' }, granted.intent.id, 'refund', 500);
  const terminalFake = fakeStripe({
    checkouts: new Map([[granted.checkout.id, granted.checkout]]),
    intents: new Map([[granted.intent.id, granted.intent]]) });
  const late = await processWebhook(store, terminalFake.stripe,
    { id: 'evt_late_completion', livemode: false, type: 'checkout.session.completed',
      data: { object: { id: granted.checkout.id, metadata: granted.checkout.metadata } } },
    prepaid, { notify });
  assert.equal(late.terminal, true);
  assert.equal(terminalFake.createCalls.length, 0);
  assert.equal((await store.creditStatus(guestId)).balanceCredits, 0);

  // Expired checkout that was paid late parks and auto-refunds.
  const guest2 = await newGuest(store);
  const purchase2 = await prepareReady(store, guest2);
  const checkout2 = checkoutFor(purchase2, guest2);
  await store.expirePack({ id: 'evt_expired_2', type: 'checkout.session.expired' }, checkout2);
  assert.equal((await purchaseRow(db, purchase2.id)).state, 'expired');
  const expiredFake = fakeStripe({ checkouts: new Map([[checkout2.id, checkout2]]),
    intents: new Map([[`pi_${purchase2.id}`, intentFor(purchase2, guest2)]]) });
  const parked = await processWebhook(store, expiredFake.stripe,
    { id: 'evt_expired_paid', livemode: false, type: 'checkout.session.completed',
      data: { object: { id: checkout2.id, metadata: checkout2.metadata } } },
    prepaid, { notify });
  assert.equal(parked.parked, true);
  assert.equal(parked.parkReason, 'expired_paid');
  assert.equal(expiredFake.createCalls.length, 1);
  assert.equal((await purchaseRow(db, purchase2.id)).state, 'uncertain');

  // Cap race: concurrent duplicate completions park once, refund
  // exactly once, and the ledger reconciles exactly.
  const guest3 = await newGuest(store);
  const first = await grantPack(store, guest3);
  const settleKey = randomUUID();
  await store.reserveCredit(guest3, settleKey, 1, prepaid);
  await store.settleCredit(guest3, settleKey);
  await store.reserveCredit(guest3, randomUUID(), 2, prepaid);
  const purchase3 = await prepareReady(store, guest3);
  // Balance rises between Checkout creation and the webhook.
  await db.query('UPDATE probe_billing.credit_accounts SET balance_credits=100 WHERE guest_id=$1', [guest3]);
  await db.query(`INSERT INTO probe_billing.credit_entries(guest_id,kind,credits,purchase_id)
    VALUES($1,'grant',53,$2)`, [guest3, first.purchase.id]);
  const checkout3 = checkoutFor(purchase3, guest3);
  const intent3 = intentFor(purchase3, guest3);
  const raceFake = fakeStripe({ checkouts: new Map([[checkout3.id, checkout3]]),
    intents: new Map([[intent3.id, intent3]]) });
  const raceEvent = id => ({ id, livemode: false, type: 'checkout.session.completed',
    data: { object: { id: checkout3.id, metadata: checkout3.metadata } } });
  const results = await Promise.all([
    processWebhook(store, raceFake.stripe, raceEvent('evt_race_1'), prepaid, { notify }),
    processWebhook(store, raceFake.stripe, raceEvent('evt_race_2'), prepaid, { notify }),
  ]);
  assert.equal(results.filter(result => result.newlyParked).length, 1);
  assert.equal(new Set(raceFake.createCalls.map(call => call.key)).size, 1);
  assert.equal(raceFake.refundsByKey.size, 1);
  assert.equal(alerts.filter(alert => /pack parked/.test(alert.subject) &&
    alert.text.includes(purchase3.id)).length, 1);
  await reconciliation(db, guest3);
  const closed = await store.revokePackCredits(
    { id: 'evt_race_refunded', type: 'charge.refunded' }, intent3.id, 'refund', 500);
  assert.equal(closed.parkedClosed, true);
  assert.equal(raceFake.refundsByKey.size, 1);
  await reconciliation(db, guest3);
});

test('sweep dry-run changes nothing, apply expires stale and retries parked with alerts', async t => {
  const { db, store } = await fixtureDb(t);
  const alerts = [];
  const notify = async (subject, text) => { alerts.push({ subject, text }); };
  const staleGuest = await newGuest(store);
  const stale = await prepareReady(store, staleGuest);
  await db.query("UPDATE probe_billing.credit_purchases SET created_at=now()-interval '26 hours' WHERE id=$1",
    [stale.id]);
  const parkedGuest = await newGuest(store);
  const parkedPurchase = await prepareReady(store, parkedGuest);
  const parkedResult = await store.grantPack(
    { id: 'evt_sweep_park', type: 'checkout.session.completed' },
    checkoutFor(parkedPurchase, parkedGuest), intentFor(parkedPurchase, parkedGuest),
    { ...prepaid, enabled: false });
  assert.equal(parkedResult.parked, true);
  await db.query("UPDATE probe_billing.credit_purchases SET parked_at=now()-interval '2 hours' WHERE id=$1",
    [parkedPurchase.id]);

  const intent = intentFor(parkedPurchase, parkedGuest);
  const staleCheckout = { ...checkoutFor(stale, staleGuest), status: 'complete', payment_status: 'unpaid' };
  const { stripe, createCalls } = fakeStripe({ intents: new Map([[intent.id, intent]]),
    checkouts: new Map([[staleCheckout.id, staleCheckout]]) });
  const dry = await sweepPacks({ store, stripe, prepaid, notify });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.staleOpen, [stale.id]);
  assert.deepEqual(dry.parked, [parkedPurchase.id]);
  assert.equal((await purchaseRow(db, stale.id)).state, 'ready');
  assert.equal((await purchaseRow(db, parkedPurchase.id)).refund_id, null);
  assert.equal(createCalls.length, 0);
  assert.equal(alerts.length, 0);

  const waiting = await sweepPacks({ store, stripe, prepaid, notify, apply: true });
  assert.deepEqual(waiting.expired, []);
  assert.equal((await purchaseRow(db, stale.id)).state, 'ready');
  staleCheckout.status = 'open';
  assert.deepEqual((await sweepPacks({ store, stripe, prepaid, notify, apply: true })).expired, []);
  staleCheckout.status = 'expired';
  const applied = await sweepPacks({ store, stripe, prepaid, notify, apply: true });
  assert.deepEqual(applied.expired, [stale.id]);
  assert.deepEqual(applied.refundRetried, [parkedPurchase.id]);
  assert.deepEqual(applied.failed, []);
  assert.equal((await purchaseRow(db, stale.id)).state, 'expired');
  assert.equal((await purchaseRow(db, parkedPurchase.id)).refund_id, 're_1');
  assert.ok(alerts.some(alert => /stale pack/.test(alert.subject)));
  assert.equal(alerts.filter(alert => /parked pack refund retried/.test(alert.subject)).length, 0);

  const unknownGuest = await newGuest(store);
  const unknown = await store.preparePackPurchase(unknownGuest, prepaid, null, { country: 'AU' });
  await db.query("UPDATE probe_billing.credit_purchases SET created_at=now()-interval '26 hours' WHERE id=$1", [unknown.id]);
  assert.deepEqual((await sweepPacks({ store, stripe, prepaid, notify, apply: true })).expired, []);
  assert.equal((await purchaseRow(db, unknown.id)).state, 'creating');
});

test('pack purchase refuses unless operator mail is configured', async t => {
  const token = 'a'.repeat(43);
  let prepareCalls = 0;
  let preparedIpHash = null;
  const stripe = { checkout: { sessions: { async retrieve(id) {
    return { id, livemode: false, mode: 'payment', status: 'open', billing_address_collection: 'required',
      url: purchase.checkout_url,
      metadata: { probe_pack: purchase.id, probe_guest: purchase.guest_id, probe_credits: '50' } };
  } } } };
  let purchase;
  const store = {
    async authenticate() {
      return { id: 'guest-1', currency: 'usd', csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' };
    },
    async preparePackPurchase(guestId, config, ipHash) {
      prepareCalls++;
      preparedIpHash = ipHash;
      purchase = { id: randomUUID(), guest_id: guestId, state: 'ready', checkout_id: 'cs_fixture',
        checkout_url: 'https://checkout.stripe.com/x', credits: 50, amount_cents: 500, selected_country: 'AU' };
      return purchase;
    },
  };
  const config = { staging: true, identity: TEST_IDENTITY, enabled: false,
    origin: prepaid.origin, rates: [], prepaid };
  const body = { consent: true, consentVersion: PREPAID_CONSENT_VERSION,
    termsRevision: PREPAID_TERMS_REVISION, cfToken: 'fixture', country: 'AU' };
  const headers = { Origin: prepaid.origin, Cookie: `${COOKIE}=${token}`,
    'X-Probe-CSRF': csrfFor(token) };

  const refused = await signedRequest(t,
    createBillingHandler({ config, sites: [], store, stripe: {}, env: {} }));
  const refusedResponse = await refused('/api/paid/pack', { body, headers });
  assert.equal(refusedResponse.status, 503);
  assert.equal(refusedResponse.body.error, 'operator_alerts_unavailable');
  assert.equal(prepareCalls, 0);

  const allowed = await signedRequest(t, createBillingHandler({ config, sites: [], store,
    stripe, env: {}, notifyOperator: async () => {}, verifyToken: async () => true }));
  const allowedResponse = await allowed('/api/paid/pack', { body, headers });
  assert.equal(allowedResponse.status, 200);
  assert.equal(allowedResponse.body.url, 'https://checkout.stripe.com/x');
  assert.equal(prepareCalls, 1);
  assert.match(preparedIpHash, /^[a-f0-9]{64}$/);
  const mismatch = await allowed('/api/paid/pack', { body: { ...body, country: 'US' }, headers });
  assert.equal(mismatch.status, 409);
  assert.deepEqual(mismatch.body, { error: 'pack_checkout_country_mismatch', originalCountry: 'AU' });
  const noCsrf = await allowed('/api/paid/pack', { body: { ...body, country: 'US' },
    headers: { Origin: prepaid.origin, Cookie: `${COOKIE}=${token}` } });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.originalCountry, undefined);
});

test('selected country is required and bound to the existing checkout before Stripe', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  for (const country of [undefined, '', 'au', 'GB', null, 42]) {
    await assert.rejects(store.preparePackPurchase(guest, prepaid, null, { country }),
      /invalid_billing_country/);
  }
  const purchase = await store.preparePackPurchase(guest, prepaid, null, { country: 'NZ' });
  assert.equal(purchase.selected_country, 'NZ');
  assert.equal((await store.preparePackPurchase(guest, prepaid, null, { country: 'NZ' })).id, purchase.id);
  let calls = 0;
  const stripe = { accounts: { retrieve: async () => { calls++; } } };
  await assert.rejects(startPackPurchase(store, stripe, guest, prepaid, null, { country: 'US' }),
    /pack_checkout_country_mismatch/);
  await db.query('UPDATE probe_billing.credit_purchases SET selected_country=NULL WHERE id=$1', [purchase.id]);
  await assert.rejects(startPackPurchase(store, stripe, guest, prepaid, null, { country: 'NZ' }),
    /pack_checkout_legacy_country/);
  assert.equal(calls, 0);
});

test('country conflict and legacy checkout stay blocked until verified expiry, then permit a new purchase', async t => {
  const { db, store } = await fixtureDb(t);
  for (const kind of ['country', 'null', 'address']) {
    const guest = await newGuest(store);
    const purchase = await prepareReady(store, guest);
    if (kind === 'null') await db.query('UPDATE probe_billing.credit_purchases SET selected_country=NULL WHERE id=$1', [purchase.id]);
    const checkout = { ...checkoutFor(purchase, guest), status: 'open', payment_status: 'unpaid',
      url: 'https://checkout.stripe.com/x', billing_address_collection: kind === 'address' ? 'auto' : 'required' };
    const { stripe } = fakeStripe({ checkouts: new Map([[checkout.id, checkout]]) });
    const country = kind === 'country' ? 'NZ' : 'AU';
    await assert.rejects(startPackPurchase(store, stripe, guest, prepaid, null, { country }),
      { publicCode: { country: 'pack_checkout_country_mismatch', null: 'pack_checkout_legacy_country',
        address: 'pack_checkout_legacy_address' }[kind] });
    assert.equal((await purchaseRow(db, purchase.id)).state, 'ready');
    checkout.status = 'expired';
    await processWebhook(store, stripe, { id: `evt_expire_${randomUUID()}`, livemode: false,
      type: 'checkout.session.expired', data: { object: { id: checkout.id, metadata: checkout.metadata } } }, prepaid);
    assert.equal((await purchaseRow(db, purchase.id)).state, 'expired');
    const retry = await store.preparePackPurchase(guest, prepaid, null, { country });
    assert.notEqual(retry.id, purchase.id);
    assert.equal(retry.selected_country, country);
  }
});

test('pack route rejects unlisted country before Stripe and kill switch takes precedence', async t => {
  const token = 'b'.repeat(43);
  let creates = 0;
  const store = { authenticate: async () => ({ id: 'guest', currency: 'usd',
    csrf_hash: hash(csrfFor(token)), recovery_code_hash: 'confirmed' }) };
  const stripe = { checkout: { sessions: { create: async () => { creates++; } } } };
  const config = { identity: TEST_IDENTITY, enabled: false, origin: prepaid.origin,
    rates: [], prepaid: { ...prepaid } };
  const request = await signedRequest(t, createBillingHandler({ config, store, stripe,
    notifyOperator: async () => {}, verifyToken: async () => true }));
  const headers = { Origin: prepaid.origin, Cookie: `${COOKIE}=${token}`, 'X-Probe-CSRF': csrfFor(token) };
  const body = { consent: true, consentVersion: PREPAID_CONSENT_VERSION, cfToken: 'fixture', country: 'GB' };
  const rejected = await request('/api/paid/pack', { body, headers });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, 'invalid_billing_country');
  config.prepaid.checkoutEnabled = false;
  const disabled = await request('/api/paid/pack', { body, headers });
  assert.equal(disabled.status, 503);
  assert.equal(disabled.body.error, 'checkout_disabled');
  assert.equal(creates, 0);
});

test('test-mode webhook grants each supported country after billing-country check', async t => {
  const { store } = await fixtureDb(t);
  for (const country of ['AU', 'NZ', 'US']) {
    const guest = await newGuest(store);
    const purchase = await store.preparePackPurchase(guest, prepaid, null, { country });
    const checkout = checkoutFor(purchase, guest);
    checkout.customer_details.address = { country, ...(country === 'US' ? { state: 'CA' } : {}) };
    const intent = intentFor(purchase, guest, { latest_charge: {
      billing_details: { address: { country, ...(country === 'US' ? { state: 'California' } : {}) } } } });
    const { stripe } = fakeStripe({ checkouts: new Map([[checkout.id, checkout]]),
      intents: new Map([[intent.id, intent]]) });
    const event = { id: `evt_happy_${country}`, livemode: false, type: 'checkout.session.completed',
      data: { object: { id: checkout.id, metadata: checkout.metadata } } };
    const result = await processWebhook(store, stripe, event, prepaid, { notify: async () => {} });
    assert.equal(result.granted, true, country);
    assert.equal((await store.creditStatus(guest)).balanceCredits, 50);
  }
});

test('address failures park and refund; US gross counts use customer-entered session state', async t => {
  const { db, store } = await fixtureDb(t);
  const cases = [
    { selected: 'AU', address: null },
    { selected: 'AU', address: { country: 'NZ' } },
    { selected: 'AU', address: { country: 'GB' } },
    { selected: 'US', address: { country: 'PR', state: 'CA' } },
    { selected: 'US', address: { country: 'GU', state: 'CA' } },
    { selected: 'AU', address: { country: 'NF', state: 'CA' } },
    { selected: 'AU', address: { country: 'AU' }, charge: { country: 'NZ' } },
    { selected: 'US', address: { country: 'US' } },
    { selected: 'US', address: { country: 'US', state: 'XX' } },
    { selected: 'US', address: { country: 'US', state: ['CA'] } },
    { selected: 'AU', address: { country: 'au' } },
    { selected: 'US', address: { country: 'US', state: 'ca' }, charge: { country: 'US', state: 'NV' }, counted: true },
    { selected: 'AU', address: { country: 'US', state: 'California' }, counted: true },
    { selected: null, address: { country: 'AU' } },
  ];
  const notices = [];
  for (const [index, item] of cases.entries()) {
    const guest = await newGuest(store);
    const purchase = await store.preparePackPurchase(guest, prepaid, null, { country: item.selected || 'AU' });
    if (!item.selected) await db.query('UPDATE probe_billing.credit_purchases SET selected_country=NULL WHERE id=$1', [purchase.id]);
    const checkout = checkoutFor(purchase, guest);
    checkout.customer_details = { address: item.address };
    const intent = intentFor(purchase, guest, item.charge
      ? { latest_charge: { billing_details: { address: item.charge } } } : {});
    const { stripe, createCalls, refundsById } = fakeStripe({
      checkouts: new Map([[checkout.id, checkout]]), intents: new Map([[intent.id, intent]]) });
    const event = { id: `evt_address_${index}`, livemode: false, type: 'checkout.session.completed',
      data: { object: { id: checkout.id, metadata: checkout.metadata } } };
    const result = await processWebhook(store, stripe, event, prepaid,
      { notify: async (subject, text) => notices.push({ subject, text }) });
    assert.equal(result.parkReason, 'billing_address_invalid');
    assert.equal(result.capExceeded, false);
    assert.equal((await store.creditStatus(guest)).packPurchase.reviewReason, 'operator_review');
    assert.equal((await store.creditStatus(guest)).balanceCredits, 0);
    assert.equal((await purchaseRow(db, purchase.id)).billing_us_state, item.counted ? 'CA' : null);
    assert.equal(createCalls.length, 1);
    const retried = await processWebhook(store, stripe, event, prepaid, { notify: async () => {} });
    assert.equal(retried.capExceeded, false);
    assert.equal(createCalls.length, 1);
    if (index === 0) {
      refundsById.get('re_1').status = 'failed';
      await processWebhook(store, stripe, { id: 'evt_address_refund_failed', livemode: false,
        type: 'refund.failed', data: { object: { id: 're_1', status: 'failed',
          payment_intent: intent.id } } }, prepaid, { notify: async () => {} });
      assert.equal(createCalls.length, 2);
      assert.notEqual(createCalls[0].key, createCalls[1].key);
      await db.query("UPDATE probe_billing.credit_purchases SET parked_at=now()-interval '2 hours' WHERE id=$1", [purchase.id]);
      const swept = await sweepPacks({ store, stripe, prepaid, apply: true, notify: async () => {} });
      assert.ok(swept.refundRetried.includes(purchase.id));
      assert.equal(createCalls.length, 2);
      await store.revokePackCredits({ id: 'evt_address_refunded', type: 'charge.refunded' },
        intent.id, 'refund', 500);
      const status = (await store.creditStatus(guest)).packPurchase;
      assert.equal(status.state, 'refunded');
      assert.equal(status.reviewReason, 'operator_review');
      assert.match(status.message, /refund may be pending or completed/i);
      assert.doesNotMatch(JSON.stringify(status), /billing_address_invalid/);
      assert.notEqual((await store.preparePackPurchase(guest, prepaid, null, { country: 'AU' })).id, purchase.id);
    }
  }
  assert.equal(notices.filter(x => x.text.includes('reason=billing_address_invalid')).length, cases.length);
  assert.ok(notices.some(x => x.subject === 'PROBE state sales monitoring incomplete'));
  assert.deepEqual(await store.usStateSalesCounts(), [{ state: 'CA', count: 2 }]);
});

test('foreign region is never counted as a US billing state', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  const purchase = await prepareReady(store, guest);
  const checkout = checkoutFor(purchase, guest);
  checkout.customer_details.address.state = 'CA';
  const result = await store.grantPack({ id: 'evt_foreign_region', type: 'checkout.session.completed' },
    checkout, intentFor(purchase, guest), prepaid);
  assert.equal(result.granted, true);
  assert.equal((await purchaseRow(db, purchase.id)).billing_us_state, null);
});

test('unpaid completion waits for asynchronous success without grant or refund', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  const purchase = await prepareReady(store, guest);
  const checkout = checkoutFor(purchase, guest);
  checkout.payment_status = 'unpaid';
  const intent = intentFor(purchase, guest);
  const { stripe, createCalls } = fakeStripe({ checkouts: new Map([[checkout.id, checkout]]),
    intents: new Map([[intent.id, intent]]) });
  const event = { id: 'evt_unpaid', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: checkout.id, metadata: checkout.metadata } } };
  assert.deepEqual(await processWebhook(store, stripe, event, prepaid), { awaitingPayment: true });
  assert.equal((await purchaseRow(db, purchase.id)).state, 'ready');
  assert.equal(createCalls.length, 0);
  checkout.payment_status = 'paid';
  assert.equal((await processWebhook(store, stripe, { ...event, id: 'evt_async',
    type: 'checkout.session.async_payment_succeeded' }, prepaid)).granted, true);
});

test('incomplete state monitoring alerts once per purchase across retries and concurrent redeliveries', async t => {
  const { db, store } = await fixtureDb(t);
  const checkouts = new Map();
  const intents = new Map();
  const { stripe, createCalls } = fakeStripe({ checkouts, intents });
  const notices = [];
  const notify = async (subject, text) => notices.push({ subject, text });
  const purchaseFor = async () => {
    const guest = await newGuest(store);
    const purchase = await prepareReady(store, guest);
    const checkout = checkoutFor(purchase, guest);
    checkout.customer_details.address = null;
    const intent = intentFor(purchase, guest);
    checkouts.set(checkout.id, checkout);
    intents.set(intent.id, intent);
    return { purchase, checkout, intent,
      event: { id: `evt_${purchase.id}`, livemode: false, type: 'checkout.session.completed',
        data: { object: { id: checkout.id, metadata: checkout.metadata } } } };
  };
  const first = await purchaseFor();
  const createRefund = stripe.refunds.create;
  let fail = true;
  stripe.refunds.create = async (...args) => {
    if (fail) { fail = false; throw new Error('temporary refund failure'); }
    return createRefund(...args);
  };
  await assert.rejects(processWebhook(store, stripe, first.event, prepaid, { notify }), /cap_refund_failed/);
  const firstRow = await purchaseRow(db, first.purchase.id);
  assert.equal(firstRow.state_monitoring_alerted_at, null);
  assert.ok(firstRow.state_monitoring_alert_pending_at);
  await Promise.all([
    processWebhook(store, stripe, first.event, prepaid, { notify }),
    processWebhook(store, stripe, { ...first.event, id: 'evt_distinct_redelivery' }, prepaid, { notify }),
  ]);
  assert.ok((await purchaseRow(db, first.purchase.id)).state_monitoring_alerted_at);
  assert.ok(createCalls.length >= 1);
  assert.equal(new Set(createCalls.map(call => call.key)).size, 1);
  await store.revokePackCredits({ id: 'evt_monitoring_refunded', type: 'charge.refunded' },
    first.intent.id, 'refund', 500);
  await processWebhook(store, stripe, first.event, prepaid, { notify });
  const second = await purchaseFor();
  await Promise.all([
    processWebhook(store, stripe, second.event, prepaid, { notify }),
    processWebhook(store, stripe, { ...second.event, id: 'evt_concurrent_redelivery' }, prepaid, { notify }),
  ]);
  const alerts = notices.filter(notice => notice.subject === 'PROBE state sales monitoring incomplete');
  assert.equal(alerts.length, 2);
  assert.ok(alerts.some(alert => alert.text.includes(first.purchase.id)));
  assert.ok(alerts.some(alert => alert.text.includes(second.purchase.id)));
});

test('failed state-monitoring delivery stays pending, does not block refund, and retries from sweep', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  const purchase = await prepareReady(store, guest);
  const checkout = checkoutFor(purchase, guest);
  checkout.customer_details.address = null;
  const intent = intentFor(purchase, guest);
  const checkouts = new Map([[checkout.id, checkout]]);
  const intents = new Map([[intent.id, intent]]);
  const { stripe, createCalls } = fakeStripe({
    checkouts, intents });
  const event = { id: 'evt_alert_mail_failure', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: checkout.id, metadata: checkout.metadata } } };
  let attempts = 0;
  let fail = true;
  let holdDelivery = false;
  let signalDelivery;
  let finishDelivery;
  const deliveryStarted = new Promise(resolve => { signalDelivery = resolve; });
  const deliveryHold = new Promise(resolve => { finishDelivery = resolve; });
  const notify = async subject => {
    if (subject === 'PROBE state sales monitoring incomplete') {
      attempts++;
      if (fail) throw new Error('mail unavailable');
      if (holdDelivery) {
        signalDelivery();
        await deliveryHold;
      }
    }
  };
  const logs = [];
  const originalError = console.error;
  console.error = message => logs.push(message);
  try {
    await processWebhook(store, stripe, event, prepaid, { notify });
    const pending = await purchaseRow(db, purchase.id);
    assert.ok(pending.state_monitoring_alert_pending_at);
    assert.equal(pending.state_monitoring_alerted_at, null);
    assert.equal(pending.state_monitoring_alert_lease_until, null);
    assert.ok(pending.refund_id);
    assert.equal(createCalls.length, 1);
    fail = false;
    holdDelivery = true;
    const firstRetry = processWebhook(store, stripe, event, prepaid, { notify });
    await deliveryStarted;
    await processWebhook(store, stripe, { ...event, id: 'evt_alert_concurrent_redelivery' }, prepaid, { notify });
    assert.equal(attempts, 2);
    finishDelivery();
    await firstRetry;
    holdDelivery = false;
    const delivered = await purchaseRow(db, purchase.id);
    assert.equal(delivered.state_monitoring_alert_pending_at, null);
    assert.ok(delivered.state_monitoring_alerted_at);
    assert.equal(createCalls.length, 1);
    const next = await prepareReady(store, await newGuest(store));
    const nextCheckout = checkoutFor(next, next.guest_id);
    nextCheckout.customer_details.address = null;
    const nextIntent = intentFor(next, next.guest_id);
    checkouts.set(nextCheckout.id, nextCheckout);
    intents.set(nextIntent.id, nextIntent);
    const nextEvent = { id: 'evt_alert_sweep_retry', livemode: false, type: 'checkout.session.completed',
      data: { object: { id: nextCheckout.id, metadata: nextCheckout.metadata } } };
    fail = true;
    await processWebhook(store, stripe, nextEvent, prepaid, { notify });
    fail = false;
    const swept = await sweepPacks({ store, stripe, prepaid, apply: true, notify });
    assert.deepEqual(swept.stateMonitoringAlertRetried, [next.id]);
    assert.ok((await purchaseRow(db, next.id)).state_monitoring_alerted_at);
  } finally { console.error = originalError; }
  assert.equal(attempts, 4);
  assert.ok(logs.some(message => message.includes('ALERT_EMAIL_FAILED')));
  assert.equal(logs.filter(message => message.includes('ALERT incomplete billing')).length, 4);
});

test('US threshold counts each paid purchase by entered state once, including parked and refunded', async t => {
  const { db, store } = await fixtureDb(t);
  const seedGuest = await newGuest(store);
  await db.query(`INSERT INTO probe_billing.credit_purchases
    (id,guest_id,state,credits,amount_cents,consent_version,billing_us_state)
    SELECT gen_random_uuid(),$1,'refunded',50,500,'fixture','CA' FROM generate_series(1,149)`, [seedGuest]);
  const guests = await Promise.all([newGuest(store), newGuest(store)]);
  const purchases = await Promise.all(guests.map(guest =>
    store.preparePackPurchase(guest, prepaid, null, { country: 'US' })));
  const checkouts = purchases.map((purchase, i) => ({ ...checkoutFor(purchase, guests[i]),
    customer_details: { address: { country: 'US', state: 'California' } } }));
  const intents = purchases.map((purchase, i) => intentFor(purchase, guests[i]));
  const { stripe } = fakeStripe({ checkouts: new Map(checkouts.map(c => [c.id, c])),
    intents: new Map(intents.map(i => [i.id, i])) });
  const alerts = [];
  const events = checkouts.map((checkout, i) => ({ id: `evt_threshold_${i}`, livemode: false,
    type: 'checkout.session.completed', data: { object: { id: checkout.id, metadata: checkout.metadata } } }));
  const results = await Promise.all(events.map(event => processWebhook(store, stripe, event, prepaid,
    { notify: async (subject, text) => alerts.push({ subject, text }) })));
  assert.deepEqual(results.map(r => r.stateCount).sort(), [150, 151]);
  assert.equal(alerts.filter(a => a.subject.includes('state sales threshold')).length, 1);
  await processWebhook(store, stripe, events[0], prepaid,
    { notify: async (subject, text) => alerts.push({ subject, text }) });
  assert.equal(alerts.filter(a => a.subject.includes('state sales threshold')).length, 1);
  assert.deepEqual(await store.usStateSalesCounts(), [{ state: 'CA', count: 151 }]);
  await store.revokePackCredits({ id: 'evt_threshold_refund', type: 'charge.refunded' }, intents[0].id, 'refund', 500);
  assert.deepEqual(await store.usStateSalesCounts(), [{ state: 'CA', count: 151 }]);
  const dry = await sweepPacks({ store });
  assert.deepEqual(dry.usStateSales, [{ state: 'CA', count: 151 }]);
  assert.deepEqual(dry.stateSalesAlerts, [{ state: 'CA', count: 151 }]);
  const sweepAlerts = [];
  const logged = [];
  const originalError = console.error;
  console.error = message => logged.push(message);
  try {
    await sweepPacks({ store, stripe, prepaid, apply: true,
      notify: async (subject, text) => sweepAlerts.push({ subject, text }) });
  } finally { console.error = originalError; }
  assert.equal(sweepAlerts.filter(a => a.subject.includes('state sales threshold')).length, 0);
  assert.ok(logged.some(line => /ALERT state=CA cumulative_gross_count=151 threshold=150/.test(line)));
  const lateGuest = await newGuest(store);
  const latePurchase = await store.preparePackPurchase(lateGuest, prepaid, null, { country: 'US' });
  await db.query("UPDATE probe_billing.credit_purchases SET state='refunded' WHERE id=$1", [latePurchase.id]);
  const lateCheckout = checkoutFor(latePurchase, lateGuest);
  lateCheckout.customer_details.address = { country: 'US', state: 'CA' };
  const lateIntent = intentFor(latePurchase, lateGuest);
  const lateStripe = fakeStripe({ checkouts: new Map([[lateCheckout.id, lateCheckout]]),
    intents: new Map([[lateIntent.id, lateIntent]]) }).stripe;
  const lateEvent = { id: 'evt_late_count', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: lateCheckout.id, metadata: lateCheckout.metadata } } };
  assert.equal((await processWebhook(store, lateStripe, lateEvent, prepaid, { notify: async () => {} })).terminal, true);
  await processWebhook(store, lateStripe, lateEvent, prepaid, { notify: async () => {} });
  assert.deepEqual(await store.usStateSalesCounts(), [{ state: 'CA', count: 152 }]);
});

test('threshold alert survives a committed grant and failed delivery until sweep acknowledges it', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  const seedGuest = await newGuest(store);
  await db.query(`INSERT INTO probe_billing.credit_purchases
    (id,guest_id,state,credits,amount_cents,consent_version,billing_us_state)
    SELECT gen_random_uuid(),$1,'refunded',50,500,'fixture','NY' FROM generate_series(1,149)`, [seedGuest]);
  const purchase = await store.preparePackPurchase(guest, prepaid, null, { country: 'US' });
  const checkout = checkoutFor(purchase, guest);
  checkout.customer_details.address = { country: 'US', state: 'NY' };
  const intent = intentFor(purchase, guest);
  const event = { id: 'evt_crash_threshold', type: 'checkout.session.completed' };
  await store.grantPack(event, checkout, intent, prepaid);
  assert.deepEqual(await store.pendingPackOperatorAlerts(), [{ kind: 'state_threshold', target: 'NY' }]);
  const stripe = fakeStripe().stripe;
  await sweepPacks({ store, stripe, prepaid, apply: true, notify: async () => { throw Error('mail down'); } });
  assert.equal((await store.pendingPackOperatorAlerts()).length, 1);
  const notifications = [];
  await sweepPacks({ store, stripe, prepaid, apply: true,
    notify: async (subject, text) => notifications.push({ subject, text }) });
  assert.equal(notifications.filter(a => a.subject.includes('state sales threshold')).length, 1);
  assert.match(notifications[0].text, /customer-entered billing state/);
  assert.deepEqual(await store.pendingPackOperatorAlerts(), []);
  await store.grantPack(event, checkout, intent, prepaid);
  assert.deepEqual(await store.pendingPackOperatorAlerts(), []);
});

test('failed refund alert persists across email failure and is retried by sweep', async t => {
  const { db, store } = await fixtureDb(t);
  const guest = await newGuest(store);
  const purchase = await prepareReady(store, guest);
  const checkout = checkoutFor(purchase, guest);
  checkout.customer_details.address.country = 'GB';
  const intent = intentFor(purchase, guest);
  const { stripe } = fakeStripe({ checkouts: new Map([[checkout.id, checkout]]),
    intents: new Map([[intent.id, intent]]) });
  stripe.refunds.create = async () => { throw Error('stripe unavailable'); };
  const event = { id: 'evt_refund_alert', livemode: false, type: 'checkout.session.completed',
    data: { object: { id: checkout.id, metadata: checkout.metadata } } };
  await assert.rejects(processWebhook(store, stripe, event, prepaid,
    { notify: async () => { throw Error('mail down'); } }), /cap_refund_failed/);
  assert.deepEqual((await store.pendingPackOperatorAlerts()).filter(a => a.kind === 'refund_failure'),
    [{ kind: 'refund_failure', target: purchase.id }]);
  const alerts = [];
  await sweepPacks({ store, stripe, prepaid, apply: true,
    notify: async (subject, text) => alerts.push({ subject, text }) });
  assert.ok(alerts.some(a => a.subject.includes('automatic refund failed')));
  assert.equal((await db.query("SELECT sent_at IS NOT NULL AS sent FROM probe_billing.pack_operator_alerts WHERE kind='refund_failure' AND target=$1", [purchase.id])).rows[0].sent, true);
});
