CREATE TABLE probe_billing.attempt_requests (
  attempt_id uuid NOT NULL REFERENCES probe_billing.attempts(id),
  hop integer NOT NULL CHECK (hop BETWEEN 0 AND 5),
  domain text NOT NULL CHECK (domain ~ '^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$'),
  pricing jsonb NOT NULL,
  request_bytes integer NOT NULL CHECK (request_bytes BETWEEN 1 AND 1048576),
  state text NOT NULL CHECK (state IN ('dispatched','response','provider_error','uncertain')),
  provider_status integer CHECK (provider_status BETWEEN 100 AND 599),
  target_status integer CHECK (target_status BETWEEN 100 AND 599),
  provider_ref text UNIQUE,
  dispatched_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (attempt_id, hop)
);

ALTER TABLE probe_billing.usage_allocation_postings
  DROP CONSTRAINT usage_allocation_postings_job_id_key;

REVOKE ALL ON probe_billing.attempt_requests FROM PUBLIC;
