'use strict';

// Email-based balance recovery (opt-in). The verified email is the
// future subscriber identity anchor; there is no second identity
// system, no guest merging and no balance movement. Rebinding rotates
// token_hash/csrf_hash on the same guest row exactly as recovery-code
// restore does, so the old session dies and ledger state (balance,
// reservations, parked purchases, cap accounting) is untouched.
// Email is used for nothing else: no marketing, no notifications
// beyond verify/recover/change/remove notices. Plaintext email at
// rest is a new PII class for PROBE (required to send mail);
// encryption at rest is the DB/hosting layer, app-level encryption
// key management is out of scope unless the operator directs it.

const { randomUUID, createHash } = require('node:crypto');
const { transaction } = require('./db');

const TOKEN_TTL_MINUTES = 30;
// Per-email-hash 3/hour and 10/day; per-IP 10/hour; per-guest 5/day.
// Verify mail uses the same email/guest limits.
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
async function pruneRateLimits(client) {
  await client.query(`DELETE FROM probe_billing.email_recovery_rate_limits
    WHERE window_start < now() - interval '2 days'`);
}

class EmailRecoveryStore {
  constructor(pool) { this.pool = pool; }

  async recoveryEmailStatus(guestId) {
    const row = (await this.pool.query(`SELECT email, verified_at
      FROM probe_billing.guest_recovery_emails WHERE guest_id=$1`, [guestId])).rows[0];
    if (!row) return null;
    // Masked only: a hijacked session learns no full address.
    return { maskedEmail: maskEmail(row.email), verified: Boolean(row.verified_at) };
  }

  // Attach (or replace) the recovery email. Unverified until the
  // verify token is redeemed from an authenticated session.
  // Enumeration-safe: an address attached to another guest, a rate
  // limit, and success are indistinguishable to the caller; only
  // 'send' carries mail to send. No merging, no balance movement.
  async attachRecoveryEmail(guestId, email, tokenHash) {
    const eHash = emailHash(email);
    try {
      return await transaction(this.pool, async client => {
        await lockGuest(client, guestId);
        await pruneRateLimits(client);
        const within = [
          await consume(client, 'email-hour', eHash, 'hour', RATE_LIMITS.emailHour),
          await consume(client, 'email-day', eHash, 'day', RATE_LIMITS.emailDay),
          await consume(client, 'guest-day', hash(guestId), 'day', RATE_LIMITS.guestDay),
        ].every(Boolean);
        if (!within) return { outcome: 'rate_limited' };
        const conflict = (await client.query(`SELECT guest_id FROM probe_billing.guest_recovery_emails
          WHERE email_hash=$1 AND guest_id<>$2`, [eHash, guestId])).rows[0];
        if (conflict) return { outcome: 'conflict' };
        const existing = (await client.query(`SELECT * FROM probe_billing.guest_recovery_emails
          WHERE guest_id=$1 FOR UPDATE`, [guestId])).rows[0];
        if (existing && existing.email_hash === eHash && existing.verified_at) {
          return { outcome: 'already_verified' };
        }
        const previousEmail = existing && existing.email_hash !== eHash ? existing.email : null;
        // Replacing invalidates the prior email and all outstanding tokens.
        await client.query('DELETE FROM probe_billing.email_recovery_tokens WHERE guest_id=$1', [guestId]);
        await client.query(`INSERT INTO probe_billing.guest_recovery_emails
            (guest_id, email, email_hash, verified_at)
          VALUES($1,$2,$3,NULL)
          ON CONFLICT (guest_id) DO UPDATE
            SET email=EXCLUDED.email, email_hash=EXCLUDED.email_hash,
                verified_at=NULL, updated_at=now()`,
        [guestId, email, eHash]);
        await client.query(`INSERT INTO probe_billing.email_recovery_tokens
            (id, guest_id, purpose, token_hash, expires_at)
          VALUES($1,$2,'verify',$3, now() + ($4 || ' minutes')::interval)`,
        [randomUUID(), guestId, tokenHash, String(TOKEN_TTL_MINUTES)]);
        return { outcome: 'send', previousEmail };
      });
    } catch (error) {
      // Concurrent attach of the same address to another guest.
      if (error && error.code === '23505') return { outcome: 'conflict' };
      throw error;
    }
  }

  // Logged-out recovery request. Generic outcome either way; mail is
  // sent only for a verified email within every rate limit.
  async requestRecoveryEmail(email, ipHash, tokenHash) {
    const eHash = emailHash(email);
    return transaction(this.pool, async client => {
      await pruneRateLimits(client);
      const within = [
        await consume(client, 'email-hour', eHash, 'hour', RATE_LIMITS.emailHour),
        await consume(client, 'email-day', eHash, 'day', RATE_LIMITS.emailDay),
        await consume(client, 'ip-hour', ipHash, 'hour', RATE_LIMITS.ipHour),
      ].every(Boolean);
      if (!within) return { outcome: 'rate_limited' };
      const row = (await client.query(`SELECT guest_id, email FROM probe_billing.guest_recovery_emails
        WHERE email_hash=$1 AND verified_at IS NOT NULL`, [eHash])).rows[0];
      if (!row) return { outcome: 'none' };
      // Lock ordering everywhere: guest, then tokens.
      await lockGuest(client, row.guest_id);
      if (!await consume(client, 'guest-day', hash(row.guest_id), 'day', RATE_LIMITS.guestDay)) {
        return { outcome: 'rate_limited' };
      }
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE guest_id=$1 AND purpose='recover'`, [row.guest_id]);
      await client.query(`INSERT INTO probe_billing.email_recovery_tokens
          (id, guest_id, purpose, token_hash, expires_at)
        VALUES($1,$2,'recover',$3, now() + ($4 || ' minutes')::interval)`,
      [randomUUID(), row.guest_id, tokenHash, String(TOKEN_TTL_MINUTES)]);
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
  // same guest; possession of the inbox alone mints no session.
  async redeemVerifyToken(guestId, tokenHash) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const token = (await client.query(`SELECT * FROM probe_billing.email_recovery_tokens
        WHERE token_hash=$1 FOR UPDATE`, [tokenHash])).rows[0];
      if (!token || token.guest_id !== guestId || token.purpose !== 'verify' ||
          token.used_at || new Date(token.expires_at).getTime() <= Date.now()) {
        throw problem('invalid_email_token', 401);
      }
      await client.query('UPDATE probe_billing.email_recovery_tokens SET used_at=now() WHERE id=$1', [token.id]);
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE guest_id=$1 AND purpose='verify' AND used_at IS NULL`, [guestId]);
      const updated = await client.query(`UPDATE probe_billing.guest_recovery_emails
        SET verified_at=COALESCE(verified_at, now()), updated_at=now()
        WHERE guest_id=$1 RETURNING email`, [guestId]);
      if (!updated.rowCount) throw problem('invalid_email_token', 401);
      return { maskedEmail: maskEmail(updated.rows[0].email) };
    });
  }

  // Rebind: rotate the session on the same guest row, exactly as
  // recovery-code restore does. The recovery code stays valid.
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
      await client.query('UPDATE probe_billing.email_recovery_tokens SET used_at=now() WHERE id=$1', [token.id]);
      await client.query(`DELETE FROM probe_billing.email_recovery_tokens
        WHERE guest_id=$1 AND purpose='recover' AND used_at IS NULL`, [peek.guestId]);
      await client.query(`UPDATE probe_billing.guests SET token_hash=$2,csrf_hash=$3,
        expires_at=now()+interval '30 days',
        state=CASE WHEN state='active' THEN 'action_required' ELSE state END
        WHERE id=$1`, [peek.guestId, newTokenHash, newCsrfHash]);
      return peek.guestId;
    });
  }

  async removeRecoveryEmail(guestId) {
    return transaction(this.pool, async client => {
      await lockGuest(client, guestId);
      const existing = (await client.query(`SELECT email FROM probe_billing.guest_recovery_emails
        WHERE guest_id=$1 FOR UPDATE`, [guestId])).rows[0];
      await client.query('DELETE FROM probe_billing.email_recovery_tokens WHERE guest_id=$1', [guestId]);
      await client.query('DELETE FROM probe_billing.guest_recovery_emails WHERE guest_id=$1', [guestId]);
      return { previousEmail: existing ? existing.email : null };
    });
  }
}

module.exports = { EmailRecoveryStore, emailHash, emailTokenHash, maskEmail,
  TOKEN_TTL_MINUTES, RATE_LIMITS };
