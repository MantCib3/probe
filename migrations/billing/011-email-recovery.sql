-- Email-based balance recovery (opt-in). The recovery email is stored
-- only to restore access to the guest's prepaid balance: no marketing,
-- no notifications beyond verify/recover/change/remove notices. It is
-- the future subscriber identity anchor; there is no second identity
-- system and no guest merging. Plaintext email is required to send
-- mail; email_hash (domain-separated SHA-256 of the normalised
-- address) is the lookup key so queries and logs need not carry the
-- address. Tokens are stored only as hashes, single-use, purpose-bound.
CREATE TABLE probe_billing.guest_recovery_emails (
  guest_id uuid PRIMARY KEY REFERENCES probe_billing.guests ON DELETE CASCADE,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  email_hash text NOT NULL UNIQUE CHECK (email_hash ~ '^[a-f0-9]{64}$'),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE probe_billing.email_recovery_tokens (
  id uuid PRIMARY KEY,
  guest_id uuid NOT NULL REFERENCES probe_billing.guests ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify','recover')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_recovery_tokens_guest_purpose
  ON probe_billing.email_recovery_tokens(guest_id, purpose, created_at);
-- DB-backed rate-limit counters, keyed by hashed identifiers only
-- (no raw email or IP). Fixed hour/day windows.
CREATE TABLE probe_billing.email_recovery_rate_limits (
  bucket_key text NOT NULL CHECK (bucket_key ~ '^[a-z-]+:[a-f0-9]{64}$'),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count > 0),
  PRIMARY KEY (bucket_key, window_start)
);
REVOKE ALL ON probe_billing.guest_recovery_emails FROM PUBLIC;
REVOKE ALL ON probe_billing.email_recovery_tokens FROM PUBLIC;
REVOKE ALL ON probe_billing.email_recovery_rate_limits FROM PUBLIC;
