-- Paid capture recycling and settle atomicity (Brief F).
-- Reservations gain a durable delivered state (set before the
-- response is written, so a post-write failure can park for
-- reconciliation instead of refunding a delivered capture), the
-- cost class, and whether a provider request was billed. No
-- username, URL, domain or source name is stored here.
ALTER TABLE probe_billing.credit_reservations
  DROP CONSTRAINT credit_reservations_state_check;
ALTER TABLE probe_billing.credit_reservations
  ADD CONSTRAINT credit_reservations_state_check
  CHECK (state IN ('reserved','delivered','settled','refunded','released','cancelled'));
ALTER TABLE probe_billing.credit_reservations
  ADD COLUMN cost_class text CHECK (cost_class IN ('regular','hard','screenshot')),
  ADD COLUMN provider_billed boolean NOT NULL DEFAULT false,
  ADD COLUMN billed_at timestamptz,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN charge_credits integer CHECK (charge_credits > 0),
  ADD COLUMN reconciliation_at timestamptz;
CREATE INDEX credit_reservations_billed
  ON probe_billing.credit_reservations(billed_at)
  WHERE provider_billed;
CREATE INDEX credit_reservations_guest_refunded_billed
  ON probe_billing.credit_reservations(guest_id, resolved_at)
  WHERE provider_billed AND state = 'refunded';
CREATE INDEX credit_reservations_open_age
  ON probe_billing.credit_reservations(state, created_at)
  WHERE state IN ('reserved','delivered');
