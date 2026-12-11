BEGIN;

ALTER TABLE "agent_turns"
  ADD COLUMN "terminalEventId" TEXT,
  ADD COLUMN "terminalWitnessEventId" TEXT,
  ADD COLUMN "terminalWitnessXid8" XID8,
  ADD CONSTRAINT "agent_turns_terminal_chronology_locator_all_or_none"
    CHECK (num_nonnulls("terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8") IN (0, 3));

INSERT INTO "agent_objective_history_index_readiness" ("indexName", "semanticsVersion", "isReady")
VALUES ('agent_turns_root_history_chronology_locator', 1, FALSE);

COMMIT;
