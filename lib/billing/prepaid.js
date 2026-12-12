'use strict';

// Prepaid credit ledger (Part A). Whole credits on the existing guest
// identity; no username, URL or source name is stored. Separate from
// the postpaid path: no saved payment method, no postpaid consent.

const { randomUUID } = require('node:crypto');
const { transaction } = require('./db');

function problem(code, status = 409) {
  const error = new Error(code);
  error.publicCode = code;
  error.status = status;
  return error;
}
async function lockGuest(client, id) {
  const row = (await client.query('SELECT * FROM probe_billing.guests WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!row) throw problem('session_required', 401);
  if (row.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
  return row;
}
async function lockAccount(client, guestId) {
  await client.query(`INSERT INTO probe_billing.credit_accounts(guest_id) VALUES($1)
    ON CONFLICT (guest_id) DO NOTHING`, [guestId]);
  return (await client.query('SELECT * FROM probe_billing.credit_accounts WHERE guest_id=$1 FOR UPDATE',
    [guestId])).rows[0];
}
async function entry(client, guestId, kind, credits, extra = {}) {
  await client.query(`INSERT INTO probe_billing.credit_entries
    (guest_id,kind,credits,request_key,purchase_id,stripe_event_id) VALUES($1,$2,$3,$4,$5,$6)`,
  [guestId, kind, credits, extra.requestKey || null, extra.purchaseId || null, extra.eventId || null]);
}

class PrepaidStore {
  constructor(pool) { this.pool = pool; }

  async creditStatus(guestId) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const account = await lockAccount(client, guestId);
      const open = (await client.query(`SELECT state,review_reason FROM probe_billing.credit_purchases
        WHERE guest_id=$1 AND state IN ('pending','creating','ready','uncertain')
        ORDER BY created_at DESC LIMIT 1`, [guestId])).rows[0];
      return { balanceCredits: account.balance_credits, reservedCredits: account.reserved_credits,
        consentVersion: account.consent_version,
        packPurchase: open ? { state: open.state, reviewReason: open.review_reason } : null };
    });
  }

  async preparePackPurchase(guestId, prepaid) {
    if (!prepaid?.enabled) throw problem('prepaid_disabled', 503);
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, guestId);
      if (guest.state === 'revoked') throw problem('spending_suspended', 403);
      const account = await lockAccount(client, guestId);
      const open = (await client.query(`SELECT * FROM probe_billing.credit_purchases
        WHERE guest_id=$1 AND state IN ('pending','creating','ready','uncertain')
        ORDER BY created_at DESC LIMIT 1`, [guestId])).rows[0];
      if (open) {
        if (open.state === 'ready' && Date.now() - new Date(open.created_at).getTime() < 23 * 3600000) return open;
        if (open.state === 'uncertain' && open.review_reason === 'cap_exceeded') {
          throw problem('pack_cap_exceeded_operator_review');
        }
        throw problem('pack_purchase_pending_operator_review');
      }
      // Velocity: new guests may only start a bounded number of packs in 24h.
      const guestAgeMs = Date.now() - new Date(guest.created_at).getTime();
      if (guestAgeMs < 24 * 3600000) {
        const recent = (await client.query(`SELECT count(*)::int AS count FROM probe_billing.credit_purchases
          WHERE guest_id=$1 AND created_at>now()-interval '24 hours'
          AND state IN ('granted','ready','creating','uncertain')`, [guestId])).rows[0].count;
        if (recent >= prepaid.newGuestMaxPacks24h) throw problem('pack_velocity_limit', 429);
      }
      // $12 accountless cap; what it limits is operator-configured
      // (decision 2), never guessed here.
      if (prepaid.capMode === 'balance') {
        const heldCents = Math.ceil(((account.balance_credits + account.reserved_credits) *
          prepaid.packPriceCents) / prepaid.creditsPerPack);
        if (heldCents + prepaid.packPriceCents > prepaid.capCents) throw problem('pack_cap_reached', 403);
      } else {
        const window = prepaid.capMode === 'period' ? "AND granted_at>now()-interval '30 days'" : '';
        const spent = (await client.query(`SELECT COALESCE(sum(amount_cents),0)::int AS cents
          FROM probe_billing.credit_purchases WHERE guest_id=$1 AND state='granted' ${window}`,
        [guestId])).rows[0].cents;
        if (spent + prepaid.packPriceCents > prepaid.capCents) throw problem('pack_cap_reached', 403);
      }
      const id = randomUUID();
      const purchase = (await client.query(`INSERT INTO probe_billing.credit_purchases
        (id,guest_id,state,credits,amount_cents,consent_version) VALUES($1,$2,'creating',$3,$4,$5) RETURNING *`,
      [id, guestId, prepaid.creditsPerPack, prepaid.packPriceCents, prepaid.consentVersion])).rows[0];
      await client.query(`UPDATE probe_billing.credit_accounts
        SET consent_version=$2,consent_at=now() WHERE guest_id=$1`, [guestId, prepaid.consentVersion]);
      return purchase;
    });
  }
  async packReady(id, checkout) {
    await this.pool.query(`UPDATE probe_billing.credit_purchases SET state='ready',checkout_id=$2,checkout_url=$3
      WHERE id=$1 AND state IN ('creating','uncertain') AND review_reason IS NULL`, [id, checkout.id, checkout.url]);
  }
  async packUncertain(id) {
    await this.pool.query("UPDATE probe_billing.credit_purchases SET state='uncertain' WHERE id=$1 AND state='creating'", [id]);
  }
  async packForCheckout(id) {
    return (await this.pool.query('SELECT * FROM probe_billing.credit_purchases WHERE id=$1', [id])).rows[0];
  }
  async expirePack(event, checkout) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.credit_purchases WHERE id=$1',
        [checkout.metadata.probe_pack])).rows[0];
      if (!found) throw problem('unowned_checkout', 400);
      await lockGuest(client, found.guest_id);
      const purchase = (await client.query('SELECT * FROM probe_billing.credit_purchases WHERE id=$1 FOR UPDATE',
        [checkout.metadata.probe_pack])).rows[0];
      if (checkout.metadata.probe_guest !== purchase.guest_id ||
          (purchase.checkout_id && purchase.checkout_id !== checkout.id)) {
        throw problem('pack_ownership_mismatch', 400);
      }
      await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.type, checkout.id]);
      await client.query(`UPDATE probe_billing.credit_purchases SET state='expired',checkout_url=NULL
        WHERE id=$1 AND state IN ('pending','creating','ready','uncertain') AND review_reason IS NULL`, [purchase.id]);
    });
  }
  // Credits are granted only here, from a verified webhook, once per
  // Stripe event and once per purchase.
  async grantPack(event, checkout, intent, prepaid) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.credit_purchases WHERE id=$1',
        [checkout.metadata.probe_pack])).rows[0];
      if (!found) throw problem('unowned_checkout', 400);
      await lockGuest(client, found.guest_id);
      const purchase = (await client.query('SELECT * FROM probe_billing.credit_purchases WHERE id=$1 FOR UPDATE',
        [checkout.metadata.probe_pack])).rows[0];
      if (checkout.metadata.probe_guest !== purchase.guest_id ||
          (purchase.checkout_id && purchase.checkout_id !== checkout.id) ||
          Number(purchase.amount_cents) !== checkout.amount_total ||
          Number(purchase.amount_cents) !== intent.amount ||
          checkout.metadata.probe_credits !== String(purchase.credits)) {
        throw problem('pack_ownership_mismatch', 400);
      }
      if (purchase.state === 'uncertain' && purchase.review_reason === 'cap_exceeded') {
        return { granted: false, capExceeded: true, parked: true, newlyParked: false,
          purchaseId: purchase.id, paymentIntentId: purchase.payment_intent_id,
          amountCents: Number(purchase.amount_cents), refundId: purchase.refund_id };
      }
      const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, checkout.id]);
      if (!inserted.rowCount || purchase.state === 'granted') return { granted: false };
      if (!['creating', 'ready', 'uncertain'].includes(purchase.state)) throw problem('pack_state_mismatch', 400);
      const account = await lockAccount(client, purchase.guest_id);
      // Webhook-time cap re-check, park, then automatic refund after commit.
      let capExceeded = !prepaid?.enabled;
      if (!capExceeded && prepaid.capMode === 'balance') {
        const heldCents = Math.ceil(((account.balance_credits + account.reserved_credits) *
          prepaid.packPriceCents) / prepaid.creditsPerPack);
        capExceeded = heldCents + Number(purchase.amount_cents) > prepaid.capCents;
      } else if (!capExceeded) {
        const window = prepaid.capMode === 'period' ? "AND granted_at>now()-interval '30 days'" : '';
        const spent = (await client.query(`SELECT COALESCE(sum(amount_cents),0)::int AS cents
          FROM probe_billing.credit_purchases WHERE guest_id=$1 AND state='granted' ${window}`,
        [purchase.guest_id])).rows[0].cents;
        capExceeded = spent + Number(purchase.amount_cents) > prepaid.capCents;
      }
      if (capExceeded) {
        await client.query(`UPDATE probe_billing.credit_purchases
          SET state='uncertain',review_reason='cap_exceeded',checkout_id=$2,payment_intent_id=$3,checkout_url=NULL
          WHERE id=$1`, [purchase.id, checkout.id, intent.id]);
        return { granted: false, capExceeded: true, parked: true, newlyParked: true,
          purchaseId: purchase.id, paymentIntentId: intent.id, refundId: purchase.refund_id,
          amountCents: Number(purchase.amount_cents),
          configUnavailable: !prepaid?.enabled };
      }
      await client.query('UPDATE probe_billing.credit_accounts SET balance_credits=balance_credits+$2 WHERE guest_id=$1',
        [purchase.guest_id, purchase.credits]);
      await client.query(`UPDATE probe_billing.credit_purchases
        SET state='granted',checkout_id=$2,payment_intent_id=$3,checkout_url=NULL,granted_at=now() WHERE id=$1`,
      [purchase.id, checkout.id, intent.id]);
      await entry(client, purchase.guest_id, 'grant', purchase.credits,
        { purchaseId: purchase.id, eventId: event.id });
      return { granted: true, balanceCredits: account.balance_credits + purchase.credits };
    });
  }
  async recordPackRefundAttempt(purchaseId) {
    const row = (await this.pool.query(`UPDATE probe_billing.credit_purchases
      SET refund_attempt_count=refund_attempt_count+1 WHERE id=$1
      RETURNING refund_attempt_count,refund_id`, [purchaseId])).rows[0];
    return row;
  }
  async recordPackRefund(purchaseId, refundId) {
    await this.pool.query(`UPDATE probe_billing.credit_purchases
      SET refund_id=COALESCE(refund_id,$2),
          refund_requested_at=COALESCE(refund_requested_at,now()) WHERE id=$1`,
    [purchaseId, refundId]);
  }
  // Stripe refunds and disputes remove the matching credits. Balance
  // never goes below zero; any already-spent shortfall is recorded by
  // the state change and the smaller revoke entry.
  async revokePackCredits(event, paymentIntentId, kind) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.credit_purchases WHERE payment_intent_id=$1',
        [paymentIntentId])).rows[0];
      if (!found) return { revoked: false };
      await lockGuest(client, found.guest_id);
      const purchase = (await client.query('SELECT * FROM probe_billing.credit_purchases WHERE payment_intent_id=$1 FOR UPDATE',
        [paymentIntentId])).rows[0];
      const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, paymentIntentId]);
      if (!inserted.rowCount) return { revoked: false };
      if (purchase.state === 'uncertain' && purchase.review_reason === 'cap_exceeded') {
        await client.query('UPDATE probe_billing.credit_purchases SET state=$2 WHERE id=$1',
          [purchase.id, kind === 'dispute' ? 'disputed' : 'refunded']);
        return { revoked: true, removedCredits: 0, shortfallCredits: 0, parkedClosed: true };
      }
      if (purchase.state !== 'granted') return { revoked: false };
      const account = await lockAccount(client, purchase.guest_id);
      const removed = Math.min(account.balance_credits, purchase.credits);
      if (removed > 0) {
        await client.query('UPDATE probe_billing.credit_accounts SET balance_credits=balance_credits-$2 WHERE guest_id=$1',
          [purchase.guest_id, removed]);
        await entry(client, purchase.guest_id, 'revoke', removed,
          { purchaseId: purchase.id, eventId: event.id });
      }
      await client.query('UPDATE probe_billing.credit_purchases SET state=$2 WHERE id=$1',
        [purchase.id, kind === 'dispute' ? 'disputed' : 'refunded']);
      return { revoked: true, removedCredits: removed, shortfallCredits: purchase.credits - removed };
    });
  }

  async reserveCredit(guestId, requestKey, credits, prepaid) {
    if (!prepaid?.enabled) throw problem('prepaid_disabled', 503);
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, guestId);
      if (guest.state === 'revoked') throw problem('spending_suspended', 403);
      const account = await lockAccount(client, guestId);
      if (account.consent_version !== prepaid.consentVersion) throw problem('prepaid_consent_required', 403);
      // A used request key is refused before any fetch, whatever the
      // target: it never charges twice and never re-runs for free.
      const used = (await client.query(`SELECT state FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey])).rows[0];
      if (used) throw problem('request_key_used');
      if (account.balance_credits < credits) throw problem('insufficient_credits', 402);
      await client.query(`UPDATE probe_billing.credit_accounts
        SET balance_credits=balance_credits-$2,reserved_credits=reserved_credits+$2 WHERE guest_id=$1`,
      [guestId, credits]);
      await client.query(`INSERT INTO probe_billing.credit_reservations(guest_id,request_key,credits,state)
        VALUES($1,$2,$3,'reserved')`, [guestId, requestKey, credits]);
      await entry(client, guestId, 'reserve', credits, { requestKey });
      return { balanceCredits: account.balance_credits - credits };
    });
  }
  // Refund part of an open reservation (tiered pricing: reserve 2,
  // refund 1 when the capture resolves as regular, settle the rest).
  async refundCreditPartial(guestId, requestKey, credits) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const account = await lockAccount(client, guestId);
      const reservation = (await client.query(`SELECT * FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2 FOR UPDATE`, [guestId, requestKey])).rows[0];
      if (!reservation || reservation.state !== 'reserved' || credits >= reservation.credits) {
        throw problem('reservation_not_open');
      }
      await client.query(`UPDATE probe_billing.credit_reservations SET credits=credits-$3
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey, credits]);
      await client.query(`UPDATE probe_billing.credit_accounts
        SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$2 WHERE guest_id=$1`,
      [guestId, credits]);
      await entry(client, guestId, 'refund', credits, { requestKey });
      return { balanceCredits: account.balance_credits + credits };
    });
  }
  async settleCredit(guestId, requestKey) { return this.resolveCredit(guestId, requestKey, 'settled'); }
  async refundCredit(guestId, requestKey) { return this.resolveCredit(guestId, requestKey, 'refunded'); }
  async resolveCredit(guestId, requestKey, outcome) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const account = await lockAccount(client, guestId);
      const reservation = (await client.query(`SELECT * FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2 FOR UPDATE`, [guestId, requestKey])).rows[0];
      if (!reservation || reservation.state !== 'reserved') throw problem('reservation_not_open');
      await client.query(`UPDATE probe_billing.credit_reservations SET state=$3,resolved_at=now()
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey, outcome]);
      if (outcome === 'settled') {
        await client.query('UPDATE probe_billing.credit_accounts SET reserved_credits=reserved_credits-$2 WHERE guest_id=$1',
          [guestId, reservation.credits]);
        await entry(client, guestId, 'settle', reservation.credits, { requestKey });
        return { balanceCredits: account.balance_credits };
      }
      await client.query(`UPDATE probe_billing.credit_accounts
        SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$2 WHERE guest_id=$1`,
      [guestId, reservation.credits]);
      await entry(client, guestId, 'refund', reservation.credits, { requestKey });
      return { balanceCredits: account.balance_credits + reservation.credits };
    });
  }
  // Reservations left open by a crash are released by recovery.
  async releaseStaleReservations(maxAgeMinutes = 15) {
    return transaction(this.pool, async client => {
      const stale = (await client.query(`SELECT guest_id,request_key,credits
        FROM probe_billing.credit_reservations
        WHERE state='reserved' AND created_at<now()-($1 || ' minutes')::interval
        ORDER BY guest_id,created_at FOR UPDATE`, [String(maxAgeMinutes)])).rows;
      for (const row of stale) {
        await lockGuest(client, row.guest_id);
        await lockAccount(client, row.guest_id);
        await client.query(`UPDATE probe_billing.credit_reservations SET state='released',resolved_at=now()
          WHERE guest_id=$1 AND request_key=$2 AND state='reserved'`, [row.guest_id, row.request_key]);
        await client.query(`UPDATE probe_billing.credit_accounts
          SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$2 WHERE guest_id=$1`,
        [row.guest_id, row.credits]);
        await entry(client, row.guest_id, 'release', row.credits, { requestKey: row.request_key });
      }
      return stale.length;
    });
  }
}

module.exports = { PrepaidStore, problem };
