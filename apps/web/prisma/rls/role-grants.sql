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
REVOKE applymate_tenant_proof_owner FROM applymate_candidate;
GRANT USAGE ON SCHEMA public TO applymate_candidate;
GRANT EXECUTE ON FUNCTION app_current_user_id() TO applymate_candidate;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC, applymate_candidate;
REVOKE ALL ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.verified_tenant_context_user_id() FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.app_read_runtime_feature_flag_decision(text, text, text) FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.app_read_owned_application_artifact_status(text, text, text, text, text, jsonb) FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.app_read_owned_cover_letter_head(text, text, text, integer, text) FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.app_read_owned_reviewed_cover_letter_version(text, text, text, text, integer, text, text, text, text, text, text) FROM PUBLIC, applymate_candidate;
REVOKE ALL ON TABLE app_private.reviewed_fill_handoff_owners, app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC, applymate_candidate;
REVOKE SELECT (outbox_id, user_id, auth_version, session_id, application_task_id, approval_id, predecessor_turn_id, registered_at)
  ON TABLE app_private.reviewed_fill_handoff_owners FROM PUBLIC, applymate_candidate;
REVOKE INSERT (outbox_id, user_id, auth_version, session_id, application_task_id, approval_id, predecessor_turn_id, registered_at)
  ON TABLE app_private.reviewed_fill_handoff_owners FROM PUBLIC, applymate_candidate;
REVOKE UPDATE (outbox_id, user_id, auth_version, session_id, application_task_id, approval_id, predecessor_turn_id, registered_at)
  ON TABLE app_private.reviewed_fill_handoff_owners FROM PUBLIC, applymate_candidate;
REVOKE REFERENCES (outbox_id, user_id, auth_version, session_id, application_task_id, approval_id, predecessor_turn_id, registered_at)
  ON TABLE app_private.reviewed_fill_handoff_owners FROM PUBLIC, applymate_candidate;
REVOKE SELECT (nonce, expires_at) ON TABLE app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC, applymate_candidate;
REVOKE INSERT (nonce, expires_at) ON TABLE app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC, applymate_candidate;
REVOKE UPDATE (nonce, expires_at) ON TABLE app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC, applymate_candidate;
REVOKE REFERENCES (nonce, expires_at) ON TABLE app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC, applymate_candidate;
REVOKE SELECT (key_id, signing_key, valid_from, valid_until)
  ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC, applymate_candidate;
REVOKE INSERT (key_id, signing_key, valid_from, valid_until)
  ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC, applymate_candidate;
REVOKE UPDATE (key_id, signing_key, valid_from, valid_until)
  ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC, applymate_candidate;
REVOKE REFERENCES (key_id, signing_key, valid_from, valid_until)
  ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC, applymate_candidate;
REVOKE ALL ON FUNCTION app_private.register_reviewed_fill_handoff_owner(text), app_private.resolve_reviewed_fill_handoff_owner(text) FROM PUBLIC, applymate_candidate;
GRANT USAGE ON SCHEMA app_private TO applymate_candidate;
GRANT EXECUTE ON FUNCTION app_private.app_read_owned_reviewed_cover_letter_version(text, text, text, text, integer, text, text, text, text, text, text) TO applymate_candidate;
GRANT EXECUTE ON FUNCTION app_private.register_reviewed_fill_handoff_owner(text), app_private.resolve_reviewed_fill_handoff_owner(text) TO applymate_candidate;
DO $$
BEGIN
  IF to_regprocedure('app_private.app_has_owned_application_artifact(text,text,text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION app_private.app_has_owned_application_artifact(text, text, text) FROM PUBLIC, applymate_candidate';
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "User", "Account", "Session", "user_plan_changes", "user_plan_subscriptions", "user_feature_overrides",
  "Job", "application_tasks", "application_task_events", "Resume", "ResumeVersion", "persona_facts",
  "persona_evidence_chunks", "Activity", "user_api_keys", "AgentConfig", "AgentRole", "apply_results",
  "form_patterns", "ai_budgets", "job_api_usage_events", "discovery_optimization_events", "ai_budget_adjustments", "ai_budget_reset_requests", "external_api_usage_events", "notifications", "gmail_sync_states",
  "gmail_messages", "gmail_recommendations", "AgentRunQuestion", "agent_runs", "agent_executions",
  "agent_sessions", "agent_turns", "agent_steps", "agent_inputs", "agent_items", "agent_events", "agent_outbox",
  "sub_agent_tasks", "agent_mailbox_messages", "agent_mailbox_hydration_checkpoints", "agent_transcript_events", "agent_approvals", "agent_action_reservations", "agent_automations", "agent_context_snapshots",
  "CustomAgentRole", "Direction", "CoverLetter", "support_cases", "support_case_messages",
  "support_case_escalations", "admin_data_deletion_requests"
TO applymate_candidate;

-- Usage events need only tenant-owned reads/inserts and broker settlement columns.
-- This revokes direct table-wide writes only; inherited and PUBLIC privileges need a separate audit.
REVOKE UPDATE, DELETE ON TABLE "ai_usage_events" FROM applymate_candidate;
GRANT SELECT, INSERT ON TABLE "ai_usage_events" TO applymate_candidate;
GRANT UPDATE (status, input_tokens, output_tokens, estimated_cost_usd, error_code)
  ON TABLE "ai_usage_events" TO applymate_candidate;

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
