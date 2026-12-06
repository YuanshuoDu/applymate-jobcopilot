-- Existing AgentStep numeric defaults are compatibility values, not v1 observations.
-- This schema change does not enable v1 writers or readers.
ALTER TABLE "agent_steps"
  ADD COLUMN "usageObservation" JSONB;
