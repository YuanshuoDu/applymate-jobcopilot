-- Install after the execution ledger and before its verification/ACL audit.
BEGIN;
-- Discover only the closed, current private intents needed by the publisher.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_private_source_page_v1(
  p_after_id text, p_limit integer
) RETURNS TABLE("id" text, "userId" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT source."id", source."payload"->>'userId'
  FROM public."agent_outbox" AS source
  JOIN public."Job" AS job ON job."id" = source."payload"->>'jobId'
    AND job."userId" = source."payload"->>'userId'
  WHERE p_limit BETWEEN 1 AND 25 AND (p_after_id IS NULL OR
      (length(p_after_id) BETWEEN 1 AND 256 AND p_after_id = btrim(p_after_id)
        AND p_after_id !~ '[[:cntrl:]]' AND source."id" > p_after_id))
    AND length(source."id") BETWEEN 1 AND 256 AND source."id" = regexp_replace(source."payload"->>'workerTaskId', '^apply-submit-', 'application-submit-outbox-')
    AND NOT EXISTS (SELECT 1 FROM (VALUES (source."aggregateId"), (source."idempotencyKey"),
      (source."payload"->>'applicationTaskId'), (source."payload"->>'userId'), (source."payload"->>'jobId'),
      (source."payload"->>'sessionId'), (source."payload"->>'fillTurnId'), (source."payload"->>'receiptId')) AS ids(value)
      WHERE value IS NULL OR length(value) NOT BETWEEN 1 AND 256 OR value <> btrim(value) OR value ~ '[[:cntrl:]]')
    AND source."topic" = 'application.completed-fill.dispatch.v1' AND source."lastError" IS NULL
    AND ((source."publishedAt" IS NULL AND source."attemptCount" = 0)
      OR (source."publishedAt" IS NOT NULL AND source."attemptCount" = 1))
    AND source."aggregateId" = source."payload"->>'sessionId'
    AND source."idempotencyKey" = regexp_replace(source."payload"->>'workerTaskId', '^apply-submit-', 'application-submit:')
    AND source."payload"->>'workerTaskId' ~ '^apply-submit-[a-f0-9]{64}$'
    AND source."payload"->>'constraintHash' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(source."payload") = 'object'
    AND source."payload" - 'submitPayload' = jsonb_build_object('applicationTaskId', source."payload"->>'applicationTaskId',
      'userId', source."payload"->>'userId', 'jobId', source."payload"->>'jobId',
      'sessionId', source."payload"->>'sessionId', 'fillTurnId', source."payload"->>'fillTurnId',
      'receiptId', source."payload"->>'receiptId', 'constraintHash', source."payload"->>'constraintHash',
      'workerTaskId', source."payload"->>'workerTaskId')
    AND jsonb_typeof(source."payload"->'submitPayload') = 'object'
    AND source."payload"->'submitPayload' = jsonb_build_object('applicationTaskId', source."payload"->>'applicationTaskId',
      'applyUrl', job."url", 'constraintHash', source."payload"->>'constraintHash',
      'fillTurnId', source."payload"->>'fillTurnId', 'jobId', source."payload"->>'jobId',
      'operation', 'submit', 'personaId', 'server-side', 'receiptId', source."payload"->>'receiptId',
      'resumePath', '', 'sessionId', source."payload"->>'sessionId', 'userId', source."payload"->>'userId')
  ORDER BY source."id" LIMIT p_limit
$$;

-- Recheck and lock one identity inside the caller's owner-scoped transaction.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_private_source_lock_v1(p_id text, p_user text)
RETURNS TABLE("id" text, "topic" text, "aggregateId" text, "idempotencyKey" text, "userId" text,
  "sessionId" text, "fillTurnId" text, "applicationTaskId" text, "jobId" text, "receiptId" text,
  "constraintHash" text, "workerTaskId" text, "publishedAt" timestamp, "attemptCount" integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF p_id IS NULL OR length(p_id) NOT BETWEEN 1 AND 256 OR p_id <> btrim(p_id) OR p_id ~ '[[:cntrl:]]'
    OR p_user IS NULL OR length(p_user) NOT BETWEEN 1 AND 256 OR p_user <> btrim(p_user) OR p_user ~ '[[:cntrl:]]'
    OR current_setting('app.user_id', true) IS DISTINCT FROM p_user THEN RETURN; END IF;
  RETURN QUERY
  SELECT source."id", source."topic", source."aggregateId", source."idempotencyKey",
    source."payload"->>'userId', source."payload"->>'sessionId', source."payload"->>'fillTurnId',
    source."payload"->>'applicationTaskId', source."payload"->>'jobId', source."payload"->>'receiptId',
    source."payload"->>'constraintHash', source."payload"->>'workerTaskId', source."publishedAt", source."attemptCount"
  FROM public."agent_outbox" AS source
  JOIN public."Job" AS job ON job."id" = source."payload"->>'jobId'
    AND job."userId" = p_user AND job."url" = source."payload"->'submitPayload'->>'applyUrl'
  WHERE source."id" = p_id AND source."topic" = 'application.completed-fill.dispatch.v1'
    AND source."lastError" IS NULL AND ((source."publishedAt" IS NULL AND source."attemptCount" = 0)
      OR (source."publishedAt" IS NOT NULL AND source."attemptCount" = 1))
    AND source."payload"->>'userId' = p_user
    AND source."aggregateId" = source."payload"->>'sessionId'
    AND source."idempotencyKey" = regexp_replace(source."payload"->>'workerTaskId', '^apply-submit-', 'application-submit:')
    AND source."id" = regexp_replace(source."payload"->>'workerTaskId', '^apply-submit-', 'application-submit-outbox-')
    AND source."payload"->>'workerTaskId' ~ '^apply-submit-[a-f0-9]{64}$'
    AND source."payload"->>'constraintHash' ~ '^[a-f0-9]{64}$'
    AND NOT EXISTS (SELECT 1 FROM (VALUES (source."aggregateId"), (source."idempotencyKey"),
      (source."payload"->>'applicationTaskId'), (source."payload"->>'jobId'),
      (source."payload"->>'sessionId'), (source."payload"->>'fillTurnId'), (source."payload"->>'receiptId')) AS ids(value)
      WHERE value IS NULL OR length(value) NOT BETWEEN 1 AND 256 OR value <> btrim(value) OR value ~ '[[:cntrl:]]')
    AND source."payload" - 'submitPayload' = jsonb_build_object('applicationTaskId', source."payload"->>'applicationTaskId',
      'userId', p_user, 'jobId', source."payload"->>'jobId', 'sessionId', source."payload"->>'sessionId',
      'fillTurnId', source."payload"->>'fillTurnId', 'receiptId', source."payload"->>'receiptId',
      'constraintHash', source."payload"->>'constraintHash', 'workerTaskId', source."payload"->>'workerTaskId')
    AND source."payload"->'submitPayload' = jsonb_build_object('applicationTaskId', source."payload"->>'applicationTaskId',
      'applyUrl', job."url", 'constraintHash', source."payload"->>'constraintHash',
      'fillTurnId', source."payload"->>'fillTurnId', 'jobId', source."payload"->>'jobId',
      'operation', 'submit', 'personaId', 'server-side', 'receiptId', source."payload"->>'receiptId',
      'resumePath', '', 'sessionId', source."payload"->>'sessionId', 'userId', p_user)
  FOR UPDATE OF source;
END; $$;

CREATE OR REPLACE FUNCTION public.completed_fill_execution_dispatch_state_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text,
  p_outbox text, p_dispatch text, p_source_outbox text, p_source_key text
) RETURNS TABLE("executionState" text, "dispatchState" text, "sourcePublished" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT execution."state", dispatch."state", source."publishedAt" IS NOT NULL
  FROM public."submission_execution" AS execution
  JOIN public."submission_execution_outbox" AS dispatch
    ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
  JOIN public."agent_outbox" AS source ON source."id" = p_source_outbox
    AND source."idempotencyKey" = p_source_key AND source."topic" = 'application.completed-fill.dispatch.v1'
    AND source."aggregateId" = p_session
  JOIN public."Job" AS job ON job."id" = p_job AND job."userId" = p_user
  WHERE current_setting('app.user_id', true) IS NOT DISTINCT FROM p_user
    AND p_worker ~ '^apply-submit-[a-f0-9]{64}$'
    AND p_source_outbox = regexp_replace(p_worker, '^apply-submit-', 'application-submit-outbox-')
    AND p_source_key = regexp_replace(p_worker, '^apply-submit-', 'application-submit:')
    AND execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
    AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
    AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
    AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker
    AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact
    AND execution."state" IN ('queued', 'claimed', 'armed', 'granted', 'stopped', 'unknown')
    AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker
    AND dispatch."state" IN ('pending', 'published', 'closed')
    AND source."lastError" IS NULL
    AND ((source."publishedAt" IS NULL AND source."attemptCount" = 0)
      OR (source."publishedAt" IS NOT NULL AND source."attemptCount" = 1))
    AND jsonb_typeof(source."payload") = 'object'
    AND source."payload" - 'submitPayload' = jsonb_build_object('applicationTaskId', p_application, 'userId', p_user,
      'jobId', p_job, 'sessionId', p_session, 'fillTurnId', p_fill, 'receiptId', p_approval,
      'constraintHash', p_constraint, 'workerTaskId', p_worker)
    AND jsonb_typeof(source."payload"->'submitPayload') = 'object'
    AND source."payload"->'submitPayload' = jsonb_build_object('applicationTaskId', p_application,
      'applyUrl', job."url", 'constraintHash', p_constraint, 'fillTurnId', p_fill, 'jobId', p_job,
      'operation', 'submit', 'personaId', 'server-side', 'receiptId', p_approval, 'resumePath', '',
      'sessionId', p_session, 'userId', p_user)
$$;

-- v1 never atomically acknowledged the source outbox and is therefore read-only fail closed.
CREATE OR REPLACE FUNCTION public.completed_fill_execution_publish_v1(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text,
  p_outbox text, p_dispatch text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  RETURN false;
END; $$;

CREATE OR REPLACE FUNCTION public.completed_fill_execution_publish_v2(
  p_id text, p_generation integer, p_user text, p_session text, p_fill text, p_source text,
  p_application text, p_job text, p_approval text, p_worker text, p_constraint text, p_artifact text,
  p_outbox text, p_dispatch text, p_source_outbox text, p_source_key text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('app.user_id', true) IS DISTINCT FROM p_user OR p_worker !~ '^apply-submit-[a-f0-9]{64}$'
    OR p_source_outbox <> regexp_replace(p_worker, '^apply-submit-', 'application-submit-outbox-')
    OR p_source_key <> regexp_replace(p_worker, '^apply-submit-', 'application-submit:') THEN RETURN false; END IF;

  -- Lock every exact row before either acknowledgement; a mismatch leaves all state untouched.
  PERFORM 1 FROM public."submission_execution" AS execution
    JOIN public."submission_execution_outbox" AS dispatch
      ON dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
    JOIN public."agent_outbox" AS source ON source."id" = p_source_outbox
      AND source."idempotencyKey" = p_source_key AND source."topic" = 'application.completed-fill.dispatch.v1'
      AND source."aggregateId" = p_session
    JOIN public."Job" AS job ON job."id" = p_job AND job."userId" = p_user
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."state" = 'queued'
      AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker
      AND source."lastError" IS NULL
      AND ((dispatch."state" = 'pending' AND source."publishedAt" IS NULL AND source."attemptCount" = 0)
        OR (dispatch."state" = 'published' AND source."publishedAt" IS NOT NULL AND source."attemptCount" = 1))
      AND source."payload" - 'submitPayload' = jsonb_build_object('applicationTaskId', p_application, 'userId', p_user,
        'jobId', p_job, 'sessionId', p_session, 'fillTurnId', p_fill, 'receiptId', p_approval,
        'constraintHash', p_constraint, 'workerTaskId', p_worker)
      AND source."payload"->'submitPayload' = jsonb_build_object('applicationTaskId', p_application,
        'applyUrl', job."url", 'constraintHash', p_constraint, 'fillTurnId', p_fill, 'jobId', p_job,
        'operation', 'submit', 'personaId', 'server-side', 'receiptId', p_approval, 'resumePath', '',
        'sessionId', p_session, 'userId', p_user)
    FOR UPDATE OF execution, dispatch, source, job;
  IF NOT FOUND THEN RETURN false; END IF;

  IF EXISTS (SELECT 1 FROM public."submission_execution_outbox" AS dispatch
    JOIN public."submission_execution" AS execution ON execution."id" = dispatch."executionId" AND execution."generation" = dispatch."generation"
    JOIN public."agent_outbox" AS source ON source."id" = p_source_outbox
    WHERE execution."id" = p_id AND execution."generation" = p_generation AND execution."state" = 'queued'
      AND dispatch."id" = p_outbox AND dispatch."state" = 'published' AND source."publishedAt" IS NOT NULL) THEN RETURN true; END IF;

  UPDATE public."agent_outbox" SET "publishedAt" = statement_timestamp() AT TIME ZONE 'UTC', "attemptCount" = 1, "lastError" = NULL
    WHERE "id" = p_source_outbox AND "idempotencyKey" = p_source_key AND "topic" = 'application.completed-fill.dispatch.v1'
      AND "aggregateId" = p_session AND "publishedAt" IS NULL AND "attemptCount" = 0 AND "lastError" IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public."submission_execution_outbox" AS dispatch
    SET "state" = 'published', "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
    FROM public."submission_execution" AS execution
    WHERE execution."id" = p_id AND execution."version" = 1 AND execution."generation" = p_generation
      AND execution."userId" = p_user AND execution."sessionId" = p_session AND execution."fillTurnId" = p_fill
      AND execution."sourceTurnId" = p_source AND execution."applicationTaskId" = p_application AND execution."jobId" = p_job
      AND execution."approvalId" = p_approval AND execution."workerTaskId" = p_worker
      AND execution."constraintHash" = p_constraint AND execution."artifactHash" = p_artifact AND execution."state" = 'queued'
      AND dispatch."executionId" = execution."id" AND dispatch."generation" = execution."generation"
      AND dispatch."id" = p_outbox AND dispatch."dispatchKey" = p_dispatch AND dispatch."queueJobId" = p_worker
      AND dispatch."state" = 'pending';
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN true;
END; $$;

REVOKE ALL ON FUNCTION public.completed_fill_execution_dispatch_state_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_private_source_page_v1(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_private_source_lock_v1(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v2(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON FUNCTION public.completed_fill_execution_dispatch_state_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_private_source_page_v1(text, integer) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_private_source_lock_v1(text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.completed_fill_execution_publish_v2(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) FROM applymate_candidate;
  END IF;
END; $$;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_dispatch_state_v1(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_private_source_page_v1(text, integer) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_private_source_lock_v1(text, text) TO applymate_completed_fill_capability;
GRANT EXECUTE ON FUNCTION public.completed_fill_execution_publish_v2(text, integer, text, text, text, text, text, text, text, text, text, text, text, text, text, text) TO applymate_completed_fill_capability;
COMMIT;
