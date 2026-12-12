BEGIN;

CREATE TABLE "agent_root_history_eligible_coverage_certificates" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "sourceGeneration" BIGINT NOT NULL CHECK ("sourceGeneration" > 0),
  "producerRevision" BIGINT NOT NULL CHECK ("producerRevision" > 0),
  "verifierRevision" BIGINT NOT NULL CHECK ("verifierRevision" > 0),
  PRIMARY KEY ("userId", "semanticsVersion"),
  FOREIGN KEY ("userId", "semanticsVersion")
    REFERENCES "agent_root_history_eligible_verifier_checkpoints" ("userId", "semanticsVersion") ON DELETE CASCADE
);

COMMIT;
