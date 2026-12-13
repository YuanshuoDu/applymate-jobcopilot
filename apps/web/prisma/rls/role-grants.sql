-- Least-privilege role for candidate requests. Run as the Neon owner in the
-- same controlled rollout as enable.sql. The role is intentionally NOLOGIN:
-- the web connection remains the owner and uses SET LOCAL ROLE per transaction.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

GRANT applymate_candidate TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO applymate_candidate;
GRANT EXECUTE ON FUNCTION app_current_user_id() TO applymate_candidate;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "User", "Account", "Session", "user_plan_changes", "user_plan_subscriptions", "user_feature_overrides",
  "Job", "application_tasks", "application_task_events", "Resume", "ResumeVersion", "persona_facts",
  "persona_evidence_chunks", "Activity", "user_api_keys", "AgentConfig", "AgentRole", "apply_results",
  "form_patterns", "ai_budgets", "job_api_usage_events", "discovery_optimization_events", "ai_budget_adjustments", "ai_budget_reset_requests", "external_api_usage_events", "notifications", "gmail_sync_states",
  "gmail_messages", "gmail_recommendations", "AgentRunQuestion", "agent_runs", "agent_executions",
  "agent_sessions", "agent_turns", "agent_inputs", "agent_items", "agent_events", "agent_outbox",
  "sub_agent_tasks", "agent_mailbox_messages", "agent_mailbox_hydration_checkpoints", "agent_transcript_events", "agent_approvals", "agent_action_reservations", "agent_automations", "agent_context_snapshots",
  "CustomAgentRole", "Direction", "CoverLetter", "support_cases", "support_case_messages",
  "support_case_escalations", "admin_data_deletion_requests"
TO applymate_candidate;

-- Usage events need tenant-owned reads/inserts and broker settlement columns.
-- Clear stale table-wide grants before restoring only the legacy insert list.
REVOKE INSERT, UPDATE, DELETE ON TABLE "ai_usage_events" FROM applymate_candidate;
GRANT SELECT ON TABLE "ai_usage_events" TO applymate_candidate;
GRANT UPDATE (status, input_tokens, output_tokens, estimated_cost_usd, error_code)
  ON TABLE "ai_usage_events" TO applymate_candidate;

-- New observation fields stay unavailable to ordinary candidate writes. The
-- grants stay compatible with the legacy schema when this script runs first.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate')
    AND (
      SELECT COUNT(*) = 2
      FROM pg_attribute
      WHERE attrelid = to_regclass('ai_usage_events')
        AND attnum > 0
        AND NOT attisdropped
        AND attname IN ('usage_observation_schema_version', 'usage_observation')
    ) THEN
    REVOKE INSERT (usage_observation_schema_version, usage_observation)
      ON TABLE "ai_usage_events" FROM applymate_candidate;
    REVOKE UPDATE (usage_observation_schema_version, usage_observation)
      ON TABLE "ai_usage_events" FROM applymate_candidate;
    EXECUTE 'GRANT INSERT (id, user_id, feature_key, provider, model, credential_source, runtime, input_tokens, output_tokens, estimated_cost_usd, latency_ms, status, error_code, output_reservation_required, provider_started_at, usage_start_protocol_version, created_at) ON TABLE "ai_usage_events" TO applymate_candidate';
  ELSIF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('ai_usage_events')
      AND attnum > 0 AND NOT attisdropped
      AND attname IN ('usage_observation_schema_version', 'usage_observation')
  ) THEN
    RAISE EXCEPTION 'incomplete ai usage observation schema';
  ELSE
    GRANT INSERT ON TABLE "ai_usage_events" TO applymate_candidate;
  END IF;
END $$;

GRANT SELECT, DELETE ON TABLE "agent_steps" TO applymate_candidate;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('agent_steps')
      AND attnum > 0 AND NOT attisdropped AND attname = 'usageObservation'
  ) THEN
    REVOKE INSERT, UPDATE ON TABLE "agent_steps" FROM applymate_candidate;
    REVOKE INSERT ("usageObservation") ON TABLE "agent_steps" FROM applymate_candidate;
    REVOKE UPDATE ("usageObservation") ON TABLE "agent_steps" FROM applymate_candidate;
    EXECUTE 'GRANT INSERT ("id", "sessionId", "turnId", "taskId", "parentStepId", "ordinal", "attempt", "status", "inputSnapshotId", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "providerResponseId", "providerConversationId", "finishReason", "errorCode", "inputTokens", "outputTokens", "estimatedCostUsd", "durationMs", "startedAt", "completedAt", "createdAt") ON TABLE "agent_steps" TO applymate_candidate';
    EXECUTE 'GRANT UPDATE ("id", "sessionId", "turnId", "taskId", "parentStepId", "ordinal", "attempt", "status", "inputSnapshotId", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "providerResponseId", "providerConversationId", "finishReason", "errorCode", "inputTokens", "outputTokens", "estimatedCostUsd", "durationMs", "startedAt", "completedAt", "createdAt") ON TABLE "agent_steps" TO applymate_candidate';
  ELSE
    GRANT INSERT, UPDATE ON TABLE "agent_steps" TO applymate_candidate;
  END IF;
END $$;

-- Agent wait details are observational; candidate requests may read waits but never mutate them.
GRANT SELECT ON TABLE "agent_wait_conditions" TO applymate_candidate;

-- Context snapshots are append-only. Parent-session retention cascades remain
-- available, but candidate callers must not rewrite or delete snapshot rows.
REVOKE UPDATE, DELETE ON TABLE "agent_context_snapshots" FROM applymate_candidate;
REVOKE UPDATE, DELETE ON TABLE "agent_mailbox_hydration_checkpoints" FROM applymate_candidate;

-- These are platform catalogues, not tenant data. Candidate pages may read them,
-- but they must not be writable by the candidate role.
GRANT SELECT ON TABLE "plan_catalogue" TO applymate_candidate;

-- ApplyResult uses a PostgreSQL identity sequence. Sequence privileges are not
-- covered by table INSERT privileges, so grant only sequence usage/read access.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO applymate_candidate;
