BEGIN;

CREATE TABLE "agent_root_history_eligible_verifier_checkpoints" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "sourceGeneration" BIGINT NOT NULL CHECK ("sourceGeneration" > 0),
  "producerRevision" BIGINT NOT NULL CHECK ("producerRevision" > 0),
  "revision" BIGINT NOT NULL CHECK ("revision" > 0),
  "phase" TEXT NOT NULL CHECK ("phase" IN ('raw_to_candidate', 'candidate_to_source', 'run_integrity', 'scans_exhausted')),
  "rawLastSessionId" TEXT COLLATE "C",
  "rawActiveSessionId" TEXT COLLATE "C",
  "rawActiveTurnCreatedAt" TIMESTAMP(3),
  "rawActiveTurnId" TEXT COLLATE "C",
  "candidateScopeKey" VARCHAR(64) COLLATE "C",
  "candidateXid8" XID8,
  "candidateTurnId" TEXT COLLATE "C",
  "candidateTerminalEventId" TEXT COLLATE "C",
  "candidateWitnessEventId" TEXT COLLATE "C",
  "runScopeKey" VARCHAR(64) COLLATE "C",
  "runSessionId" TEXT,
  "runNewestXid8" XID8,
  "runNewestTurnId" TEXT COLLATE "C",
  "runNewestTerminalEventId" TEXT COLLATE "C",
  "runNewestWitnessEventId" TEXT COLLATE "C",
  PRIMARY KEY ("userId", "semanticsVersion"),
  FOREIGN KEY ("userId", "semanticsVersion")
    REFERENCES "agent_root_history_eligible_coverage_checkpoints" ("userId", "semanticsVersion") ON DELETE CASCADE,
  CHECK ("rawLastSessionId" IS NULL OR ("rawLastSessionId" = btrim("rawLastSessionId") AND octet_length("rawLastSessionId") BETWEEN 1 AND 256)),
  CHECK ("rawActiveSessionId" IS NULL OR ("rawActiveSessionId" = btrim("rawActiveSessionId") AND octet_length("rawActiveSessionId") BETWEEN 1 AND 256)),
  CHECK ("rawActiveTurnId" IS NULL OR ("rawActiveTurnId" = btrim("rawActiveTurnId") AND octet_length("rawActiveTurnId") BETWEEN 1 AND 256)),
  CHECK (("rawActiveTurnCreatedAt" IS NULL) = ("rawActiveTurnId" IS NULL)),
  CHECK ("rawActiveSessionId" IS NOT NULL OR "rawActiveTurnCreatedAt" IS NULL),
  CHECK ("rawLastSessionId" IS NULL OR "rawActiveSessionId" IS NULL OR "rawActiveSessionId" COLLATE "C" > "rawLastSessionId" COLLATE "C"),
  CHECK (("candidateScopeKey" IS NULL) = ("candidateXid8" IS NULL)
    AND ("candidateScopeKey" IS NULL) = ("candidateTurnId" IS NULL)
    AND ("candidateScopeKey" IS NULL) = ("candidateTerminalEventId" IS NULL)
    AND ("candidateScopeKey" IS NULL) = ("candidateWitnessEventId" IS NULL)),
  CHECK ("candidateScopeKey" IS NULL OR "candidateScopeKey" ~ '^[0-9a-f]{64}$'),
  CHECK ("candidateXid8" IS NULL OR "candidateXid8" > '0'::xid8),
  CHECK ("candidateTurnId" IS NULL OR ("candidateTurnId" = btrim("candidateTurnId") AND octet_length("candidateTurnId") BETWEEN 1 AND 256)),
  CHECK ("candidateTerminalEventId" IS NULL OR ("candidateTerminalEventId" = btrim("candidateTerminalEventId") AND octet_length("candidateTerminalEventId") BETWEEN 1 AND 256)),
  CHECK ("candidateWitnessEventId" IS NULL OR ("candidateWitnessEventId" = btrim("candidateWitnessEventId") AND octet_length("candidateWitnessEventId") BETWEEN 1 AND 256)),
  CHECK (("runScopeKey" IS NULL) = ("runSessionId" IS NULL)
    AND ("runScopeKey" IS NULL) = ("runNewestXid8" IS NULL)
    AND ("runScopeKey" IS NULL) = ("runNewestTurnId" IS NULL)
    AND ("runScopeKey" IS NULL) = ("runNewestTerminalEventId" IS NULL)
    AND ("runScopeKey" IS NULL) = ("runNewestWitnessEventId" IS NULL)),
  CHECK ("runScopeKey" IS NULL OR "runScopeKey" ~ '^[0-9a-f]{64}$'),
  CHECK ("runNewestXid8" IS NULL OR "runNewestXid8" > '0'::xid8),
  CHECK ("runSessionId" IS NULL OR ("runSessionId" = btrim("runSessionId") AND octet_length("runSessionId") BETWEEN 1 AND 256)),
  CHECK ("runNewestTurnId" IS NULL OR ("runNewestTurnId" = btrim("runNewestTurnId") AND octet_length("runNewestTurnId") BETWEEN 1 AND 256)),
  CHECK ("runNewestTerminalEventId" IS NULL OR ("runNewestTerminalEventId" = btrim("runNewestTerminalEventId") AND octet_length("runNewestTerminalEventId") BETWEEN 1 AND 256)),
  CHECK ("runNewestWitnessEventId" IS NULL OR ("runNewestWitnessEventId" = btrim("runNewestWitnessEventId") AND octet_length("runNewestWitnessEventId") BETWEEN 1 AND 256)),
  CHECK ("phase" <> 'raw_to_candidate' OR "candidateScopeKey" IS NULL AND "runScopeKey" IS NULL),
  CHECK ("phase" <> 'candidate_to_source' OR "runScopeKey" IS NULL),
  CHECK ("phase" = 'raw_to_candidate' OR "rawActiveSessionId" IS NULL)
);

COMMIT;
