-- Keep legacy numeric nullability, values and defaults unchanged for old Prisma clients and readers.
-- Unknown dimensions live only in the versioned observation; legacy aggregates treat numeric zero as known.
-- Do not enable partial-observation writers until every reader uses this observation contract.
ALTER TABLE "ai_usage_events"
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
