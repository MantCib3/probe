ALTER TABLE probe_billing.credit_purchases
  ADD COLUMN review_reason text
  CHECK (review_reason IS NULL OR review_reason IN ('cap_exceeded'));
