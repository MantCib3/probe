-- Prepaid credit ledger (Part A). Whole credits, tied to the existing
-- guest identity. No username, URL or source name is stored here.
CREATE TABLE probe_billing.credit_accounts (
  guest_id uuid PRIMARY KEY REFERENCES probe_billing.guests,
  balance_credits integer NOT NULL DEFAULT 0 CHECK (balance_credits >= 0),
  reserved_credits integer NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0),
  consent_version text,
  consent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE probe_billing.credit_purchases (
  id uuid PRIMARY KEY,
  guest_id uuid NOT NULL REFERENCES probe_billing.guests,
  state text NOT NULL CHECK (state IN ('pending','creating','ready','granted','expired','refunded','disputed','uncertain')),
  credits integer NOT NULL CHECK (credits > 0),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  consent_version text NOT NULL,
  checkout_id text UNIQUE,
  checkout_url text,
  payment_intent_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  granted_at timestamptz
);
CREATE UNIQUE INDEX one_open_credit_purchase ON probe_billing.credit_purchases(guest_id)
  WHERE state IN ('pending','creating','ready','uncertain');
CREATE TABLE probe_billing.credit_reservations (
  guest_id uuid NOT NULL REFERENCES probe_billing.guests,
  request_key uuid NOT NULL,
  credits integer NOT NULL CHECK (credits > 0),
  state text NOT NULL CHECK (state IN ('reserved','settled','refunded','released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (guest_id, request_key)
);
CREATE TABLE probe_billing.credit_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  guest_id uuid NOT NULL REFERENCES probe_billing.guests,
  kind text NOT NULL CHECK (kind IN ('grant','reserve','settle','refund','release','revoke')),
  credits integer NOT NULL CHECK (credits > 0),
  request_key uuid,
  purchase_id uuid REFERENCES probe_billing.credit_purchases,
  stripe_event_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON probe_billing.credit_accounts FROM PUBLIC;
REVOKE ALL ON probe_billing.credit_purchases FROM PUBLIC;
REVOKE ALL ON probe_billing.credit_reservations FROM PUBLIC;
REVOKE ALL ON probe_billing.credit_entries FROM PUBLIC;
