-- Historical cap_exceeded rows cannot be reliably reclassified.
ALTER TABLE probe_billing.credit_purchases DROP CONSTRAINT credit_purchases_review_reason_check;
ALTER TABLE probe_billing.credit_purchases ADD CONSTRAINT credit_purchases_review_reason_check
  CHECK (review_reason IS NULL OR review_reason IN
    ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable'));
DROP INDEX probe_billing.credit_purchases_parked_sweep;
CREATE INDEX credit_purchases_parked_sweep ON probe_billing.credit_purchases(parked_at)
  WHERE state='uncertain' AND review_reason IN
    ('cap_exceeded','billing_address_invalid','expired_paid','config_unavailable');

CREATE TABLE probe_billing.pack_operator_alerts (
  kind text NOT NULL CHECK (kind IN ('state_threshold','refund_failure')),
  target text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (kind,target)
);
REVOKE ALL ON probe_billing.pack_operator_alerts FROM PUBLIC;

INSERT INTO probe_billing.pack_operator_alerts(kind,target)
SELECT 'state_threshold', billing_us_state FROM probe_billing.credit_purchases
WHERE billing_us_state IS NOT NULL GROUP BY billing_us_state HAVING count(*) >= 150
ON CONFLICT DO NOTHING;
