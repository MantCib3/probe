'use strict';

// Email-based balance recovery (opt-in). The verified email is the
// future subscriber identity anchor; there is no second identity
// system, no guest merging and no balance movement. Rebinding rotates
// token_hash/csrf_hash on the same guest row exactly as recovery-code
// restore does, so the old session dies and ledger state (balance,
// reservations, parked purchases, cap accounting) is untouched.
// Email is used for nothing else: no marketing, no notifications
// beyond verify/recover/change/remove/success notices. Plaintext
// email at rest is a new PII class for PROBE (required to send mail);
// encryption at rest is the DB/hosting layer, app-level encryption
// key management is out of scope unless the operator directs it.
//
// Brief G identity rules:
// - Verified and pending addresses are separate records. The verified
//   address remains valid until a replacement is verified.
// - A pending address expires after 72 hours and never blocks the
//   inbox owner: whoever verifies first wins, other pending rows for
//   the address are removed (verified reclaim beats a squat).
// - Status exposes only the verified masked address plus a generic
//   pending flag. An attach that cannot proceed (address verified
//   for another guest, rate limit) still records a generic pending
//   marker, so status cannot reveal the attach outcome.
// - Attach and recovery-request quotas are separate buckets, and a
//   new recovery request does not invalidate earlier links.

const { randomUUID, createHash } = require('node:crypto');
const { transaction } = require('./db');

const TOKEN_TTL_MINUTES = 30;
const PENDING_TTL_HOURS = 72;
// Attach: per-email-hash 3/hour and 10/day; per-guest 5/day.
// Request: per-email-hash 3/hour and 10/day; per-IP 10/hour;
// per-guest 5/day. The buckets are separate so exhausting one
// surface never blocks the other.
const RATE_LIMITS = Object.freeze({
  emailHour: 3, emailDay: 10, ipHour: 10, guestDay: 5,
});

function problem(code, status = 409) {
  const error = new Error(code);
  error.publicCode = code;
  error.status = status;
  return error;
}
const hash = value => createHash('sha256').update(value).digest('hex');
function emailHash(email) { return hash(`probe-paid-email-v1:${email}`); }
function emailTokenHash(token) { return hash(`probe-paid-email-recovery-v1:${token}`); }
function maskEmail(email) {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email[0]}•••@${email.slice(at + 1)}`;
}
async function lockGuest(client, id) {
  const row = (await client.query('SELECT * FROM probe_billing.guests WHERE id=$1 FOR UPDATE', [id])).rows[0];
  if (!row) throw problem('session_required', 401);
  if (row.currency !== 'usd') throw problem('legacy_currency_frozen', 409);
  return row;
}
// Fixed-window counter; returns true when this hit is within limit.
// Bucket keys carry hashed identifiers only, never raw email/IP.
async function consume(client, scope, identifierHash, window, limit) {
  const row = (await client.query(`INSERT INTO probe_billing.email_recovery_rate_limits
      (bucket_key, window_start, count)
    VALUES($1, date_trunc($2, now()), 1)
    ON CONFLICT (bucket_key, window_start)
    DO UPDATE SET count = probe_billing.email_recovery_rate_limits.count + 1
    RETURNING count`, [`${scope}:${identifierHash}`, window])).rows[0];
  return row.count <= limit;
}
// Retention: expired pending addresses (72h), expired tokens and
// used tokens after 7 days, rate-limit rows after 2 days. Runs
// opportunistically on attach/request and from the scheduled scrub.
async function pruneIdentityRetention(client) {
  const pending = await client.query(`DELETE FROM probe_billing.guest_recovery_email_pending
    WHERE expires_at <= now()`);
  const tokens = await client.query(`DELETE FROM probe_billing.email_recovery_tokens
    WHERE expires_at <= now() OR used_at < now() - interval '7 days'`);
  const rate = await client.query(`DELETE FROM probe_billing.email_recovery_rate_limits
    WHERE window_start < now() - interval '2 days'`);
  return { pending: pending.rowCount || 0, tokens: tokens.rowCount || 0,
    rateLimits: rate.rowCount || 0 };
}
// Generic pending marker: makes a refused attach indistinguishable
// in status from one awaiting verification. An existing unexpired
// pending row already gives that shape and is left untouched.
async function ensurePendingMarker(client, guestId) {
  await client.query(`INSERT INTO probe_billing.guest_recovery_email_pending
      (guest_id, email, email_hash, expires_at)
    VALUES($1, NULL, NULL, now() + ($2 || ' hours')::interval)
    ON CONFLICT (guest_id) DO NOTHING`,
  [guestId, String(PENDING_TTL_HOURS)]);
}

class EmailRecoveryStore {
  constructor(pool) { this.pool = pool; }

  // Verified masked address only, plus a generic pending flag. The
  // pending address is never shown: showing it would reveal whether
  // an attach succeeded or conflicted.
  async recoveryEmailStatus(guestId) {
    const verified = (await this.pool.query(`SELECT email
      FROM probe_billing.guest_recovery_emails WHERE guest_id=$1`, [guestId])).rows[0];
    const pending = (await this.pool.query(`SELECT 1 FROM probe_billing.guest_recovery_email_pending
      WHERE guest_id=$1 AND expires_at > now()`, [guestId])).rows[0];
    return {
      recoveryEmail: verified
        ? { maskedEmail: maskEmail(verified.email), verified: true } : null,
      recoveryEmailPending: Boolean(pending),
    };
  }

  // Attach (or stage a replacement) recovery email. The verified
  // address, if any, is untouched until the new address verifies.
  // Enumeration-safe: an address verified for another guest, a rate
  // limit, and success are indistinguishable to the caller and in
  // status; only 'send' carries mail to send. No merging, no
  // balance movement.
  async attachRecoveryEmail(guestId, email, tokenHash) {
    const eHash = emailHash(email);
    try {
      return await transaction(this.pool, async client => {
        await lockGuest(client, guestId);
        await pruneIdentityRetention(client);
        const within = [
          await consume(client, 'attach-email-hour', eHash, 'hour', RATE_LIMITS.emailHour),
          await consume(client, 'attach-email-day', eHash, 'day', RATE_LIMITS.emailDay),
          await consume(client, 'attach-guest-day', hash(guestId), 'day', RATE_LIMITS.guestDay),
        ].every(Boolean);
        if (!within) {
          await ensurePendingMarker(client, guestId);
          return { outcome: 'rate_limited' };
        }
        const verified = (await client.query(`SELECT guest_id, email
          FROM probe_billing.guest_recovery_emails WHERE email_hash=$1`, [eHash])).rows[0];
        if (verified && verified.guest_id === guestId) {
          // Already their verified address; cancel any staged change.
          await client.query('DELETE FROM probe_billing.guest_recovery_email_pending WHERE guest_id=$1', [guestId]);
          await client.query(`DELETE FROM probe_billing.email_recovery_tokens
            WHERE guest_id=$1 AND purpose='verify'`, [guestId]);
          return { outcome: 'already_verified' };
        }
        if (verified) {
          await ensurePendingMarker(client, guestId);
          return { outcome: 'conflict' };
        }
        // Pending rows for this address on other guests do not block:
        // verification is the proof of inbox control.
        await client.query(`INSERT INTO probe_billing.guest_recovery_email_pending
            (guest_id, email, email_hash, created_at, expires_at)
          VALUES($1,$2,$3, now(), now() + ($4 || ' hours')::interval)
          ON CONFLICT (guest_id) DO UPDATE
            SET email=EXCLUDED.email, email_hash=EXCLUDED.email_hash,
                created_at=now(), expires_at=EXCLUDED.expires_at`,
        [guestId, email, eHash, String(PENDING_TTL_HOURS)]);
        // Verify links for a superseded pending address die; links
        // for this same address stay valid.
        await client.query(`DELETE FROM probe_billing.email_recovery_tokens
          WHERE guest_id=$1 AND purpose='verify'
            AND (email_hash IS NULL OR email_hash <> $2)`, [guestId, eHash]);
        await client.query(`INSERT INTO probe_billing.email_recovery_tokens
            (id, guest_id, purpose, token_hash, email_hash, expires_at)
          VALUES($1,$2,'verify',$3,$4, now() + ($5 || ' minutes')::interval)`,
        [randomUUID(), guestId, tokenHash, eHash, String(TOKEN_TTL_MINUTES)]);
        return { outcome: 'send' };
      });
    } catch (error) {
      // Concurrent verification of the same address by another guest.
      if (error && error.code === '23505') return { outcome: 'conflict' };
      throw error;
    }
  }

  // Logged-out recovery request. Generic outcome either way; mail is
  // sent only for a verified email within every rate limit. A new
  // request does not invalidate earlier unexpired links.
  async requestRecoveryEmail(email, ipHash, tokenHash) {
    const eHash = emailHash(email);
    return transaction(this.pool, async client => {
      await pruneIdentityRetention(client);
      const within = [
        await consume(client, 'request-email-hour', eHash, 'hour', RATE_LIMITS.emailHour),
        await consume(client, 'request-email-day', eHash, 'day', RATE_LIMITS.emailDay),
        await consume(client, 'request-ip-hour', ipHash, 'hour', RATE_LIMITS.ipHour),
      ].every(Boolean);
      if (!within) return { outcome: 'rate_limited' };
      const row = (await client.query(`SELECT guest_id, email FROM probe_billing.guest_recovery_emails
        WHERE email_hash=$1`, [eHash])).rows[0];
      if (!row) return { outcome: 'none' };
      // Lock ordering everywhere: guest, then tokens.
      await lockGuest(client, row.guest_id);
      if (!await consume(client, 'request-guest-day', hash(row.guest_id), 'day', RATE_LIMITS.guestDay)) {
        return { outcome: 'rate_limited' };
      }
      await client.query(`INSERT INTO probe_billing.email_recovery_tokens
          (id, guest_id, purpose, token_hash, email_hash, expires_at)
        VALUES($1,$2,'recover',$3,$4, now() + ($5 || ' minutes')::interval)`,
      [randomUUID(), row.guest_id, tokenHash, eHash, String(TOKEN_TTL_MINUTES)]);
      return { outcome: 'send', email: row.email };
    });
  }

  // Purpose peek without consuming, so the route can apply the right
  // session rules. Null for unknown/used/expired tokens.
  async peekEmailToken(tokenHash) {
    const row = (await this.pool.query(`SELECT guest_id, purpose FROM probe_billing.email_recovery_tokens
      WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()`, [tokenHash])).rows[0];
    return row ? { guestId: row.guest_id, purpose: row.purpose } : null;
  }

  // Verification completes only from an authenticated session for the
  // same guest; possession of the inbox alone mints no session. On
  // success the pending address becomes the verified address (the
  // previous verified address is returned so the route can notify
  // it), and every other pending row for the address is removed.
  async redeemVerifyToken(guestId, tokenHash) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const token = (await client.query(`SELECT * FROM probe_billing.email_recovery_tokens
        WHERE token_hash=$1 FOR UPDATE`, [tokenHash])).rows[0];
      if (!token || token.guest_id !== guestId || token.purpose !== 'verify' ||
          token.used_at || new Date(token.expires_at).getTime() <= Date.now()) {
        throw problem('invalid_email_token', 401);
      }
      const pending = (await client.query(`SELECT * FROM probe_billing.guest_recovery_email_pending
        WHERE guest_id=$1 FOR UPDATE`, [guestId])).rows[0];
      if (!pending || !pending.email_hash || pending.email_hash !== token.email_hash ||
          new Date(pending.expires_at).getTime() <= Date.now()) {
        throw problem('invalid_email_token', 401);
      }
      const clash = (await client.query(`SELECT guest_id FROM probe_billing.guest_recovery_emails
        WHERE email_hash=$1 AND guest_id<>$2`, [pending.email_hash, guestId])).rows[0];
      if (clash) throw problem('invalid_email_token', 401);
      const previous = (await client.query(`SELECT email, email_hash
        FROM probe_billing.guest_recovery_emails WHERE guest_id=$1 FOR UPDATE`, [guestId])).rows[0];
      await client.query('UPDATE probe_billing.email_recovery_tokens SET used_at=now() WHERE id=$1', [token.id]);
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE guest_id=$1 AND purpose='verify' AND used_at IS NULL`, [guestId]);
      await client.query(`INSERT INTO probe_billing.guest_recovery_emails
          (guest_id, email, email_hash, verified_at)
        VALUES($1,$2,$3, now())
        ON CONFLICT (guest_id) DO UPDATE
          SET email=EXCLUDED.email, email_hash=EXCLUDED.email_hash,
              verified_at=now(), updated_at=now()`,
      [guestId, pending.email, pending.email_hash]);
      // Verified reclaim: no other guest keeps a pending claim, and
      // their verify links for this address die with it.
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE purpose='verify' AND email_hash=$1 AND guest_id<>$2 AND used_at IS NULL`,
      [pending.email_hash, guestId]);
      await client.query(`DELETE FROM probe_billing.guest_recovery_email_pending
        WHERE email_hash=$1`, [pending.email_hash]);
      return { maskedEmail: maskEmail(pending.email),
        previousEmail: previous && previous.email_hash !== pending.email_hash
          ? previous.email : null };
    });
  }

  // Rebind: rotate the session on the same guest row, exactly as
  // recovery-code restore does. The recovery code stays valid.
  // Returns the verified address so the route can send a success
  // notice; other outstanding recovery links die on success.
  async redeemRecoverToken(tokenHash, newTokenHash, newCsrfHash) {
    const peek = await this.peekEmailToken(tokenHash);
    if (!peek || peek.purpose !== 'recover') throw problem('invalid_email_token', 401);
    return transaction(this.pool, async client => {
      await lockGuest(client, peek.guestId);
      const token = (await client.query(`SELECT * FROM probe_billing.email_recovery_tokens
        WHERE token_hash=$1 FOR UPDATE`, [tokenHash])).rows[0];
      if (!token || token.guest_id !== peek.guestId || token.purpose !== 'recover' ||
          token.used_at || new Date(token.expires_at).getTime() <= Date.now()) {
        throw problem('invalid_email_token', 401);
      }
      const verified = (await client.query(`SELECT email, email_hash
        FROM probe_billing.guest_recovery_emails WHERE guest_id=$1`, [peek.guestId])).rows[0];
      if (!verified || (token.email_hash && verified.email_hash !== token.email_hash)) {
        throw problem('invalid_email_token', 401);
      }
      await client.query('UPDATE probe_billing.email_recovery_tokens SET used_at=now() WHERE id=$1', [token.id]);
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE guest_id=$1 AND purpose='recover' AND used_at IS NULL`, [peek.guestId]);
      await client.query(`UPDATE probe_billing.guests SET token_hash=$2,csrf_hash=$3,
        expires_at=now()+interval '30 days',
        state=CASE WHEN state='active' THEN 'action_required' ELSE state END
        WHERE id=$1`, [peek.guestId, newTokenHash, newCsrfHash]);
      return { guestId: peek.guestId, email: verified.email };
    });
  }

  // Removal deletes the verified address, any pending address and
  // all outstanding tokens. Only a verified previous address is
  // returned for the removal notice: mailing an unverified pending
  // address would spam (or tip off) whoever owns that inbox.
  async removeRecoveryEmail(guestId) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const existing = (await client.query(`SELECT email FROM probe_billing.guest_recovery_emails
        WHERE guest_id=$1 FOR UPDATE`, [guestId])).rows[0];
      await client.query('DELETE FROM probe_billing.email_recovery_tokens WHERE guest_id=$1', [guestId]);
      await client.query('DELETE FROM probe_billing.guest_recovery_email_pending WHERE guest_id=$1', [guestId]);
      await client.query('DELETE FROM probe_billing.guest_recovery_emails WHERE guest_id=$1', [guestId]);
      return { previousEmail: existing ? existing.email : null };
    });
  }

  async pruneRetention() {
    return transaction(this.pool, client => pruneIdentityRetention(client));
  }
}

module.exports = { EmailRecoveryStore, emailHash, emailTokenHash, maskEmail,
  pruneIdentityRetention, TOKEN_TTL_MINUTES, PENDING_TTL_HOURS, RATE_LIMITS };
