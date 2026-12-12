-- Private digest-only source identity for exact successful Scout Job receipts.
-- The Worker hashes raw listing material before redaction and writes only its digest.

CREATE TABLE "agent_tool_source_proofs" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "turnId" TEXT NOT NULL,
    "rootTaskId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL,
    "stepId" TEXT NOT NULL,
    "toolCallId" TEXT NOT NULL,
    "resultItemId" TEXT NOT NULL,
    "resultItemRevision" INTEGER NOT NULL,
    "jobId" TEXT NOT NULL,
    "proofSchemaVersion" VARCHAR(96) NOT NULL,
    "materialDigest" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_tool_source_proofs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_tool_source_proofs_attempt_check" CHECK ("attemptCount" >= 1),
    CONSTRAINT "agent_tool_source_proofs_resultItemRevision_check" CHECK ("resultItemRevision" >= 0),
    CONSTRAINT "agent_tool_source_proofs_version_check"
      CHECK ("proofSchemaVersion" = 'agent-harness.v2.scout-job-source-proof.v1'),
    CONSTRAINT "agent_tool_source_proofs_digest_check"
      CHECK ("materialDigest" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "agent_tool_source_proofs_stepId_toolCallId_key"
  ON "agent_tool_source_proofs"("stepId", "toolCallId");
CREATE UNIQUE INDEX "agent_tool_source_proofs_resultItemId_revision_key"
  ON "agent_tool_source_proofs"("resultItemId", "resultItemRevision");
CREATE INDEX "agent_tool_source_proofs_scope_idx"
  ON "agent_tool_source_proofs"("userId", "sessionId", "turnId", "rootTaskId", "taskId", "attemptCount");
CREATE INDEX "agent_tool_source_proofs_jobId_idx"
  ON "agent_tool_source_proofs"("jobId");

-- The Worker proves the Job owner and complete result-item tuple in the same
-- protected write. Keep only stable ID FKs here: item revision is mutable.
ALTER TABLE "agent_tool_source_proofs"
  ADD CONSTRAINT "agent_tool_source_proofs_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_sessionId_userId_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_turnId_sessionId_userId_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_rootTaskId_sessionId_fkey"
    FOREIGN KEY ("rootTaskId", "sessionId") REFERENCES "sub_agent_tasks"("id", "sessionId") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_taskId_sessionId_fkey"
    FOREIGN KEY ("taskId", "sessionId") REFERENCES "sub_agent_tasks"("id", "sessionId") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_stepId_turnId_sessionId_fkey"
    FOREIGN KEY ("stepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_resultItemId_fkey"
    FOREIGN KEY ("resultItemId") REFERENCES "agent_items"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "agent_tool_source_proofs_jobId_fkey"
    FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "agent_tool_source_proofs" ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_source_proof_tenant_select
  ON "agent_tool_source_proofs"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY agent_tool_source_proof_tenant_insert
  ON "agent_tool_source_proofs"
  FOR INSERT
  WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''));
