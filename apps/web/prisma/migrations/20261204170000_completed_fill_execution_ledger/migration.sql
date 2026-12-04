-- Private, versioned execution fence. Existing SubmissionAttempt rows remain untouched.
-- No role is granted access by this migration; private deployment is separately gated.
BEGIN;
CREATE TABLE public."submission_execution" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "version" INTEGER NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "fillTurnId" TEXT NOT NULL,
  "sourceTurnId" TEXT NOT NULL,
  "applicationTaskId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "approvalId" TEXT NOT NULL,
  "workerTaskId" TEXT NOT NULL,
  "executionId" TEXT,
  "attemptId" TEXT,
  "queueLeaseHash" TEXT,
  "constraintHash" TEXT NOT NULL,
  "artifactHash" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "state" TEXT NOT NULL,
  "claimedAt" TIMESTAMP(3),
  "deadlineAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "submission_execution_version_check" CHECK ("version" = 1 AND "generation" > 0),
  CONSTRAINT "submission_execution_hash_check" CHECK ("constraintHash" ~ '^[a-f0-9]{64}$' AND "artifactHash" ~ '^[a-f0-9]{64}$'
    AND ("queueLeaseHash" IS NULL OR "queueLeaseHash" ~ '^[a-f0-9]{64}$')),
  CONSTRAINT "submission_execution_id_check" CHECK (
    length("id") BETWEEN 1 AND 256 AND "id" = btrim("id") AND "id" !~ '[[:cntrl:]]'
    AND length("userId") BETWEEN 1 AND 256 AND "userId" = btrim("userId") AND "userId" !~ '[[:cntrl:]]'
    AND length("sessionId") BETWEEN 1 AND 256 AND "sessionId" = btrim("sessionId") AND "sessionId" !~ '[[:cntrl:]]'
    AND length("fillTurnId") BETWEEN 1 AND 256 AND "fillTurnId" = btrim("fillTurnId") AND "fillTurnId" !~ '[[:cntrl:]]'
    AND length("sourceTurnId") BETWEEN 1 AND 256 AND "sourceTurnId" = btrim("sourceTurnId") AND "sourceTurnId" !~ '[[:cntrl:]]'
    AND length("applicationTaskId") BETWEEN 1 AND 256 AND "applicationTaskId" = btrim("applicationTaskId") AND "applicationTaskId" !~ '[[:cntrl:]]'
    AND length("jobId") BETWEEN 1 AND 256 AND "jobId" = btrim("jobId") AND "jobId" !~ '[[:cntrl:]]'
    AND length("approvalId") BETWEEN 1 AND 256 AND "approvalId" = btrim("approvalId") AND "approvalId" !~ '[[:cntrl:]]'
    AND length("workerTaskId") BETWEEN 1 AND 256 AND "workerTaskId" = btrim("workerTaskId") AND "workerTaskId" !~ '[[:cntrl:]]'
    AND ("executionId" IS NULL OR length("executionId") BETWEEN 1 AND 256 AND "executionId" = btrim("executionId") AND "executionId" !~ '[[:cntrl:]]')
    AND ("attemptId" IS NULL OR length("attemptId") BETWEEN 1 AND 256 AND "attemptId" = btrim("attemptId") AND "attemptId" !~ '[[:cntrl:]]')
  ),
  CONSTRAINT "submission_execution_state_check" CHECK (
    ("state" = 'queued' AND "executionId" IS NULL AND "attemptId" IS NULL AND "queueLeaseHash" IS NULL AND "claimedAt" IS NULL AND "deadlineAt" IS NULL)
    OR ("state" IN ('claimed', 'unknown') AND "executionId" IS NOT NULL AND "queueLeaseHash" IS NOT NULL AND "claimedAt" IS NOT NULL AND "deadlineAt" IS NOT NULL)
    OR ("state" IN ('armed', 'granted', 'stopped', 'submitted') AND "executionId" IS NOT NULL AND "attemptId" IS NOT NULL
      AND "queueLeaseHash" IS NOT NULL AND "claimedAt" IS NOT NULL AND "deadlineAt" IS NOT NULL)
  ),
  CONSTRAINT "submission_execution_deadline_check" CHECK (
    "claimedAt" IS NULL OR ("deadlineAt" > "claimedAt" AND "deadlineAt" <= "claimedAt" + INTERVAL '60 minutes')
  )
);

-- An approval may never create a second execution, including after an unknown outcome.
CREATE UNIQUE INDEX "submission_execution_approvalId_key" ON public."submission_execution"("approvalId");
CREATE UNIQUE INDEX "submission_execution_workerTaskId_key" ON public."submission_execution"("workerTaskId");
CREATE UNIQUE INDEX "submission_execution_executionId_key" ON public."submission_execution"("executionId");
CREATE UNIQUE INDEX "submission_execution_attemptId_key" ON public."submission_execution"("attemptId");
CREATE UNIQUE INDEX "submission_execution_id_generation_key" ON public."submission_execution"("id", "generation");

-- The typed dispatch contains only opaque identity and state, never application materials.
CREATE TABLE public."submission_execution_outbox" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "executionId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "dispatchKey" TEXT NOT NULL,
  "queueJobId" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "submission_execution_outbox_scope_fkey" FOREIGN KEY ("executionId", "generation")
    REFERENCES public."submission_execution"("id", "generation") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "submission_execution_outbox_id_check" CHECK (
    length("id") BETWEEN 1 AND 256 AND "id" = btrim("id") AND "id" !~ '[[:cntrl:]]'
    AND length("dispatchKey") BETWEEN 1 AND 256 AND "dispatchKey" = btrim("dispatchKey") AND "dispatchKey" !~ '[[:cntrl:]]'
    AND length("queueJobId") BETWEEN 1 AND 256 AND "queueJobId" = btrim("queueJobId") AND "queueJobId" !~ '[[:cntrl:]]'
  ),
  CONSTRAINT "submission_execution_outbox_state_check" CHECK ("state" IN ('pending', 'published', 'uncertain', 'closed'))
);
CREATE UNIQUE INDEX "submission_execution_outbox_executionId_generation_key" ON public."submission_execution_outbox"("executionId", "generation");
CREATE UNIQUE INDEX "submission_execution_outbox_dispatchKey_key" ON public."submission_execution_outbox"("dispatchKey");
CREATE UNIQUE INDEX "submission_execution_outbox_queueJobId_key" ON public."submission_execution_outbox"("queueJobId");

REVOKE ALL ON public."submission_execution", public."submission_execution_outbox" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_candidate;
    IF pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'completed_fill_candidate_inherited_privilege';
    END IF;
  END IF;
END; $$;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS obj JOIN pg_catalog.pg_namespace AS ns ON ns.oid = obj.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(obj.relacl, pg_catalog.acldefault('r', obj.relowner))) AS acl_entry
    WHERE ns.nspname = 'public' AND obj.relname IN ('submission_execution', 'submission_execution_outbox')
      AND acl_entry.grantee <> obj.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS att JOIN pg_catalog.pg_class AS obj ON obj.oid = att.attrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = obj.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) AS acl_entry
    WHERE ns.nspname = 'public' AND obj.relname IN ('submission_execution', 'submission_execution_outbox')
      AND acl_entry.grantee <> obj.relowner
  ) THEN RAISE EXCEPTION 'completed_fill_unexpected_table_grant'; END IF;
END; $$;
COMMIT;
