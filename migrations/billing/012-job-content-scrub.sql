ALTER TABLE probe_billing.jobs ADD COLUMN finished_at timestamptz;

-- Only content erasure and the historical timestamp backfill are permitted
-- for legacy jobs; the existing freeze remains in force for all other fields.
CREATE FUNCTION probe_billing.freeze_legacy_job() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF (to_jsonb(NEW) - ARRAY['username','target_url','result'])
        = (to_jsonb(OLD) - ARRAY['username','target_url','result'])
      AND NEW.username IS NULL AND NEW.target_url IS NULL AND NEW.result IS NULL
      THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'legacy_currency_frozen';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER freeze_legacy_currency ON probe_billing.jobs;
CREATE TRIGGER freeze_legacy_currency BEFORE INSERT OR UPDATE OR DELETE ON probe_billing.jobs
  FOR EACH ROW EXECUTE FUNCTION probe_billing.freeze_legacy_job();

UPDATE probe_billing.jobs SET finished_at=created_at
  WHERE state IN ('settled','absorbed','cancelled') AND finished_at IS NULL;
CREATE INDEX jobs_finished_scrub ON probe_billing.jobs(finished_at)
  WHERE state IN ('settled','absorbed','cancelled')
  AND (username IS NOT NULL OR target_url IS NOT NULL OR result IS NOT NULL);
