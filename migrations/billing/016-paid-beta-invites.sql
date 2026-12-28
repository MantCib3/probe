CREATE TABLE probe_billing.beta_invites (
  invite_hash text PRIMARY KEY CHECK (invite_hash ~ '^[a-f0-9]{64}$'),
  guest_id uuid NOT NULL REFERENCES probe_billing.guests,
  purchase_id uuid,
  redeemed_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON probe_billing.beta_invites FROM PUBLIC;
