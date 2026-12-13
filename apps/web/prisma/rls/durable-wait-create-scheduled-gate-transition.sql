-- Apply after durable-wait-create-capability.sql and durable-wait-create-scheduled-gate-read.sql. Promotion is an
-- exact, same-transaction recheck of the persisted Gate and graph lifecycle.
BEGIN;
DO $$
BEGIN
  IF to_regprocedure('public.agent_durable_wait_create_scheduled_gate_ready_v1(text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v1(text) FROM PUBLIC, applymate_durable_wait_create';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v2(p_wait text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE scope jsonb; gate_row record; changed integer; attempt integer; requested integer; graph_id text;
  start_key text; end_key text; end_type text; start_count integer; end_count integer; graph_count integer;
BEGIN
  scope := public.agent_durable_wait_create_scope_v1();
  IF scope IS NULL OR scope->>'gateTaskId' IS NULL OR scope->>'parentTaskId' IS DISTINCT FROM scope->>'rootTaskId'
    OR jsonb_typeof(scope->'requestAttemptCount') IS DISTINCT FROM 'number'
    OR scope->>'requestAttemptCount' IS NULL OR scope->>'requestAttemptCount' !~ '^(0|[1-9][0-9]*)$'
    OR (scope->>'requestAttemptCount')::numeric > 2147483647 THEN RETURN false; END IF;
  requested := (scope->>'requestAttemptCount')::integer;
  graph_id := 'task-graph-' || encode(public.digest(convert_to(scope->>'rootTaskId', 'UTF8'), 'sha256'), 'hex');

  SELECT gate."id", gate."sessionId", gate."turnId", gate."rootTaskId", gate."parentTaskId", gate."depth",
      gate."role", gate."taskType", gate."status", gate."attemptCount", gate."maxAttempts", gate."result",
      gate."expectedOutputSchema", gate."allowedActions", root."status" AS "rootStatus",
      turn."rootTaskId" AS "turnRootTaskId", turn."status" AS "turnStatus", session."userId", session."status" AS "sessionStatus"
    INTO gate_row
    FROM public.sub_agent_tasks AS gate
    JOIN public.sub_agent_tasks AS root ON root."id" = gate."rootTaskId" AND root."sessionId" = gate."sessionId" AND root."turnId" = gate."turnId"
    JOIN public.agent_sessions AS session ON session."id" = gate."sessionId"
    JOIN public.agent_turns AS turn ON turn."id" = gate."turnId" AND turn."sessionId" = gate."sessionId"
    WHERE gate."id" = scope->>'gateTaskId' AND gate."sessionId" = scope->>'sessionId' AND gate."turnId" = scope->>'turnId'
      AND gate."rootTaskId" = scope->>'rootTaskId' AND gate."parentTaskId" = scope->>'rootTaskId' AND gate."depth" = 1
      AND root."id" = scope->>'rootTaskId' AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL AND root."depth" = 0
      AND session."userId" = scope->>'userId' AND turn."userId" = scope->>'userId'
      AND turn."rootTaskId" = scope->>'rootTaskId'
    FOR UPDATE OF gate;
  IF NOT FOUND THEN RETURN false; END IF;
  IF gate_row."id" IS DISTINCT FROM scope->>'gateTaskId'
    OR gate_row."expectedOutputSchema" IS DISTINCT FROM jsonb_build_object('schemaVersion','agent-harness.v2.subagent.result',
      'role','prepare','taskType','scheduled_taskgraph_gate') OR gate_row."role" IS DISTINCT FROM 'prepare'
    OR gate_row."taskType" IS DISTINCT FROM 'scheduled_taskgraph_gate' OR gate_row."allowedActions" IS DISTINCT FROM '[]'::jsonb
    OR gate_row."sessionStatus" IS NULL OR gate_row."sessionStatus" IN ('aborted','archived')
    OR gate_row."rootStatus" IS NULL OR gate_row."rootStatus" NOT IN ('queued','running','waiting','waiting_for_user')
    OR gate_row."turnStatus" IS NULL OR gate_row."turnStatus" NOT IN ('queued','in_progress','waiting_for_dependency','waiting_for_approval','waiting_for_user','waiting_for_tool')
    OR gate_row."maxAttempts" IS NULL OR gate_row."attemptCount" IS NULL OR gate_row."maxAttempts" < 1
    OR gate_row."attemptCount" < 0 OR gate_row."attemptCount" > gate_row."maxAttempts" + 51
    OR requested > gate_row."maxAttempts" + 50 THEN RETURN false; END IF;
  attempt := gate_row."attemptCount";
  -- A correctly scoped but unfinished Gate is deliberately still waiting.
  IF gate_row."status" IN ('queued','running') THEN RETURN false; END IF;
  IF attempt <= requested OR attempt < 1 THEN RETURN false; END IF;
  end_type := CASE gate_row."status"
    WHEN 'waiting_for_user' THEN 'task.waiting_for_user' WHEN 'completed' THEN 'task.completed'
    WHEN 'failed' THEN 'task.failed' WHEN 'interrupted' THEN 'task.interrupted'
    WHEN 'cancelled' THEN 'task.cancelled' WHEN 'closed' THEN 'task.closed' ELSE NULL END;
  IF end_type IS NULL THEN RETURN false; END IF;
  start_key := graph_id || ':node:' || substr(encode(public.digest(convert_to('gate','UTF8'),'sha256'),'hex'),1,20)
    || ':' || attempt::text || ':task.started';
  end_key := graph_id || ':node:' || substr(encode(public.digest(convert_to('gate','UTF8'),'sha256'),'hex'),1,20)
    || ':' || attempt::text || ':' || end_type;

  SELECT count(*)::integer INTO graph_count FROM public.agent_items AS item
    WHERE item."id" = graph_id AND item."sessionId" = scope->>'sessionId' AND item."turnId" = scope->>'turnId'
      AND item."taskId" = scope->>'rootTaskId' AND item."type" = 'task_graph'
      AND item."content"->>'schemaVersion' = 'agent-harness.v2.task-graph'
      AND jsonb_typeof(item."content"->'nodes') = 'array'
      AND (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item."content"->'nodes') = 'array'
        THEN item."content"->'nodes' ELSE '[]'::jsonb END) AS nodes(node)
        WHERE node->>'key' = 'gate' AND node->>'taskId' = scope->>'gateTaskId'
          AND node->>'templateId' = 'gate' AND node->>'verificationDisposition' = 'specialized'
          AND node->>'depth' = '4' AND node->'dependsOn' = '["prepare"]'::jsonb) = 1;
  IF graph_count <> 1 THEN RETURN false; END IF;

  SELECT count(*) FILTER (WHERE event."idempotencyKey" = start_key AND event."payload"->'event'->>'type' = 'task.started')::integer,
      count(*) FILTER (WHERE event."idempotencyKey" = end_key AND event."payload"->'event'->>'type' = end_type)::integer
    INTO start_count, end_count FROM public.agent_events AS event
    WHERE event."sessionId" = scope->>'sessionId' AND event."turnId" = scope->>'turnId' AND event."itemId" = graph_id
      AND event."taskId" = scope->>'rootTaskId' AND event."type" = 'item.delta' AND event."actor" = 'system'
      AND event."payload"->>'kind' = 'lifecycle' AND jsonb_typeof(event."payload"->'event') = 'object'
      AND event."payload"->'event'->>'nodeKey' = 'gate'
      AND event."payload"->'event'->>'idempotencyKey' = event."idempotencyKey"
      AND event."idempotencyKey" IN (start_key,end_key)
      AND event."payload"->'item'->>'id' = graph_id AND event."payload"->'item'->>'sessionId' = scope->>'sessionId'
      AND event."payload"->'item'->>'turnId' = scope->>'turnId' AND event."payload"->'item'->>'taskId' = scope->>'rootTaskId'
      AND event."payload"->'item'->>'type' = 'task_graph'
      AND event."payload"->'item'->'content'->>'schemaVersion' = 'agent-harness.v2.task-graph'
      AND event."payload"->>'revision' ~ '^(0|[1-9][0-9]*)$'
      AND event."payload"->'event'->>'expectedRevision' ~ '^(0|[1-9][0-9]*)$'
      AND (event."payload"->>'revision')::numeric = (event."payload"->'event'->>'expectedRevision')::numeric + 1
      AND (event."payload"->'item'->>'revision')::numeric = (event."payload"->>'revision')::numeric
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(event."payload"->'item'->'content'->'nodes') = 'array'
          THEN event."payload"->'item'->'content'->'nodes' ELSE '[]'::jsonb END) AS nodes(node)
        WHERE node->>'key' = 'gate' AND node->>'taskId' = scope->>'gateTaskId');
  IF start_count <> 1 OR end_count <> 1 THEN RETURN false; END IF;

  IF gate_row."status" IN ('waiting_for_user','completed') THEN
    IF gate_row."result" IS NULL OR jsonb_typeof(gate_row."result") IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    IF (gate_row."result" - ARRAY['finalItemId','finalText','status','stepCount','toolCallCount','taskGraphVerificationReport','structuredResult']::text[]) IS DISTINCT FROM '{}'::jsonb
      OR (SELECT count(*) FROM jsonb_object_keys(gate_row."result")) <> 7 OR gate_row."result"->>'status' IS DISTINCT FROM gate_row."status"
      OR gate_row."result"->'finalItemId' IS DISTINCT FROM 'null'::jsonb OR gate_row."result"->>'finalText' IS DISTINCT FROM ''
      OR gate_row."result"->'stepCount' IS DISTINCT FROM '0'::jsonb OR gate_row."result"->'toolCallCount' IS DISTINCT FROM '0'::jsonb
      OR gate_row."result"->'taskGraphVerificationReport' IS DISTINCT FROM 'null'::jsonb THEN RETURN false; END IF;
    IF jsonb_typeof(gate_row."result"->'structuredResult') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    IF gate_row."status" = 'waiting_for_user' THEN
      IF (gate_row."result"->'structuredResult' - ARRAY['status','kind','jobIds','candidateSetDigest','allowedChoiceIds']::text[]) IS DISTINCT FROM '{}'::jsonb
        OR (SELECT count(*) FROM jsonb_object_keys(gate_row."result"->'structuredResult')) <> 5
        OR gate_row."result"->'structuredResult'->>'status' IS DISTINCT FROM 'question_required'
        OR gate_row."result"->'structuredResult'->>'kind' IS NULL
        OR gate_row."result"->'structuredResult'->>'kind' NOT IN ('borderline_match','weak_cover_letter')
        OR gate_row."result"->'structuredResult'->>'candidateSetDigest' IS NULL
        OR gate_row."result"->'structuredResult'->>'candidateSetDigest' !~ '^sha256:[a-f0-9]{64}$'
        OR jsonb_typeof(gate_row."result"->'structuredResult'->'jobIds') IS DISTINCT FROM 'array'
        OR gate_row."result"->'structuredResult'->'allowedChoiceIds' IS DISTINCT FROM (CASE gate_row."result"->'structuredResult'->>'kind'
          WHEN 'weak_cover_letter' THEN '["continue","review","skip"]'::jsonb
          ELSE '["add_to_pending","skip","lower_threshold"]'::jsonb END) THEN RETURN false; END IF;
      IF jsonb_array_length(gate_row."result"->'structuredResult'->'jobIds') < 1
        OR jsonb_array_length(gate_row."result"->'structuredResult'->'jobIds') > 50
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(gate_row."result"->'structuredResult'->'jobIds') AS ids(value)
          WHERE jsonb_typeof(ids.value) IS DISTINCT FROM 'string' OR length(ids.value #>> '{}') NOT BETWEEN 1 AND 256
            OR (ids.value #>> '{}') <> btrim(ids.value #>> '{}') OR ids.value #>> '{}' ~ '[[:cntrl:]]')
        OR (SELECT count(DISTINCT ids.value #>> '{}') FROM jsonb_array_elements(gate_row."result"->'structuredResult'->'jobIds') AS ids(value))
          <> jsonb_array_length(gate_row."result"->'structuredResult'->'jobIds') THEN RETURN false; END IF;
    ELSE
      IF (gate_row."result"->'structuredResult' - ARRAY['status','nextStage','approvedJobIds','pendingJobIds','skippedJobIds','counts']::text[]) IS DISTINCT FROM '{}'::jsonb
        OR (SELECT count(*) FROM jsonb_object_keys(gate_row."result"->'structuredResult')) <> 6
        OR gate_row."result"->'structuredResult'->>'status' IS DISTINCT FROM 'completed'
        OR gate_row."result"->'structuredResult'->>'nextStage' IS DISTINCT FROM 'execute'
        OR gate_row."result"->'structuredResult'->'approvedJobIds' IS DISTINCT FROM '[]'::jsonb
        OR jsonb_typeof(gate_row."result"->'structuredResult'->'pendingJobIds') IS DISTINCT FROM 'array'
        OR jsonb_typeof(gate_row."result"->'structuredResult'->'skippedJobIds') IS DISTINCT FROM 'array'
        OR jsonb_typeof(gate_row."result"->'structuredResult'->'counts') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
      IF (gate_row."result"->'structuredResult'->'counts' - ARRAY['approved','pending','skipped']::text[]) IS DISTINCT FROM '{}'::jsonb
        OR (SELECT count(*) FROM jsonb_object_keys(gate_row."result"->'structuredResult'->'counts')) <> 3
        OR gate_row."result"->'structuredResult'->'counts'->'approved' IS DISTINCT FROM '0'::jsonb
        OR gate_row."result"->'structuredResult'->'counts'->'pending' IS DISTINCT FROM to_jsonb(jsonb_array_length(gate_row."result"->'structuredResult'->'pendingJobIds'))
        OR gate_row."result"->'structuredResult'->'counts'->'skipped' IS DISTINCT FROM to_jsonb(jsonb_array_length(gate_row."result"->'structuredResult'->'skippedJobIds')) THEN RETURN false; END IF;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(gate_row."result"->'structuredResult'->'pendingJobIds') AS ids(value)
          WHERE jsonb_typeof(ids.value) IS DISTINCT FROM 'string' OR length(ids.value #>> '{}') NOT BETWEEN 1 AND 256
            OR (ids.value #>> '{}') <> btrim(ids.value #>> '{}') OR ids.value #>> '{}' ~ '[[:cntrl:]]')
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(gate_row."result"->'structuredResult'->'skippedJobIds') AS ids(value)
          WHERE jsonb_typeof(ids.value) IS DISTINCT FROM 'string' OR length(ids.value #>> '{}') NOT BETWEEN 1 AND 256
            OR (ids.value #>> '{}') <> btrim(ids.value #>> '{}') OR ids.value #>> '{}' ~ '[[:cntrl:]]')
        OR (SELECT count(DISTINCT ids.value #>> '{}') FROM (SELECT jsonb_array_elements(gate_row."result"->'structuredResult'->'pendingJobIds') AS value
          UNION ALL SELECT jsonb_array_elements(gate_row."result"->'structuredResult'->'skippedJobIds') AS value) AS ids)
          <> jsonb_array_length(gate_row."result"->'structuredResult'->'pendingJobIds')
            + jsonb_array_length(gate_row."result"->'structuredResult'->'skippedJobIds') THEN RETURN false; END IF;
    END IF;
  END IF;

  UPDATE public.agent_wait_conditions AS wait SET "status" = 'ready', "matchedTaskIds" = jsonb_build_array(scope->>'gateTaskId'),
    "resolvedAt" = COALESCE(wait."resolvedAt", statement_timestamp() AT TIME ZONE 'UTC'), "updatedAt" = statement_timestamp() AT TIME ZONE 'UTC'
  WHERE wait."id" = p_wait AND wait."userId" = scope->>'userId' AND wait."sessionId" = scope->>'sessionId'
    AND wait."turnId" = scope->>'turnId' AND wait."parentTaskId" = scope->>'parentTaskId' AND wait."stepId" = scope->>'stepId'
    AND wait."targetTaskIds" = jsonb_build_array(scope->>'gateTaskId') AND wait."mode" = 'any' AND wait."status" = 'waiting'
    AND wait."matchedTaskIds" = '[]'::jsonb AND wait."deadlineAt" > statement_timestamp() AT TIME ZONE 'UTC'
    AND wait."result"->'request'->'scheduledGate' = jsonb_build_object('gateTaskId', scope->>'gateTaskId',
      'requestAttemptCount', requested);
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed = 1;
END $$;
ALTER FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v2(text) OWNER TO applymate_durable_wait_create_owner;
COMMENT ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v2(text)
  IS 'applymate.durable-wait-create.scheduled-gate-terminal-transition.v2';
REVOKE ALL ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v2(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.agent_durable_wait_create_scheduled_gate_ready_v2(text) TO applymate_durable_wait_create;
COMMIT;
