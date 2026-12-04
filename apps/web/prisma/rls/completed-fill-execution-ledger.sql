-- Install only during an explicitly approved private rollout, never at Worker startup.
-- With no explicitly supplied login pair this creates no membership and remains off.
BEGIN;
DO $$
DECLARE
  capability oid;
  worker_oid oid;
  web_oid oid;
  worker_login text := nullif(current_setting('app.completed_fill_worker_login', true), '');
  web_login text := nullif(current_setting('app.completed_fill_web_login', true), '');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_completed_fill_capability') THEN
    CREATE ROLE applymate_completed_fill_capability NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  SELECT oid INTO capability FROM pg_catalog.pg_roles
    WHERE rolname = 'applymate_completed_fill_capability' AND NOT rolcanlogin AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls;
  IF capability IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = capability)
    OR (worker_login IS NULL) <> (web_login IS NULL) THEN
    RAISE EXCEPTION 'completed_fill_capability_not_isolated';
  END IF;
  IF worker_login IS NULL THEN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability) THEN
      RAISE EXCEPTION 'completed_fill_capability_not_isolated';
    END IF;
  ELSE
    SELECT oid INTO worker_oid FROM pg_catalog.pg_roles WHERE rolname = worker_login
      AND rolcanlogin AND rolinherit AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls;
    SELECT oid INTO web_oid FROM pg_catalog.pg_roles WHERE rolname = web_login
      AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls;
    IF worker_oid IS NULL OR web_oid IS NULL OR worker_oid = web_oid
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability AND member <> worker_oid)
      OR pg_catalog.pg_has_role(web_oid, worker_oid, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, web_oid, 'MEMBER')
      OR pg_catalog.pg_has_role(web_oid, capability, 'MEMBER') THEN
      RAISE EXCEPTION 'completed_fill_capability_not_isolated';
    END IF;
    EXECUTE format('GRANT applymate_completed_fill_capability TO %I', worker_login);
  END IF;
END; $$;

REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM PUBLIC;
REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_completed_fill_capability;

-- The caller must already hold the canonical source and attempt fences in this transaction.
-- These functions cannot stage a row, publish a job, grant a request, or submit an application.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_claim_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_execution text,
  p_constraint text, p_artifact text, p_dispatch text, p_lease_hash text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user THEN RETURN false; END IF;
  UPDATE public."submission_execution" AS execution
    SET "state" = 'claimed', "executionId" = p_execution, "queueLeaseHash" = p_lease_hash,
      "claimedAt" = statement_timestamp() AT TIME ZONE 'UTC',
      "deadlineAt" = (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '60 minutes',
      "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."constraintHash" = p_constraint
      AND execution."artifactHash" = p_artifact AND execution."state" = 'queued' AND execution."executionId" IS NULL
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published'
      AND EXISTS (
        SELECT 1 FROM public."application_tasks" AS app
        JOIN public."Job" AS job ON job."id" = app."jobId" AND job."userId" = app."userId"
        JOIN public."agent_turns" AS turn ON turn."id" = app."fillTurnId" AND turn."sessionId" = app."sessionId" AND turn."userId" = app."userId"
        JOIN public."agent_approvals" AS approval ON approval."id" = p_approval AND approval."userId" = app."userId"
          AND approval."sessionId" = app."sessionId" AND approval."turnId" = app."fillTurnId"
          AND approval."taskId" = app."id" AND approval."jobId" = app."jobId"
        WHERE app."id" = p_application AND app."userId" = p_user AND app."jobId" = p_job AND app."sessionId" = p_session
          AND app."fillTurnId" = p_fill AND app."fillTurnSessionId" = p_session AND app."fillTurnUserId" = p_user
          AND app."workerTaskId" = p_worker AND app."status" = 'filling' AND app."checkpoint" = 'browser_active'
          AND job."status" = 'saved' AND job."workflowState" = 'submitting'
          AND turn."status" = 'completed' AND turn."input"->'reviewedApplicationMaterialSource' =
            jsonb_build_object('schemaVersion', 'agent-harness.v2.selected-job-reviewed-fill-source.v1', 'sourceTurnId', p_source)
          AND approval."type" = 'submit_application' AND approval."status" = 'approved'
          AND approval."toolCallId" = 'application-submit:' || p_application AND approval."decidedAt" IS NOT NULL
          AND approval."decidedAt" < approval."expiresAt"
          AND approval."scopeHash" = p_constraint AND approval."resourceHash" = p_artifact
          AND approval."expiresAt" > clock_timestamp()
      )
      AND NOT EXISTS (SELECT 1 FROM public."submission_attempt" WHERE "receiptId" = p_approval);
  RETURN FOUND;
END; $$;

CREATE OR REPLACE FUNCTION public.completed_fill_execution_unknown_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_execution text,
  p_constraint text, p_artifact text, p_dispatch text, p_lease_hash text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user THEN RETURN false; END IF;
  UPDATE public."submission_execution" AS execution
    SET "state" = 'unknown', "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."executionId" = p_execution
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."queueLeaseHash" = p_lease_hash
      AND execution."state" IN ('claimed', 'armed', 'granted')
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published';
  RETURN FOUND;
END; $$;

REVOKE ALL ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;

DO $$
DECLARE
  worker_login text := nullif(current_setting('app.completed_fill_worker_login', true), '');
  web_login text := nullif(current_setting('app.completed_fill_web_login', true), '');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    IF pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'completed_fill_candidate_inherited_privilege';
    END IF;
  END IF;
  IF web_login IS NOT NULL AND (
    pg_catalog.has_table_privilege(web_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR pg_catalog.has_table_privilege(web_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR pg_catalog.has_any_column_privilege(web_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_any_column_privilege(web_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_table_privilege(worker_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR pg_catalog.has_table_privilege(worker_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR pg_catalog.has_any_column_privilege(worker_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_any_column_privilege(worker_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES')
    OR pg_catalog.has_function_privilege(web_login, 'public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
    OR pg_catalog.has_function_privilege(web_login, 'public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege(worker_login, 'public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
    OR NOT pg_catalog.has_function_privilege(worker_login, 'public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
  ) THEN RAISE EXCEPTION 'completed_fill_login_privilege_mismatch'; END IF;
END; $$;
COMMIT;
