'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { PrepaidStore } = require('../lib/billing/prepaid');

const hash = value => createHash('sha256').update(value).digest('hex');
const config = { enabled: true, creditsPerPack: 100, packPriceCents: 500,
  consentVersion: 'fixture', consentText: 'fixture', newGuestMaxPacks24h: 50, capMode: 'balance', capCents: 1200 };
const allowed = inviteHash => ({ inviteHash, admissionEnabled: true, country: 'AU' });

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const dir = path.join(__dirname, '..', 'migrations', 'billing');
  for (const file of (await fs.readdir(dir)).filter(f => /^\d+.*\.sql$/.test(f)).sort()) {
    await db.exec(await fs.readFile(path.join(dir, file), 'utf8'));
  }
  const queries = [];
  const query = async (sql, params) => {
    queries.push(sql);
    const result = await db.query(sql, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  let queue = Promise.resolve();
  const pool = { query, async connect() {
    let release;
    const previous = queue;
    queue = new Promise(resolve => { release = resolve; });
    await previous;
    return { query, release };
  } };
  const store = new PrepaidStore(pool);
  const guest = async () => {
    const id = randomUUID();
    await query('INSERT INTO probe_billing.guests(id,token_hash,csrf_hash) VALUES($1,$2,$3)',
      [id, hash(id), hash(randomUUID())]);
    return id;
  };
  const state = (id, value) => query(
    'UPDATE probe_billing.credit_purchases SET state=$2 WHERE id=$1', [id, value]);
  return { db, store, guest, state, queries };
}

test('invite claim is atomic, retryable after expiry, and consumed for terminal purchases', async t => {
  const { db, store, guest, state } = await fixture(t);
  const a = await guest();
  const b = await guest();
  const invite = hash('invite');
  const results = await Promise.allSettled([
    store.preparePackPurchase(a, config, null, allowed(invite)),
    store.preparePackPurchase(b, config, null, allowed(invite)),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.publicCode, 'invite_required');
  const purchase = results.find(r => r.status === 'fulfilled').value;
  const owner = purchase.guest_id;
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.credit_purchases')).rows[0].n, 1);
  assert.equal((await store.preparePackPurchase(owner, config, null, allowed(invite))).id, purchase.id);
  await state(purchase.id, 'expired');
  const retry = await store.preparePackPurchase(owner, config, null, allowed(invite));
  assert.notEqual(retry.id, purchase.id);
  assert.equal((await db.query('SELECT purchase_id FROM probe_billing.beta_invites')).rows[0].purchase_id, retry.id);
  await state(retry.id, 'refunded');
  await assert.rejects(store.preparePackPurchase(owner, { ...config, betaMaxPacksPerGuest: 1 },
    null, allowed(invite)), { publicCode: 'invite_required', status: 403 });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.credit_purchases')).rows[0].n, 2);
});

test('no invite row without invite; admission uses purchase history, not expired attempts', async t => {
  const { db, store, guest, state } = await fixture(t);
  const id = await guest();
  await assert.rejects(store.preparePackPurchase(id, config, null,
    { inviteHash: null, admissionEnabled: false, country: 'AU' }), { publicCode: 'prepaid_admission_closed', status: 503 });
  const first = await store.preparePackPurchase(id, config, null, allowed(null));
  assert.equal(await store.hasPackHistory(id), true);
  assert.equal((await store.preparePackPurchase(id, config, null,
    { inviteHash: null, admissionEnabled: false, country: 'AU' })).id, first.id);
  await state(first.id, 'expired');
  assert.equal(await store.hasPackHistory(id), false);
  await assert.rejects(store.preparePackPurchase(id, config, null,
    { inviteHash: null, admissionEnabled: false, country: 'AU' }), { publicCode: 'prepaid_admission_closed' });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.beta_invites')).rows[0].n, 0);
});

test('granted, refunded and disputed invite bindings cannot be reused, including with an open purchase', async t => {
  const { db, store, guest, state } = await fixture(t);
  for (const terminal of ['granted', 'refunded', 'disputed']) {
    const owner = await guest();
    const other = await guest();
    const invite = hash(terminal);
    const purchase = await store.preparePackPurchase(owner, config, null, allowed(invite));
    await state(purchase.id, terminal);
    await store.preparePackPurchase(other, config, null, allowed(null));
    for (const id of [owner, other]) {
      await assert.rejects(store.preparePackPurchase(id, config, null, allowed(invite)),
        { publicCode: 'invite_required', status: 403 });
    }
    assert.equal((await db.query('SELECT purchase_id FROM probe_billing.beta_invites WHERE invite_hash=$1',
      [invite])).rows[0].purchase_id, purchase.id);
  }
});

test('beta caps count refunded per guest but not globally; expired neither', async t => {
  const { db, store, guest, state, queries } = await fixture(t);
  const a = await guest();
  const b = await guest();
  const limits = { ...config, betaMaxPacksPerGuest: 1, betaMaxPacksTotal: 1 };
  const first = await store.preparePackPurchase(a, limits, null, allowed(null));
  await assert.rejects(store.preparePackPurchase(b, limits, null, allowed(hash('rollback'))),
    { publicCode: 'beta_pack_cap_reached', status: 403 });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.beta_invites')).rows[0].n, 0);
  await state(first.id, 'refunded');
  await assert.rejects(store.preparePackPurchase(a, limits, null, allowed(null)),
    { publicCode: 'beta_pack_cap_reached' });
  const second = await store.preparePackPurchase(b, limits, null, allowed(null));
  await state(second.id, 'expired');
  const replacement = await store.preparePackPurchase(b, limits, null, allowed(null));
  assert.notEqual(replacement.id, second.id);
  assert.ok(queries.some(sql => sql.includes('pg_advisory_xact_lock') && sql.includes('probe-paid-beta-pack-cap')));
});

test('global beta cap holds when different guests start concurrently', async t => {
  const { db, store, guest } = await fixture(t);
  const a = await guest();
  const b = await guest();
  const limits = { ...config, betaMaxPacksTotal: 1 };
  const results = await Promise.allSettled([
    store.preparePackPurchase(a, limits, null, allowed(null)),
    store.preparePackPurchase(b, limits, null, allowed(null)),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.publicCode, 'beta_pack_cap_reached');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM probe_billing.credit_purchases')).rows[0].n, 1);
});
