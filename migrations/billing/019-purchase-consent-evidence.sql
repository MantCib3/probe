-- Consent evidence per pack purchase. Purchases created before this
-- migration keep NULL: evidence is never backfilled. 017 (and the
-- legacy 018 name) belong to the territory allow-list change.
ALTER TABLE probe_billing.credit_purchases
  ADD COLUMN consent_hash text CHECK (consent_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN terms_revision text,
  ADD COLUMN consented_at timestamptz,
  ADD CONSTRAINT credit_purchases_consent_evidence CHECK (
    num_nulls(consent_hash, terms_revision, consented_at) IN (0, 3));
