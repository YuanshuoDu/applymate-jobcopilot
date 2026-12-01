BEGIN;

CREATE TABLE "agent_root_history_eligible_source_generations" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "generation" BIGINT NOT NULL CHECK ("generation" > 0),
  PRIMARY KEY ("userId", "semanticsVersion"),
  FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE
);

CREATE INDEX "agent_root_history_eligible_sessions_owner_c_idx"
  ON "agent_sessions" ("userId", "id" COLLATE "C")
  WHERE "status" NOT IN ('aborted', 'archived');

COMMIT;
