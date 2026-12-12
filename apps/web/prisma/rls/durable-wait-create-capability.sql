-- Install only in a controlled/disposable database after the normal schema and RLS policies.
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_durable_wait_create_owner') THEN
    EXECUTE 'CREATE ROLE applymate_durable_wait_create_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_durable_wait_create') THEN
    EXECUTE 'CREATE ROLE applymate_durable_wait_create NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS';
  END IF;
  -- NOINHERIT on the owner does not stop a member from using SET ROLE.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = membership.roleid
      WHERE owner_role.rolname = 'applymate_durable_wait_create_owner') THEN
    RAISE EXCEPTION 'durable Wait create owner role must have no members';
  END IF;
END $$;
ALTER ROLE applymate_durable_wait_create_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
ALTER ROLE applymate_durable_wait_create NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT CREATE ON SCHEMA public TO applymate_durable_wait_create_owner;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE TABLE IF NOT EXISTS public.agent_durable_wait_create_key_v1 (
  "keyId" text PRIMARY KEY, "keyMaterial" bytea NOT NULL, "notBefore" timestamptz NOT NULL, "notAfter" timestamptz NOT NULL,
  CHECK ("keyId" = 'durable-wait-create-v1'), CHECK (octet_length("keyMaterial") >= 32), CHECK ("notAfter" > "notBefore")
);
CREATE TABLE IF NOT EXISTS public.agent_durable_wait_create_nonce_v1 (
  nonce uuid PRIMARY KEY, "backendPid" integer NOT NULL, "transactionId" xid8 NOT NULL,
  "userId" text NOT NULL, "sessionId" text NOT NULL, "turnId" text NOT NULL, "rootTaskId" text NOT NULL,
  "parentTaskId" text NOT NULL, "stepId" text NOT NULL, "targetTaskIds" jsonb NOT NULL,
  "gateTaskId" text, "requestAttemptCount" bigint,
  "expiresAt" timestamptz NOT NULL
);
ALTER TABLE public.agent_durable_wait_create_nonce_v1 ADD COLUMN IF NOT EXISTS "gateTaskId" text, ADD COLUMN IF NOT EXISTS "requestAttemptCount" bigint;
CREATE UNIQUE INDEX IF NOT EXISTS agent_durable_wait_create_nonce_tx_v1_idx
  ON public.agent_durable_wait_create_nonce_v1 ("backendPid", "transactionId");
ALTER TABLE public.agent_durable_wait_create_key_v1 OWNER TO applymate_durable_wait_create_owner;
ALTER TABLE public.agent_durable_wait_create_nonce_v1 OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON public.agent_durable_wait_create_key_v1, public.agent_durable_wait_create_nonce_v1 FROM PUBLIC, applymate_durable_wait_create;

CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scope_v1() RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('userId', nonce."userId", 'sessionId', nonce."sessionId", 'turnId', nonce."turnId", 'rootTaskId', nonce."rootTaskId",
    'parentTaskId', nonce."parentTaskId", 'stepId', nonce."stepId", 'targetTaskIds', nonce."targetTaskIds",
    'gateTaskId', nonce."gateTaskId", 'requestAttemptCount', nonce."requestAttemptCount")
  FROM public.agent_durable_wait_create_nonce_v1 AS nonce
  WHERE pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member')
    AND nonce."backendPid" = pg_catalog.pg_backend_pid() AND nonce."transactionId" = pg_catalog.pg_current_xact_id()
    AND nonce."expiresAt" > pg_catalog.clock_timestamp()
    AND pg_catalog.current_setting('app.user_id', true) IS NOT DISTINCT FROM nonce."userId"
  LIMIT 1
$$;
ALTER FUNCTION public.agent_durable_wait_create_scope_v1() OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scope_v1() FROM PUBLIC;
-- RLS calls this metadata-only helper; non-capability logins receive NULL and no row access.
GRANT EXECUTE ON FUNCTION public.agent_durable_wait_create_scope_v1() TO PUBLIC;
-- Restrictive policies apply even inside SECURITY DEFINER functions because
-- session_user remains the capability login. The signed nonce scopes each row.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public' AND relation.relname = ANY(ARRAY[
      'agent_sessions', 'agent_turns', 'agent_steps', 'sub_agent_tasks', 'agent_wait_conditions'
    ]) AND (NOT relation.relrowsecurity OR relation.relkind <> 'r')
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public' AND relation.relname = ANY(ARRAY[
      'agent_sessions', 'agent_turns', 'agent_steps', 'sub_agent_tasks', 'agent_wait_conditions'
    ]) AND relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'applymate_durable_wait_create_owner')
  ) OR (SELECT count(*) FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public' AND relation.relname = ANY(ARRAY[
      'agent_sessions', 'agent_turns', 'agent_steps', 'sub_agent_tasks', 'agent_wait_conditions'
    ])) <> 5 THEN
    RAISE EXCEPTION 'durable_wait_create_requires_rls_tables';
  END IF;
END $$;
DROP POLICY IF EXISTS durable_wait_create_session_scope_v1 ON public.agent_sessions;
CREATE POLICY durable_wait_create_session_scope_v1 ON public.agent_sessions AS RESTRICTIVE USING (
  NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
  ("id" = public.agent_durable_wait_create_scope_v1()->>'sessionId' AND "userId" = public.agent_durable_wait_create_scope_v1()->>'userId'));
DROP POLICY IF EXISTS durable_wait_create_turn_scope_v1 ON public.agent_turns;
CREATE POLICY durable_wait_create_turn_scope_v1 ON public.agent_turns AS RESTRICTIVE USING (
  NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
  ("id" = public.agent_durable_wait_create_scope_v1()->>'turnId' AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
    AND "userId" = public.agent_durable_wait_create_scope_v1()->>'userId'));
DROP POLICY IF EXISTS durable_wait_create_step_scope_v1 ON public.agent_steps;
CREATE POLICY durable_wait_create_step_scope_v1 ON public.agent_steps AS RESTRICTIVE USING (
  NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
  ("id" = public.agent_durable_wait_create_scope_v1()->>'stepId' AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
    AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'));
DROP POLICY IF EXISTS durable_wait_create_task_scope_v1 ON public.sub_agent_tasks;
CREATE POLICY durable_wait_create_task_scope_v1 ON public.sub_agent_tasks AS RESTRICTIVE USING (
  NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
  ("sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId' AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'
    AND ("id" = public.agent_durable_wait_create_scope_v1()->>'parentTaskId' OR "id" = ANY(ARRAY(
      SELECT jsonb_array_elements_text(public.agent_durable_wait_create_scope_v1()->'targetTaskIds'))))
    AND ("id" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId' OR "rootTaskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId')));
DROP POLICY IF EXISTS durable_wait_create_wait_scope_v1 ON public.agent_wait_conditions;
CREATE POLICY durable_wait_create_wait_scope_v1 ON public.agent_wait_conditions AS RESTRICTIVE USING (
  NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
  ("userId" = public.agent_durable_wait_create_scope_v1()->>'userId' AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
    AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId' AND "parentTaskId" = public.agent_durable_wait_create_scope_v1()->>'parentTaskId'
    AND "stepId" = public.agent_durable_wait_create_scope_v1()->>'stepId'));
CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_v1(p_body text, p_signature text)
RETURNS TABLE("id" text, "status" text, "deadlineAt" timestamp(3), "matchedTaskIds" jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE proof jsonb; lease jsonb; request jsonb; key_material bytea; expected bytea; supplied bytea; difference integer := 0;
  target_ids text[]; target_count integer; found_count integer; parent_row record; turn_row record; existing_row record;
  nonce_id uuid; created_at timestamp(3); deadline_at timestamp(3); matched_ids jsonb; wait_status text; wait_id text; item text; idx integer;
BEGIN
  IF p_body IS NULL OR octet_length(p_body) > 16000 OR p_signature IS NULL OR p_signature !~ '^[a-f0-9]{64}$'
    OR NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = session_user AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN RETURN; END IF;
  proof := p_body::jsonb;
  IF proof - ARRAY['schemaVersion','purpose','keyId','nonce','databaseName','backendPid','transactionId','issuedAt','expiresAt','lease','request']::text[] <> '{}'::jsonb
    OR (SELECT count(*) FROM jsonb_object_keys(proof)) <> 11 OR proof->>'schemaVersion' <> 'agent-harness.v2.durable-wait-create-proof.v1'
    OR proof->>'purpose' <> 'applymate.agent_wait_conditions.create.v1' OR proof->>'keyId' <> 'durable-wait-create-v1'
    OR proof->>'databaseName' <> current_database() OR proof->>'backendPid' <> pg_catalog.pg_backend_pid()::text
    OR proof->>'transactionId' <> pg_catalog.pg_current_xact_id()::text OR jsonb_typeof(proof->'lease') <> 'object'
    OR jsonb_typeof(proof->'request') <> 'object' THEN RETURN; END IF;
  lease := proof->'lease'; request := proof->'request';
  IF lease - ARRAY['userId','sessionId','turnId','ownerId','leaseVersion','leaseStartedAt','leaseExpiresAt']::text[] <> '{}'::jsonb
    OR request - ARRAY['userId','sessionId','turnId','rootTaskId','parentTaskId','stepId','targetTaskIds','mode','timeoutMs','idempotencyKey','gate']::text[] <> '{}'::jsonb
    OR (SELECT count(*) FROM jsonb_object_keys(lease)) <> 7 OR (SELECT count(*) FROM jsonb_object_keys(request)) <> 11
    OR jsonb_typeof(request->'targetTaskIds') <> 'array' OR jsonb_array_length(request->'targetTaskIds') NOT BETWEEN 1 AND 8
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(request->'targetTaskIds') AS item(value) WHERE jsonb_typeof(item.value) <> 'string')
    OR (SELECT count(DISTINCT item.value) FROM jsonb_array_elements_text(request->'targetTaskIds') AS item(value)) <> jsonb_array_length(request->'targetTaskIds')
    OR request->>'mode' NOT IN ('all','any') OR (request->>'timeoutMs') !~ '^[0-9]+$'
    OR (request->>'timeoutMs')::bigint NOT BETWEEN 1 AND 86400000 THEN RETURN; END IF;
  IF request->'gate' IS DISTINCT FROM 'null'::jsonb AND NOT public.agent_durable_wait_create_scheduled_gate_request_valid_v1(request) THEN RETURN; END IF;
  FOR item IN SELECT value FROM (VALUES (lease->>'userId'),(lease->>'sessionId'),(lease->>'turnId'),(lease->>'ownerId'),
      (request->>'userId'),(request->>'sessionId'),(request->>'turnId'),(request->>'rootTaskId'),(request->>'parentTaskId'),
      (request->>'stepId'),(request->>'idempotencyKey')) AS ids(value)
  LOOP IF item IS NULL OR length(item) NOT BETWEEN 1 AND 256 OR item <> btrim(item) OR item ~ '[[:cntrl:]]' THEN RETURN; END IF; END LOOP;
  IF lease->>'userId' IS DISTINCT FROM request->>'userId' OR lease->>'sessionId' IS DISTINCT FROM request->>'sessionId' OR lease->>'turnId' IS DISTINCT FROM request->>'turnId'
    OR lease->>'leaseVersion' !~ '^[1-9][0-9]*$' OR (lease->>'leaseVersion')::bigint > 2147483647
    OR proof->>'nonce' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR (proof->>'expiresAt')::timestamptz <= clock_timestamp() OR (proof->>'issuedAt')::timestamptz > clock_timestamp() + interval '1 second'
    OR (proof->>'expiresAt')::timestamptz <= (proof->>'issuedAt')::timestamptz
    OR (proof->>'expiresAt')::timestamptz > (proof->>'issuedAt')::timestamptz + interval '20 seconds' THEN RETURN; END IF;
  SELECT "keyMaterial" INTO key_material FROM public.agent_durable_wait_create_key_v1
    WHERE "keyId" = proof->>'keyId' AND "notBefore" <= clock_timestamp() AND "notAfter" > clock_timestamp();
  IF key_material IS NULL THEN RETURN; END IF;
  expected := public.hmac(pg_catalog.convert_to('applymate:agent_wait_conditions:create:v1', 'UTF8') || pg_catalog.decode('00', 'hex')
    || pg_catalog.convert_to(p_body, 'UTF8'), key_material, 'sha256');
  supplied := pg_catalog.decode(p_signature, 'hex');
  FOR idx IN 0..31 LOOP difference := difference | (pg_catalog.get_byte(expected, idx) # pg_catalog.get_byte(supplied, idx)); END LOOP;
  IF difference <> 0 THEN RETURN; END IF;
  IF NULLIF(pg_catalog.current_setting('app.user_id', true), '') IS NOT NULL
    AND pg_catalog.current_setting('app.user_id', true) IS DISTINCT FROM lease->>'userId' THEN RETURN; END IF;
  nonce_id := (proof->>'nonce')::uuid;
  PERFORM pg_catalog.set_config('app.user_id', lease->>'userId', true);
  WITH expired AS (SELECT nonce FROM public.agent_durable_wait_create_nonce_v1 WHERE "expiresAt" < clock_timestamp()
      ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED)
    DELETE FROM public.agent_durable_wait_create_nonce_v1 AS nonce USING expired WHERE nonce.nonce = expired.nonce;
  INSERT INTO public.agent_durable_wait_create_nonce_v1 (nonce, "backendPid", "transactionId", "userId", "sessionId", "turnId",
    "rootTaskId", "parentTaskId", "stepId", "targetTaskIds", "gateTaskId", "requestAttemptCount", "expiresAt")
  VALUES (nonce_id, pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), lease->>'userId', lease->>'sessionId', lease->>'turnId',
    request->>'rootTaskId', request->>'parentTaskId', request->>'stepId', request->'targetTaskIds', request->'gate'->>'gateTaskId',
    (request->'gate'->>'requestAttemptCount')::bigint, (proof->>'expiresAt')::timestamptz)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS found_count = ROW_COUNT;
  IF found_count <> 1 THEN RETURN; END IF;
  PERFORM 1 FROM public.agent_sessions AS session WHERE session."id" = request->>'sessionId' AND session."userId" = lease->>'userId'
    AND session."status" NOT IN ('aborted','archived') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  SELECT task."id", task."rootTaskId", task."turnId", task."sessionId", task."status" INTO parent_row
    FROM public.sub_agent_tasks AS task WHERE task."id" = request->>'parentTaskId' AND task."sessionId" = request->>'sessionId'
      AND task."turnId" = request->>'turnId' FOR UPDATE;
  IF NOT FOUND OR COALESCE(parent_row."rootTaskId", parent_row."id") <> request->>'rootTaskId' THEN
    RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  SELECT turn."id", turn."status", turn."rootTaskId", turn."leaseOwnerId", turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt"
    INTO turn_row FROM public.agent_turns AS turn WHERE turn."id" = lease->>'turnId' AND turn."sessionId" = lease->>'sessionId'
      AND turn."userId" = lease->>'userId' FOR UPDATE;
  IF NOT FOUND OR turn_row."leaseOwnerId" <> lease->>'ownerId' OR turn_row."leaseVersion" <> (lease->>'leaseVersion')::integer
    OR turn_row."leaseStartedAt" IS DISTINCT FROM (lease->>'leaseStartedAt')::timestamptz
    OR turn_row."leaseExpiresAt" <= clock_timestamp()
    OR turn_row."status" NOT IN ('queued','in_progress','waiting_for_dependency','waiting_for_approval','waiting_for_user')
    OR turn_row."rootTaskId" IS NOT NULL AND turn_row."rootTaskId" <> request->>'rootTaskId' THEN
    RAISE EXCEPTION 'durable_wait_create_lease_invalid' USING ERRCODE = '42501'; END IF;
  IF request->'gate' IS DISTINCT FROM 'null'::jsonb THEN
    IF NOT public.agent_durable_wait_create_scheduled_gate_step_v1(request->>'stepId', request->>'rootTaskId') THEN
      RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  ELSE
    PERFORM 1 FROM public.agent_steps AS step WHERE step."id" = request->>'stepId' AND step."turnId" = lease->>'turnId'
      AND step."sessionId" = lease->>'sessionId' AND (step."taskId" = request->>'parentTaskId'
        OR request->>'parentTaskId' = request->>'rootTaskId' AND step."taskId" IS NULL) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  END IF;
  SELECT array_agg(target_id ORDER BY target_id) INTO target_ids FROM jsonb_array_elements_text(request->'targetTaskIds') AS targets(target_id);
  IF request->>'parentTaskId' = ANY(target_ids) THEN RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM public.sub_agent_tasks AS task WHERE task."id" = ANY(target_ids) AND task."sessionId" = lease->>'sessionId'
    AND task."turnId" = lease->>'turnId' AND COALESCE(task."rootTaskId", task."id") = request->>'rootTaskId'
    ORDER BY task."id" FOR SHARE OF task;
  GET DIAGNOSTICS target_count = ROW_COUNT;
  IF target_count <> cardinality(target_ids) THEN RAISE EXCEPTION 'durable_wait_create_scope_invalid' USING ERRCODE = '42501'; END IF;
  IF turn_row."status" NOT IN ('in_progress','waiting_for_dependency','waiting_for_approval','waiting_for_user')
    OR parent_row."status" NOT IN ('queued','running','retrying','waiting','waiting_for_user') THEN RETURN; END IF;
  SELECT wait."id", wait."status", wait."deadlineAt", wait."matchedTaskIds", wait."result", wait."userId", wait."sessionId", wait."turnId", wait."stepId", wait."targetTaskIds", wait."mode"
    INTO existing_row FROM public.agent_wait_conditions AS wait WHERE wait."parentTaskId" = request->>'parentTaskId'
      AND wait."idempotencyKey" = request->>'idempotencyKey' FOR UPDATE;
  IF FOUND THEN
    IF existing_row."userId" <> lease->>'userId' OR existing_row."sessionId" <> lease->>'sessionId' OR existing_row."turnId" <> lease->>'turnId'
      OR existing_row."stepId" <> request->>'stepId' OR existing_row."targetTaskIds" <> to_jsonb(target_ids)
      OR existing_row."mode" <> request->>'mode' OR existing_row."result"->'request' IS DISTINCT FROM jsonb_build_object(
        'targetTaskIds',to_jsonb(target_ids),'mode',request->>'mode','timeoutMs',(request->>'timeoutMs')::integer) ||
        CASE WHEN request->'gate' = 'null'::jsonb THEN '{}'::jsonb ELSE jsonb_build_object('scheduledGate',request->'gate') END THEN RETURN; END IF;
    RETURN QUERY SELECT existing_row."id", existing_row."status", existing_row."deadlineAt", existing_row."matchedTaskIds"; RETURN;
  END IF;
  created_at := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
  deadline_at := created_at + ((request->>'timeoutMs')::integer * interval '1 millisecond');
  SELECT CASE WHEN request->'gate' IS DISTINCT FROM 'null'::jsonb THEN '[]'::jsonb
      ELSE COALESCE(jsonb_agg(task."id" ORDER BY task."id"), '[]'::jsonb) END INTO matched_ids FROM public.sub_agent_tasks AS task
    WHERE task."id" = ANY(target_ids) AND task."status" IN ('completed','failed','interrupted','cancelled','closed','passed','skipped');
  wait_status := CASE WHEN request->'gate' IS DISTINCT FROM 'null'::jsonb THEN 'waiting'
    WHEN request->>'mode' = 'any' AND jsonb_array_length(matched_ids) > 0 THEN 'ready'
    WHEN request->>'mode' = 'all' AND jsonb_array_length(matched_ids) = cardinality(target_ids) THEN 'ready' ELSE 'waiting' END;
  wait_id := 'wait-' || gen_random_uuid()::text;
  INSERT INTO public.agent_wait_conditions ("id","userId","sessionId","turnId","parentTaskId","stepId","idempotencyKey",
    "targetTaskIds","mode","status","deadlineAt","matchedTaskIds","result","createdAt","updatedAt")
  VALUES (wait_id,lease->>'userId',lease->>'sessionId',lease->>'turnId',request->>'parentTaskId',request->>'stepId',request->>'idempotencyKey',
    to_jsonb(target_ids),request->>'mode',wait_status,deadline_at,matched_ids,jsonb_build_object('request',jsonb_build_object(
      'targetTaskIds',to_jsonb(target_ids),'mode',request->>'mode','timeoutMs',(request->>'timeoutMs')::integer) ||
      CASE WHEN request->'gate' = 'null'::jsonb THEN '{}'::jsonb ELSE jsonb_build_object('scheduledGate',request->'gate') END),created_at,created_at)
  ON CONFLICT ("parentTaskId","idempotencyKey") DO NOTHING;
  GET DIAGNOSTICS found_count = ROW_COUNT;
  IF found_count <> 1 THEN RETURN; END IF;
  RETURN QUERY SELECT wait_id, wait_status, deadline_at, matched_ids;
END $$;
ALTER FUNCTION public.agent_durable_wait_create_v1(text,text) OWNER TO applymate_durable_wait_create_owner;
REVOKE CREATE ON SCHEMA public FROM applymate_durable_wait_create_owner;
GRANT SELECT ON public.agent_sessions, public.agent_turns, public.agent_steps, public.sub_agent_tasks, public.agent_wait_conditions
  TO applymate_durable_wait_create_owner;
GRANT UPDATE ("id") ON public.agent_sessions, public.agent_turns, public.agent_steps, public.sub_agent_tasks, public.agent_wait_conditions
  TO applymate_durable_wait_create_owner;
GRANT INSERT ON public.agent_wait_conditions TO applymate_durable_wait_create_owner;
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_v1(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.agent_durable_wait_create_v1(text,text) TO applymate_durable_wait_create;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.agent_durable_wait_create_v1(text,text) FROM applymate_candidate';
    EXECUTE 'REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scope_v1() FROM applymate_candidate';
    EXECUTE 'REVOKE ALL ON public.agent_durable_wait_create_key_v1, public.agent_durable_wait_create_nonce_v1 FROM applymate_candidate';
    EXECUTE 'REVOKE applymate_durable_wait_create FROM applymate_candidate';
  END IF;
END $$;
COMMIT;
