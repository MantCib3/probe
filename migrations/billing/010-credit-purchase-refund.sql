ALTER TABLE probe_billing.credit_purchases
  ADD COLUMN refund_id text,
  ADD COLUMN refund_requested_at timestamptz,
  ADD COLUMN refund_attempt_count integer NOT NULL DEFAULT 0;
