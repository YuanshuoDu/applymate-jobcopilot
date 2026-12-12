-- Preserve the binding row lock without granting UPDATE to the application
-- role. The dedicated role is provisioned out of band in role-grants.sql.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles AS role
    WHERE role.rolname = 'applymate_root_budget_wait_binding_locker'
      AND NOT role.rolcanlogin AND NOT role.rolsuper AND NOT role.rolcreatedb
      AND NOT role.rolcreaterole AND NOT role.rolinherit AND NOT role.rolbypassrls
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members AS membership
    JOIN pg_roles AS role ON role.oid = membership.roleid OR role.oid = membership.member
    WHERE role.rolname = 'applymate_root_budget_wait_binding_locker'
  ) THEN
    RAISE EXCEPTION 'Root Wait binding locker role is missing or unsafe';
  END IF;
END $$;

CREATE SCHEMA agent_internal AUTHORIZATION applymate_root_budget_wait_binding_locker;
REVOKE ALL ON SCHEMA agent_internal FROM PUBLIC;
GRANT USAGE ON SCHEMA agent_internal TO applymate_candidate;
GRANT USAGE ON SCHEMA public TO applymate_root_budget_wait_binding_locker;

GRANT SELECT ("waitId", "userId", "sessionId", "turnId", "rootTaskId", "stepId",
  "inputThroughSequence", "consumedInputIds", "outcomeDigest", "contextDigest")
  ON TABLE public.agent_root_budget_wait_bindings TO applymate_root_budget_wait_binding_locker;
-- PostgreSQL requires UPDATE on at least one column for SELECT ... FOR SHARE.
-- Changing this digest only invalidates a proof; no table-level write is granted.
GRANT UPDATE ("contextDigest") ON TABLE public.agent_root_budget_wait_bindings
  TO applymate_root_budget_wait_binding_locker;
GRANT SELECT ("id", "userId", "sessionId", "turnId", "rootTaskId", "protocolVersion", "status", "consumedAt")
  ON TABLE public.agent_root_budget_waits TO applymate_root_budget_wait_binding_locker;
GRANT SELECT ("id", "userId") ON TABLE public.agent_sessions TO applymate_root_budget_wait_binding_locker;
GRANT SELECT ("id", "userId", "sessionId", "rootTaskId")
  ON TABLE public.agent_turns TO applymate_root_budget_wait_binding_locker;
GRANT SELECT ("id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "role", "taskType", "attemptCount")
  ON TABLE public.sub_agent_tasks TO applymate_root_budget_wait_binding_locker;
GRANT EXECUTE ON FUNCTION public.app_current_user_id() TO applymate_root_budget_wait_binding_locker;
GRANT EXECUTE ON FUNCTION public.digest(TEXT, TEXT) TO applymate_root_budget_wait_binding_locker;

CREATE FUNCTION agent_internal.lock_agent_root_budget_wait_binding(
  p_wait_id TEXT,
  p_user_id TEXT,
  p_session_id TEXT,
  p_turn_id TEXT,
  p_root_task_id TEXT,
  p_candidate_step_id TEXT
)
RETURNS TABLE (
  "waitId" TEXT,
  "userId" TEXT,
  "sessionId" TEXT,
  "turnId" TEXT,
  "rootTaskId" TEXT,
  "stepId" TEXT,
  "inputThroughSequence" BIGINT,
  "consumedInputIds" JSONB,
  "outcomeDigest" TEXT,
  "contextDigest" TEXT
)
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT binding."waitId", binding."userId", binding."sessionId", binding."turnId", binding."rootTaskId",
    binding."stepId", binding."inputThroughSequence", binding."consumedInputIds", binding."outcomeDigest", binding."contextDigest"
  FROM public.agent_root_budget_wait_bindings AS binding
  JOIN public.agent_root_budget_waits AS wait
    ON wait."id" = binding."waitId" AND wait."userId" = binding."userId"
      AND wait."sessionId" = binding."sessionId" AND wait."turnId" = binding."turnId"
      AND wait."rootTaskId" = binding."rootTaskId"
  JOIN public.agent_sessions AS session
    ON session."id" = wait."sessionId" AND session."userId" = wait."userId"
  JOIN public.agent_turns AS turn
    ON turn."id" = wait."turnId" AND turn."sessionId" = wait."sessionId"
      AND turn."userId" = wait."userId" AND turn."rootTaskId" = wait."rootTaskId"
  JOIN public.sub_agent_tasks AS root
    ON root."id" = wait."rootTaskId" AND root."sessionId" = wait."sessionId"
      AND root."turnId" = wait."turnId" AND root."rootTaskId" = wait."rootTaskId"
  WHERE binding."waitId" = p_wait_id
    AND binding."userId" = p_user_id AND binding."sessionId" = p_session_id
    AND binding."turnId" = p_turn_id AND binding."rootTaskId" = p_root_task_id
    AND wait."protocolVersion" = 1 AND wait."status" IN ('ready', 'timed_out', 'scope_conflict')
    AND wait."consumedAt" IS NOT NULL
    AND root."parentTaskId" IS NULL AND root."role" = 'orchestrator'
    AND root."taskType" = 'root' AND root."attemptCount" = 1
    AND p_candidate_step_id = 'root-budget-wake:' || pg_catalog.encode(public.digest(p_wait_id, 'sha256'), 'hex')
    AND binding."stepId" = p_candidate_step_id
    AND pg_catalog.pg_has_role(SESSION_USER, 'applymate_candidate', 'MEMBER')
  FOR SHARE OF binding
$function$;

ALTER FUNCTION agent_internal.lock_agent_root_budget_wait_binding(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  OWNER TO applymate_root_budget_wait_binding_locker;
SET ROLE applymate_root_budget_wait_binding_locker;
REVOKE ALL ON FUNCTION agent_internal.lock_agent_root_budget_wait_binding(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION agent_internal.lock_agent_root_budget_wait_binding(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO applymate_candidate;
RESET ROLE;

REVOKE UPDATE, DELETE ON TABLE public.agent_root_budget_wait_bindings FROM applymate_candidate;
