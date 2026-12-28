-- Brief G: identity, consent and suppression hardening.
--
-- Verified recovery email and pending (unverified) recovery email are
-- separate records. The verified address stays valid for recovery
-- until a replacement is verified; a pending address expires after
-- 72 hours and never blocks the inbox owner from attaching and
-- verifying the same address (verified reclaim beats an unverified
-- squat, so pending email_hash is deliberately not unique). A pending
-- row with NULL email/email_hash is a generic "verification pending"
-- marker recorded when an attach cannot proceed (for example the
-- address is verified for another guest), so status cannot reveal
-- the attach outcome.
CREATE TABLE probe_billing.guest_recovery_email_pending (
  guest_id uuid PRIMARY KEY REFERENCES probe_billing.guests ON DELETE CASCADE,
  email text CHECK (email IS NULL OR char_length(email) BETWEEN 3 AND 254),
  email_hash text CHECK (email_hash IS NULL OR email_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  CHECK ((email IS NULL) = (email_hash IS NULL))
);
CREATE INDEX guest_recovery_email_pending_hash
  ON probe_billing.guest_recovery_email_pending(email_hash)
  WHERE email_hash IS NOT NULL;
REVOKE ALL ON probe_billing.guest_recovery_email_pending FROM PUBLIC;

-- Move unverified rows out of the verified table, lowercasing the
-- whole address (the new normalisation) and recomputing the lookup
-- hash to match. Paid is disabled and no production rows are
-- expected; a lowercasing collision fails the migration visibly
-- rather than silently merging two guests.
INSERT INTO probe_billing.guest_recovery_email_pending
  (guest_id, email, email_hash, created_at, expires_at)
SELECT guest_id, lower(email),
  encode(sha256(convert_to('probe-paid-email-v1:' || lower(email), 'UTF8')), 'hex'),
  created_at, created_at + interval '72 hours'
FROM probe_billing.guest_recovery_emails WHERE verified_at IS NULL;
DELETE FROM probe_billing.guest_recovery_emails WHERE verified_at IS NULL;
UPDATE probe_billing.guest_recovery_emails
SET email = lower(email),
  email_hash = encode(sha256(convert_to('probe-paid-email-v1:' || lower(email), 'UTF8')), 'hex');
ALTER TABLE probe_billing.guest_recovery_emails
  ALTER COLUMN verified_at SET NOT NULL;

-- Tokens are bound to the address they were issued for, so a verify
-- link for a superseded pending address cannot verify its successor.
ALTER TABLE probe_billing.email_recovery_tokens
  ADD COLUMN email_hash text CHECK (email_hash IS NULL OR email_hash ~ '^[a-f0-9]{64}$');

-- Recovery-code replacement is staged: the old code stays valid
-- until the user confirms the new code is saved.
ALTER TABLE probe_billing.guests
  ADD COLUMN pending_recovery_code_hash text UNIQUE
    CHECK (pending_recovery_code_hash IS NULL OR pending_recovery_code_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN pending_recovery_code_created_at timestamptz;

-- Terminal-job scrub also clears the residual source name and rate
-- card; allow exactly that erasure for frozen legacy jobs too.
CREATE OR REPLACE FUNCTION probe_billing.freeze_legacy_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.currency <> 'usd' THEN RAISE EXCEPTION 'legacy_currency_frozen'; END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.currency <> 'usd' THEN RAISE EXCEPTION 'legacy_currency_frozen'; END IF;
    RETURN OLD;
  END IF;
  IF NEW.currency <> OLD.currency THEN RAISE EXCEPTION 'legacy_currency_frozen'; END IF;
  IF OLD.currency <> 'usd' THEN
    IF (to_jsonb(NEW) - 'finished_at') = (to_jsonb(OLD) - 'finished_at')
      AND OLD.finished_at IS NULL AND NEW.finished_at = OLD.created_at
      AND OLD.state IN ('settled','absorbed','cancelled') THEN RETURN NEW; END IF;
    IF (to_jsonb(NEW) - ARRAY['username','target_url','result','source','rate'])
        = (to_jsonb(OLD) - ARRAY['username','target_url','result','source','rate'])
      AND NEW.username IS NULL AND NEW.target_url IS NULL AND NEW.result IS NULL
      AND NEW.source = 'scrubbed' AND NEW.rate = '{}'::jsonb
      THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'legacy_currency_frozen';
  END IF;
  RETURN NEW;
END $$;
