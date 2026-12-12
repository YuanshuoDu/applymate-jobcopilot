BEGIN;

CREATE TABLE "agent_root_history_eligible_candidates" (
  -- Surrogate identity lets run endpoints bind rows without collating owner Turn foreign keys.
  "candidateId" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "sourceGeneration" BIGINT NOT NULL CHECK ("sourceGeneration" > 0),
  "scopeKey" VARCHAR(64) COLLATE "C" NOT NULL
    CHECK ("scopeKey" ~ '^[0-9a-f]{64}$'),
  "sessionId" TEXT NOT NULL,
  "turnId" TEXT NOT NULL,
  "rootTaskId" TEXT NOT NULL,
  "terminalEventId" TEXT NOT NULL,
  "terminalWitnessEventId" TEXT NOT NULL,
  "terminalWitnessXid8" XID8 NOT NULL CHECK ("terminalWitnessXid8" > '0'::xid8),
  CONSTRAINT "agent_root_history_eligible_candidate_identity_check"
    CHECK (
      char_length("userId") BETWEEN 1 AND 256 AND btrim("userId") = "userId"
      AND char_length("sessionId") BETWEEN 1 AND 256 AND btrim("sessionId") = "sessionId"
      AND char_length("turnId") BETWEEN 1 AND 256 AND btrim("turnId") = "turnId"
      AND char_length("rootTaskId") BETWEEN 1 AND 256 AND btrim("rootTaskId") = "rootTaskId"
      AND char_length("terminalEventId") BETWEEN 1 AND 256 AND btrim("terminalEventId") = "terminalEventId"
      AND char_length("terminalWitnessEventId") BETWEEN 1 AND 256
      AND btrim("terminalWitnessEventId") = "terminalWitnessEventId"
    ),
  CONSTRAINT "agent_root_history_eligible_candidate_session_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions" ("id", "userId") ON DELETE CASCADE,
  CONSTRAINT "agent_root_history_eligible_candidate_turn_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns" ("id", "sessionId", "userId") ON DELETE CASCADE,
  CONSTRAINT "agent_root_history_eligible_candidate_root_fkey"
    FOREIGN KEY ("rootTaskId", "sessionId") REFERENCES "sub_agent_tasks" ("id", "sessionId") ON DELETE CASCADE,
  CONSTRAINT "agent_root_history_eligible_candidate_generation_key"
    UNIQUE ("candidateId", "sourceGeneration")
);

-- Distinct terminal/witness tuples for one Turn stay separate; an exact duplicate blocks coverage writes.
CREATE UNIQUE INDEX "agent_root_history_eligible_candidate_tuple_key"
  ON "agent_root_history_eligible_candidates" (
    "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "terminalWitnessXid8",
    "turnId" COLLATE "C", "terminalEventId" COLLATE "C", "terminalWitnessEventId" COLLATE "C"
  );

CREATE INDEX "agent_root_history_eligible_candidates_order_idx"
  ON "agent_root_history_eligible_candidates" (
    "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "terminalWitnessXid8" DESC,
    "turnId" COLLATE "C" DESC, "terminalEventId" COLLATE "C" DESC,
    "terminalWitnessEventId" COLLATE "C" DESC
  ) INCLUDE ("sessionId", "rootTaskId");

CREATE INDEX "agent_root_history_eligible_witness_horizon_idx"
  ON "agent_root_history_eligible_candidates" (
    "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "terminalEventId", "terminalWitnessXid8"
  );

CREATE TABLE "agent_root_history_session_runs" (
  "userId" TEXT NOT NULL,
  "semanticsVersion" INTEGER NOT NULL CHECK ("semanticsVersion" > 0),
  "sourceGeneration" BIGINT NOT NULL CHECK ("sourceGeneration" > 0),
  "scopeKey" VARCHAR(64) COLLATE "C" NOT NULL
    CHECK ("scopeKey" ~ '^[0-9a-f]{64}$'),
  "sessionId" TEXT NOT NULL,
  "newestXid8" XID8 NOT NULL,
  "newestTurnId" TEXT COLLATE "C" NOT NULL,
  "newestTerminalEventId" TEXT COLLATE "C" NOT NULL,
  "newestWitnessEventId" TEXT COLLATE "C" NOT NULL,
  "oldestXid8" XID8 NOT NULL,
  "oldestTurnId" TEXT COLLATE "C" NOT NULL,
  "oldestTerminalEventId" TEXT COLLATE "C" NOT NULL,
  "oldestWitnessEventId" TEXT COLLATE "C" NOT NULL,
  "newestCandidateId" BIGINT NOT NULL,
  "oldestCandidateId" BIGINT NOT NULL,
  "isCertified" BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT "agent_root_history_session_runs_pkey"
    PRIMARY KEY ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "oldestXid8",
      "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId"),
  CONSTRAINT "agent_root_history_session_runs_ordered_endpoints_check"
    CHECK (ROW("newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId")
      >= ROW("oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId")),
  CONSTRAINT "agent_root_history_session_runs_session_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions" ("id", "userId") ON DELETE CASCADE,
  CONSTRAINT "agent_root_history_session_runs_newest_fkey"
    FOREIGN KEY ("newestCandidateId", "sourceGeneration")
      REFERENCES "agent_root_history_eligible_candidates" ("candidateId", "sourceGeneration") ON DELETE CASCADE,
  CONSTRAINT "agent_root_history_session_runs_oldest_fkey"
    FOREIGN KEY ("oldestCandidateId", "sourceGeneration")
      REFERENCES "agent_root_history_eligible_candidates" ("candidateId", "sourceGeneration") ON DELETE CASCADE
);

CREATE INDEX "agent_root_history_session_runs_lookup_idx"
  ON "agent_root_history_session_runs" (
    "userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "newestXid8" ASC,
    "newestTurnId" COLLATE "C" ASC, "newestTerminalEventId" COLLATE "C" ASC,
    "newestWitnessEventId" COLLATE "C" ASC
  ) INCLUDE ("oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId",
    "newestCandidateId", "oldestCandidateId", "isCertified");

COMMIT;
