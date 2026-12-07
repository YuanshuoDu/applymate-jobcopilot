-- Server-owned wait protocol for Root budget preservation. This is additive;
-- Worker admission remains disabled until all older leases have drained.
CREATE FUNCTION public.agent_root_budget_wait_string_array_valid(value JSONB, min_count INTEGER, max_count INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
DECLARE element JSONB; item TEXT; seen TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN FALSE; END IF;
  IF jsonb_array_length(value) < min_count OR jsonb_array_length(value) > max_count THEN RETURN FALSE; END IF;
  FOR element IN SELECT entry.value FROM jsonb_array_elements(value) AS entry(value) LOOP
    IF jsonb_typeof(element) IS DISTINCT FROM 'string' THEN RETURN FALSE; END IF;
    item := element #>> '{}';
    IF item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$' OR item = ANY(seen) THEN
      RETURN FALSE;
    END IF;
    seen := array_append(seen, item);
  END LOOP;
  RETURN TRUE;
END
$function$;

CREATE FUNCTION public.agent_root_budget_wait_matched_ids_valid(matched JSONB, targets JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
DECLARE item TEXT;
BEGIN
  IF NOT public.agent_root_budget_wait_string_array_valid(matched, 0, 64)
    OR NOT public.agent_root_budget_wait_string_array_valid(targets, 1, 64) THEN
    RETURN FALSE;
  END IF;
  FOR item IN SELECT jsonb_array_elements_text(matched) LOOP
    IF NOT (targets @> jsonb_build_array(item)) THEN RETURN FALSE; END IF;
  END LOOP;
  RETURN TRUE;
END
$function$;

-- Keep this shape aligned with the Worker input ID parser: ASCII IDs beginning
-- with an alphanumeric character, followed by at most 255 alphanumeric or
-- . _ : - characters. Empty arrays are valid for a checkpoint with no inputs.
CREATE FUNCTION public.agent_root_budget_wait_consumed_input_ids_valid(value JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
DECLARE element JSONB; item TEXT; seen TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN FALSE; END IF;
  IF jsonb_array_length(value) > 256 THEN RETURN FALSE; END IF;
  FOR element IN SELECT entry.value FROM jsonb_array_elements(value) AS entry(value) LOOP
    IF jsonb_typeof(element) IS DISTINCT FROM 'string' THEN RETURN FALSE; END IF;
    item := element #>> '{}';
    IF item !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$' OR item = ANY(seen) THEN
      RETURN FALSE;
    END IF;
    seen := array_append(seen, item);
  END LOOP;
  RETURN TRUE;
END
$function$;

REVOKE ALL ON FUNCTION public.agent_root_budget_wait_string_array_valid(JSONB, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_root_budget_wait_matched_ids_valid(JSONB, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_root_budget_wait_consumed_input_ids_valid(JSONB) FROM PUBLIC;

CREATE UNIQUE INDEX "sub_agent_tasks_id_sessionId_turnId_key"
  ON "sub_agent_tasks"("id", "sessionId", "turnId");

ALTER TABLE "agent_steps" DROP CONSTRAINT "agent_steps_status_check";
ALTER TABLE "agent_steps" ADD CONSTRAINT "agent_steps_status_check" CHECK ("status" IN (
  'queued', 'streaming', 'waiting_for_tool', 'waiting_for_approval',
  'waiting_for_user', 'waiting_for_dependency', 'completed', 'failed', 'interrupted'
));

CREATE TABLE "agent_root_budget_waits" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "turnId" TEXT NOT NULL,
  "rootTaskId" TEXT NOT NULL,
  "stepId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "protocolVersion" INTEGER NOT NULL DEFAULT 1,
  "anchorKind" TEXT NOT NULL,
  "anchorReceiptEventId" TEXT NOT NULL,
  "anchorStepId" TEXT NOT NULL,
  "anchorStepOrdinal" INTEGER NOT NULL,
  "anchorRevision" INTEGER,
  "targetTaskIds" JSONB NOT NULL,
  "matchedTaskIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "status" TEXT NOT NULL DEFAULT 'waiting',
  "errorCode" TEXT,
  "deadlineAt" TIMESTAMP(3) NOT NULL,
  "result" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3),
  "consumedAt" TIMESTAMP(3),

  CONSTRAINT "agent_root_budget_waits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_root_budget_waits_identity_check" CHECK (
    octet_length("id") BETWEEN 1 AND 256
    AND octet_length("userId") BETWEEN 1 AND 256
    AND octet_length("sessionId") BETWEEN 1 AND 256
    AND octet_length("turnId") BETWEEN 1 AND 256
    AND octet_length("rootTaskId") BETWEEN 1 AND 256
    AND octet_length("stepId") BETWEEN 1 AND 256
    AND octet_length("idempotencyKey") BETWEEN 1 AND 256
    AND octet_length("anchorReceiptEventId") BETWEEN 1 AND 256
    AND octet_length("anchorStepId") BETWEEN 1 AND 256
    AND ("errorCode" IS NULL OR octet_length("errorCode") <= 96)
  ),
  CONSTRAINT "agent_root_budget_waits_protocol_check" CHECK (
    "protocolVersion" = 1
    AND (("anchorKind" = 'task_graph' AND "anchorRevision" IS NOT NULL AND "anchorRevision" > 0)
      OR ("anchorKind" = 'native_command' AND "anchorRevision" IS NULL))
    AND "anchorStepOrdinal" >= 0
  ),
  CONSTRAINT "agent_root_budget_waits_target_ids_check" CHECK (
    public.agent_root_budget_wait_string_array_valid("targetTaskIds", 1, 64)
  ),
  CONSTRAINT "agent_root_budget_waits_matched_ids_check" CHECK (
    public.agent_root_budget_wait_matched_ids_valid("matchedTaskIds", "targetTaskIds")
  ),
  CONSTRAINT "agent_root_budget_waits_status_check" CHECK (
    "status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
    AND (("status" = 'scope_conflict' AND "errorCode" = 'root_budget_wait_scope_changed')
      OR ("status" <> 'scope_conflict' AND "errorCode" IS NULL))
    AND (("status" = 'waiting' AND "resolvedAt" IS NULL AND "result" IS NULL)
      OR ("status" <> 'waiting' AND "resolvedAt" IS NOT NULL AND "result" IS NOT NULL))
    AND ("status" <> 'ready' OR jsonb_array_length("matchedTaskIds") = jsonb_array_length("targetTaskIds"))
  ),
  CONSTRAINT "agent_root_budget_waits_deadline_check" CHECK (
    "deadlineAt" > "createdAt" AND "deadlineAt" <= "createdAt" + INTERVAL '60 minutes'
  )
);

CREATE UNIQUE INDEX "agent_root_budget_waits_root_idempotency_key"
  ON "agent_root_budget_waits"("rootTaskId", "idempotencyKey");
CREATE UNIQUE INDEX "agent_root_budget_waits_step_key"
  ON "agent_root_budget_waits"("stepId");
CREATE UNIQUE INDEX "agent_root_budget_waits_binding_ref_key"
  ON "agent_root_budget_waits"("id", "turnId", "sessionId", "rootTaskId");
CREATE INDEX "agent_root_budget_waits_scope_status_idx"
  ON "agent_root_budget_waits"("userId", "sessionId", "turnId", "rootTaskId", "status");
CREATE INDEX "agent_root_budget_waits_status_deadline_idx"
  ON "agent_root_budget_waits"("status", "deadlineAt");

ALTER TABLE "agent_root_budget_waits"
  ADD CONSTRAINT "agent_root_budget_waits_user_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_waits_session_user_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_waits_turn_session_user_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_waits_root_task_turn_session_fkey"
    FOREIGN KEY ("rootTaskId", "sessionId", "turnId") REFERENCES "sub_agent_tasks"("id", "sessionId", "turnId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_waits_step_fkey"
    FOREIGN KEY ("stepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_waits_anchor_step_fkey"
    FOREIGN KEY ("anchorStepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "agent_root_budget_wait_bindings" (
  "waitId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "turnId" TEXT NOT NULL,
  "rootTaskId" TEXT NOT NULL,
  "stepId" TEXT NOT NULL,
  "inputThroughSequence" BIGINT NOT NULL,
  "consumedInputIds" JSONB NOT NULL,
  "outcomeDigest" VARCHAR(64) NOT NULL,
  "contextDigest" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "agent_root_budget_wait_bindings_pkey" PRIMARY KEY ("waitId"),
  CONSTRAINT "agent_root_budget_wait_bindings_wait_scope_key" UNIQUE ("waitId", "turnId", "sessionId", "rootTaskId"),
  CONSTRAINT "agent_root_budget_wait_bindings_cursor_check" CHECK ("inputThroughSequence" >= 0),
  CONSTRAINT "agent_root_budget_wait_bindings_consumed_ids_check" CHECK (
    public.agent_root_budget_wait_consumed_input_ids_valid("consumedInputIds")
  ),
  CONSTRAINT "agent_root_budget_wait_bindings_digest_check" CHECK ("outcomeDigest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "agent_root_budget_wait_bindings_context_digest_check" CHECK ("contextDigest" ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX "agent_root_budget_wait_bindings_step_key"
  ON "agent_root_budget_wait_bindings"("stepId");
CREATE INDEX "agent_root_budget_wait_bindings_scope_idx"
  ON "agent_root_budget_wait_bindings"("userId", "sessionId", "turnId", "rootTaskId");

ALTER TABLE "agent_root_budget_wait_bindings"
  ADD CONSTRAINT "agent_root_budget_wait_bindings_user_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_wait_bindings_session_user_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_wait_bindings_turn_session_user_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_wait_bindings_root_task_turn_session_fkey"
    FOREIGN KEY ("rootTaskId", "sessionId", "turnId") REFERENCES "sub_agent_tasks"("id", "sessionId", "turnId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_wait_bindings_wait_fkey"
    FOREIGN KEY ("waitId", "turnId", "sessionId", "rootTaskId") REFERENCES "agent_root_budget_waits"("id", "turnId", "sessionId", "rootTaskId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "agent_root_budget_wait_bindings_step_fkey"
    FOREIGN KEY ("stepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "agent_root_budget_waits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_root_budget_wait_bindings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "agent_root_budget_waits_user_isolation"
  ON "agent_root_budget_waits"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "agent_root_budget_wait_bindings_user_isolation"
  ON "agent_root_budget_wait_bindings"
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_string_array_valid(JSONB, INTEGER, INTEGER) TO applymate_candidate;
    GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_matched_ids_valid(JSONB, JSONB) TO applymate_candidate;
    GRANT EXECUTE ON FUNCTION public.agent_root_budget_wait_consumed_input_ids_valid(JSONB) TO applymate_candidate;
    REVOKE UPDATE, DELETE ON TABLE "agent_root_budget_waits" FROM applymate_candidate;
    GRANT SELECT, INSERT ON TABLE "agent_root_budget_waits" TO applymate_candidate;
    GRANT UPDATE ("matchedTaskIds", "status", "errorCode", "result", "updatedAt", "resolvedAt", "suspendedAt", "consumedAt")
      ON TABLE "agent_root_budget_waits" TO applymate_candidate;
    REVOKE UPDATE, DELETE ON TABLE "agent_root_budget_wait_bindings" FROM applymate_candidate;
    GRANT SELECT, INSERT ON TABLE "agent_root_budget_wait_bindings" TO applymate_candidate;
  END IF;
END
$$;
