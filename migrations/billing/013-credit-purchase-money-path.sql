-- Brief E paid money path. Migration 012 was already taken by the job
-- content scrub, so the shortfall/money-path columns land in 013.
-- Amount-aware cumulative refund/dispute accounting, persisted
-- shortfall, refund claim/idempotency-key state, parked-at timing for
-- the operator sweep, and a hashed pack-start IP for velocity limits.
-- No username, URL, source name or raw IP is stored.
ALTER TABLE probe_billing.credit_purchases
  ADD COLUMN shortfall_credits integer NOT NULL DEFAULT 0
    CHECK (shortfall_credits >= 0),
  ADD COLUMN refunded_cents integer NOT NULL DEFAULT 0
    CHECK (refunded_cents >= 0),
  ADD COLUMN disputed_cents integer NOT NULL DEFAULT 0
    CHECK (disputed_cents >= 0),
  ADD COLUMN revoked_credits integer NOT NULL DEFAULT 0
    CHECK (revoked_credits >= 0),
  ADD COLUMN refund_key text,
  ADD COLUMN parked_at timestamptz,
  ADD COLUMN start_ip_hash text
    CHECK (start_ip_hash IS NULL OR start_ip_hash ~ '^[a-f0-9]{64}$');

ALTER TABLE probe_billing.credit_purchases
  ADD CONSTRAINT credit_purchases_refunded_within_amount
    CHECK (refunded_cents <= amount_cents),
  ADD CONSTRAINT credit_purchases_disputed_within_amount
    CHECK (disputed_cents <= amount_cents),
  ADD CONSTRAINT credit_purchases_revoked_within_credits
    CHECK (revoked_credits <= credits),
  ADD CONSTRAINT credit_purchases_shortfall_within_credits
    CHECK (shortfall_credits <= credits);

-- Backfill terminal legacy rows from the state and ledger that exist.
UPDATE probe_billing.credit_purchases
  SET refunded_cents = amount_cents WHERE state = 'refunded';
UPDATE probe_billing.credit_purchases
  SET disputed_cents = amount_cents WHERE state = 'disputed';
UPDATE probe_billing.credit_purchases p
  SET revoked_credits = LEAST(p.credits, COALESCE((
        SELECT sum(e.credits)::int FROM probe_billing.credit_entries e
        WHERE e.purchase_id = p.id AND e.kind = 'revoke'), 0))
  WHERE p.state IN ('refunded', 'disputed');
UPDATE probe_billing.credit_purchases p
  SET shortfall_credits = p.credits - p.revoked_credits
  WHERE p.state IN ('refunded', 'disputed')
    AND EXISTS (SELECT 1 FROM probe_billing.credit_entries e
      WHERE e.purchase_id = p.id AND e.kind = 'grant');
UPDATE probe_billing.credit_purchases
  SET parked_at = created_at
  WHERE state = 'uncertain' AND review_reason = 'cap_exceeded';
UPDATE probe_billing.credit_purchases
  SET refund_key = 'probe-pack-cap-refund-' || id::text
  WHERE refund_id IS NOT NULL OR refund_attempt_count > 0;

-- A parked purchase awaiting refund must not block recording a second
-- parked purchase (for example an expired checkout that was paid late
-- while another checkout is open). One active open purchase per guest
-- remains enforced; parked rows are excluded from that index and are
-- handled by the refund/sweep path.
DROP INDEX probe_billing.one_open_credit_purchase;
CREATE UNIQUE INDEX one_open_credit_purchase
  ON probe_billing.credit_purchases(guest_id)
  WHERE state IN ('pending', 'creating', 'ready', 'uncertain')
    AND review_reason IS NULL;

CREATE INDEX credit_purchases_start_ip_velocity
  ON probe_billing.credit_purchases(start_ip_hash, created_at)
  WHERE start_ip_hash IS NOT NULL;
CREATE INDEX credit_purchases_parked_sweep
  ON probe_billing.credit_purchases(parked_at)
  WHERE state = 'uncertain' AND review_reason = 'cap_exceeded';

-- Shortfall and dispute re-grant are ledger-visible; reservations
-- cancelled against a revoked purchase are a distinct terminal state.
ALTER TABLE probe_billing.credit_entries
  DROP CONSTRAINT IF EXISTS credit_entries_kind_check;
ALTER TABLE probe_billing.credit_entries
  ADD CONSTRAINT credit_entries_kind_check
    CHECK (kind IN ('grant', 'reserve', 'settle', 'refund', 'release',
      'revoke', 'shortfall', 'regrant'));
ALTER TABLE probe_billing.credit_reservations
  DROP CONSTRAINT IF EXISTS credit_reservations_state_check;
ALTER TABLE probe_billing.credit_reservations
  ADD CONSTRAINT credit_reservations_state_check
    CHECK (state IN ('reserved', 'settled', 'refunded', 'released', 'cancelled'));
