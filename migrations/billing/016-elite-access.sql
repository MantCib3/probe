CREATE SCHEMA IF NOT EXISTS probe_elite;
REVOKE ALL ON SCHEMA probe_elite FROM PUBLIC;

CREATE TABLE probe_elite.applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_name text NOT NULL CHECK (char_length(applicant_name) BETWEEN 1 AND 100),
  organisation text NOT NULL CHECK (char_length(organisation) BETWEEN 1 AND 120),
  purpose text NOT NULL CHECK (char_length(purpose) BETWEEN 1 AND 1000),
  acknowledged boolean NOT NULL CHECK (acknowledged),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'applied'
    CHECK (status IN ('applied', 'approved', 'refused', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX elite_applications_status_created
  ON probe_elite.applications(status, created_at, id);
REVOKE ALL ON probe_elite.applications FROM PUBLIC;

CREATE TABLE probe_elite.audit_records (
  sequence bigint PRIMARY KEY CHECK (sequence > 0),
  recorded_at timestamptz NOT NULL,
  applicant_id uuid,
  lane text NOT NULL CHECK (lane IN
    ('discourse-activity', 'trace-archive', 'recursive-expansion', 'application', 'operator', 'audit-export')),
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code text NOT NULL CHECK (reason_code ~ '^[a-z0-9_]{1,64}$'),
  target_handle_hmac text CHECK (target_handle_hmac IS NULL OR target_handle_hmac ~ '^[a-f0-9]{64}$'),
  caps jsonb NOT NULL CHECK (jsonb_typeof(caps) = 'object'),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[a-f0-9]{64}$'),
  record_hash text NOT NULL CHECK (record_hash ~ '^[a-f0-9]{64}$')
);
REVOKE ALL ON probe_elite.audit_records FROM PUBLIC;

CREATE TABLE probe_elite.audit_head (
  id smallint PRIMARY KEY CHECK (id = 1),
  sequence bigint NOT NULL CHECK (sequence >= 0),
  record_hash text NOT NULL CHECK (record_hash ~ '^[a-f0-9]{64}$')
);
INSERT INTO probe_elite.audit_head(id, sequence, record_hash)
VALUES (1, 0, repeat('0', 64));
REVOKE ALL ON probe_elite.audit_head FROM PUBLIC;

CREATE FUNCTION probe_elite.reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'elite_audit_append_only';
END
$$;
CREATE TRIGGER elite_audit_append_only
  BEFORE UPDATE OR DELETE ON probe_elite.audit_records
  FOR EACH ROW EXECUTE FUNCTION probe_elite.reject_audit_mutation();
CREATE TRIGGER elite_audit_no_truncate
  BEFORE TRUNCATE ON probe_elite.audit_records
  FOR EACH STATEMENT EXECUTE FUNCTION probe_elite.reject_audit_mutation();
