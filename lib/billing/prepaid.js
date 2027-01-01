'use strict';

// Prepaid credit ledger (Part A). Whole credits on the existing guest
// identity; no username, URL or source name is stored. Separate from
// the postpaid path: no saved payment method, no postpaid consent.

const { randomUUID } = require('node:crypto');
const { transaction } = require('./db');
const { COUNTRIES, usState } = require('./billing-address');
const { PREPAID_TERMS_REVISION, prepaidConsentHash } = require('./config');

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
// Capture recycling limits (Brief F); defaults mirror
// PREPAID_CAPTURE_DEFAULTS in config.js for manually built configs.
function captureLimits(prepaid) {
  const capture = prepaid?.capture || {};
  return {
    failureBudgetPerDay: capture.failureBudgetPerDay ?? 10,
    zyteDailyCapPerGuest: capture.zyteDailyCapPerGuest ?? 50,
    zyteDailyCapGlobal: capture.zyteDailyCapGlobal ?? 500,
  };
}
async function refundedBilledCount(client, guestId) {
  return (await client.query(`SELECT count(*)::int AS count
    FROM probe_billing.credit_reservations
    WHERE guest_id=$1 AND provider_billed AND state='refunded'
      AND resolved_at>now()-interval '24 hours'`, [guestId])).rows[0].count;
}
async function entry(client, guestId, kind, credits, extra = {}) {
  await client.query(`INSERT INTO probe_billing.credit_entries
    (guest_id,kind,credits,request_key,purchase_id,stripe_event_id) VALUES($1,$2,$3,$4,$5,$6)`,
  [guestId, kind, credits, extra.requestKey || null, extra.purchaseId || null, extra.eventId || null]);
}
function isParked(purchase) {
  return purchase?.state === 'uncertain' && ['cap_exceeded', 'billing_address_invalid', 'expired_paid', 'config_unavailable'].includes(purchase.review_reason);
}
const VELOCITY_STATES = ['granted', 'ready', 'creating', 'uncertain', 'expired', 'refunded', 'disputed'];
const ADMISSION_STATES = ['creating', 'ready', 'uncertain', 'granted', 'refunded', 'disputed'];
const BETA_TOTAL_STATES = ['creating', 'ready', 'uncertain', 'granted', 'disputed'];

async function hasPackHistory(client, guestId) {
  return (await client.query(`SELECT EXISTS (
    SELECT 1 FROM probe_billing.credit_purchases WHERE guest_id=$1 AND state=ANY($2::text[])
  ) AS admitted`, [guestId, ADMISSION_STATES])).rows[0].admitted;
}

async function claimInvite(client, inviteHash, guestId, purchaseId) {
  if (inviteHash == null) return;
  if (typeof inviteHash !== 'string' || !/^[a-f0-9]{64}$/.test(inviteHash)) {
    throw problem('invite_required', 403);
  }
  const claimed = await client.query(`INSERT INTO probe_billing.beta_invites
    (invite_hash,guest_id,purchase_id) VALUES($1,$2,$3)
    ON CONFLICT (invite_hash) DO UPDATE SET purchase_id=EXCLUDED.purchase_id
    WHERE probe_billing.beta_invites.guest_id=EXCLUDED.guest_id
      AND NOT EXISTS (SELECT 1 FROM probe_billing.credit_purchases
        WHERE id=probe_billing.beta_invites.purchase_id
          AND state IN ('granted','refunded','disputed'))
    RETURNING invite_hash`, [inviteHash, guestId, purchaseId]);
  if (!claimed.rows.length) throw problem('invite_required', 403);
}

class PrepaidStore {
  constructor(pool) { this.pool = pool; }

  async hasPackHistory(guestId) {
    return hasPackHistory(this.pool, guestId);
  }

  async creditStatus(guestId) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const account = await lockAccount(client, guestId);
      const open = (await client.query(`SELECT state,review_reason FROM probe_billing.credit_purchases
        WHERE guest_id=$1 AND (state IN ('pending','creating','ready','uncertain')
          OR id=(SELECT id FROM probe_billing.credit_purchases WHERE guest_id=$1
            ORDER BY created_at DESC,id DESC LIMIT 1))
        ORDER BY (state IN ('pending','creating','ready','uncertain')) DESC,
          (review_reason IS NOT NULL) DESC,created_at DESC LIMIT 1`, [guestId])).rows[0];
      const visible = open && (['pending', 'creating', 'ready', 'uncertain'].includes(open.state) ||
        (open.review_reason && ['refunded', 'disputed'].includes(open.state)));
      return { balanceCredits: account.balance_credits, reservedCredits: account.reserved_credits,
        consentVersion: account.consent_version,
        packPurchase: visible ? { state: open.state, reviewReason: open.review_reason ? 'operator_review' : null,
          ...(open.review_reason ? { message: 'This purchase was not completed. If payment was taken, a refund may be pending or completed. Contact support if needed.' } : {}) } : null };
    });
  }

  async preparePackPurchase(guestId, prepaid, ipHash = null, options = {}) {
    if (!prepaid?.enabled) throw problem('prepaid_disabled', 503);
    if (!COUNTRIES.has(options.country)) throw problem('invalid_billing_country', 400);
    if (!prepaid.consentVersion || !prepaid.consentText) throw problem('prepaid_consent_required', 403);
    const consentHash = prepaidConsentHash(prepaid);
    const startIpHash = typeof ipHash === 'string' && /^[a-f0-9]{64}$/.test(ipHash) ? ipHash : null;
    return transaction(this.pool, async client => {
      if (prepaid.betaMaxPacksTotal != null) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('probe-paid-beta-pack-cap'))");
      }
      const guest = await lockGuest(client, guestId);
      if (guest.state === 'revoked') throw problem('spending_suspended', 403);
      if (options.admissionEnabled === false && !await hasPackHistory(client, guestId)) {
        throw problem('prepaid_admission_closed', 503);
      }
      // Any provisional claim rolls back if a later check fails.
      await claimInvite(client, options.inviteHash, guestId, null);
      const account = await lockAccount(client, guestId);
      const openRows = (await client.query(`SELECT * FROM probe_billing.credit_purchases
        WHERE guest_id=$1 AND state IN ('pending','creating','ready','uncertain')
        ORDER BY created_at DESC`, [guestId])).rows;
      // A parked purchase blocks new pack starts until its refund
      // closes it; the operator sweep retries a stale parked refund.
      if (openRows.some(isParked)) throw problem('pack_purchase_pending_operator_review');
      const open = openRows[0];
      if (open) {
        if (!COUNTRIES.has(open.selected_country)) throw problem('pack_checkout_legacy_country');
        if (open.selected_country !== options.country) {
          const error = problem('pack_checkout_country_mismatch');
          error.originalCountry = open.selected_country;
          throw error;
        }
        // A saved checkout keeps its original evidence. Missing or
        // superseded evidence is never rewritten or reused.
        if (open.consent_hash !== consentHash) throw problem('pack_purchase_pending_operator_review');
        if (open.state === 'ready') {
          if (Date.now() - new Date(open.created_at).getTime() < 23 * 3600000) {
            await claimInvite(client, options.inviteHash, guestId, open.id);
            return open;
          }
          throw problem('pack_purchase_pending_operator_review');
        }
        // Creating/uncertain/pending is returned, not stranded: the
        // caller re-creates Checkout with the same idempotency key
        // (probe-pack-checkout-<purchase id>), so a lost response
        // recovers the same session instead of a second purchase.
        await claimInvite(client, options.inviteHash, guestId, open.id);
        return open;
      }
      if (prepaid.betaMaxPacksPerGuest != null) {
        const count = (await client.query(`SELECT count(*)::int AS count
          FROM probe_billing.credit_purchases WHERE guest_id=$1 AND state=ANY($2::text[])`,
        [guestId, ADMISSION_STATES])).rows[0].count;
        if (count >= prepaid.betaMaxPacksPerGuest) throw problem('beta_pack_cap_reached', 403);
      }
      if (prepaid.betaMaxPacksTotal != null) {
        const count = (await client.query(`SELECT count(*)::int AS count
          FROM probe_billing.credit_purchases WHERE state=ANY($1::text[])`,
        [BETA_TOTAL_STATES])).rows[0].count;
        if (count >= prepaid.betaMaxPacksTotal) throw problem('beta_pack_cap_reached', 403);
      }
      // Velocity for every guest, rolling 24 hours, counting every
      // pack that consumed a start in the window, including expired,
      // refunded and disputed packs. The same bound applies per
      // hashed start IP across guests.
      const limit = prepaid.newGuestMaxPacks24h;
      const recent = (await client.query(`SELECT count(*)::int AS count FROM probe_billing.credit_purchases
        WHERE guest_id=$1 AND created_at>now()-interval '24 hours'
        AND state = ANY($2::text[])`, [guestId, VELOCITY_STATES])).rows[0].count;
      if (recent >= limit) throw problem('pack_velocity_limit', 429);
      if (startIpHash) {
        const recentIp = (await client.query(`SELECT count(*)::int AS count FROM probe_billing.credit_purchases
          WHERE start_ip_hash=$1 AND created_at>now()-interval '24 hours'
          AND state = ANY($2::text[])`, [startIpHash, VELOCITY_STATES])).rows[0].count;
        if (recentIp >= limit) throw problem('pack_velocity_limit', 429);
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
        (id,guest_id,state,credits,amount_cents,consent_version,start_ip_hash,selected_country,
          consent_hash,terms_revision,consented_at)
        VALUES($1,$2,'creating',$3,$4,$5,$6,$7,$8,$9,now()) RETURNING *`,
      [id, guestId, prepaid.creditsPerPack, prepaid.packPriceCents, prepaid.consentVersion, startIpHash,
        options.country, consentHash, PREPAID_TERMS_REVISION])).rows[0];
      await claimInvite(client, options.inviteHash, guestId, id);
      await client.query(`UPDATE probe_billing.credit_accounts
        SET consent_version=$2,consent_at=now() WHERE guest_id=$1`, [guestId, prepaid.consentVersion]);
      return purchase;
    });
  }
  async packReady(id, checkout) {
    await this.pool.query(`UPDATE probe_billing.credit_purchases SET state='ready',checkout_id=$2,checkout_url=$3
      WHERE id=$1 AND state IN ('pending','creating','uncertain') AND review_reason IS NULL`, [id, checkout.id, checkout.url]);
  }
  async packUncertain(id) {
    await this.pool.query("UPDATE probe_billing.credit_purchases SET state='uncertain' WHERE id=$1 AND state IN ('pending','creating') AND review_reason IS NULL", [id]);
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
  // Stripe event and once per purchase. A purchase that cannot be
  // granted (cap, prepaid disabled at webhook time, or an expired
  // checkout that was paid late) is parked for automatic refund; a
  // refunded/disputed purchase receiving a late completion is a
  // terminal no-op so Stripe stops redelivering it.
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
          (purchase.payment_intent_id && purchase.payment_intent_id !== intent.id) ||
          Number(purchase.amount_cents) !== checkout.amount_total ||
          Number(purchase.amount_cents) !== intent.amount ||
          checkout.metadata.probe_credits !== String(purchase.credits)) {
        throw problem('pack_ownership_mismatch', 400);
      }
      const address = checkout.customer_details?.address;
      const state = address?.country === 'US' ? usState(address.state) : null;
      const chargeAddress = typeof intent.latest_charge === 'object'
        ? intent.latest_charge?.billing_details?.address : null;
      const chargeCountry = chargeAddress?.country;
      const conflictingCountry = chargeCountry != null && chargeCountry !== '' &&
        chargeCountry !== address?.country;
      const conflictingState = address?.country === 'US' &&
        chargeAddress?.state != null && chargeAddress.state !== '' &&
        (!usState(chargeAddress.state) || usState(chargeAddress.state) !== state);
      let stateCount = null;
      if (state && !purchase.billing_us_state) {
        // Serialize the cross-guest threshold check with the durable count.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('probe-paid-us-state-count'))");
        await client.query(`UPDATE probe_billing.credit_purchases SET billing_us_state=$2
          WHERE id=$1 AND billing_us_state IS NULL`, [purchase.id, state]);
        stateCount = (await client.query(`SELECT count(*)::int AS count
          FROM probe_billing.credit_purchases WHERE billing_us_state=$1`, [state])).rows[0].count;
        if (stateCount >= 150) await client.query(`INSERT INTO probe_billing.pack_operator_alerts(kind,target)
          VALUES('state_threshold',$1) ON CONFLICT DO NOTHING`, [state]);
      }
      const stateMonitoringIncomplete = !COUNTRIES.has(address?.country) || (address?.country === 'US' && !state);
      if (stateMonitoringIncomplete && !purchase.state_monitoring_alerted_at &&
          !purchase.state_monitoring_alert_pending_at) {
        await client.query(`UPDATE probe_billing.credit_purchases
          SET state_monitoring_alert_pending_at=now() WHERE id=$1`, [purchase.id]);
      }
      const stateMonitoringAlertNeeded = stateMonitoringIncomplete &&
        !purchase.state_monitoring_alerted_at;
      const monitoring = { stateCount, billingUsState: state, stateMonitoringIncomplete, stateMonitoringAlertNeeded };
      const parkedResult = (newlyParked, reason = purchase.review_reason) => ({ granted: false, capExceeded: reason === 'cap_exceeded', parked: true, newlyParked,
        purchaseId: purchase.id, guestId: purchase.guest_id, paymentIntentId: intent.id,
        parkReason: reason, ...monitoring,
        amountCents: Number(purchase.amount_cents), refundId: purchase.refund_id,
        refundedCents: Number(purchase.refunded_cents || 0) });
      if (isParked(purchase)) return parkedResult(false);
      if (['refunded', 'disputed'].includes(purchase.state)) {
        await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.type, checkout.id]);
        return { granted: false, terminal: true, state: purchase.state, purchaseId: purchase.id, ...monitoring };
      }
      const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, checkout.id]);
      if (!inserted.rowCount || purchase.state === 'granted') {
        return { granted: false, duplicate: !inserted.rowCount, purchaseId: purchase.id, ...monitoring };
      }
      if (!['pending', 'creating', 'ready', 'uncertain', 'expired'].includes(purchase.state)) {
        throw problem('pack_state_mismatch', 400);
      }
      const account = await lockAccount(client, purchase.guest_id);
      // Webhook-time cap re-check, park, then automatic refund after
      // commit. Prepaid disabled at webhook time and expired-but-paid
      // take the same park-and-refund path: money taken is always
      // either granted or refunded, never stranded by a config gate.
      let parkReason = null;
      if (!COUNTRIES.has(purchase.selected_country) || address?.country !== purchase.selected_country ||
          (address?.country === 'US' && !state) || conflictingCountry || conflictingState) {
        parkReason = 'billing_address_invalid';
      }
      else if (purchase.state === 'expired') parkReason = 'expired_paid';
      else if (!prepaid?.enabled) parkReason = 'config_unavailable';
      else if (prepaid.capMode === 'balance') {
        const heldCents = Math.ceil(((account.balance_credits + account.reserved_credits) *
          prepaid.packPriceCents) / prepaid.creditsPerPack);
        if (heldCents + Number(purchase.amount_cents) > prepaid.capCents) parkReason = 'cap_exceeded';
      } else {
        const window = prepaid.capMode === 'period' ? "AND granted_at>now()-interval '30 days'" : '';
        const spent = (await client.query(`SELECT COALESCE(sum(amount_cents),0)::int AS cents
          FROM probe_billing.credit_purchases WHERE guest_id=$1 AND state='granted' ${window}`,
        [purchase.guest_id])).rows[0].cents;
        if (spent + Number(purchase.amount_cents) > prepaid.capCents) parkReason = 'cap_exceeded';
      }
      if (parkReason) {
        await client.query(`UPDATE probe_billing.credit_purchases
          SET state='uncertain',review_reason=$4,checkout_id=$2,payment_intent_id=$3,
              checkout_url=NULL,parked_at=COALESCE(parked_at,now())
          WHERE id=$1`, [purchase.id, checkout.id, intent.id, parkReason]);
        return { ...parkedResult(true, parkReason),
          configUnavailable: parkReason === 'config_unavailable' };
      }
      await client.query('UPDATE probe_billing.credit_accounts SET balance_credits=balance_credits+$2 WHERE guest_id=$1',
        [purchase.guest_id, purchase.credits]);
      await client.query(`UPDATE probe_billing.credit_purchases
        SET state='granted',checkout_id=$2,payment_intent_id=$3,checkout_url=NULL,granted_at=now() WHERE id=$1`,
      [purchase.id, checkout.id, intent.id]);
      await entry(client, purchase.guest_id, 'grant', purchase.credits,
        { purchaseId: purchase.id, eventId: event.id });
      return { granted: true, purchaseId: purchase.id, ...monitoring,
        balanceCredits: account.balance_credits + purchase.credits };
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
      SET refund_id=$2,refund_requested_at=now() WHERE id=$1`,
    [purchaseId, refundId]);
  }
  // Claim the right to create the parked pack's refund. The claim
  // persists the Stripe idempotency key before any provider call, so
  // a lost response retries with the same key and Stripe returns the
  // original refund. A stored refund that later failed/canceled is
  // replaced under a new key with an attempt suffix; a redelivery of
  // that same failure after the claim returns the claimed key (or the
  // newer refund id) instead of creating another refund.
  async claimPackRefund(purchaseId, failedRefundId = null) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.credit_purchases WHERE id=$1',
        [purchaseId])).rows[0];
      if (!found) return null;
      await lockGuest(client, found.guest_id);
      const purchase = (await client.query('SELECT * FROM probe_billing.credit_purchases WHERE id=$1 FOR UPDATE',
        [purchaseId])).rows[0];
      if (!isParked(purchase)) return { closed: true, state: purchase.state, refundId: purchase.refund_id };
      const baseKey = `probe-pack-cap-refund-${purchase.id}`;
      if (failedRefundId) {
        if (purchase.refund_id && purchase.refund_id !== failedRefundId) {
          return { refundId: purchase.refund_id, superseded: true,
            attempt: purchase.refund_attempt_count };
        }
        if (!purchase.refund_id && purchase.refund_key && purchase.refund_key !== baseKey) {
          return { key: purchase.refund_key, attempt: purchase.refund_attempt_count };
        }
        const attempt = purchase.refund_attempt_count + 1;
        const key = `${baseKey}-attempt-${attempt}`;
        await client.query(`UPDATE probe_billing.credit_purchases
          SET refund_id=NULL,refund_key=$2,refund_attempt_count=$3 WHERE id=$1`,
        [purchase.id, key, attempt]);
        return { key, attempt, replacedRefundId: failedRefundId };
      }
      if (purchase.refund_id) {
        return { refundId: purchase.refund_id, attempt: purchase.refund_attempt_count };
      }
      if (purchase.refund_key) {
        const attempt = Math.max(purchase.refund_attempt_count, 1);
        if (attempt !== purchase.refund_attempt_count) {
          await client.query('UPDATE probe_billing.credit_purchases SET refund_attempt_count=$2 WHERE id=$1',
            [purchase.id, attempt]);
        }
        return { key: purchase.refund_key, attempt };
      }
      const attempt = purchase.refund_attempt_count > 0 ? purchase.refund_attempt_count : 1;
      await client.query(`UPDATE probe_billing.credit_purchases
        SET refund_key=$2,refund_attempt_count=$3 WHERE id=$1`, [purchase.id, baseKey, attempt]);
      return { key: baseKey, attempt };
    });
  }
  async packForRefund({ refundId = null, paymentIntentId = null, purchaseId = null } = {}) {
    return (await this.pool.query(`SELECT * FROM probe_billing.credit_purchases
      WHERE ($1::uuid IS NOT NULL AND id=$1)
         OR ($2::text IS NOT NULL AND refund_id=$2)
         OR ($3::text IS NOT NULL AND payment_intent_id=$3)
      ORDER BY CASE WHEN id=$1 THEN 0 WHEN refund_id=$2 THEN 1 ELSE 2 END LIMIT 1`,
    [purchaseId, refundId, paymentIntentId])).rows[0] || null;
  }
  // Amount-aware cumulative revoke for refunds and disputes.
  // kind 'refund': amountCents is the cumulative refunded amount
  // (charge.amount_refunded). kind 'dispute': amountCents is this
  // dispute's amount, accumulated across distinct dispute events.
  // kind 'dispute_won': amountCents is the won dispute's amount.
  // A missing amount means the full purchase amount (legacy callers).
  // Credits removed are floor(credits x exposure / amount) cumulative;
  // the purchase becomes terminal only at full exposure. Removal
  // takes balance first, then cancels/trims open reservations
  // (the default policy; no operator decision is recorded for any
  // other policy). Anything already spent becomes persisted
  // shortfall_credits with a ledger entry. A won dispute re-grants
  // the credits that were actually removed for it, clearing
  // shortfall first so spent credits are never re-created.
  async revokePackCredits(event, paymentIntentId, kind, amountCents = null) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.credit_purchases WHERE payment_intent_id=$1',
        [paymentIntentId])).rows[0];
      if (!found) return { revoked: false };
      await lockGuest(client, found.guest_id);
      const purchase = (await client.query('SELECT * FROM probe_billing.credit_purchases WHERE payment_intent_id=$1 FOR UPDATE',
        [paymentIntentId])).rows[0];
      const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, paymentIntentId]);
      if (!inserted.rowCount) {
        return { revoked: false, duplicate: true, purchaseId: purchase.id, state: purchase.state };
      }
      const amount = Number(purchase.amount_cents);
      const supplied = amountCents === null || amountCents === undefined
        ? (kind === 'dispute_won' ? Number(purchase.disputed_cents || 0) : amount)
        : Number(amountCents);
      const cents = Number.isFinite(supplied) ? Math.max(0, Math.min(amount, Math.floor(supplied))) : amount;
      let refundedCents = Number(purchase.refunded_cents || 0);
      let disputedCents = Number(purchase.disputed_cents || 0);
      if (kind === 'refund') refundedCents = Math.max(refundedCents, cents);
      else if (kind === 'dispute') disputedCents = Math.min(amount, disputedCents + cents);
      else if (kind === 'dispute_won') disputedCents = Math.max(0, disputedCents - cents);
      else throw problem('invalid_revoke_kind', 400);

      if (isParked(purchase) || !['granted', 'disputed', 'refunded'].includes(purchase.state)) {
        // No credits were granted for this purchase: close it only
        // once the cumulative refund/dispute covers the full amount.
        let state = purchase.state;
        if (refundedCents >= amount ||
            (refundedCents + disputedCents >= amount && refundedCents >= disputedCents)) state = 'refunded';
        else if (disputedCents >= amount || refundedCents + disputedCents >= amount) state = 'disputed';
        await client.query(`UPDATE probe_billing.credit_purchases
          SET state=$2,refunded_cents=$3,disputed_cents=$4 WHERE id=$1`,
        [purchase.id, state, refundedCents, disputedCents]);
        return { revoked: true, removedCredits: 0, shortfallCredits: 0, regrantedCredits: 0,
          parkedClosed: isParked(purchase) && state !== purchase.state,
          purchaseId: purchase.id, guestId: purchase.guest_id, state,
          refundedCents, disputedCents };
      }

      const account = await lockAccount(client, purchase.guest_id);
      const exposure = Math.min(amount, refundedCents + disputedCents);
      const target = Math.floor((purchase.credits * exposure) / amount);
      let revokedCredits = Number(purchase.revoked_credits || 0);
      let shortfallCredits = Number(purchase.shortfall_credits || 0);
      const accounted = revokedCredits + shortfallCredits;
      let removedCredits = 0;
      let incrementalShortfall = 0;
      let regrantedCredits = 0;
      let cancelledReservationCredits = 0;
      let balance = account.balance_credits;
      let reserved = account.reserved_credits;
      if (target > accounted) {
        let need = target - accounted;
        const fromBalance = Math.min(balance, need);
        balance -= fromBalance;
        need -= fromBalance;
        removedCredits += fromBalance;
        if (need > 0) {
          const reservations = (await client.query(`SELECT * FROM probe_billing.credit_reservations
            WHERE guest_id=$1 AND state='reserved' ORDER BY created_at,request_key FOR UPDATE`,
          [purchase.guest_id])).rows;
          for (const reservation of reservations) {
            if (need <= 0) break;
            const take = Math.min(reservation.credits, need);
            if (take === reservation.credits) {
              await client.query(`UPDATE probe_billing.credit_reservations
                SET state='cancelled',resolved_at=now()
                WHERE guest_id=$1 AND request_key=$2`, [purchase.guest_id, reservation.request_key]);
            } else {
              await client.query(`UPDATE probe_billing.credit_reservations SET credits=credits-$3
                WHERE guest_id=$1 AND request_key=$2`, [purchase.guest_id, reservation.request_key, take]);
            }
            reserved -= take;
            need -= take;
            removedCredits += take;
            cancelledReservationCredits += take;
          }
        }
        incrementalShortfall = need;
        revokedCredits += removedCredits;
        shortfallCredits += incrementalShortfall;
        if (removedCredits > 0) {
          await entry(client, purchase.guest_id, 'revoke', removedCredits,
            { purchaseId: purchase.id, eventId: event.id });
        }
        if (incrementalShortfall > 0) {
          await entry(client, purchase.guest_id, 'shortfall', incrementalShortfall,
            { purchaseId: purchase.id });
          console.error(`[billing:prepaid] shortfall purchase=${purchase.id} shortfall_credits=${incrementalShortfall} total_shortfall_credits=${shortfallCredits} action=operator_review`);
        }
      } else if (target < accounted) {
        const difference = accounted - target;
        const shortfallReduction = Math.min(shortfallCredits, difference);
        regrantedCredits = difference - shortfallReduction;
        shortfallCredits -= shortfallReduction;
        revokedCredits -= regrantedCredits;
        balance += regrantedCredits;
        if (regrantedCredits > 0) {
          await entry(client, purchase.guest_id, 'regrant', regrantedCredits,
            { purchaseId: purchase.id, eventId: event.id });
        }
      }
      if (balance !== account.balance_credits || reserved !== account.reserved_credits) {
        await client.query(`UPDATE probe_billing.credit_accounts
          SET balance_credits=$2,reserved_credits=$3 WHERE guest_id=$1`,
        [purchase.guest_id, balance, reserved]);
      }
      const state = refundedCents >= amount ||
          (exposure >= amount && refundedCents >= disputedCents) ? 'refunded'
        : disputedCents >= amount || exposure >= amount ? 'disputed' : 'granted';
      await client.query(`UPDATE probe_billing.credit_purchases
        SET state=$2,refunded_cents=$3,disputed_cents=$4,revoked_credits=$5,shortfall_credits=$6
        WHERE id=$1`,
      [purchase.id, state, refundedCents, disputedCents, revokedCredits, shortfallCredits]);
      return { revoked: true, removedCredits, shortfallCredits: incrementalShortfall,
        totalShortfallCredits: shortfallCredits, regrantedCredits, cancelledReservationCredits,
        purchaseId: purchase.id, guestId: purchase.guest_id, state, refundedCents, disputedCents,
        balanceCredits: balance, reservedCredits: reserved };
    });
  }
  // Operator sweep candidates: open purchases stranded past the
  // Checkout lifetime, and parked purchases still unrefunded an hour
  // after parking.
  async stalePackPurchases(now = new Date()) {
    const time = new Date(now);
    const staleOpen = (await this.pool.query(`SELECT * FROM probe_billing.credit_purchases
      WHERE state IN ('pending','creating','ready','uncertain') AND review_reason IS NULL
        AND created_at < $1::timestamptz - interval '25 hours'
      ORDER BY created_at`, [time])).rows;
    const parked = (await this.pool.query(`SELECT * FROM probe_billing.credit_purchases
      WHERE state='uncertain' AND review_reason IN ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable')
        AND refunded_cents < amount_cents
        AND COALESCE(parked_at,created_at) < $1::timestamptz - interval '1 hour'
      ORDER BY COALESCE(parked_at,created_at)`, [time])).rows;
    return { staleOpen, parked };
  }
  async usStateSalesCounts() {
    return (await this.pool.query(`SELECT billing_us_state AS state, count(*)::int AS count
      FROM probe_billing.credit_purchases WHERE billing_us_state IS NOT NULL
      GROUP BY billing_us_state ORDER BY billing_us_state`)).rows;
  }
  async queuePackOperatorAlert(kind, target) {
    await this.pool.query(`INSERT INTO probe_billing.pack_operator_alerts(kind,target)
      VALUES($1,$2) ON CONFLICT DO NOTHING`, [kind, target]);
  }
  async pendingPackOperatorAlerts() {
    return (await this.pool.query(`SELECT kind,target FROM probe_billing.pack_operator_alerts
      WHERE sent_at IS NULL AND (lease_until IS NULL OR lease_until<=now()) ORDER BY created_at`)).rows;
  }
  async claimPackOperatorAlert(kind, target, token) {
    return (await this.pool.query(`UPDATE probe_billing.pack_operator_alerts
      SET lease_token=$3,lease_until=now()+interval '5 minutes'
      WHERE kind=$1 AND target=$2 AND sent_at IS NULL
        AND (lease_until IS NULL OR lease_until<=now()) RETURNING target`,
    [kind, target, token])).rows[0] || null;
  }
  async finishPackOperatorAlert(kind, target, token, sent) {
    return (await this.pool.query(`UPDATE probe_billing.pack_operator_alerts
      SET sent_at=CASE WHEN $4 THEN now() ELSE NULL END,lease_token=NULL,lease_until=NULL
      WHERE kind=$1 AND target=$2 AND sent_at IS NULL AND lease_token=$3`,
    [kind, target, token, sent])).rowCount > 0;
  }
  async pendingStateMonitoringAlerts() {
    return (await this.pool.query(`SELECT id, state_monitoring_alert_pending_at
      FROM probe_billing.credit_purchases
      WHERE state_monitoring_alert_pending_at IS NOT NULL AND state_monitoring_alerted_at IS NULL
        AND (state_monitoring_alert_lease_until IS NULL OR state_monitoring_alert_lease_until<=now())
      ORDER BY state_monitoring_alert_pending_at`)).rows;
  }
  async claimStateMonitoringAlert(purchaseId, leaseToken) {
    return transaction(this.pool, async client => {
      return (await client.query(`UPDATE probe_billing.credit_purchases
        SET state_monitoring_alert_lease_token=$2,
            state_monitoring_alert_lease_until=now()+interval '5 minutes'
        WHERE id=$1 AND state_monitoring_alert_pending_at IS NOT NULL
          AND state_monitoring_alerted_at IS NULL
          AND (state_monitoring_alert_lease_until IS NULL OR state_monitoring_alert_lease_until<=now())
        RETURNING id`, [purchaseId, leaseToken])).rows[0] || null;
    });
  }
  async acknowledgeStateMonitoringAlert(purchaseId, leaseToken) {
    const result = await this.pool.query(`UPDATE probe_billing.credit_purchases
      SET state_monitoring_alert_pending_at=NULL,state_monitoring_alert_lease_token=NULL,
          state_monitoring_alert_lease_until=NULL,state_monitoring_alerted_at=now()
      WHERE id=$1 AND state_monitoring_alert_pending_at IS NOT NULL
        AND state_monitoring_alerted_at IS NULL AND state_monitoring_alert_lease_token=$2`,
    [purchaseId, leaseToken]);
    return result.rowCount > 0;
  }
  async releaseStateMonitoringAlert(purchaseId, leaseToken) {
    const result = await this.pool.query(`UPDATE probe_billing.credit_purchases
      SET state_monitoring_alert_lease_token=NULL,state_monitoring_alert_lease_until=NULL
      WHERE id=$1 AND state_monitoring_alert_pending_at IS NOT NULL
        AND state_monitoring_alerted_at IS NULL AND state_monitoring_alert_lease_token=$2`,
    [purchaseId, leaseToken]);
    return result.rowCount > 0;
  }
  async expireStalePack(purchaseId) {
    const result = await this.pool.query(`UPDATE probe_billing.credit_purchases
      SET state='expired',checkout_url=NULL
      WHERE id=$1 AND state IN ('pending','creating','ready','uncertain') AND review_reason IS NULL`,
    [purchaseId]);
    return result.rowCount > 0;
  }

  async reserveCredit(guestId, requestKey, credits, prepaid, options = {}) {
    if (!prepaid?.enabled) throw problem('prepaid_disabled', 503);
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, guestId);
      if (guest.state === 'revoked') throw problem('spending_suspended', 403);
      const account = await lockAccount(client, guestId);
      if (account.consent_version !== prepaid.consentVersion) throw problem('prepaid_consent_required', 403);
      // Refunded-but-billed budget: once a guest has burned the
      // daily budget on provider-billed failures, further billed
      // captures cool down until the rolling window clears. The
      // consent promise is preserved: each failure was refunded.
      if (options.costClass && options.costClass !== 'regular' &&
          await refundedBilledCount(client, guestId) >= captureLimits(prepaid).failureBudgetPerDay) {
        throw problem('capture_failure_cooldown', 429);
      }
      // A used request key is refused before any fetch, whatever the
      // target: it never charges twice and never re-runs for free.
      const used = (await client.query(`SELECT state FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey])).rows[0];
      if (used) throw problem('request_key_used');
      if (account.balance_credits < credits) throw problem('insufficient_credits', 402);
      await client.query(`UPDATE probe_billing.credit_accounts
        SET balance_credits=balance_credits-$2,reserved_credits=reserved_credits+$2 WHERE guest_id=$1`,
      [guestId, credits]);
      await client.query(`INSERT INTO probe_billing.credit_reservations
        (guest_id,request_key,credits,state,cost_class) VALUES($1,$2,$3,'reserved',$4)`,
      [guestId, requestKey, credits,
        ['regular', 'hard', 'screenshot'].includes(options.costClass) ? options.costClass : null]);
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
  // Mark a reservation provider-billed before the provider fetch,
  // enforcing the per-guest failure budget and the per-guest and
  // global daily Zyte caps atomically. The advisory lock serialises
  // the global count across guests; marking first means a crash
  // mid-fetch still counts against the caps (fail-safe for cost).
  async markCaptureBilled(guestId, requestKey, prepaid) {
    const limits = captureLimits(prepaid);
    return transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('probe-capture-zyte-cap'))");
      await lockGuest(client, guestId);
      await lockAccount(client, guestId);
      const reservation = (await client.query(`SELECT * FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2 FOR UPDATE`, [guestId, requestKey])).rows[0];
      if (!reservation || reservation.state !== 'reserved') throw problem('reservation_not_open');
      if (reservation.provider_billed) return { billed: true, already: true };
      if (await refundedBilledCount(client, guestId) >= limits.failureBudgetPerDay) {
        throw problem('capture_failure_cooldown', 429);
      }
      const counts = (await client.query(`SELECT
        count(*) FILTER (WHERE guest_id=$1)::int AS guest_count,
        count(*)::int AS global_count
        FROM probe_billing.credit_reservations
        WHERE provider_billed AND billed_at>now()-interval '24 hours'`, [guestId])).rows[0];
      if (counts.guest_count >= limits.zyteDailyCapPerGuest) {
        throw problem('capture_zyte_guest_daily_cap', 429);
      }
      if (counts.global_count >= limits.zyteDailyCapGlobal) {
        console.error('[billing:capture] ALERT capture_zyte_daily_cap global daily Zyte cap reached');
        throw problem('capture_zyte_daily_cap', 429);
      }
      await client.query(`UPDATE probe_billing.credit_reservations
        SET provider_billed=true,billed_at=now()
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey]);
      return { billed: true, guestCount: counts.guest_count + 1,
        globalCount: counts.global_count + 1 };
    });
  }
  // Durable delivered state, recorded before the response is
  // written. From here the capture is never refunded by the request
  // path: a write failure parks it for reconciliation instead.
  async markCaptureDelivered(guestId, requestKey, chargeCredits) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      await lockAccount(client, guestId);
      const reservation = (await client.query(`SELECT * FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2 FOR UPDATE`, [guestId, requestKey])).rows[0];
      if (!reservation || reservation.state !== 'reserved' ||
          !Number.isSafeInteger(chargeCredits) || chargeCredits < 1 ||
          chargeCredits > reservation.credits) {
        throw problem('reservation_not_open');
      }
      await client.query(`UPDATE probe_billing.credit_reservations
        SET state='delivered',delivered_at=now(),charge_credits=$3
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey, chargeCredits]);
      return { delivered: true };
    });
  }
  async parkCaptureReconciliation(guestId, requestKey) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      await lockAccount(client, guestId);
      const updated = await client.query(`UPDATE probe_billing.credit_reservations
        SET reconciliation_at=COALESCE(reconciliation_at,now())
        WHERE guest_id=$1 AND request_key=$2 AND state='delivered'
        RETURNING reconciliation_at`, [guestId, requestKey]);
      if (!updated.rowCount) throw problem('reservation_not_open');
      console.error('[billing:capture] ALERT capture_reconciliation_parked delivered capture needs operator reconciliation');
      return { parked: true };
    });
  }
  // Settle a delivered (or still-reserved) capture atomically:
  // refund any reserve above the charge, settle the charge.
  async settleCapture(guestId, requestKey, chargeCredits) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const account = await lockAccount(client, guestId);
      const reservation = (await client.query(`SELECT * FROM probe_billing.credit_reservations
        WHERE guest_id=$1 AND request_key=$2 FOR UPDATE`, [guestId, requestKey])).rows[0];
      const charge = chargeCredits ?? reservation?.charge_credits ?? reservation?.credits;
      if (!reservation || !['reserved', 'delivered'].includes(reservation.state) ||
          !Number.isSafeInteger(charge) || charge < 1 || charge > reservation.credits) {
        throw problem('reservation_not_open');
      }
      const refund = reservation.credits - charge;
      await client.query(`UPDATE probe_billing.credit_reservations
        SET state='settled',resolved_at=now(),charge_credits=$3
        WHERE guest_id=$1 AND request_key=$2`, [guestId, requestKey, charge]);
      await client.query(`UPDATE probe_billing.credit_accounts
        SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$3
        WHERE guest_id=$1`, [guestId, reservation.credits, refund]);
      if (refund > 0) await entry(client, guestId, 'refund', refund, { requestKey });
      await entry(client, guestId, 'settle', charge, { requestKey });
      return { balanceCredits: account.balance_credits + refund };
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
  // Reservations left open by a crash are released by recovery
  // (scheduled from the worker tick). A stale reserved reservation
  // is refunded; a stale delivered reservation is settled at its
  // recorded charge (delivery was durable, so never refunded); a
  // parked reconciliation is left for the operator and alerted
  // while aged. Returns how many reservations were resolved.
  async releaseStaleReservations(maxAgeMinutes = 15, alertAgeMinutes = 60) {
    return transaction(this.pool, async client => {
      const stale = (await client.query(`SELECT guest_id,request_key,credits,state,
          charge_credits,reconciliation_at,
          EXTRACT(EPOCH FROM (now()-created_at))/60 AS age_minutes
        FROM probe_billing.credit_reservations
        WHERE state IN ('reserved','delivered')
          AND created_at<now()-($1 || ' minutes')::interval
        ORDER BY guest_id,created_at FOR UPDATE`, [String(maxAgeMinutes)])).rows;
      let resolved = 0;
      let aged = 0;
      let parked = 0;
      for (const row of stale) {
        if (Number(row.age_minutes) >= alertAgeMinutes) aged++;
        if (row.state === 'delivered' && row.reconciliation_at) { parked++; continue; }
        await lockGuest(client, row.guest_id);
        await lockAccount(client, row.guest_id);
        if (row.state === 'reserved') {
          await client.query(`UPDATE probe_billing.credit_reservations SET state='released',resolved_at=now()
            WHERE guest_id=$1 AND request_key=$2 AND state='reserved'`, [row.guest_id, row.request_key]);
          await client.query(`UPDATE probe_billing.credit_accounts
            SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$2 WHERE guest_id=$1`,
          [row.guest_id, row.credits]);
          await entry(client, row.guest_id, 'release', row.credits, { requestKey: row.request_key });
        } else {
          const charge = row.charge_credits || row.credits;
          const refund = row.credits - charge;
          await client.query(`UPDATE probe_billing.credit_reservations
            SET state='settled',resolved_at=now()
            WHERE guest_id=$1 AND request_key=$2 AND state='delivered'`, [row.guest_id, row.request_key]);
          await client.query(`UPDATE probe_billing.credit_accounts
            SET reserved_credits=reserved_credits-$2,balance_credits=balance_credits+$3 WHERE guest_id=$1`,
          [row.guest_id, row.credits, refund]);
          if (refund > 0) await entry(client, row.guest_id, 'refund', refund, { requestKey: row.request_key });
          await entry(client, row.guest_id, 'settle', charge, { requestKey: row.request_key });
        }
        resolved++;
      }
      if (stale.length) {
        console.error(`[billing:capture] stale_reservations resolved=${resolved} parked=${parked} aged=${aged}` +
          (aged || parked ? ' ALERT aged or parked reservations need operator review' : ''));
      }
      return resolved;
    });
  }
}

module.exports = { PrepaidStore, problem, isParked };
