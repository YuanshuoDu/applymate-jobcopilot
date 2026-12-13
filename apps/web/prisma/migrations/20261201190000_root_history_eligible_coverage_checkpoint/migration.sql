BEGIN;

CREATE TABLE "agent_root_history_eligible_coverage_checkpoints" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "sourceGeneration" BIGINT NOT NULL CHECK ("sourceGeneration" > 0),
  "revision" BIGINT NOT NULL CHECK ("revision" > 0),
  "phase" TEXT NOT NULL CHECK ("phase" IN ('session_scan', 'raw_scan_exhausted')),
  "lastExhaustedSessionId" TEXT COLLATE "C",
  "activeSessionId" TEXT COLLATE "C",
  "activeTurnCreatedAt" TIMESTAMP(3),
  "activeTurnId" TEXT COLLATE "C",
  PRIMARY KEY ("userId", "semanticsVersion"),
  FOREIGN KEY ("userId", "semanticsVersion")
    REFERENCES "agent_root_history_eligible_source_generations" ("userId", "semanticsVersion") ON DELETE CASCADE,
  CHECK ("lastExhaustedSessionId" IS NULL OR
    ("lastExhaustedSessionId" = btrim("lastExhaustedSessionId") AND octet_length("lastExhaustedSessionId") BETWEEN 1 AND 256)),
  CHECK ("activeSessionId" IS NULL OR
    ("activeSessionId" = btrim("activeSessionId") AND octet_length("activeSessionId") BETWEEN 1 AND 256)),
  CHECK ("activeTurnId" IS NULL OR
    ("activeTurnId" = btrim("activeTurnId") AND octet_length("activeTurnId") BETWEEN 1 AND 256)),
  CHECK (("activeTurnCreatedAt" IS NULL) = ("activeTurnId" IS NULL)),
  CHECK ("activeSessionId" IS NOT NULL OR "activeTurnCreatedAt" IS NULL),
  CHECK ("lastExhaustedSessionId" IS NULL OR "activeSessionId" IS NULL OR
    "activeSessionId" COLLATE "C" > "lastExhaustedSessionId" COLLATE "C"),
  CHECK ("phase" <> 'raw_scan_exhausted' OR "activeSessionId" IS NULL)
);

COMMIT;
