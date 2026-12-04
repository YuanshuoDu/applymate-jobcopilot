-- Install only during an explicitly approved private rollout, never at Worker startup.
-- Membership is granted only by the separately audited verification script.
BEGIN;
DO $$
DECLARE
  capability oid;
BEGIN
  -- A pre-existing role can carry unrelated grants that this installer cannot safely adopt.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_completed_fill_capability') THEN
    RAISE EXCEPTION 'completed_fill_capability_preexisting';
  END IF;
  CREATE ROLE applymate_completed_fill_capability NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  SELECT oid INTO capability FROM pg_catalog.pg_roles
    WHERE rolname = 'applymate_completed_fill_capability' AND NOT rolcanlogin AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls AND NOT rolreplication;
  IF capability IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability OR member = capability) THEN
    RAISE EXCEPTION 'completed_fill_capability_not_isolated';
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

-- Caller must first verify the exact Stop-before-grant evidence under the canonical fences.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_stop_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_execution text,
  p_constraint text, p_artifact text, p_dispatch text, p_lease_hash text, p_attempt text, p_replay boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user OR p_replay IS NULL THEN RETURN false; END IF;
  IF NOT p_replay THEN
    UPDATE public."submission_execution" AS execution
    SET "state" = 'stopped', "attemptId" = p_attempt, "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch, public."submission_attempt" AS attempt
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."executionId" = p_execution
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."queueLeaseHash" = p_lease_hash
      AND execution."state" = 'armed' AND execution."attemptId" = p_attempt
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published'
      AND attempt."id" = p_attempt AND attempt."userId" = p_user AND attempt."jobId" = p_job AND attempt."receiptId" = p_approval
      AND attempt."constraintHash" = p_constraint AND attempt."artifactHash" = p_artifact
      AND attempt."state" = 'failed' AND attempt."errorCode" = 'user_stopped_before_release' AND attempt."responseRef" IS NULL;
    RETURN FOUND;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public."submission_execution" AS execution
    JOIN public."submission_execution_outbox" AS dispatch ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
    JOIN public."submission_attempt" AS attempt ON attempt."id" = execution."attemptId"
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."executionId" = p_execution
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."queueLeaseHash" = p_lease_hash
      AND execution."state" = 'stopped' AND execution."attemptId" = p_attempt
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" IN ('published', 'closed')
      AND attempt."userId" = p_user AND attempt."jobId" = p_job AND attempt."receiptId" = p_approval
      AND attempt."constraintHash" = p_constraint AND attempt."artifactHash" = p_artifact
      AND attempt."state" = 'failed' AND attempt."errorCode" = 'user_stopped_before_release' AND attempt."responseRef" IS NULL
  );
END; $$;

-- Worker invokes this only while the matching Stop stage and canonical fences are held.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_transition_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_execution text,
  p_constraint text, p_artifact text, p_dispatch text, p_lease_hash text, p_attempt text, p_transition text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE expected jsonb;
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user OR p_transition NOT IN ('armed', 'granted') THEN RETURN false; END IF;
  expected := jsonb_build_object('schemaVersion', 'agent-harness.v2.application-submission-stop.v1',
    'stage', CASE WHEN p_transition = 'armed' THEN 'armed' ELSE 'dispatch_granted' END, 'sessionId', p_session,
    'fillTurnId', p_fill, 'applicationTaskId', p_application, 'userId', p_user, 'jobId', p_job,
    'approvalId', p_approval, 'receiptId', p_approval, 'constraintHash', p_constraint,
    'workerTaskId', p_worker, 'executionId', p_execution);
  UPDATE public."submission_execution" AS execution
    SET "state" = p_transition, "attemptId" = p_attempt, "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution_outbox" AS dispatch, public."submission_attempt" AS attempt
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."executionId" = p_execution
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."queueLeaseHash" = p_lease_hash
      AND execution."deadlineAt" > statement_timestamp() AT TIME ZONE 'UTC'
      AND ((p_transition = 'armed' AND execution."state" = 'claimed' AND (execution."attemptId" IS NULL OR execution."attemptId" = p_attempt))
        OR (p_transition = 'granted' AND execution."state" = 'armed' AND execution."attemptId" = p_attempt))
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published'
      AND attempt."id" = p_attempt AND attempt."userId" = p_user AND attempt."jobId" = p_job AND attempt."receiptId" = p_approval
      AND attempt."constraintHash" = p_constraint AND attempt."artifactHash" = p_artifact
      AND attempt."state" = 'reserved' AND attempt."errorCode" IS NULL AND attempt."responseRef" IS NULL
      AND (SELECT count(*) FROM public."application_task_events" WHERE "taskId" = p_application AND "type" = 'submission_stop_protocol'
        AND "actor" = 'worker' AND "body" = 'Application submission Stop protocol state recorded.' AND "data" = expected) = 1
      AND (p_transition = 'armed' OR (SELECT count(*) FROM public."application_task_events" WHERE "taskId" = p_application
        AND "type" = 'submission_stop_protocol' AND "actor" = 'worker' AND "body" = 'Application submission Stop protocol state recorded.'
        AND "data" = jsonb_set(expected, '{stage}', to_jsonb('armed'::text))) = 1)
      AND NOT EXISTS (SELECT 1 FROM public."application_task_events" WHERE "taskId" = p_application AND "type" = 'submission_stop_protocol'
        AND (jsonb_typeof("data") IS DISTINCT FROM 'object' OR jsonb_typeof("data"->'stage') IS DISTINCT FROM 'string'
          OR "data"->>'stage' NOT IN ('armed', 'dispatch_granted', 'stop_requested') OR "data"->>'stage' = 'stop_requested'
          OR (p_transition = 'armed' AND "data"->>'stage' = 'dispatch_granted'))
        AND (jsonb_typeof("data") IS DISTINCT FROM 'object' OR jsonb_typeof("data"->'approvalId') IS DISTINCT FROM 'string'
          OR jsonb_typeof("data"->'workerTaskId') IS DISTINCT FROM 'string' OR "data"->>'approvalId' = p_approval OR "data"->>'workerTaskId' = p_worker));
  RETURN FOUND;
END; $$;

-- Readback is not proof that the original queue lease or browser has terminated.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_recovery_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text, p_dispatch text
) RETURNS TABLE(state text, "executionId" text, "attemptId" text, "queueLeaseHash" text, "claimedAt" timestamptz, "deadlineAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT execution."state", execution."executionId", execution."attemptId", execution."queueLeaseHash",
    execution."claimedAt" AT TIME ZONE 'UTC', execution."deadlineAt" AT TIME ZONE 'UTC'
  FROM public."submission_execution" AS execution
  JOIN public."submission_execution_outbox" AS dispatch ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
  JOIN public."application_tasks" AS app ON app."id" = execution."applicationTaskId" AND app."userId" = execution."userId"
  JOIN public."Job" AS job ON job."id" = execution."jobId" AND job."userId" = execution."userId"
  WHERE current_setting('app.user_id', true) IS NOT DISTINCT FROM p_user
    AND execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation AND execution."userId" = p_user
    AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill AND execution."sourceTurnId" = p_source
    AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job AND execution."approvalId" = p_approval
    AND execution."workerTaskId" = p_worker AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact
    AND execution."state" IN ('claimed', 'armed', 'granted', 'unknown')
    AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published'
    AND app."sessionId" = p_session AND app."fillTurnId" = p_fill AND app."fillTurnSessionId" = p_session AND app."fillTurnUserId" = p_user
    AND app."workerTaskId" = p_worker AND app."status" = 'filling' AND app."checkpoint" IN ('browser_active', 'submission_request_started')
    AND job."status" = 'saved' AND job."workflowState" = 'submitting'
$$;

REVOKE ALL ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_stop_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_transition_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_recovery_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_stop_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, boolean) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_transition_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_recovery_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_claim_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_unknown_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_stop_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, boolean) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_transition_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_recovery_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    IF pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_any_column_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_stop_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,boolean)', 'EXECUTE')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_transition_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')
      OR pg_catalog.has_function_privilege('applymate_candidate', 'public.completed_fill_execution_recovery_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'completed_fill_candidate_inherited_privilege';
    END IF;
  END IF;
END; $$;
COMMIT;
