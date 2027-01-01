-- Historical checkouts have no selected country and must not be granted.
-- State counts use the self-entered billing state for gross paid transactions,
-- including later refunds and disputes; this is not a tax-period calculation.
ALTER TABLE probe_billing.credit_purchases
  ADD COLUMN selected_country text CHECK (selected_country IN ('AU','NZ','US')),
  ADD COLUMN billing_us_state text CHECK (billing_us_state IN (
    'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL',
    'IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE',
    'NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD',
    'TN','TX','UT','VT','VA','WA','WV','WI','WY')),
  ADD COLUMN state_monitoring_alerted_at timestamptz,
  ADD COLUMN state_monitoring_alert_pending_at timestamptz,
  ADD COLUMN state_monitoring_alert_lease_token uuid,
  ADD COLUMN state_monitoring_alert_lease_until timestamptz;

ALTER TABLE probe_billing.credit_purchases
  DROP CONSTRAINT credit_purchases_review_reason_check;
ALTER TABLE probe_billing.credit_purchases
  ADD CONSTRAINT credit_purchases_review_reason_check
  CHECK (review_reason IS NULL OR review_reason IN
    ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable'));

DROP INDEX probe_billing.credit_purchases_parked_sweep;
CREATE INDEX credit_purchases_parked_sweep
  ON probe_billing.credit_purchases(parked_at)
  WHERE state = 'uncertain' AND review_reason IN
    ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable');
CREATE INDEX credit_purchases_billing_us_state
  ON probe_billing.credit_purchases(billing_us_state)
  WHERE billing_us_state IS NOT NULL;
