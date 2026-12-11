-- Apply after durable-wait-create-capability.sql. Gate matching is a private,
-- same-transaction read through signed-scope views; the capability login gets
-- no direct grants on the source tables.
BEGIN;
CREATE SCHEMA IF NOT EXISTS applymate_durable_wait_create_read_v1 AUTHORIZATION applymate_durable_wait_create_owner;
ALTER SCHEMA applymate_durable_wait_create_read_v1 OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON SCHEMA applymate_durable_wait_create_read_v1 FROM PUBLIC, applymate_durable_wait_create;
GRANT CREATE ON SCHEMA applymate_durable_wait_create_read_v1 TO applymate_durable_wait_create_owner;
GRANT USAGE ON SCHEMA applymate_durable_wait_create_read_v1 TO applymate_durable_wait_create;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace AS read_ns CROSS JOIN pg_catalog.pg_roles AS grantee
    WHERE read_ns.nspname='applymate_durable_wait_create_read_v1' AND grantee.rolname <> 'applymate_durable_wait_create_owner'
      AND NOT grantee.rolsuper AND has_schema_privilege(grantee.rolname, read_ns.oid, 'CREATE')) THEN
    RAISE EXCEPTION 'durable_wait_create_read_schema_has_untrusted_creators';
  END IF;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace
    WHERE namespace.nspname='public' AND relation.relname=ANY(ARRAY['agent_executions','agent_items','agent_events','agent_outbox',
      'agent_tool_result_references','agent_artifact_version','agent_artifact'])
      AND relation.relowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='applymate_durable_wait_create_owner')) THEN
    RAISE EXCEPTION 'durable_wait_create_owner_must_not_own_source_tables';
  END IF;
END $$;
GRANT SELECT ON public.agent_executions, public.agent_items, public.agent_events, public.agent_outbox,
  public.agent_tool_result_references, public.agent_artifact_version, public.agent_artifact TO applymate_durable_wait_create_owner;
GRANT UPDATE ("status", "matchedTaskIds", "resolvedAt", "updatedAt") ON public.agent_wait_conditions TO applymate_durable_wait_create_owner;

DROP POLICY IF EXISTS durable_wait_create_task_scope_v1 ON public.sub_agent_tasks;
CREATE POLICY durable_wait_create_task_scope_v1 ON public.sub_agent_tasks AS RESTRICTIVE
  USING (NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
    ("sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'
      AND ("id" = public.agent_durable_wait_create_scope_v1()->>'parentTaskId' OR "id" = ANY(ARRAY(
        SELECT jsonb_array_elements_text(public.agent_durable_wait_create_scope_v1()->'targetTaskIds'))))
      AND ("id" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId' OR "rootTaskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId'))
    OR (public.agent_durable_wait_create_scope_v1()->>'gateTaskId' IS NOT NULL
      AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'
      AND ("id" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId'
        OR "rootTaskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId')))
  WITH CHECK (NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
    ("sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'
      AND ("id" = public.agent_durable_wait_create_scope_v1()->>'parentTaskId' OR "id" = ANY(ARRAY(
        SELECT jsonb_array_elements_text(public.agent_durable_wait_create_scope_v1()->'targetTaskIds'))))
      AND ("id" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId' OR "rootTaskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId')));
DROP POLICY IF EXISTS durable_wait_create_step_scope_v1 ON public.agent_steps;
CREATE POLICY durable_wait_create_step_scope_v1 ON public.agent_steps AS RESTRICTIVE
  USING (NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
    ("id" = public.agent_durable_wait_create_scope_v1()->>'stepId' AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId')
    OR (public.agent_durable_wait_create_scope_v1()->>'gateTaskId' IS NOT NULL
      AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'
      AND ("taskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId' OR "taskId" IS NULL
        OR EXISTS (SELECT 1 FROM public.sub_agent_tasks AS task WHERE task."id" = agent_steps."taskId"
          AND task."sessionId" = agent_steps."sessionId" AND task."turnId" = agent_steps."turnId"
          AND (task."id" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId'
            OR task."rootTaskId" = public.agent_durable_wait_create_scope_v1()->>'rootTaskId'))))
  WITH CHECK (NOT pg_catalog.pg_has_role(session_user, 'applymate_durable_wait_create', 'member') OR
    ("id" = public.agent_durable_wait_create_scope_v1()->>'stepId' AND "sessionId" = public.agent_durable_wait_create_scope_v1()->>'sessionId'
      AND "turnId" = public.agent_durable_wait_create_scope_v1()->>'turnId'));

CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.scope_v1 WITH (security_barrier = true) AS
  SELECT public.agent_durable_wait_create_scope_v1() AS scope;
ALTER VIEW applymate_durable_wait_create_read_v1.scope_v1 OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_sessions WITH (security_barrier = true) AS
  SELECT session."id", session."userId", session."status" FROM public.agent_sessions AS session
  CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE session."id" = authorized_scope.scope->>'sessionId' AND session."userId" = authorized_scope.scope->>'userId';
ALTER VIEW applymate_durable_wait_create_read_v1.agent_sessions OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_turns WITH (security_barrier = true) AS
  SELECT turn."id", turn."sessionId", turn."userId", turn."status", turn."rootTaskId", turn."source", turn."executionMode",
    turn."input", turn."leaseOwnerId", turn."leaseVersion", turn."leaseStartedAt", turn."leaseExpiresAt"
  FROM public.agent_turns AS turn CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE turn."id" = authorized_scope.scope->>'turnId' AND turn."sessionId" = authorized_scope.scope->>'sessionId'
    AND turn."userId" = authorized_scope.scope->>'userId';
ALTER VIEW applymate_durable_wait_create_read_v1.agent_turns OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_executions WITH (security_barrier = true) AS
  SELECT execution."id", execution."userId", execution."sessionId", execution."status", execution."attemptCount", execution."state"
  FROM public.agent_executions AS execution CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE execution."sessionId" = authorized_scope.scope->>'sessionId' AND execution."userId" = authorized_scope.scope->>'userId';
ALTER VIEW applymate_durable_wait_create_read_v1.agent_executions OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.sub_agent_tasks WITH (security_barrier = true) AS
  SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."depth", task."status",
    task."role", task."taskType", task."attemptCount", task."maxAttempts", task."result", task."expectedOutputSchema",
    task."allowedActions", task."context", task."failureReason"
  FROM public.sub_agent_tasks AS task CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE task."sessionId" = authorized_scope.scope->>'sessionId' AND task."turnId" = authorized_scope.scope->>'turnId'
    AND (task."id" = authorized_scope.scope->>'rootTaskId' OR task."rootTaskId" = authorized_scope.scope->>'rootTaskId');
ALTER VIEW applymate_durable_wait_create_read_v1.sub_agent_tasks OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_steps WITH (security_barrier = true) AS
  SELECT step."id", step."sessionId", step."turnId", step."taskId", step."attempt", step."ordinal", step."status"
  FROM public.agent_steps AS step CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE step."sessionId" = authorized_scope.scope->>'sessionId' AND step."turnId" = authorized_scope.scope->>'turnId'
    AND (step."taskId" = authorized_scope.scope->>'rootTaskId'
      OR step."taskId" IS NULL AND authorized_scope.scope->>'parentTaskId' = authorized_scope.scope->>'rootTaskId'
      OR EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.sub_agent_tasks AS task WHERE task."id" = step."taskId"));
ALTER VIEW applymate_durable_wait_create_read_v1.agent_steps OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_items WITH (security_barrier = true) AS
  SELECT item."id", item."sessionId", item."turnId", item."taskId", item."stepId", item."type", item."status",
    item."revision", item."content", item."createdAt"
  FROM public.agent_items AS item CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE item."sessionId" = authorized_scope.scope->>'sessionId' AND item."turnId" = authorized_scope.scope->>'turnId'
    AND (item."taskId" = authorized_scope.scope->>'rootTaskId'
      OR EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.sub_agent_tasks AS task WHERE task."id" = item."taskId"));
ALTER VIEW applymate_durable_wait_create_read_v1.agent_items OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_events WITH (security_barrier = true) AS
  SELECT event."id", event."sessionId", event."turnId", event."itemId", event."taskId", event."sequence", event."type",
    event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload"
  FROM public.agent_events AS event CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE event."sessionId" = authorized_scope.scope->>'sessionId' AND event."turnId" = authorized_scope.scope->>'turnId'
    AND EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.agent_sessions AS session WHERE session."id" = event."sessionId")
    AND EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.agent_turns AS turn WHERE turn."id" = event."turnId")
    AND ((event."itemId" = 'task-graph-' || encode(public.digest(convert_to(authorized_scope.scope->>'rootTaskId', 'UTF8'), 'sha256'), 'hex')
      AND event."type" IN ('task_graph.lifecycle', 'item.started', 'item.delta')
      AND EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.agent_items AS item WHERE item."id" = event."itemId"
        AND item."sessionId" = event."sessionId" AND item."turnId" = event."turnId"
        AND item."taskId" = authorized_scope.scope->>'rootTaskId' AND item."type" = 'task_graph')
      AND (event."taskId" = authorized_scope.scope->>'rootTaskId' OR EXISTS (
        SELECT 1 FROM applymate_durable_wait_create_read_v1.sub_agent_tasks AS task WHERE task."id" = event."taskId")))
      OR (event."type" = 'agent.plan.scheduled_gate_binding' AND event."itemId" IS NULL AND event."taskId" IS NULL
        AND event."actor" = 'system' AND event."payload"->>'schemaVersion' = 'agent-harness.v2.scheduled-taskgraph-gate-binding.v1'
        AND event."payload"->>'gateTaskId' = authorized_scope.scope->>'gateTaskId'
        AND event."payload"->'owner'->>'userId' = authorized_scope.scope->>'userId'
        AND event."payload"->'owner'->>'sessionId' = authorized_scope.scope->>'sessionId'
        AND event."payload"->'owner'->>'turnId' = authorized_scope.scope->>'turnId'
        AND event."payload"->'owner'->>'rootTaskId' = authorized_scope.scope->>'rootTaskId'));
ALTER VIEW applymate_durable_wait_create_read_v1.agent_events OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_outbox WITH (security_barrier = true) AS
  SELECT outbox."idempotencyKey", jsonb_build_object('eventId', outbox."payload"->>'eventId') AS "payload"
  FROM public.agent_outbox AS outbox
  WHERE EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.agent_events AS event
      WHERE outbox."idempotencyKey" = 'agent-event:' || event."id" OR outbox."payload"->>'eventId' = event."id");
ALTER VIEW applymate_durable_wait_create_read_v1.agent_outbox OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_wait_conditions WITH (security_barrier = true) AS
  SELECT wait."id", wait."userId", wait."sessionId", wait."turnId", wait."parentTaskId", wait."stepId", wait."idempotencyKey",
    wait."targetTaskIds", wait."mode", wait."status", wait."deadlineAt", wait."matchedTaskIds", wait."result", wait."createdAt"
  FROM public.agent_wait_conditions AS wait CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE wait."userId" = authorized_scope.scope->>'userId' AND wait."sessionId" = authorized_scope.scope->>'sessionId'
    AND wait."turnId" = authorized_scope.scope->>'turnId' AND wait."parentTaskId" = authorized_scope.scope->>'parentTaskId';
ALTER VIEW applymate_durable_wait_create_read_v1.agent_wait_conditions OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_tool_result_references WITH (security_barrier = true) AS
  SELECT reference."id", reference."userId", reference."sessionId", reference."turnId", reference."stepId", reference."taskId",
    reference."toolCallId", reference."sanitizedJson", reference."sha256", reference."byteCount"
  FROM public.agent_tool_result_references AS reference CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE reference."userId" = authorized_scope.scope->>'userId' AND reference."sessionId" = authorized_scope.scope->>'sessionId'
    AND reference."turnId" = authorized_scope.scope->>'turnId'
    AND (reference."taskId" = authorized_scope.scope->>'rootTaskId'
      OR EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.sub_agent_tasks AS task WHERE task."id" = reference."taskId"));
ALTER VIEW applymate_durable_wait_create_read_v1.agent_tool_result_references OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_artifact_version WITH (security_barrier = true) AS
  SELECT version_row."artifactId", version_row."version", version_row."userId", version_row."sessionId", version_row."jobId",
    version_row."artifactType", version_row."contentHash", version_row."sourceDigest", version_row."taskId"
  FROM public.agent_artifact_version AS version_row CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE version_row."userId" = authorized_scope.scope->>'userId' AND version_row."sessionId" = authorized_scope.scope->>'sessionId'
    AND (version_row."taskId" = authorized_scope.scope->>'rootTaskId'
      OR EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.sub_agent_tasks AS task WHERE task."id" = version_row."taskId"));
ALTER VIEW applymate_durable_wait_create_read_v1.agent_artifact_version OWNER TO applymate_durable_wait_create_owner;
CREATE OR REPLACE VIEW applymate_durable_wait_create_read_v1.agent_artifact WITH (security_barrier = true) AS
  SELECT artifact."id", artifact."userId", artifact."jobId", artifact."artifactType", artifact."lifecycle"
  FROM public.agent_artifact AS artifact CROSS JOIN applymate_durable_wait_create_read_v1.scope_v1 AS authorized_scope
  WHERE artifact."userId" = authorized_scope.scope->>'userId'
    AND EXISTS (SELECT 1 FROM applymate_durable_wait_create_read_v1.agent_artifact_version AS version_row
      WHERE version_row."artifactId" = artifact."id" AND version_row."userId" = artifact."userId" AND version_row."jobId" = artifact."jobId");
ALTER VIEW applymate_durable_wait_create_read_v1.agent_artifact OWNER TO applymate_durable_wait_create_owner;
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS read_ns ON read_ns.oid=relation.relnamespace
      WHERE read_ns.nspname='applymate_durable_wait_create_read_v1' AND relation.relkind='v' AND relation.relowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='applymate_durable_wait_create_owner')
        AND relation.relname=ANY(ARRAY['scope_v1','agent_sessions','agent_turns','agent_executions','sub_agent_tasks','agent_steps','agent_items','agent_events','agent_outbox','agent_wait_conditions','agent_tool_result_references','agent_artifact_version','agent_artifact'])) <> 13
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class AS relation JOIN pg_catalog.pg_namespace AS read_ns ON read_ns.oid=relation.relnamespace
      WHERE read_ns.nspname='applymate_durable_wait_create_read_v1' AND (relation.relkind <> 'v'
        OR relation.relowner <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname='applymate_durable_wait_create_owner')
        OR NOT (relation.relname=ANY(ARRAY['scope_v1','agent_sessions','agent_turns','agent_executions','sub_agent_tasks','agent_steps','agent_items','agent_events','agent_outbox','agent_wait_conditions','agent_tool_result_references','agent_artifact_version','agent_artifact'])))) THEN
    RAISE EXCEPTION 'durable_wait_create_read_schema_objects_invalid';
  END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA applymate_durable_wait_create_read_v1 FROM PUBLIC, applymate_durable_wait_create;
GRANT SELECT ON applymate_durable_wait_create_read_v1.scope_v1, applymate_durable_wait_create_read_v1.agent_sessions,
  applymate_durable_wait_create_read_v1.agent_turns, applymate_durable_wait_create_read_v1.agent_executions,
  applymate_durable_wait_create_read_v1.sub_agent_tasks, applymate_durable_wait_create_read_v1.agent_steps,
  applymate_durable_wait_create_read_v1.agent_items, applymate_durable_wait_create_read_v1.agent_events,
  applymate_durable_wait_create_read_v1.agent_outbox, applymate_durable_wait_create_read_v1.agent_wait_conditions,
  applymate_durable_wait_create_read_v1.agent_tool_result_references, applymate_durable_wait_create_read_v1.agent_artifact_version,
  applymate_durable_wait_create_read_v1.agent_artifact TO applymate_durable_wait_create;

CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scheduled_gate_request_valid_v1(p_request jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE gate jsonb; gate_id text; attempt_text text;
BEGIN
  gate := p_request->'gate';
  IF jsonb_typeof(gate) <> 'object' OR gate - ARRAY['gateTaskId','requestAttemptCount']::text[] <> '{}'::jsonb
    OR (SELECT count(*) FROM jsonb_object_keys(gate)) <> 2
    OR jsonb_typeof(gate->'gateTaskId') <> 'string' OR jsonb_typeof(gate->'requestAttemptCount') <> 'number' THEN RETURN false; END IF;
  gate_id := gate->>'gateTaskId'; attempt_text := gate->>'requestAttemptCount';
  IF length(gate_id) NOT BETWEEN 1 AND 256 OR gate_id <> btrim(gate_id) OR gate_id ~ '[[:cntrl:]]'
    OR jsonb_typeof(p_request->'targetTaskIds') <> 'array' OR jsonb_array_length(p_request->'targetTaskIds') <> 1
    OR p_request->'targetTaskIds'->>0 IS DISTINCT FROM gate_id OR p_request->>'parentTaskId' IS DISTINCT FROM p_request->>'rootTaskId'
    OR p_request->>'mode' IS DISTINCT FROM 'any' OR attempt_text !~ '^(0|[1-9][0-9]*)$'
    OR attempt_text::numeric >= 9007199254740991 THEN RETURN false; END IF;
  RETURN true;
END $$;
ALTER FUNCTION public.agent_durable_wait_create_scheduled_gate_request_valid_v1(jsonb) OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_request_valid_v1(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scheduled_gate_step_v1(p_step text, p_root text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE scope jsonb; current_step record;
BEGIN
  scope := public.agent_durable_wait_create_scope_v1();
  IF scope IS NULL OR scope->>'gateTaskId' IS NULL OR scope->>'stepId' IS DISTINCT FROM p_step
    OR scope->>'rootTaskId' IS DISTINCT FROM p_root OR scope->>'parentTaskId' IS DISTINCT FROM p_root THEN RETURN false; END IF;
  SELECT step."id", step."ordinal", step."attempt" INTO current_step FROM public.agent_steps AS step
  WHERE step."id" = p_step AND step."sessionId" = scope->>'sessionId' AND step."turnId" = scope->>'turnId'
    AND step."status" = 'streaming' AND step."attempt" = 1
    AND (step."taskId" = p_root OR step."taskId" IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.agent_steps AS later
      WHERE later."sessionId" = step."sessionId" AND later."turnId" = step."turnId"
        AND (later."taskId" = p_root OR later."taskId" IS NULL)
        AND (later."ordinal", later."attempt") > (step."ordinal", step."attempt")) FOR SHARE;
  RETURN FOUND;
END $$;
ALTER FUNCTION public.agent_durable_wait_create_scheduled_gate_step_v1(text,text) OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_step_v1(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(p_wait text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE scope jsonb; changed integer;
BEGIN
  scope := public.agent_durable_wait_create_scope_v1();
  IF scope IS NULL OR scope->>'gateTaskId' IS NULL OR scope->>'parentTaskId' IS DISTINCT FROM scope->>'rootTaskId'
    OR jsonb_typeof(scope->'requestAttemptCount') <> 'number' THEN RETURN false; END IF;
  UPDATE public.agent_wait_conditions AS wait SET "status" = 'ready', "matchedTaskIds" = jsonb_build_array(scope->>'gateTaskId'),
    "resolvedAt" = COALESCE(wait."resolvedAt", statement_timestamp() AT TIME ZONE 'UTC'), "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
  WHERE wait."id" = p_wait AND wait."userId" = scope->>'userId' AND wait."sessionId" = scope->>'sessionId'
    AND wait."turnId" = scope->>'turnId' AND wait."parentTaskId" = scope->>'parentTaskId' AND wait."stepId" = scope->>'stepId'
    AND wait."targetTaskIds" = jsonb_build_array(scope->>'gateTaskId') AND wait."mode" = 'any' AND wait."status" = 'waiting'
    AND wait."matchedTaskIds" = '[]'::jsonb AND wait."deadlineAt" > statement_timestamp() AT TIME ZONE 'UTC'
    AND wait."result"->'request'->'scheduledGate' = jsonb_build_object('gateTaskId', scope->>'gateTaskId',
      'requestAttemptCount', (scope->>'requestAttemptCount')::bigint);
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed = 1;
END $$;
ALTER FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) OWNER TO applymate_durable_wait_create_owner;
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) TO applymate_durable_wait_create;
COMMIT;
