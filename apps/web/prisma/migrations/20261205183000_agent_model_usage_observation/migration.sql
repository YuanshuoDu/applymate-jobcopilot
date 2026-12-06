-- Keep legacy numeric values and defaults unchanged; a missing observation stays unavailable.
-- v1 writers remain disabled until all readers understand these nullable projections.
ALTER TABLE "ai_usage_events"
  ALTER COLUMN "input_tokens" DROP NOT NULL,
  ALTER COLUMN "output_tokens" DROP NOT NULL,
  ALTER COLUMN "estimated_cost_usd" DROP NOT NULL,
  ADD COLUMN "usage_observation_schema_version" TEXT,
  ADD COLUMN "usage_observation" JSONB;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    GRANT UPDATE (usage_observation_schema_version, usage_observation)
      ON TABLE "ai_usage_events" TO applymate_candidate;
  END IF;
END
$$;
