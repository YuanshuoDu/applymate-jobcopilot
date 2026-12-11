-- Internal delivery can resolve an owner only from an authenticated, persisted
-- handoff. The server-signed lookup proof contains no tenant identity.
DO $$ BEGIN
  IF current_setting('app.applymate_enable_rls_xid', true) IS DISTINCT FROM txid_current()::text
    OR session_user IS DISTINCT FROM current_user
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = session_user AND rolsuper) THEN
    RAISE EXCEPTION 'reviewed handoff proof setup requires the audited RLS migration transaction';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS app_private.reviewed_fill_handoff_owners (
  outbox_id text PRIMARY KEY,
  user_id text NOT NULL,
  auth_version integer NOT NULL CHECK (auth_version >= 0),
  session_id text NOT NULL,
  application_task_id text NOT NULL,
  approval_id text NOT NULL,
  predecessor_turn_id text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS app_private.reviewed_fill_handoff_lookup_nonces (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[a-f0-9]{32}$'),
  expires_at timestamptz NOT NULL
);
ALTER TABLE app_private.reviewed_fill_handoff_owners OWNER TO applymate_tenant_proof_owner;
ALTER TABLE app_private.reviewed_fill_handoff_lookup_nonces OWNER TO applymate_tenant_proof_owner;
-- The candidate role is created later by role-grants.sql. New private tables
-- grant no rights by default; role-grants.sql also explicitly revokes any old ACL.
REVOKE ALL ON TABLE app_private.reviewed_fill_handoff_owners, app_private.reviewed_fill_handoff_lookup_nonces FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    EXECUTE 'REVOKE ALL ON TABLE app_private.reviewed_fill_handoff_owners, app_private.reviewed_fill_handoff_lookup_nonces FROM applymate_candidate';
  END IF;
END $$;
GRANT SELECT, INSERT ON app_private.reviewed_fill_handoff_owners TO applymate_tenant_proof_owner;
GRANT SELECT, INSERT, DELETE ON app_private.reviewed_fill_handoff_lookup_nonces TO applymate_tenant_proof_owner;

GRANT SELECT ("id", "authVersion", "accountStatus") ON public."User" TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "userId") ON public."agent_sessions" TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "userId", "sessionId", "jobId", "status", "checkpoint", "fillTurnId", "fillTurnSessionId", "fillTurnUserId", "workerTaskId", "startedAt", "completedAt")
  ON public."application_tasks" TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "userId", "sessionId", "taskId", "turnId", "toolCallId", "jobId", "type", "status", "consumedAt")
  ON public."agent_approvals" TO applymate_tenant_proof_owner;
GRANT SELECT ("taskId", "type", "actor", "body", "data") ON public."application_task_events" TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "topic", "aggregateId", "idempotencyKey", "payload")
  ON public."agent_outbox" TO applymate_tenant_proof_owner;

SET ROLE applymate_tenant_proof_owner;
CREATE OR REPLACE FUNCTION app_private.register_reviewed_fill_handoff_owner(p_outbox_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_operation text := 'tenant_context'; v_user_id text := app_private.verified_tenant_context_user_id();
  v_auth_version integer;
  v_payload jsonb;
  v_session_id text;
  v_task_id text;
  v_approval_id text;
  v_predecessor_id text;
  v_job_id text;
  v_binding jsonb;
  v_event_count integer;
  v_sqlstate text;
  v_diagnostics boolean := current_database() = 'applymate_agent_brain_ci'
    AND session_user = 'applymate_full_loop_web'
    AND current_setting('application_name', true) LIKE 'full-loop-web.%'
    AND current_setting('app.reviewed_approval_diagnostics', true) = '1';
BEGIN
  IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', '', true); END IF;
  v_operation := 'input_identity';
  IF v_user_id IS NULL OR p_outbox_id IS NULL OR length(p_outbox_id) NOT BETWEEN 1 AND 256
    OR p_outbox_id !~ '^[A-Za-z0-9_-]+$' THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'tenant_context', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'active_user';
  SELECT "authVersion" INTO v_auth_version FROM public."User"
    WHERE "id" = v_user_id AND "accountStatus"::text = 'active';
  IF NOT FOUND THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'active_user', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'outbox_payload_read';
  SELECT payload INTO v_payload FROM public."agent_outbox" WHERE "id" = p_outbox_id
    AND topic = 'agent.reviewed-fill.dispatch';
  IF NOT FOUND OR jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'outbox_payload_read', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'outbox_payload_shape';
  IF (SELECT count(*) FROM jsonb_object_keys(v_payload)) <> 6 OR v_payload->>'schemaVersion' <> 'agent-harness.v2.reviewed-fill-handoff.v1'
    OR v_payload->>'userId' IS DISTINCT FROM v_user_id THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'outbox_payload_shape', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'identity_shape';
  v_session_id := v_payload->>'sessionId'; v_task_id := v_payload->>'applicationTaskId';
  v_approval_id := v_payload->>'approvalId'; v_predecessor_id := v_payload->>'predecessorTurnId';
  IF EXISTS (SELECT 1 FROM unnest(ARRAY[v_session_id,v_task_id,v_approval_id,v_predecessor_id]) AS ids(value)
    WHERE value IS NULL OR length(value) NOT BETWEEN 1 AND 256 OR btrim(value) <> value) THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'identity_shape', true); END IF;
    RETURN false;
  END IF;
  IF v_approval_id <> 'reviewed-application-review:' || v_predecessor_id THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'approval_id', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'outbox_rebind';
  IF NOT EXISTS (SELECT 1 FROM public."agent_outbox" o JOIN public."agent_sessions" s
      ON s."id" = o."aggregateId" AND s."userId" = v_user_id
    WHERE o."id" = p_outbox_id AND o.topic = 'agent.reviewed-fill.dispatch'
      AND o."aggregateId" = v_session_id AND o."idempotencyKey" = 'agent-reviewed-fill:' || v_approval_id
      AND o.payload = jsonb_build_object('schemaVersion','agent-harness.v2.reviewed-fill-handoff.v1',
        'userId',v_user_id,'sessionId',v_session_id,'applicationTaskId',v_task_id,
        'approvalId',v_approval_id,'predecessorTurnId',v_predecessor_id)) THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'outbox_rebind', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'approval_read';
  SELECT "jobId" INTO v_job_id FROM public."agent_approvals" WHERE "id" = v_approval_id
    AND "userId" = v_user_id AND "sessionId" = v_session_id AND "taskId" = v_task_id
    AND "turnId" = v_predecessor_id AND "toolCallId" = 'review_application:' || v_predecessor_id
    AND type = 'review_application' AND status = 'approved' AND "consumedAt" IS NULL;
  IF NOT FOUND OR v_job_id IS NULL OR length(v_job_id) NOT BETWEEN 1 AND 256 OR btrim(v_job_id) <> v_job_id THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'approval', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'task_read';
  IF NOT EXISTS (SELECT 1 FROM public."application_tasks" t WHERE t."id" = v_task_id
      AND t."userId" = v_user_id AND t."sessionId" = v_session_id AND t."jobId" = v_job_id
      AND t.status = 'waiting_for_user' AND t.checkpoint = 'materials_ready' AND t."fillTurnId" IS NULL
      AND t."fillTurnSessionId" IS NULL AND t."fillTurnUserId" IS NULL AND t."workerTaskId" IS NULL
      AND t."startedAt" IS NULL AND t."completedAt" IS NULL) THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'task', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'binding_event_read';
  v_binding := jsonb_build_object('schemaVersion','agent-harness.v2.reviewed-material-source-binding.v1',
    'approvalId',v_approval_id,'reviewTurnId',v_predecessor_id,'applicationTaskId',v_task_id,
    'userId',v_user_id,'sessionId',v_session_id,'jobId',v_job_id);
  SELECT count(*)::int INTO v_event_count FROM public."application_task_events" e
    WHERE e."taskId" = v_task_id AND e.type = 'reviewed_material_source_bound'
      AND e.actor = 'user' AND e.body = 'Reviewed material source bound.'
      AND jsonb_typeof(e.data) = 'object' AND (SELECT count(*) FROM jsonb_object_keys(e.data)) = 8
      AND e.data - 'sourceTurnId' = v_binding AND jsonb_typeof(e.data->'sourceTurnId') = 'string'
      AND length(e.data->>'sourceTurnId') BETWEEN 1 AND 256
      AND btrim(e.data->>'sourceTurnId') = e.data->>'sourceTurnId'
      AND e.data->>'sourceTurnId' <> v_predecessor_id;
  IF v_event_count <> 1 THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'binding_event', true); END IF;
    RETURN false;
  END IF;
  v_operation := 'owner_row_write';
  INSERT INTO app_private.reviewed_fill_handoff_owners
    (outbox_id,user_id,auth_version,session_id,application_task_id,approval_id,predecessor_turn_id)
  VALUES (p_outbox_id,v_user_id,v_auth_version,v_session_id,v_task_id,v_approval_id,v_predecessor_id)
  ON CONFLICT (outbox_id) DO NOTHING;
  v_operation := 'owner_row_verify';
  IF EXISTS (SELECT 1 FROM app_private.reviewed_fill_handoff_owners m WHERE m.outbox_id = p_outbox_id
    AND m.user_id = v_user_id AND m.auth_version = v_auth_version AND m.session_id = v_session_id
    AND m.application_task_id = v_task_id AND m.approval_id = v_approval_id AND m.predecessor_turn_id = v_predecessor_id) THEN
    IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'registered', true); END IF;
    RETURN true;
  END IF;
  IF v_diagnostics THEN PERFORM set_config('app.reviewed_fill_handoff_registration_stage', 'owner_row', true); END IF;
  RETURN false;
EXCEPTION WHEN OTHERS THEN
  IF v_diagnostics THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    PERFORM set_config('app.reviewed_fill_handoff_registration_stage', CASE
      WHEN v_sqlstate = '42501' THEN 'sql_permission' WHEN v_sqlstate = '42703' THEN 'sql_missing_column'
      WHEN v_sqlstate = '42P01' THEN 'sql_missing_table' WHEN v_sqlstate = '42883' THEN 'sql_missing_function'
      WHEN v_sqlstate LIKE '23%' THEN 'sql_constraint' WHEN v_sqlstate LIKE '42%' THEN 'sql_name_or_syntax'
      WHEN v_sqlstate LIKE 'P0%' THEN 'sql_plpgsql_exception'
      WHEN v_sqlstate LIKE '22%' THEN 'sqlstate_' || v_sqlstate || '_after_' || v_operation
      WHEN v_sqlstate LIKE '25%' THEN 'sql_transaction_state' WHEN v_sqlstate LIKE '28%' THEN 'sql_authorization'
      WHEN v_sqlstate LIKE '40%' THEN 'sql_transaction_rollback' WHEN v_sqlstate LIKE '53%' THEN 'sql_resource_error'
      WHEN v_sqlstate LIKE '55%' THEN 'sql_object_state' WHEN v_sqlstate LIKE '57%' THEN 'sql_operator_intervention'
      WHEN v_sqlstate LIKE '58%' THEN 'sql_system_error' WHEN v_sqlstate LIKE '0A%' THEN 'sql_feature_not_supported'
      WHEN v_sqlstate LIKE 'XX%' THEN 'sql_internal_error' WHEN v_sqlstate ~ '^[0-9A-Z]{5}$' THEN 'sqlstate_' || v_sqlstate
      ELSE 'sql_other' END, true);
  END IF;
  RETURN false;
END; $$;

CREATE OR REPLACE FUNCTION app_private.resolve_reviewed_fill_handoff_owner(p_outbox_id text)
RETURNS TABLE(user_id text, auth_version integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_payload text := NULLIF(current_setting('app.reviewed_fill_owner_lookup_proof', true), '');
  v_signature text := NULLIF(current_setting('app.reviewed_fill_owner_lookup_signature', true), '');
  v_claims text[]; v_key bytea; v_expected bytea; v_supplied bytea; v_difference integer := 0;
  v_issued bigint; v_expires bigint; v_now bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  v_outbox text; v_nonce text; v_owner record; v_current_version integer;
BEGIN
  IF p_outbox_id IS NULL OR length(p_outbox_id) NOT BETWEEN 1 AND 256
    OR p_outbox_id !~ '^[A-Za-z0-9_-]+$' OR v_payload IS NULL
    OR length(v_payload) > 1024 OR v_signature IS NULL OR v_signature !~ '^[a-f0-9]{64}$'
    OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN RETURN; END IF;
  v_claims := string_to_array(v_payload, '|');
  IF cardinality(v_claims) <> 11 OR v_claims[1] <> 'applymate.reviewed-fill-owner-lookup.v1'
    OR v_claims[2] !~ '^[A-Za-z0-9_-]{1,64}$' OR length(v_claims[3]) NOT BETWEEN 1 AND 256
    OR v_claims[3] !~ '^[A-Za-z0-9_-]+$'
    OR v_claims[4] !~ '^[A-Za-z_][A-Za-z0-9_$-]{0,62}$' OR v_claims[5] <> 'applymate_candidate'
    OR v_claims[6] !~ '^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$' OR v_claims[7] !~ '^[1-9][0-9]{0,9}$'
    OR v_claims[8] !~ '^[0-9]{1,20}$' OR v_claims[9] !~ '^[0-9]{13}$'
    OR v_claims[10] !~ '^[0-9]{13}$' OR v_claims[11] !~ '^[a-f0-9]{32}$' THEN RETURN; END IF;
  v_outbox := v_claims[3]; v_nonce := v_claims[11]; v_issued := v_claims[9]::bigint; v_expires := v_claims[10]::bigint;
  SELECT signing_key INTO v_key FROM app_private.tenant_context_signing_keys WHERE key_id = v_claims[2]
    AND valid_from <= clock_timestamp() AND valid_until > clock_timestamp();
  IF v_key IS NULL THEN RETURN; END IF;
  v_expected := public.hmac(convert_to(v_payload,'UTF8'),v_key,'sha256'); v_supplied := decode(v_signature,'hex');
  IF v_expected IS NULL OR v_supplied IS NULL OR octet_length(v_expected) <> 32 OR octet_length(v_supplied) <> 32 THEN RETURN; END IF;
  FOR i IN 0..31 LOOP v_difference := v_difference | (get_byte(v_expected,i) # get_byte(v_supplied,i)); END LOOP;
  IF v_difference <> 0 OR v_claims[4] <> session_user::text OR current_setting('role',true) IS DISTINCT FROM v_claims[5]
    OR current_database() <> v_claims[6] OR pg_backend_pid()::text <> v_claims[7] OR txid_current()::text <> v_claims[8]
    OR v_now < v_issued - 5000 OR v_expires <= v_now OR v_expires <= v_issued OR v_expires - v_issued > 30000
    OR NOT pg_has_role(session_user,'applymate_candidate','MEMBER') OR v_outbox <> p_outbox_id THEN RETURN; END IF;
  SELECT * INTO v_owner FROM app_private.reviewed_fill_handoff_owners m WHERE m.outbox_id = p_outbox_id;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO app_private.reviewed_fill_handoff_lookup_nonces(nonce,expires_at)
    VALUES(v_nonce,to_timestamp(v_expires::double precision / 1000)) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  DELETE FROM app_private.reviewed_fill_handoff_lookup_nonces WHERE expires_at < clock_timestamp() - interval '1 day';
  PERFORM set_config('app.user_id',v_owner.user_id,true);
  SELECT u."authVersion" INTO v_current_version FROM public."User" u
    WHERE u."id" = v_owner.user_id AND u."accountStatus"::text = 'active';
  IF NOT FOUND OR v_current_version <> v_owner.auth_version THEN
    PERFORM set_config('app.user_id','',true); RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public."agent_outbox" o JOIN public."agent_sessions" s
      ON s."id" = o."aggregateId" AND s."userId" = v_owner.user_id
    JOIN public."agent_approvals" a ON a."id" = v_owner.approval_id AND a."userId" = v_owner.user_id
      AND a."sessionId" = v_owner.session_id AND a."taskId" = v_owner.application_task_id
      AND a."turnId" = v_owner.predecessor_turn_id AND a."toolCallId" = 'review_application:' || v_owner.predecessor_turn_id
      AND a.type = 'review_application' AND a.status = 'approved' AND a."consumedAt" IS NULL
    JOIN public."application_tasks" t ON t."id" = v_owner.application_task_id AND t."userId" = v_owner.user_id
      AND t."sessionId" = v_owner.session_id AND t."jobId" = a."jobId"
    WHERE o."id" = p_outbox_id AND o.topic = 'agent.reviewed-fill.dispatch' AND o."aggregateId" = v_owner.session_id
      AND o."idempotencyKey" = 'agent-reviewed-fill:' || v_owner.approval_id
      AND o.payload = jsonb_build_object('schemaVersion','agent-harness.v2.reviewed-fill-handoff.v1',
        'userId',v_owner.user_id,'sessionId',v_owner.session_id,'applicationTaskId',v_owner.application_task_id,
        'approvalId',v_owner.approval_id,'predecessorTurnId',v_owner.predecessor_turn_id)) THEN
    PERFORM set_config('app.user_id','',true); RETURN;
  END IF;
  PERFORM set_config('app.user_id','',true);
  RETURN QUERY SELECT v_owner.user_id, v_owner.auth_version;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.user_id','',true); RETURN;
END; $$;
RESET ROLE;
REVOKE ALL ON FUNCTION app_private.register_reviewed_fill_handoff_owner(text), app_private.resolve_reviewed_fill_handoff_owner(text) FROM PUBLIC;
