BEGIN;

CREATE TABLE "agent_root_history_eligible_source_generations" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "generation" BIGINT NOT NULL CHECK ("generation" > 0),
  PRIMARY KEY ("userId", "semanticsVersion"),
  FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE
);

COMMIT;
