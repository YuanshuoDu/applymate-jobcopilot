CREATE TABLE "agent_child_step_reservations" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "turnId" TEXT NOT NULL,
  "rootTaskId" TEXT NOT NULL,
  "taskId" TEXT NOT NULL,
  "attempt" INTEGER NOT NULL,
  "policyVersion" INTEGER NOT NULL,
  "policy" TEXT NOT NULL,
  "reservedSteps" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'reserved',
  "claimedAt" TIMESTAMP(3),
  "terminalAt" TIMESTAMP(3),
  "terminalStatus" TEXT,
  "heldAt" TIMESTAMP(3),
  "heldReason" TEXT,
  "receiptEventId" TEXT NOT NULL,
  "receiptSequence" BIGINT NOT NULL,
  "graphItemId" TEXT NOT NULL,
  "graphRevision" INTEGER NOT NULL,
  "nodeKey" TEXT NOT NULL,
  "planStepId" TEXT NOT NULL,
  "planFingerprint" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "agent_child_step_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_child_step_reservations_identity_check" CHECK (
    octet_length("id") BETWEEN 1 AND 256
    AND octet_length("userId") BETWEEN 1 AND 256
    AND octet_length("sessionId") BETWEEN 1 AND 256
    AND octet_length("turnId") BETWEEN 1 AND 256
    AND octet_length("rootTaskId") BETWEEN 1 AND 256
    AND octet_length("taskId") BETWEEN 1 AND 256
    AND octet_length("receiptEventId") BETWEEN 1 AND 256
    AND octet_length("graphItemId") BETWEEN 1 AND 256
    AND octet_length("nodeKey") BETWEEN 1 AND 256
    AND octet_length("planStepId") BETWEEN 1 AND 256
    AND octet_length("planFingerprint") = 64
  ),
  CONSTRAINT "agent_child_step_reservations_policy_check" CHECK (
    "attempt" > 0
    AND "policyVersion" = 1
    AND "policy" = 'task_graph_scout_jobs_search_v1'
    AND "reservedSteps" = 2
    AND "receiptSequence" > 0
    AND "graphRevision" = 1
  ),
  CONSTRAINT "agent_child_step_reservations_state_check" CHECK (
    ("state" = 'reserved' AND "terminalAt" IS NULL AND "terminalStatus" IS NULL AND "heldAt" IS NULL AND "heldReason" IS NULL)
    OR ("state" = 'terminal' AND "terminalAt" IS NOT NULL AND "terminalStatus" IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
      AND "heldAt" IS NULL AND "heldReason" IS NULL)
    OR ("state" = 'held' AND "terminalAt" IS NULL AND "terminalStatus" IS NULL AND "heldAt" IS NOT NULL AND "heldReason" = 'lease_expired')
  )
);

CREATE UNIQUE INDEX "agent_child_step_reservations_task_attempt_key"
  ON "agent_child_step_reservations"("taskId", "attempt");
CREATE INDEX "agent_child_step_reservations_scope_state_idx"
  ON "agent_child_step_reservations"("userId", "sessionId", "turnId", "rootTaskId", "state");
CREATE INDEX "agent_child_step_reservations_task_state_idx"
  ON "agent_child_step_reservations"("taskId", "state", "attempt");

ALTER TABLE "agent_child_step_reservations"
  ADD CONSTRAINT "agent_child_step_reservations_user_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_session_user_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_turn_session_user_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_root_task_fkey"
    FOREIGN KEY ("rootTaskId", "sessionId", "turnId") REFERENCES "sub_agent_tasks"("id", "sessionId", "turnId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_task_fkey"
    FOREIGN KEY ("taskId", "sessionId", "turnId") REFERENCES "sub_agent_tasks"("id", "sessionId", "turnId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_receipt_fkey"
    FOREIGN KEY ("receiptEventId") REFERENCES "agent_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_child_step_reservations_plan_step_fkey"
    FOREIGN KEY ("planStepId") REFERENCES "agent_steps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "agent_child_step_reservations" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "agent_child_step_reservations_user_isolation"
  ON "agent_child_step_reservations"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE UPDATE, DELETE ON TABLE "agent_child_step_reservations" FROM applymate_candidate;
    GRANT SELECT, INSERT ON TABLE "agent_child_step_reservations" TO applymate_candidate;
    GRANT UPDATE ("state", "claimedAt", "terminalAt", "terminalStatus", "heldAt", "heldReason")
      ON TABLE "agent_child_step_reservations" TO applymate_candidate;
  END IF;
END
$$;
