BEGIN;
-- Read-only ledger state check; the caller must also hold and verify the canonical request fence.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_granted_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_execution text,
  p_constraint text, p_artifact text, p_dispatch text, p_lease_hash text, p_attempt text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT current_setting('app.user_id', true) IS NOT DISTINCT FROM p_user AND EXISTS (
    SELECT 1 FROM public."submission_execution" AS execution
    JOIN public."submission_execution_outbox" AS dispatch ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
    JOIN public."submission_attempt" AS attempt ON attempt."id" = execution."attemptId"
    JOIN public."application_tasks" AS app ON app."id" = execution."applicationTaskId" AND app."userId" = execution."userId"
    JOIN public."Job" AS job ON job."id" = execution."jobId" AND job."userId" = execution."userId"
    JOIN public."agent_approvals" AS approval ON approval."id" = execution."approvalId" AND approval."userId" = execution."userId"
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker AND execution."executionId" = p_execution
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."queueLeaseHash" = p_lease_hash
      AND execution."state" = 'granted' AND execution."attemptId" = p_attempt
      AND execution."deadlineAt" > statement_timestamp() AT TIME ZONE 'UTC'
      AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published'
      AND attempt."userId" = p_user AND attempt."jobId" = p_job AND attempt."receiptId" = p_approval
      AND attempt."constraintHash" = p_constraint AND attempt."artifactHash" = p_artifact
      AND attempt."state" = 'reserved' AND attempt."errorCode" IS NULL AND attempt."responseRef" IS NULL
      AND app."sessionId" = p_session AND app."fillTurnId" = p_fill AND app."fillTurnSessionId" = p_session
      AND app."fillTurnUserId" = p_user AND app."workerTaskId" = p_worker
      AND app."status" = 'filling' AND app."checkpoint" = 'submission_request_started'
      AND job."status" = 'saved' AND job."workflowState" = 'submitting' AND job."appliedAt" IS NULL
      AND approval."sessionId" = p_session AND approval."turnId" = p_fill AND approval."taskId" = p_application
      AND approval."jobId" = p_job AND approval."type" = 'submit_application' AND approval."status" = 'consumed'
      AND approval."toolCallId" = 'application-submit:' || p_application AND approval."consumedAt" IS NOT NULL
      AND approval."scopeHash" = p_constraint AND approval."resourceHash" = p_artifact
  )
$$;
REVOKE ALL ON FUNCTION public.completed_fill_execution_granted_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;

-- Staging is called only after the canonical source and attempt fences and material proof.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_stage_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text,
  p_outbox text, p_dispatch text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE inserted text;
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user OR p_source = p_fill
    OR p_worker !~ '^apply-submit-[a-f0-9]{64}$' THEN RETURN false; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."application_tasks" AS app
    JOIN public."Job" AS job ON job."id" = app."jobId" AND job."userId" = app."userId"
    JOIN public."agent_turns" AS turn ON turn."id" = app."fillTurnId" AND turn."sessionId" = app."sessionId" AND turn."userId" = app."userId"
    JOIN public."agent_approvals" AS approval ON approval."id" = p_approval AND approval."userId" = app."userId"
      AND approval."sessionId" = app."sessionId" AND approval."turnId" = app."fillTurnId" AND approval."taskId" = app."id" AND approval."jobId" = app."jobId"
    WHERE app."id" = p_application AND app."userId" = p_user AND app."jobId" = p_job AND app."sessionId" = p_session
      AND app."fillTurnId" = p_fill AND app."fillTurnSessionId" = p_session AND app."fillTurnUserId" = p_user
      AND app."workerTaskId" = p_worker AND app."status" = 'filling' AND app."checkpoint" = 'submission_authorized'
      AND job."status" = 'saved' AND job."workflowState" = 'queued' AND job."appliedAt" IS NULL
      AND turn."status" = 'completed' AND turn."input"->'reviewedApplicationMaterialSource' =
        jsonb_build_object('schemaVersion', 'agent-harness.v2.selected-job-reviewed-fill-source.v1', 'sourceTurnId', p_source)
      AND approval."type" = 'submit_application' AND approval."status" = 'approved'
      AND approval."toolCallId" = 'application-submit:' || p_application AND approval."decidedAt" IS NOT NULL
      AND approval."decidedAt" < approval."expiresAt" AND approval."expiresAt" > clock_timestamp()
      AND approval."scopeHash" = p_constraint AND approval."resourceHash" = p_artifact
  ) OR EXISTS (SELECT 1 FROM public."submission_attempt" WHERE "receiptId" = p_approval) THEN RETURN false; END IF;
  IF (SELECT count(*) FROM (SELECT 1 FROM public."application_task_events" WHERE "taskId" = p_application AND "type" = 'submission_queued'
      AND (jsonb_typeof("data") IS DISTINCT FROM 'object' OR jsonb_typeof("data"->'receiptId') IS DISTINCT FROM 'string'
        OR jsonb_typeof("data"->'workerTaskId') IS DISTINCT FROM 'string' OR "data"->>'receiptId' = p_approval OR "data"->>'workerTaskId' = p_worker) LIMIT 2) AS candidates) <> 1
    OR NOT EXISTS (SELECT 1 FROM public."application_task_events" WHERE "taskId" = p_application AND "type" = 'submission_queued'
      AND "actor" = 'user' AND "body" = 'User approved this job for background submission.' AND "data" = jsonb_build_object(
        'applicationTaskId', p_application, 'userId', p_user, 'jobId', p_job, 'sessionId', p_session, 'fillTurnId', p_fill,
        'approvalId', p_approval, 'receiptId', p_approval, 'constraintHash', p_constraint, 'workerTaskId', p_worker)) THEN RETURN false; END IF;
  IF (SELECT count(*) FROM (SELECT 1 FROM public."agent_outbox" WHERE "id" = regexp_replace(p_worker, '^apply-submit-', 'application-submit-outbox-')
      OR "idempotencyKey" = regexp_replace(p_worker, '^apply-submit-', 'application-submit:') OR "payload"->>'workerTaskId' = p_worker LIMIT 2) AS candidates) <> 1 OR NOT EXISTS (
    SELECT 1 FROM public."agent_outbox" AS dispatch WHERE dispatch."id" = regexp_replace(p_worker, '^apply-submit-', 'application-submit-outbox-')
      AND dispatch."idempotencyKey" = regexp_replace(p_worker, '^apply-submit-', 'application-submit:')
      AND dispatch."topic" = 'application.completed-fill.dispatch.v1' AND dispatch."aggregateId" = p_session AND jsonb_typeof(dispatch."payload"->'submitPayload') = 'object'
      AND dispatch."payload" - 'submitPayload' = jsonb_build_object('applicationTaskId', p_application, 'userId', p_user, 'jobId', p_job,
        'sessionId', p_session, 'fillTurnId', p_fill, 'receiptId', p_approval, 'constraintHash', p_constraint, 'workerTaskId', p_worker)
      AND jsonb_typeof(dispatch."payload"->'submitPayload'->'applyUrl') = 'string'
      AND EXISTS (SELECT 1 FROM public."Job" AS target WHERE target."id" = p_job AND target."userId" = p_user
        AND target."url" = dispatch."payload"->'submitPayload'->>'applyUrl')
      AND dispatch."payload"->'submitPayload' = jsonb_build_object('applicationTaskId', p_application, 'userId', p_user, 'jobId', p_job,
        'sessionId', p_session, 'fillTurnId', p_fill, 'receiptId', p_approval, 'constraintHash', p_constraint, 'operation', 'submit',
        'applyUrl', dispatch."payload"->'submitPayload'->>'applyUrl', 'personaId', 'server-side', 'resumePath', '')
  ) THEN RETURN false; END IF;
  INSERT INTO public."submission_execution" ("id", "version", "userId", "sessionId", "fillTurnId", "sourceTurnId",
    "applicationTaskId", "jobId", "approvalId", "workerTaskId", "constraintHash", "artifactHash", "generation", "state")
  VALUES (p_id, 1, p_user, p_session, p_fill, p_source, p_application, p_job, p_approval, p_worker, p_constraint, p_artifact, p_generation, 'queued')
  ON CONFLICT DO NOTHING RETURNING "id" INTO inserted;
  IF inserted IS NULL THEN
    RETURN EXISTS (SELECT 1 FROM public."submission_execution" AS execution JOIN public."submission_execution_outbox" AS dispatch
      ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation AND execution."userId" = p_user
        AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill AND execution."sourceTurnId" = p_source
        AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job AND execution."approvalId" = p_approval
        AND execution."workerTaskId" = p_worker AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact
        AND execution."state" = 'queued' AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch
        AND dispatch."queueJobId" = p_worker AND dispatch."state" IN ('pending', 'published'));
  END IF;
  INSERT INTO public."submission_execution_outbox" ("id", "executionId", "generation", "dispatchKey", "queueJobId", "state")
    VALUES (p_outbox, p_id, p_generation, p_dispatch, p_worker, 'pending');
  RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.completed_fill_execution_stage_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;

-- Caller must confirm the same queue job and payload before acknowledging publication.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_publish_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text,
  p_outbox text, p_dispatch text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user THEN RETURN false; END IF;
  UPDATE public."submission_execution_outbox" AS dispatch
    SET "state" = 'published', "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution" AS execution
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation AND execution."userId" = p_user
      AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill AND execution."sourceTurnId" = p_source
      AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job AND execution."approvalId" = p_approval
      AND execution."workerTaskId" = p_worker AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact
      AND execution."state" = 'queued' AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'pending';
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM public."submission_execution" AS execution JOIN public."submission_execution_outbox" AS dispatch
    ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation AND execution."userId" = p_user
      AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill AND execution."sourceTurnId" = p_source
      AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job AND execution."approvalId" = p_approval
      AND execution."workerTaskId" = p_worker AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact
      AND execution."state" = 'queued' AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch
      AND dispatch."queueJobId" = p_worker AND dispatch."state" = 'published');
END; $$;
REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON FUNCTION public.completed_fill_execution_granted_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_stage_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
  END IF;
END; $$;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_granted_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_stage_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_publish_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;

DO $$
DECLARE
  capability oid;
  worker_oid oid;
  web_oid oid;
  worker_login text := nullif(current_setting('app.completed_fill_worker_login', true), '');
  web_login text := nullif(current_setting('app.completed_fill_web_login', true), '');
  functions oid[] := ARRAY[
    'public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_stop_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,boolean)'::regprocedure::oid,
    'public.completed_fill_execution_transition_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_recovery_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_granted_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_stage_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid,
    'public.completed_fill_execution_publish_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text)'::regprocedure::oid
  ];
BEGIN
  SELECT oid INTO capability FROM pg_catalog.pg_roles
    WHERE rolname = 'applymate_completed_fill_capability' AND NOT rolcanlogin AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls AND NOT rolreplication;
  IF capability IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = capability)
    OR (worker_login IS NULL) <> (web_login IS NULL) THEN RAISE EXCEPTION 'completed_fill_capability_not_isolated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS fn JOIN pg_catalog.pg_namespace AS ns ON ns.oid = fn.pronamespace
    WHERE ns.nspname = 'public' AND fn.proname IN ('completed_fill_execution_claim_v1', 'completed_fill_execution_unknown_v1',
      'completed_fill_execution_stop_v1', 'completed_fill_execution_transition_v1', 'completed_fill_execution_recovery_v1',
      'completed_fill_execution_granted_v1', 'completed_fill_execution_stage_v1', 'completed_fill_execution_publish_v1')
      AND NOT (fn.oid = ANY(functions))) THEN RAISE EXCEPTION 'completed_fill_unexpected_function_version'; END IF;
  -- The role may have acquired unrelated privileges after the first installer committed.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend AS dep
    WHERE dep.refclassid = 'pg_catalog.pg_authid'::regclass AND dep.refobjid = capability
      AND dep.deptype IN ('a', 'o', 'r', 'i') AND NOT (dep.deptype = 'a'
        AND dep.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
        AND ((dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = ANY(functions) AND dep.objsubid = 0)
          OR (dep.classid = 'pg_catalog.pg_namespace'::regclass AND dep.objid = 'public'::regnamespace AND dep.objsubid = 0))))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace AS ns CROSS JOIN LATERAL pg_catalog.aclexplode(ns.nspacl) AS entry
      WHERE ns.oid = 'public'::regnamespace AND entry.grantee = capability AND (entry.privilege_type <> 'USAGE' OR entry.is_grantable))
    THEN RAISE EXCEPTION 'completed_fill_unexpected_capability_privilege'; END IF;
  IF worker_login IS NULL AND EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability) THEN
    RAISE EXCEPTION 'completed_fill_capability_not_isolated';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS obj JOIN pg_catalog.pg_namespace AS ns ON ns.oid = obj.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(obj.relacl, pg_catalog.acldefault('r', obj.relowner))) AS entry
    WHERE ns.nspname = 'public' AND obj.relname IN ('submission_execution', 'submission_execution_outbox') AND entry.grantee <> obj.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS att JOIN pg_catalog.pg_class AS obj ON obj.oid = att.attrelid
    JOIN pg_catalog.pg_namespace AS ns ON ns.oid = obj.relnamespace CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) AS entry
    WHERE ns.nspname = 'public' AND obj.relname IN ('submission_execution', 'submission_execution_outbox') AND entry.grantee <> obj.relowner
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS fn
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(fn.proacl, pg_catalog.acldefault('f', fn.proowner))) AS entry
    WHERE fn.oid = ANY(functions) AND (entry.grantee NOT IN (fn.proowner, capability)
      OR (entry.grantee = capability AND entry.is_grantable))
  ) THEN RAISE EXCEPTION 'completed_fill_unexpected_grant'; END IF;
  IF worker_login IS NOT NULL THEN
    SELECT oid INTO worker_oid FROM pg_catalog.pg_roles WHERE rolname = worker_login
      AND rolcanlogin AND rolinherit AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolreplication;
    SELECT oid INTO web_oid FROM pg_catalog.pg_roles WHERE rolname = web_login
      AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolreplication;
    IF worker_oid IS NULL OR web_oid IS NULL OR worker_oid = web_oid
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability AND (member <> worker_oid OR admin_option))
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = worker_oid)
      OR pg_catalog.pg_has_role(web_oid, worker_oid, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, web_oid, 'MEMBER')
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS privileged
        WHERE (privileged.rolsuper OR privileged.rolcreaterole OR privileged.rolcreatedb OR privileged.rolbypassrls OR privileged.rolreplication)
          AND (pg_catalog.pg_has_role(web_oid, privileged.oid, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, privileged.oid, 'MEMBER')))
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'public'
        AND (pg_catalog.pg_has_role(web_oid, nspowner, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, nspowner, 'MEMBER')))
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_class AS obj JOIN pg_catalog.pg_namespace AS ns ON ns.oid = obj.relnamespace
        WHERE ns.nspname = 'public' AND obj.relname IN ('submission_execution', 'submission_execution_outbox')
          AND (pg_catalog.pg_has_role(web_oid, obj.relowner, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, obj.relowner, 'MEMBER')))
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS fn WHERE fn.oid = ANY(functions)
        AND (fn.proowner = capability OR pg_catalog.pg_has_role(web_oid, fn.proowner, 'MEMBER') OR pg_catalog.pg_has_role(worker_oid, fn.proowner, 'MEMBER')))
      OR pg_catalog.has_table_privilege(web_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_table_privilege(web_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege(web_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_any_column_privilege(web_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_table_privilege(worker_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_table_privilege(worker_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege(worker_login, 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
      OR pg_catalog.has_any_column_privilege(worker_login, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'completed_fill_login_privilege_mismatch';
    END IF;
    EXECUTE format('GRANT applymate_completed_fill_capability TO %I', worker_login);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability AND (member <> worker_oid OR admin_option))
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability AND member = worker_oid AND NOT admin_option)
      OR pg_catalog.pg_has_role(web_oid, capability, 'MEMBER')
      OR EXISTS (SELECT 1 FROM unnest(functions) AS funcs(function_oid)
        WHERE pg_catalog.has_function_privilege(web_oid, function_oid, 'EXECUTE')
          OR NOT pg_catalog.has_function_privilege(worker_oid, function_oid, 'EXECUTE')) THEN
      RAISE EXCEPTION 'completed_fill_login_privilege_mismatch';
    END IF;
  END IF;
END; $$;
COMMIT;
