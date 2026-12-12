BEGIN;

ALTER TABLE "agent_root_history_eligible_source_generations"
  ADD COLUMN "consentVersion" INTEGER;

UPDATE "agent_root_history_eligible_source_generations" AS generation
SET "generation" = generation."generation" + 1::bigint,
    "consentVersion" = owner."agentTaskHistoryMemoryConsentVersion"
FROM "User" AS owner
WHERE generation."userId" = owner."id"
  AND generation."semanticsVersion" = 3;

ALTER TABLE "agent_root_history_eligible_source_generations"
  ADD CONSTRAINT "agent_root_history_eligible_source_generations_consent_version_check"
  CHECK (("semanticsVersion" = 3 AND "consentVersion" IS NOT NULL AND "consentVersion" >= 0)
    OR ("semanticsVersion" <> 3 AND "consentVersion" IS NULL));

COMMIT;
