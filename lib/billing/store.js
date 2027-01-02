'use strict';

const { randomUUID } = require('node:crypto');
const { transaction } = require('./db');
const { integer, CONSENT_VERSION, MAX_MICROS } = require('./config');
const { PrepaidStore } = require('./prepaid');
const { EmailRecoveryStore, maskEmail, pruneIdentityRetention } = require('./email-recovery');
const { paidSuppressionBlock, currentSuppression } = require('../suppression');
const { presentResult } = require('../evidence-grade');

function bridgeStoredResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  return typeof result.confidence === 'number' || typeof result.provenance?.decision?.confidence === 'number'
    ? presentResult(result) : result;
}

function problem(code, status = 409) {
  const error = new Error(code);
  error.publicCode = code;
  error.status = status;
  return error;
}
function requirePaidIdentity(identity) {
  if (!identity || !['staging', 'production'].includes(identity.environment) ||
      typeof identity.serviceName !== 'string' || !identity.serviceName ||
      typeof identity.origin !== 'string' || !identity.origin ||
      identity.expectedLivemode !== (identity.environment === 'production') ||
      identity.sandbox !== (identity.environment === 'staging') ||
      identity.stripeMode !== (identity.sandbox ? 'test' : 'live')) {
    throw problem('deployment_identity_required', 503);
  }
  return identity;
}
async function lockGuest(client, id) {
  const row = (await client.query('SELECT * FROM probe_billing.guests WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!row) throw problem('session_required', 401);
  if (row.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
  return row;
}
function authorized(guest, config) {
  return guest.currency === 'usd' && guest.state === 'active' && guest.consent_version === CONSENT_VERSION &&
    guest.terms_hash === config.termsHash && guest.payment_method_id && guest.customer_id &&
    new Date(guest.expires_at).getTime() > Date.now();
}
function reserveAllowed(guest, amount, config) {
  if (!authorized(guest, config)) throw problem('consent_or_payment_required', 403);
  const exposure = BigInt(guest.debt_micros) + BigInt(guest.reserved_micros) + BigInt(amount);
  const fractional = BigInt(guest.remainder_numerator) > 0n;
  if (exposure + BigInt(guest.paid_micros) > BigInt(MAX_MICROS) ||
      (fractional && exposure + BigInt(guest.paid_micros) === BigInt(MAX_MICROS))) throw problem('ledger_limit');
  if (exposure > BigInt(config.creditMicros) || (fractional && exposure === BigInt(config.creditMicros))) throw problem('credit_limit');
  if (guest.cap_micros !== null && (exposure + BigInt(guest.paid_micros) > BigInt(guest.cap_micros) ||
      (fractional && exposure + BigInt(guest.paid_micros) === BigInt(guest.cap_micros)))) throw problem('customer_cap');
}
function centsForDebt(debt, minimumCents) {
  const cents = BigInt(debt) / 10000n;
  return cents >= BigInt(minimumCents) ? Number(cents) : 0;
}
function intentPaymentMethodId(intent) {
  const primary = intent.payment_method;
  if (typeof primary === 'string') return primary;
  if (primary?.id) return primary.id;
  // Stripe clears payment_method on declines; the authoritative last error retains the failed method.
  if (intent.status !== 'requires_payment_method') return null;
  const failed = intent.last_payment_error?.payment_method;
  return typeof failed === 'string' ? failed : failed?.id || null;
}
class Store {
  constructor(pool, options = {}) { this.pool = pool; this.prepaid = new PrepaidStore(pool); this.emailRecovery = new EmailRecoveryStore(pool); this.suppression = options.suppression || null; this.identity = options.identity; }
  // Prepaid credit ledger (Part A), delegated; postpaid path unchanged.
  creditStatus(id) { return this.prepaid.creditStatus(id); }
  preparePackPurchase(id, prepaid, ipHash, options) { return this.prepaid.preparePackPurchase(id, prepaid, ipHash, options); }
  hasPackHistory(id) { return this.prepaid.hasPackHistory(id); }
  packReady(id, checkout) { return this.prepaid.packReady(id, checkout); }
  packUncertain(id) { return this.prepaid.packUncertain(id); }
  packForCheckout(id) { return this.prepaid.packForCheckout(id); }
  expirePack(event, checkout) { return this.prepaid.expirePack(event, checkout); }
  grantPack(event, checkout, intent, prepaid) { return this.prepaid.grantPack(event, checkout, intent, prepaid); }
  recordPackRefundAttempt(id) { return this.prepaid.recordPackRefundAttempt(id); }
  recordPackRefund(id, refundId) { return this.prepaid.recordPackRefund(id, refundId); }
  revokePackCredits(event, paymentIntentId, kind, amountCents) {
    return this.prepaid.revokePackCredits(event, paymentIntentId, kind, amountCents);
  }
  claimPackRefund(id, failedRefundId) { return this.prepaid.claimPackRefund(id, failedRefundId); }
  packForRefund(lookup) { return this.prepaid.packForRefund(lookup); }
  stalePackPurchases(now) { return this.prepaid.stalePackPurchases(now); }
  usStateSalesCounts() { return this.prepaid.usStateSalesCounts(); }
  queuePackOperatorAlert(kind, target) { return this.prepaid.queuePackOperatorAlert(kind, target); }
  pendingPackOperatorAlerts() { return this.prepaid.pendingPackOperatorAlerts(); }
  claimPackOperatorAlert(kind, target, token) { return this.prepaid.claimPackOperatorAlert(kind, target, token); }
  finishPackOperatorAlert(kind, target, token, sent) { return this.prepaid.finishPackOperatorAlert(kind, target, token, sent); }
  pendingStateMonitoringAlerts() { return this.prepaid.pendingStateMonitoringAlerts(); }
  claimStateMonitoringAlert(id, leaseToken) {
    return this.prepaid.claimStateMonitoringAlert(id, leaseToken);
  }
  acknowledgeStateMonitoringAlert(id, leaseToken) {
    return this.prepaid.acknowledgeStateMonitoringAlert(id, leaseToken);
  }
  releaseStateMonitoringAlert(id, leaseToken) {
    return this.prepaid.releaseStateMonitoringAlert(id, leaseToken);
  }
  expireStalePack(id) { return this.prepaid.expireStalePack(id); }
  reserveCredit(id, requestKey, credits, prepaid, options) {
    return this.prepaid.reserveCredit(id, requestKey, credits, prepaid, options);
  }
  refundCreditPartial(id, requestKey, credits) { return this.prepaid.refundCreditPartial(id, requestKey, credits); }
  settleCredit(id, requestKey) { return this.prepaid.settleCredit(id, requestKey); }
  refundCredit(id, requestKey) { return this.prepaid.refundCredit(id, requestKey); }
  markCaptureBilled(id, requestKey, prepaid) { return this.prepaid.markCaptureBilled(id, requestKey, prepaid); }
  markCaptureDelivered(id, requestKey, chargeCredits) {
    return this.prepaid.markCaptureDelivered(id, requestKey, chargeCredits);
  }
  parkCaptureReconciliation(id, requestKey) { return this.prepaid.parkCaptureReconciliation(id, requestKey); }
  settleCapture(id, requestKey, chargeCredits) { return this.prepaid.settleCapture(id, requestKey, chargeCredits); }
  releaseStaleReservations(minutes, alertMinutes) {
    return this.prepaid.releaseStaleReservations(minutes, alertMinutes);
  }
  // Email balance recovery (opt-in), delegated; ledger untouched.
  recoveryEmailStatus(id) { return this.emailRecovery.recoveryEmailStatus(id); }
  attachRecoveryEmail(id, email, tokenHash) { return this.emailRecovery.attachRecoveryEmail(id, email, tokenHash); }
  requestRecoveryEmail(email, ipHash, tokenHash) { return this.emailRecovery.requestRecoveryEmail(email, ipHash, tokenHash); }
  peekEmailToken(tokenHash) { return this.emailRecovery.peekEmailToken(tokenHash); }
  redeemVerifyToken(id, tokenHash) { return this.emailRecovery.redeemVerifyToken(id, tokenHash); }
  redeemRecoverToken(tokenHash, newTokenHash, newCsrfHash) {
    return this.emailRecovery.redeemRecoverToken(tokenHash, newTokenHash, newCsrfHash);
  }
  removeRecoveryEmail(id) { return this.emailRecovery.removeRecoveryEmail(id); }
  async createGuest(tokenHash, csrfHash, recoveryCodeHash = null) {
    const id = randomUUID();
    await this.pool.query(`INSERT INTO probe_billing.guests(id,token_hash,csrf_hash,pending_recovery_code_hash,pending_recovery_code_created_at)
      VALUES($1,$2,$3,$4,CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)`,
    [id, tokenHash, csrfHash, recoveryCodeHash]);
    return id;
  }
  // Staged replacement (Brief G): the old code stays valid until the
  // user confirms the new code is saved via confirmRecoveryCode.
  async setRecoveryCode(id, tokenHash, recoveryCodeHash) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      if (guest.token_hash !== tokenHash || new Date(guest.expires_at).getTime() <= Date.now()) {
        throw problem('session_required', 401);
      }
      await client.query(`UPDATE probe_billing.guests
        SET pending_recovery_code_hash=$2,pending_recovery_code_created_at=now()
        WHERE id=$1`, [id, recoveryCodeHash]);
    });
  }
  async confirmRecoveryCode(id, tokenHash) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      if (guest.token_hash !== tokenHash || new Date(guest.expires_at).getTime() <= Date.now()) {
        throw problem('session_required', 401);
      }
      if (!guest.pending_recovery_code_hash) {
        // A confirm whose response was lost must be safely retryable.
        if (guest.recovery_code_hash) return;
        throw problem('no_pending_recovery_code', 409);
      }
      await client.query(`UPDATE probe_billing.guests
        SET recovery_code_hash=pending_recovery_code_hash,
            recovery_code_created_at=pending_recovery_code_created_at,
            pending_recovery_code_hash=NULL,pending_recovery_code_created_at=NULL
        WHERE id=$1`, [id]);
    });
  }
  async restoreSession(recoveryCodeHash, tokenHash, csrfHash) {
    return transaction(this.pool, async client => {
      const guest = (await client.query(`SELECT * FROM probe_billing.guests
        WHERE recovery_code_hash=$1 FOR UPDATE`, [recoveryCodeHash])).rows[0];
      if (!guest) throw problem('invalid_recovery_code', 401);
      if (guest.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
      await client.query(`UPDATE probe_billing.guests SET token_hash=$2,csrf_hash=$3,
        expires_at=now()+interval '30 days',
        state=CASE WHEN state='active' THEN 'action_required' ELSE state END
        WHERE id=$1`, [guest.id, tokenHash, csrfHash]);
      return guest.id;
    });
  }
  async authenticate(hash) {
    return (await this.pool.query('SELECT * FROM probe_billing.guests WHERE token_hash=$1 AND expires_at>now()', [hash])).rows[0];
  }
  async status(id) {
    // One consistent transaction snapshot, with guest lock preventing inconsistent debt/job reads.
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      const jobs = (await client.query(`SELECT id,source,state,result,reservation_micros,created_at
        FROM probe_billing.jobs WHERE guest_id=$1 ORDER BY created_at DESC LIMIT 50`, [id])).rows;
      const usage = (await client.query(`SELECT kind,micros,supplier_micros,created_at
        FROM probe_billing.ledger WHERE guest_id=$1 ORDER BY id DESC LIMIT 50`, [id])).rows;
      const collections = (await client.query(`SELECT state,amount_cents FROM probe_billing.collections
        WHERE guest_id=$1 AND state<>'succeeded' ORDER BY created_at`, [id])).rows;
      const recovery = (await client.query(`SELECT state,amount_cents FROM probe_billing.recoveries
        WHERE guest_id=$1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0] || null;
      const recoveryEmail = (await client.query(`SELECT email
        FROM probe_billing.guest_recovery_emails WHERE guest_id=$1`, [id])).rows[0] || null;
      const recoveryEmailPending = Boolean((await client.query(
        `SELECT 1 FROM probe_billing.guest_recovery_email_pending
          WHERE guest_id=$1 AND expires_at>now()`, [id])).rows[0]);
      return { state: guest.state, currency: guest.currency,
        remainder: { numerator: guest.remainder_numerator, denominator: guest.remainder_denominator },
        capMicros: guest.cap_micros,
        debtMicros: guest.debt_micros, reservedMicros: guest.reserved_micros,
        paidMicros: guest.paid_micros, termsHash: guest.terms_hash,
        jobs: jobs.map(job => ({ ...job, result: bridgeStoredResult(job.result) })), usage, collections, recovery,
        recoveryCodeConfigured: Boolean(guest.recovery_code_hash),
        recoveryCodePending: Boolean(guest.pending_recovery_code_hash),
        // Verified masked address only plus a generic pending flag:
        // a hijacked session learns no full address, and status
        // cannot reveal whether an attach succeeded or conflicted.
        recoveryEmail: recoveryEmail
          ? { maskedEmail: maskEmail(recoveryEmail.email), verified: true }
          : null,
        recoveryEmailPending };
    });
  }
  async revoke(id) {
    return transaction(this.pool, async client => {
      await lockGuest(client, id);
      await client.query("UPDATE probe_billing.guests SET state='revoked' WHERE id=$1", [id]);
      const cancelled = await client.query(`UPDATE probe_billing.jobs SET state='cancelled',finished_at=now()
        WHERE guest_id=$1 AND state='queued' RETURNING reservation_micros`, [id]);
      const amount = cancelled.rows.reduce((sum, row) => sum + BigInt(row.reservation_micros), 0n);
      await client.query('UPDATE probe_billing.guests SET reserved_micros=reserved_micros-$2 WHERE id=$1', [id, amount.toString()]);
    });
  }
  async cap(id, amount) {
    if (amount !== null) {
      try { integer(amount, 0); }
      catch (_) { throw problem('invalid_cap', 400); }
    }
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      const committed = BigInt(guest.debt_micros) + BigInt(guest.reserved_micros) + BigInt(guest.paid_micros);
      if (amount !== null && (BigInt(amount) < committed ||
          (BigInt(amount) === committed && BigInt(guest.remainder_numerator) > 0n))) {
        throw problem('cap_below_committed_spend');
      }
      await client.query('UPDATE probe_billing.guests SET cap_micros=$2 WHERE id=$1', [id, amount]);
    });
  }
  async prepareSetup(id, config, replacement = false) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      if (guest.state === 'revoked' || (guest.state === 'action_required' && !replacement)) throw problem('spending_suspended', 403);
      if (replacement && (!guest.customer_id || !guest.consent_at)) throw problem('payment_setup_required', 403);
      if (replacement && (await client.query(`SELECT id FROM probe_billing.recoveries
        WHERE guest_id=$1 AND state IN ('creating','ready','uncertain')`, [id])).rowCount) {
        throw problem('recovery_pending_operator_review');
      }
      const open = (await client.query(`SELECT * FROM probe_billing.setups WHERE guest_id=$1
        AND state IN ('pending','creating','ready','uncertain') ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
      if (open) {
        if (open.terms_hash !== config.termsHash) throw problem('setup_terms_changed');
        if (open.state === 'ready' && Date.now() - new Date(open.created_at).getTime() < 23 * 3600000) return open;
        throw problem('setup_pending_operator_review');
      }
      if (!replacement && guest.state === 'active' && guest.terms_hash === config.termsHash) throw problem('already_authorized');
      if (replacement) {
        await client.query(`UPDATE probe_billing.collections SET payment_method_id=COALESCE(payment_method_id,$2)
          WHERE guest_id=$1 AND state<>'succeeded'`, [id, guest.payment_method_id]);
        await client.query("UPDATE probe_billing.guests SET state='action_required' WHERE id=$1", [id]);
      }
      const setupId = randomUUID();
      return (await client.query(`INSERT INTO probe_billing.setups
        (id,guest_id,state,consent_version,terms_hash,customer_id) VALUES($1,$2,'creating',$3,$4,$5) RETURNING *`,
      [setupId, id, config.consentVersion, config.termsHash, guest.customer_id])).rows[0];
    });
  }
  async setupCustomer(setupId, customerId) {
    await this.pool.query('UPDATE probe_billing.setups SET customer_id=$2 WHERE id=$1 AND state IN (\'creating\',\'uncertain\')', [setupId, customerId]);
  }
  async setupReady(setupId, checkout) {
    await this.pool.query(`UPDATE probe_billing.setups SET state='ready',checkout_id=$2,checkout_url=$3
      WHERE id=$1 AND state IN ('creating','uncertain')`, [setupId, checkout.id, checkout.url]);
  }
  async setupUncertain(setupId) {
    await this.pool.query("UPDATE probe_billing.setups SET state='uncertain' WHERE id=$1 AND state='creating'", [setupId]);
  }
  async setupForCheckout(setupId) {
    return (await this.pool.query('SELECT * FROM probe_billing.setups WHERE id=$1', [setupId])).rows[0];
  }
  async confirmSetup(event, checkout, intent, method) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.setups WHERE id=$1', [checkout.metadata.probe_setup])).rows[0];
      if (!found) throw problem('unowned_checkout', 400);
      const guest = await lockGuest(client, found.guest_id);
      const setup = (await client.query('SELECT * FROM probe_billing.setups WHERE id=$1 FOR UPDATE', [checkout.metadata.probe_setup])).rows[0];
      if (checkout.currency !== 'usd' || setup.customer_id !== checkout.customer || (setup.checkout_id && setup.checkout_id !== checkout.id) ||
          intent.customer !== setup.customer_id || method.customer !== setup.customer_id ||
          checkout.metadata.probe_guest !== guest.id || intent.metadata.probe_setup !== setup.id ||
          intent.metadata.probe_guest !== guest.id || intent.metadata.probe_terms !== setup.terms_hash ||
          !setup.consent_at) throw problem('setup_ownership_mismatch', 400);
      const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, checkout.id]);
      if (!inserted.rowCount || setup.state === 'confirmed') return;
      await client.query(`UPDATE probe_billing.setups SET state='confirmed',checkout_id=$2,
        setup_intent_id=$3,checkout_url=NULL WHERE id=$1`, [setup.id, checkout.id, intent.id]);
      // Revocation/payment-failure is terminal for new spending, even when an older webhook arrives later.
      await client.query(`UPDATE probe_billing.guests SET customer_id=$2,payment_method_id=$3,
        consent_version=$4,terms_hash=$5,consent_at=$6,
        state=CASE WHEN state IN ('revoked','action_required') THEN state ELSE 'active' END
        WHERE id=$1`, [guest.id, setup.customer_id, method.id, setup.consent_version, setup.terms_hash, setup.consent_at]);
    });
  }
  async expireSetup(event, checkout) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.setups WHERE id=$1', [checkout.metadata.probe_setup])).rows[0];
      if (!found) throw problem('unowned_checkout', 400);
      await lockGuest(client, found.guest_id);
      const setup = (await client.query('SELECT * FROM probe_billing.setups WHERE id=$1 FOR UPDATE', [checkout.metadata.probe_setup])).rows[0];
      if (setup.customer_id !== checkout.customer || checkout.metadata.probe_guest !== setup.guest_id ||
          (setup.checkout_id && setup.checkout_id !== checkout.id)) throw problem('setup_ownership_mismatch', 400);
      await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.type, checkout.id]);
      await client.query(`UPDATE probe_billing.setups SET state='expired',checkout_url=NULL
        WHERE id=$1 AND state IN ('pending','creating','ready','uncertain')`, [setup.id]);
    });
  }
  async enqueue(id, requestKey, site, username, target, rate, config) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      const previous = (await client.query('SELECT id,source,username FROM probe_billing.jobs WHERE guest_id=$1 AND request_key=$2', [id, requestKey])).rows[0];
      if (previous) {
        if (previous.source !== site.name || previous.username !== username) throw problem('idempotency_conflict');
        return previous.id;
      }
      const recent = (await client.query(`SELECT id FROM probe_billing.jobs WHERE guest_id=$1
        AND source=$2 AND username=$3 AND terms_hash=$4 AND created_at>now()-interval '5 minutes'
        AND state IN ('queued','leased','reconcile','settled','absorbed') ORDER BY created_at DESC LIMIT 1`,
      [id, site.name, username, config.termsHash])).rows[0];
      if (recent) throw problem('recent_paid_check_exists');
      reserveAllowed(guest, rate.maximumMicros, config);
      const jobs = await client.query(`SELECT count(*)::int AS count FROM probe_billing.jobs
        WHERE guest_id=$1 AND state IN ('queued','leased','reconcile')`, [id]);
      if (jobs.rows[0].count >= 10) throw problem('queue_limit', 429);
      const jobId = randomUUID();
      await client.query(`INSERT INTO probe_billing.jobs
        (id,guest_id,request_key,source,username,target_url,rate,terms_hash,reservation_micros,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')`,
      [jobId, id, requestKey, site.name, username, target, JSON.stringify(rate), config.termsHash, rate.maximumMicros]);
      await client.query('UPDATE probe_billing.guests SET reserved_micros=reserved_micros+$2 WHERE id=$1', [id, rate.maximumMicros]);
      return jobId;
    });
  }
  async claimJob(config) {
    // Lock ordering everywhere: guest, then jobs/attempts/collections. SKIP LOCKED permits multiple workers.
    return transaction(this.pool, async client => {
      const guest = (await client.query(`SELECT g.* FROM probe_billing.guests g
        WHERE g.currency='usd' AND EXISTS(SELECT 1 FROM probe_billing.jobs j WHERE j.guest_id=g.id AND j.state='queued')
        ORDER BY g.created_at FOR UPDATE OF g SKIP LOCKED LIMIT 1`)).rows[0];
      if (!guest) return null;
      const job = (await client.query(`SELECT * FROM probe_billing.jobs WHERE guest_id=$1 AND state='queued'
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`, [guest.id])).rows[0];
      // Suppression is rechecked at claim time (Brief G): a username
      // suppressed after enqueue, or an unconfigured/unavailable
      // list, cancels the queued job and refunds its reservation
      // instead of executing it.
      const suppressionBlock = paidSuppressionBlock(job.username,
        job.rate?.sourceId || null, this.suppression || currentSuppression());
      if (!authorized(guest, config) || job.terms_hash !== config.termsHash || suppressionBlock) {
        await client.query("UPDATE probe_billing.jobs SET state='cancelled',finished_at=now() WHERE id=$1", [job.id]);
        await client.query('UPDATE probe_billing.guests SET reserved_micros=reserved_micros-$2 WHERE id=$1', [guest.id, job.reservation_micros]);
        return null;
      }
      const leaseId = randomUUID();
      await client.query(`UPDATE probe_billing.jobs SET state='leased',lease_id=$2,
        lease_until=now()+interval '8 minutes' WHERE id=$1`, [job.id, leaseId]);
      const attemptId = randomUUID();
      await client.query("INSERT INTO probe_billing.attempts(id,job_id,state) VALUES($1,$2,'started')", [attemptId, job.id]);
      return { ...job, lease_id: leaseId, attempt_id: attemptId };
    });
  }
  async finishJob(job, outcome) {
    return transaction(this.pool, async client => {
      await lockGuest(client, job.guest_id);
      const current = (await client.query('SELECT * FROM probe_billing.jobs WHERE id=$1 FOR UPDATE', [job.id])).rows[0];
      if (current.lease_id !== job.lease_id || !['leased','reconcile'].includes(current.state)) throw problem('lease_lost');
      await client.query(`UPDATE probe_billing.attempts SET state=$2,provider_status=$3,
        target_status=$4,provider_ref=$5,completed_at=now() WHERE job_id=$1`,
      [job.id, outcome.state, outcome.providerStatus || null, outcome.targetStatus || null, outcome.providerRef || null]);
      if (outcome.state === 'probe_error') {
        const requests = await client.query(`SELECT count(*)::int AS count FROM probe_billing.attempt_requests r
          JOIN probe_billing.attempts a ON a.id=r.attempt_id WHERE a.job_id=$1`, [job.id]);
        if (!requests.rows[0]?.count) {
          await client.query(`INSERT INTO probe_billing.ledger(guest_id,job_id,kind,micros,supplier_micros,evidence_reference)
            VALUES($1,$2,'absorbed',0,0,'local_pre_provider_guard')`, [job.guest_id, job.id]);
          await client.query('UPDATE probe_billing.guests SET reserved_micros=reserved_micros-$2 WHERE id=$1',
            [job.guest_id, job.reservation_micros]);
          await client.query("UPDATE probe_billing.jobs SET state='absorbed',finished_at=now(),result=$2,lease_until=NULL WHERE id=$1",
            [job.id, JSON.stringify(bridgeStoredResult(outcome.result))]);
          return;
        }
      }
      await client.query("UPDATE probe_billing.jobs SET state='reconcile',result=$2,lease_until=NULL WHERE id=$1",
        [job.id, JSON.stringify(bridgeStoredResult(outcome.result || { status: 'unknown', reasonCodes: ['provider_outcome_uncertain'] }))]);
    });
  }
  async authorizeAttempt(job, config, dispatchEvidence = null) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, job.guest_id);
      const current = (await client.query('SELECT * FROM probe_billing.jobs WHERE id=$1 FOR UPDATE', [job.id])).rows[0];
      if (!current || !authorized(guest, config) || current.state !== 'leased' || current.lease_id !== job.lease_id ||
          new Date(current.lease_until).getTime() <= Date.now() || current.terms_hash !== config.termsHash) {
        throw problem('attempt_not_authorized', 403);
      }
      const hop = dispatchEvidence?.hop ?? 0;
      const maxRequests = job.rate?.maxRequests || 1;
      if (!Number.isInteger(hop) || hop < 0 || hop >= maxRequests) throw problem('attempt_request_limit', 403);
      if (dispatchEvidence) {
        if (typeof dispatchEvidence.domain !== 'string' ||
            !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i.test(dispatchEvidence.domain) ||
            !Number.isSafeInteger(dispatchEvidence.requestBytes) || dispatchEvidence.requestBytes < 1 ||
            dispatchEvidence.requestBytes > 1048576 || !dispatchEvidence.pricing) {
          throw problem('invalid_attempt_evidence', 400);
        }
      }
      const dispatched = await client.query(`UPDATE probe_billing.attempts SET state='dispatched',
        dispatched_at=COALESCE(dispatched_at,now()),
        dispatch_evidence=COALESCE(dispatch_evidence,$3::jsonb)
        WHERE job_id=$1 AND id=$2 AND (state='started' OR
          (state='dispatched' AND dispatch_evidence IS NOT NULL AND $3::jsonb IS NOT NULL)) RETURNING id`,
      [job.id, job.attempt_id, dispatchEvidence ? JSON.stringify(dispatchEvidence) : null]);
      if (!dispatched.rowCount) throw problem('attempt_already_dispatched', 403);
      if (dispatchEvidence) {
        const inserted = await client.query(`INSERT INTO probe_billing.attempt_requests
          (attempt_id,hop,domain,pricing,request_bytes,state)
          VALUES($1,$2,$3,$4::jsonb,$5,'dispatched') ON CONFLICT DO NOTHING RETURNING hop`,
        [job.attempt_id, hop, dispatchEvidence.domain, JSON.stringify(dispatchEvidence.pricing),
          dispatchEvidence.requestBytes]);
        if (!inserted.rowCount) throw problem('attempt_already_dispatched', 403);
      }
    });
  }
  async recordAttemptResponse(job, evidence) {
    if (!Number.isInteger(evidence?.hop) || evidence.hop < 0 ||
        !['response', 'provider_error', 'uncertain'].includes(evidence.state) ||
        (evidence.providerStatus !== null &&
          (!Number.isInteger(evidence.providerStatus) || evidence.providerStatus < 100 || evidence.providerStatus > 599)) ||
        (evidence.targetStatus !== null &&
          (!Number.isInteger(evidence.targetStatus) || evidence.targetStatus < 100 || evidence.targetStatus > 599)) ||
        (evidence.providerRef !== null &&
          (typeof evidence.providerRef !== 'string' || evidence.providerRef.length > 256))) {
      throw problem('invalid_attempt_response', 400);
    }
    return transaction(this.pool, async client => {
      const updated = await client.query(`UPDATE probe_billing.attempt_requests SET state=$3,
        provider_ref=$4,provider_status=$5,target_status=$6,completed_at=now()
        WHERE attempt_id=$1 AND hop=$2 AND state='dispatched' RETURNING hop`,
      [job.attempt_id, evidence.hop, evidence.state, evidence.providerRef,
        evidence.providerStatus, evidence.targetStatus]);
      if (!updated.rowCount) throw problem('attempt_response_unmatched', 409);
    });
  }
  async recover() {
    // Never reissue an attempt that might have reached Zyte. Its reservation remains held.
    const expired = await this.pool.query(`SELECT DISTINCT guest_id FROM probe_billing.jobs
      WHERE currency='usd' AND state='leased' AND lease_until<now()`);
    for (const { guest_id: id } of expired.rows) {
      await transaction(this.pool, async client => {
        await lockGuest(client, id);
        const rows = await client.query(`UPDATE probe_billing.jobs SET state='reconcile',lease_until=NULL
          WHERE guest_id=$1 AND state='leased' AND lease_until<now() RETURNING id`, [id]);
        for (const job of rows.rows) await client.query(`UPDATE probe_billing.attempts SET state='uncertain'
          WHERE job_id=$1 AND state IN ('started','dispatched')`, [job.id]);
        for (const job of rows.rows) await client.query(`UPDATE probe_billing.attempt_requests r SET state='uncertain',
          completed_at=COALESCE(r.completed_at,now()) FROM probe_billing.attempts a
          WHERE a.job_id=$1 AND a.id=r.attempt_id AND r.state='dispatched'`, [job.id]);
      });
    }
  }
  async scrubExpiredJobs({ now = new Date() } = {}) {
    const time = new Date(now);
    if (!Number.isFinite(time.getTime())) throw new Error('Invalid scrub time.');
    const result = await transaction(this.pool, async client => {
      // Migration 015 requires a full legacy scrub, while 012 rejects
      // source/rate changes. Try full erasure in a savepoint and fall
      // back to content-only on the legacy freeze error.
      async function scrubLegacy(savepoint, timestamp, states, age) {
        const query = full => `WITH candidates AS (
          SELECT id,${timestamp} FROM probe_billing.jobs
          WHERE currency<>'usd' AND state IN ${states}
          AND ${timestamp}<$1::timestamptz-interval '${age}'
          AND (username IS NOT NULL OR target_url IS NOT NULL OR result IS NOT NULL
            ${full ? "OR source<>'scrubbed' OR rate<>'{}'::jsonb" : ''}) FOR UPDATE
        ) UPDATE probe_billing.jobs j SET username=NULL,target_url=NULL,result=NULL
            ${full ? ",source='scrubbed',rate='{}'::jsonb" : ''}
          FROM candidates c WHERE j.id=c.id RETURNING c.id,c.${timestamp}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        let rows;
        try {
          rows = await client.query(query(true), [time]);
        } catch (error) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          if (error.code !== 'P0001' || error.message !== 'legacy_currency_frozen') throw error;
          rows = await client.query(query(false), [time]);
        }
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return rows;
      }
      const terminalUsd = await client.query(`WITH candidates AS (
        SELECT id,finished_at FROM probe_billing.jobs
        WHERE currency='usd' AND state IN ('settled','absorbed','cancelled')
        AND finished_at<$1::timestamptz-interval '7 days'
        AND (username IS NOT NULL OR target_url IS NOT NULL OR result IS NOT NULL
          OR source<>'scrubbed' OR rate<>'{}'::jsonb) FOR UPDATE
      ) UPDATE probe_billing.jobs j SET username=NULL,target_url=NULL,result=NULL,
          source='scrubbed',rate='{}'::jsonb
        FROM candidates c WHERE j.id=c.id RETURNING c.id,c.finished_at`, [time]);
      const terminalLegacy = await scrubLegacy('legacy_scrub_terminal', 'finished_at',
        "('settled','absorbed','cancelled')", '7 days');
      const ceilingUsd = await client.query(`WITH candidates AS (
        SELECT id,created_at FROM probe_billing.jobs
        WHERE currency='usd' AND state IN ('queued','leased','reconcile')
        AND created_at<$1::timestamptz-interval '90 days'
        AND (username IS NOT NULL OR target_url IS NOT NULL OR result IS NOT NULL
          OR source<>'scrubbed' OR rate<>'{}'::jsonb) FOR UPDATE
      ) UPDATE probe_billing.jobs j SET username=NULL,target_url=NULL,result=NULL,
          source='scrubbed',rate='{}'::jsonb
        FROM candidates c WHERE j.id=c.id RETURNING c.id,c.created_at`, [time]);
      const ceilingLegacy = await scrubLegacy('legacy_scrub_ceiling', 'created_at',
        "('queued','leased','reconcile')", '90 days');
      const usdIds = [...terminalUsd.rows, ...ceilingUsd.rows].map(row => row.id);
      if (usdIds.length) {
        await client.query(`UPDATE probe_billing.attempts a SET dispatch_evidence=NULL
          FROM probe_billing.jobs j WHERE j.id=a.job_id AND j.currency='usd'
          AND a.job_id=ANY($1::uuid[]) AND a.dispatch_evidence IS NOT NULL`, [usdIds]);
      }
      // Identity retention: expired pending emails/tokens, old used
      // tokens, stale rate rows, unconfirmed recovery codes (72h).
      const identity = await pruneIdentityRetention(client);
      const pendingCodes = await client.query(`UPDATE probe_billing.guests
        SET pending_recovery_code_hash=NULL,pending_recovery_code_created_at=NULL
        WHERE currency='usd' AND pending_recovery_code_created_at < $1::timestamptz-interval '72 hours'`, [time]);
      // Hosted-checkout links are bearer secrets; clear them from
      // terminal records after 7 days.
      let checkoutUrls = 0;
      for (const [table, states, currencyGuard] of [
        ['setups', "('confirmed','expired')", "AND currency='usd'"],
        ['recoveries', "('confirmed','expired')", "AND currency='usd'"],
        ['credit_purchases', "('granted','expired','refunded','disputed')", ''],
      ]) {
        const cleared = await client.query(`UPDATE probe_billing.${table}
          SET checkout_url=NULL WHERE state IN ${states} AND checkout_url IS NOT NULL
          ${currencyGuard} AND created_at<$1::timestamptz-interval '7 days'`, [time]);
        checkoutUrls += cleared.rowCount || 0;
      }
      return { terminal: [...terminalUsd.rows, ...terminalLegacy.rows],
        ceiling: [...ceilingUsd.rows, ...ceilingLegacy.rows], identity,
        pendingCodes: pendingCodes.rowCount || 0, checkoutUrls };
    });
    const delayed = result.terminal.filter(row => time - new Date(row.finished_at) > 14 * 86400000).length;
    if (delayed) console.error(`[billing:scrub] delayed_terminal=${delayed}`);
    if (result.ceiling.length) {
      const oldest = Math.floor(result.ceiling.reduce((age, row) =>
        Math.max(age, time - new Date(row.created_at)), 0) / 86400000);
      console.error(`[billing:scrub] ceiling_scrubbed=${result.ceiling.length} oldest_days=${oldest}`);
    }
    return { terminal: result.terminal.length, ceiling: result.ceiling.length, delayed,
      identity: result.identity, pendingCodes: result.pendingCodes,
      checkoutUrls: result.checkoutUrls };
  }
  async reconcile(input) {
    throw problem('usd_allocation_reconciliation_required', 403);
  }
  async reconcileFixture(input) {
    if (input.sandboxFixture !== true || process.env.PROBE_STAGING !== '1' ||
        process.env.PAID_INFRA_ENABLED !== '0' || process.env.PAID_WORKER_ENABLED !== '0' ||
        process.env.PAID_MONEY_PATH_VERIFIED === '1' || process.env.PAID_USD_MONEY_PATH_VERIFIED === '1') {
      throw problem('usd_allocation_reconciliation_required', 403);
    }
    integer(input.supplierMicros, 0);
    if (!/^[0-9a-f-]{36}$/i.test(input.jobId || '') || typeof input.evidenceReference !== 'string' ||
        input.evidenceReference.length < 8 || input.evidenceReference.length > 256 ||
        typeof input.providerReference !== 'string' || !input.providerReference ||
        input.providerReference.length > 256 || input.authoritative !== true ||
        !['billed','not_billed','probe_error'].includes(input.disposition)) throw problem('authoritative_evidence_required', 400);
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.jobs WHERE id=$1', [input.jobId])).rows[0];
      if (!found) throw problem('unknown_job', 404);
      const guest = await lockGuest(client, found.guest_id);
      const job = (await client.query('SELECT * FROM probe_billing.jobs WHERE id=$1 FOR UPDATE', [input.jobId])).rows[0];
      if (job.source !== 'AccountingFixture' || job.rate.synthetic !== true ||
          !input.evidenceReference.startsWith('fixture-usage-export:')) throw problem('synthetic_fixture_required', 403);
      const prior = (await client.query('SELECT * FROM probe_billing.ledger WHERE job_id=$1', [job.id])).rows[0];
      if (prior) {
        if (Number(prior.supplier_micros) !== input.supplierMicros || prior.evidence_reference !== input.evidenceReference) throw problem('reconciliation_conflict');
        return;
      }
      const attempt = (await client.query('SELECT * FROM probe_billing.attempts WHERE job_id=$1 FOR UPDATE', [job.id])).rows[0];
      if (job.state !== 'reconcile' || !attempt) throw problem('job_not_reconcilable');
      if (attempt.provider_ref && attempt.provider_ref !== input.providerReference) throw problem('provider_reference_mismatch');
      if (input.disposition === 'billed' && attempt.state === 'response' && !attempt.provider_ref) {
        throw problem('supplier_reference_unverified');
      }
      // Never transfer provider failures, unknown outcomes or PROBE defects to a guest.
      const chargeable = input.disposition === 'billed' && attempt.state === 'response' &&
        attempt.provider_status === 200 && attempt.target_status && job.result &&
        !job.result.reasonCodes?.includes('paid_integrity_guard') && input.supplierMicros > 0;
      if (chargeable && input.supplierMicros > job.rate.supplierMicros) throw problem('supplier_rate_exceeded');
      if (input.disposition === 'not_billed' && input.supplierMicros !== 0) throw problem('invalid_unbilled_amount');
      const amount = chargeable ? input.supplierMicros + job.rate.marginMicros : 0;
      if (amount > Number(job.reservation_micros)) throw problem('reservation_exceeded');
      if (chargeable && !guest.consent_at) throw problem('missing_consent', 403);
      await client.query(`INSERT INTO probe_billing.ledger
        (guest_id,job_id,kind,micros,supplier_micros,evidence_reference) VALUES($1,$2,$3,$4,$5,$6)`,
      [guest.id, job.id, amount ? 'usage' : 'absorbed', amount, input.supplierMicros, input.evidenceReference]);
      await client.query(`UPDATE probe_billing.guests SET reserved_micros=reserved_micros-$2,
        debt_micros=debt_micros+$3 WHERE id=$1`, [guest.id, job.reservation_micros, amount]);
      await client.query('UPDATE probe_billing.jobs SET state=$2,finished_at=now() WHERE id=$1', [job.id, amount ? 'settled' : 'absorbed']);
      await client.query('UPDATE probe_billing.attempts SET provider_ref=$2 WHERE job_id=$1', [job.id, input.providerReference]);
    });
  }
  async claimCollection(config) {
    return transaction(this.pool, async client => {
      const guest = (await client.query(`SELECT g.* FROM probe_billing.guests g
        WHERE g.currency='usd' AND g.debt_micros >= $1 AND g.state <> 'action_required' AND g.consent_at IS NOT NULL
        AND g.customer_id IS NOT NULL AND g.payment_method_id IS NOT NULL
        AND (g.debt_micros >= $2 OR g.last_collection_at <= now()-interval '1 day')
        AND NOT EXISTS(SELECT 1 FROM probe_billing.collections c WHERE c.guest_id=g.id
          AND c.state IN ('claimed','pending','uncertain','failed'))
        ORDER BY g.last_collection_at FOR UPDATE OF g SKIP LOCKED LIMIT 1`,
      [config.minimumCents * 10000, config.thresholdMicros])).rows[0];
      if (!guest) return null;
      const amount = centsForDebt(guest.debt_micros, config.minimumCents);
      const id = randomUUID();
      await client.query(`INSERT INTO probe_billing.collections(id,guest_id,amount_cents,state,payment_method_id)
        VALUES($1,$2,$3,'claimed',$4)`, [id, guest.id, amount, guest.payment_method_id]);
      return { id, guest_id: guest.id, amount_cents: amount, customer_id: guest.customer_id,
        payment_method_id: guest.payment_method_id, created_at: new Date() };
    });
  }
  async openCollections() {
    return (await this.pool.query(`SELECT c.*,g.customer_id,COALESCE(c.payment_method_id,g.payment_method_id) AS payment_method_id FROM probe_billing.collections c
      JOIN probe_billing.guests g ON g.id=c.guest_id WHERE g.currency='usd' AND c.currency='usd' AND c.state IN ('claimed','pending','uncertain')
      AND NOT EXISTS(SELECT 1 FROM probe_billing.recoveries r WHERE r.collection_id=c.id
        AND r.state IN ('creating','ready','uncertain'))
      ORDER BY c.created_at LIMIT 20`)).rows;
  }
  async paymentResult(collectionId, intent, event = null, recoveryClient = null) {
    const identity = requirePaidIdentity(this.identity);
    const apply = async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.collections WHERE id=$1', [collectionId])).rows[0];
      if (!found) throw problem('unknown_collection', 400);
      const guest = await lockGuest(client, found.guest_id);
      const collection = (await client.query('SELECT * FROM probe_billing.collections WHERE id=$1 FOR UPDATE', [collectionId])).rows[0];
      if (collection.state === 'succeeded' && collection.payment_intent_id !== intent.id &&
          intent.livemode === identity.expectedLivemode && intent.status === 'canceled' && intent.currency === 'usd' &&
          intent.customer === guest.customer_id && intent.amount === Number(collection.amount_cents) &&
          intent.metadata?.probe_guest === guest.id && intent.metadata?.probe_collection === collection.id &&
          (await client.query(`SELECT id FROM probe_billing.recoveries WHERE collection_id=$1
            AND prior_payment_intent_id=$2 AND state='confirmed'`, [collection.id, intent.id])).rowCount) {
        if (event) await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.type, intent.id]);
        return;
      }
      if (intent.livemode !== identity.expectedLivemode || intent.currency !== 'usd' || intent.customer !== guest.customer_id ||
          Number(collection.amount_cents) !== intent.amount || intent.metadata?.probe_collection !== collection.id ||
          intent.metadata?.probe_guest !== guest.id || intentPaymentMethodId(intent) !== (collection.payment_method_id || guest.payment_method_id) ||
          (collection.payment_intent_id && collection.payment_intent_id !== intent.id)) throw problem('payment_ownership_mismatch', 400);
      if (event) {
        const inserted = await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [event.id, event.type, intent.id]);
        if (!inserted.rowCount) return;
      }
      if (collection.state === 'succeeded') return;
      if (intent.status === 'succeeded') {
        if (intent.amount_received !== intent.amount) throw problem('payment_amount_mismatch', 400);
        const micros = BigInt(collection.amount_cents) * 10000n;
        await client.query(`INSERT INTO probe_billing.ledger(guest_id,collection_id,kind,micros)
          VALUES($1,$2,'payment',$3)`, [guest.id, collection.id, (-micros).toString()]);
        await client.query(`UPDATE probe_billing.guests SET debt_micros=debt_micros-$2,
          paid_micros=paid_micros+$2,last_collection_at=now() WHERE id=$1`, [guest.id, micros.toString()]);
        await client.query(`UPDATE probe_billing.collections SET state='succeeded',payment_intent_id=$2,
          completed_at=now() WHERE id=$1`, [collection.id, intent.id]);
      } else if (['requires_payment_method','requires_action','canceled'].includes(intent.status)) {
        await client.query("UPDATE probe_billing.guests SET state=CASE WHEN state='revoked' THEN state ELSE 'action_required' END WHERE id=$1", [guest.id]);
        await client.query("UPDATE probe_billing.collections SET state='failed',payment_intent_id=$2 WHERE id=$1", [collection.id, intent.id]);
      } else {
        // A late processing event must not undo a failed/succeeded event.
        await client.query(`UPDATE probe_billing.collections SET state='pending',payment_intent_id=$2
          WHERE id=$1 AND state IN ('claimed','pending','uncertain')`, [collection.id, intent.id]);
      }
    };
    return recoveryClient ? apply(recoveryClient) : transaction(this.pool, apply);
  }
  async prepareRecovery(id, config) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      if (!['action_required','revoked'].includes(guest.state) || !guest.customer_id || !guest.consent_at ||
          new Date(guest.expires_at).getTime() <= Date.now()) {
        throw problem('recovery_not_required', 403);
      }
      const open = (await client.query(`SELECT * FROM probe_billing.recoveries WHERE guest_id=$1
        AND state IN ('creating','ready','uncertain') ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
      if (open) {
        if (open.terms_hash !== config.termsHash) throw problem('recovery_terms_changed');
        if (open.state === 'ready' && Date.now() - new Date(open.created_at).getTime() < 23 * 3600000) return open;
        throw problem('recovery_pending_operator_review');
      }
      if ((await client.query(`SELECT id FROM probe_billing.setups WHERE guest_id=$1
        AND state IN ('pending','creating','ready','uncertain')`, [id])).rowCount) throw problem('setup_pending_operator_review');
      const outstanding = (await client.query(`SELECT * FROM probe_billing.collections
        WHERE guest_id=$1 AND state<>'succeeded' ORDER BY created_at FOR UPDATE`, [id])).rows;
      if (outstanding.length > 1 || (outstanding.length && !outstanding[0].payment_intent_id)) {
        throw problem('payment_uncertain_operator_review');
      }
      let collection = outstanding[0];
      if (!collection) {
        const amount = centsForDebt(guest.debt_micros, 1);
        if (!amount) throw problem('no_collectible_debt');
        if (amount < 50) throw problem('debt_below_stripe_minimum');
        collection = (await client.query(`INSERT INTO probe_billing.collections
          (id,guest_id,amount_cents,state,payment_method_id) VALUES($1,$2,$3,'failed',$4) RETURNING *`,
        [randomUUID(), id, amount, guest.payment_method_id])).rows[0];
      }
      if (Number(collection.amount_cents) < 50) throw problem('debt_below_stripe_minimum');
      if (BigInt(collection.amount_cents) * 10000n > BigInt(guest.debt_micros)) throw problem('payment_amount_mismatch');
      const recovery = (await client.query(`INSERT INTO probe_billing.recoveries
        (id,guest_id,collection_id,prior_payment_intent_id,customer_id,amount_cents,consent_version,terms_hash,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'creating') RETURNING *`,
      [randomUUID(), id, collection.id, collection.payment_intent_id, guest.customer_id,
        collection.amount_cents, config.consentVersion, config.termsHash])).rows[0];
      return { ...recovery, payment_method_id: collection.payment_method_id || guest.payment_method_id };
    });
  }
  async recoveryForCheckout(id) {
    return (await this.pool.query('SELECT * FROM probe_billing.recoveries WHERE id=$1', [id])).rows[0];
  }
  async recoveryReady(id, checkout) {
    await this.pool.query(`UPDATE probe_billing.recoveries SET state='ready',checkout_id=$2,checkout_url=$3
      WHERE id=$1 AND state='creating'`, [id, checkout.id, checkout.url]);
  }
  async recoveryUncertain(id) {
    await this.pool.query("UPDATE probe_billing.recoveries SET state='uncertain' WHERE id=$1 AND state='creating'", [id]);
  }
  async recoveryResolved(id) {
    await this.pool.query("UPDATE probe_billing.recoveries SET state='expired',checkout_url=NULL WHERE id=$1 AND state='creating'", [id]);
  }
  async expireRecovery(event, checkout) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT * FROM probe_billing.recoveries WHERE id=$1',
        [checkout.metadata.probe_recovery])).rows[0];
      if (!found) throw problem('unowned_recovery', 400);
      await lockGuest(client, found.guest_id);
      const recovery = (await client.query('SELECT * FROM probe_billing.recoveries WHERE id=$1 FOR UPDATE', [found.id])).rows[0];
      if (recovery.customer_id !== checkout.customer || checkout.metadata.probe_guest !== recovery.guest_id ||
          (recovery.checkout_id && recovery.checkout_id !== checkout.id)) throw problem('recovery_ownership_mismatch', 400);
      await client.query(`INSERT INTO probe_billing.payment_events(id,event_type,object_id)
        VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.type, checkout.id]);
      await client.query(`UPDATE probe_billing.recoveries SET state='expired',checkout_url=NULL
        WHERE id=$1 AND state IN ('creating','ready','uncertain')`, [recovery.id]);
    });
  }
  async confirmRecovery(event, checkout, intent, method) {
    const identity = requirePaidIdentity(this.identity);
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT * FROM probe_billing.recoveries WHERE id=$1',
        [checkout.metadata.probe_recovery])).rows[0];
      if (!found) throw problem('unowned_recovery', 400);
      const guest = await lockGuest(client, found.guest_id);
      const collection = (await client.query('SELECT * FROM probe_billing.collections WHERE id=$1 FOR UPDATE', [found.collection_id])).rows[0];
      const recovery = (await client.query('SELECT * FROM probe_billing.recoveries WHERE id=$1 FOR UPDATE', [found.id])).rows[0];
      if (!collection || collection.guest_id !== guest.id || recovery.customer_id !== guest.customer_id ||
          checkout.livemode !== identity.expectedLivemode || checkout.mode !== 'payment' || checkout.status !== 'complete' ||
          checkout.payment_status !== 'paid' || checkout.currency !== 'usd' || checkout.payment_intent !== intent.id ||
          intent.livemode !== identity.expectedLivemode || intent.status !== 'succeeded' || intent.currency !== 'usd' ||
          intent.amount_received !== intent.amount || intent.setup_future_usage !== 'off_session' ||
          method.livemode !== identity.expectedLivemode || method.type !== 'card' ||
          checkout.customer !== recovery.customer_id || intent.customer !== recovery.customer_id ||
          method.customer !== recovery.customer_id || checkout.metadata.probe_guest !== guest.id ||
          checkout.metadata.probe_terms !== recovery.terms_hash ||
          intent.metadata?.probe_recovery !== recovery.id || intent.metadata?.probe_terms !== recovery.terms_hash ||
          intent.metadata?.probe_guest !== guest.id || intent.metadata?.probe_collection !== collection.id ||
          intentPaymentMethodId(intent) !== method.id || !recovery.consent_at ||
          (recovery.checkout_id && recovery.checkout_id !== checkout.id) ||
          Number(recovery.amount_cents) !== checkout.amount_total || Number(recovery.amount_cents) !== intent.amount ||
          Number(collection.amount_cents) !== intent.amount ||
          (collection.payment_intent_id !== recovery.prior_payment_intent_id && collection.payment_intent_id !== intent.id)) {
        throw problem('recovery_ownership_mismatch', 400);
      }
      if (recovery.state === 'confirmed') return;
      if (!['creating','ready','uncertain'].includes(recovery.state) || collection.state === 'succeeded') {
        throw problem('recovery_state_mismatch', 400);
      }
      await client.query('UPDATE probe_billing.collections SET payment_intent_id=$2,payment_method_id=$3 WHERE id=$1',
        [collection.id, intent.id, method.id]);
      await client.query(`UPDATE probe_billing.guests SET payment_method_id=$2,consent_version=$3,
        terms_hash=$4,consent_at=$5 WHERE id=$1`,
      [guest.id, method.id, recovery.consent_version, recovery.terms_hash, recovery.consent_at]);
      await this.paymentResult(collection.id, intent, event, client);
      await client.query("UPDATE probe_billing.recoveries SET state='confirmed',checkout_id=$2,checkout_url=NULL WHERE id=$1",
        [recovery.id, checkout.id]);
    });
  }
  async resume(id, config) {
    return transaction(this.pool, async client => {
      const guest = await lockGuest(client, id);
      if (guest.state !== 'action_required' || !guest.customer_id || !guest.payment_method_id ||
          !guest.consent_at || new Date(guest.expires_at).getTime() <= Date.now()) throw problem('spending_suspended', 403);
      if (BigInt(guest.debt_micros) >= 10000n || BigInt(guest.reserved_micros) !== 0n ||
          (await client.query(`SELECT id FROM probe_billing.collections WHERE guest_id=$1 AND state<>'succeeded'
            UNION ALL SELECT id FROM probe_billing.recoveries WHERE guest_id=$1 AND state IN ('creating','ready','uncertain')
            UNION ALL SELECT id FROM probe_billing.setups WHERE guest_id=$1 AND state IN ('pending','creating','ready','uncertain')`, [id])).rowCount) {
        throw problem('recovery_not_complete');
      }
      await client.query(`UPDATE probe_billing.guests SET state='active',consent_version=$2,terms_hash=$3,consent_at=now()
        WHERE id=$1`, [id, config.consentVersion, config.termsHash]);
    });
  }
  async collectionUncertain(id) {
    await this.pool.query("UPDATE probe_billing.collections SET state='uncertain' WHERE id=$1 AND state='claimed'", [id]);
  }
  async freezeCollection(id) {
    return transaction(this.pool, async client => {
      const found = (await client.query('SELECT guest_id FROM probe_billing.collections WHERE id=$1', [id])).rows[0];
      if (!found) return;
      await lockGuest(client, found.guest_id);
      await client.query("UPDATE probe_billing.guests SET state=CASE WHEN state='revoked' THEN state ELSE 'action_required' END WHERE id=$1", [found.guest_id]);
      await client.query("UPDATE probe_billing.collections SET state='uncertain' WHERE id=$1 AND state IN ('claimed','pending','uncertain')", [id]);
    });
  }
}
module.exports = { Store, problem, requirePaidIdentity, authorized, reserveAllowed, centsForDebt, intentPaymentMethodId };
