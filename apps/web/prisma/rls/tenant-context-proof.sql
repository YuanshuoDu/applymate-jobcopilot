-- Narrow authenticated reads use a private verifier whose signing key is never
-- visible to the candidate login. The dedicated NOLOGIN owner is not a table
-- owner or BYPASSRLS role and receives only the columns needed by these reads.
DO $$
BEGIN
  IF current_setting('app.applymate_enable_rls_xid', true) IS DISTINCT FROM txid_current()::text THEN
    RAISE EXCEPTION 'tenant proof setup requires one surrounding transaction';
  END IF;
  IF session_user IS DISTINCT FROM current_user THEN
    RAISE EXCEPTION 'tenant proof setup requires the direct migration login';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = session_user AND rolsuper) THEN
    RAISE EXCEPTION 'tenant proof setup requires the audited superuser migration login';
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_tenant_proof_owner') THEN
    CREATE ROLE applymate_tenant_proof_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE applymate_tenant_proof_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members
    WHERE roleid = 'applymate_tenant_proof_owner'::regrole
      AND member = (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
    EXECUTE format('REVOKE applymate_tenant_proof_owner FROM %I', current_user);
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'applymate_tenant_proof_owner'::regrole
      OR member = 'applymate_tenant_proof_owner'::regrole) THEN
    RAISE EXCEPTION 'tenant proof owner membership must be isolated before setup';
  END IF;
END $$;
GRANT applymate_tenant_proof_owner TO CURRENT_USER;

CREATE SCHEMA IF NOT EXISTS app_private AUTHORIZATION applymate_tenant_proof_owner;
ALTER SCHEMA app_private OWNER TO applymate_tenant_proof_owner;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC;

CREATE TABLE IF NOT EXISTS app_private.tenant_context_signing_keys (
  key_id text PRIMARY KEY CHECK (key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  signing_key bytea NOT NULL CHECK (octet_length(signing_key) = 32),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > valid_from)
);
ALTER TABLE app_private.tenant_context_signing_keys OWNER TO applymate_tenant_proof_owner;
REVOKE ALL ON TABLE app_private.tenant_context_signing_keys FROM PUBLIC;

SET ROLE applymate_tenant_proof_owner;
DROP FUNCTION IF EXISTS app_private.app_has_owned_application_artifact(text, text, text);
CREATE OR REPLACE FUNCTION app_private.verified_tenant_context_user_id()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_payload text := NULLIF(current_setting('app.tenant_context_proof', true), '');
  v_signature text := NULLIF(current_setting('app.tenant_context_signature', true), '');
  v_claims text[];
  v_key bytea;
  v_expected bytea;
  v_supplied bytea;
  v_difference integer := 0;
  v_user_id text;
  v_auth_version integer;
  v_issued_ms bigint;
  v_expires_ms bigint;
  v_now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF v_payload IS NULL OR length(v_payload) > 1024 OR v_signature IS NULL
    OR v_signature !~ '^[a-f0-9]{64}$' THEN RETURN NULL; END IF;
  v_claims := string_to_array(v_payload, '|');
  IF cardinality(v_claims) <> 12 OR v_claims[1] <> 'applymate.tenant-context.v1'
    OR v_claims[2] !~ '^[A-Za-z0-9_-]{1,64}$' OR v_claims[3] !~ '^[A-Za-z0-9_-]{1,128}$'
    OR v_claims[4] !~ '^(0|[1-9][0-9]{0,9})$'
    OR v_claims[5] !~ '^[A-Za-z_][A-Za-z0-9_$-]{0,62}$'
    OR v_claims[6] <> 'applymate_candidate'
    OR v_claims[7] !~ '^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$'
    OR v_claims[8] !~ '^[1-9][0-9]{0,9}$' OR v_claims[9] !~ '^[0-9]{1,20}$'
    OR v_claims[10] !~ '^[0-9]{13}$' OR v_claims[11] !~ '^[0-9]{13}$'
    OR v_claims[12] !~ '^[a-f0-9]{32}$' THEN RETURN NULL; END IF;

  SELECT signing_key INTO v_key FROM app_private.tenant_context_signing_keys
  WHERE key_id = v_claims[2] AND valid_from <= clock_timestamp() AND valid_until > clock_timestamp();
  IF v_key IS NULL THEN RETURN NULL; END IF;
  v_expected := public.hmac(convert_to(v_payload, 'UTF8'), v_key, 'sha256');
  v_supplied := decode(v_signature, 'hex');
  IF v_expected IS NULL OR v_supplied IS NULL OR octet_length(v_expected) <> 32 OR octet_length(v_supplied) <> 32 THEN
    RETURN NULL;
  END IF;
  FOR i IN 0..31 LOOP
    v_difference := v_difference | (get_byte(v_expected, i) # get_byte(v_supplied, i));
  END LOOP;
  IF v_difference IS NULL OR v_difference <> 0 THEN RETURN NULL; END IF;

  v_user_id := v_claims[3];
  v_auth_version := v_claims[4]::integer;
  v_issued_ms := v_claims[10]::bigint;
  v_expires_ms := v_claims[11]::bigint;
  IF v_claims[5] <> session_user::text OR current_setting('role', true) IS DISTINCT FROM v_claims[6]
    OR current_database() <> v_claims[7] OR pg_backend_pid()::text <> v_claims[8]
    OR txid_current()::text <> v_claims[9]
    OR NULLIF(current_setting('app.user_id', true), '') IS DISTINCT FROM v_user_id
    OR v_issued_ms > v_now_ms + 5000 OR v_expires_ms <= v_now_ms
    OR v_expires_ms <= v_issued_ms OR v_expires_ms - v_issued_ms > 30000
    OR NOT pg_has_role(session_user, 'applymate_candidate', 'MEMBER') THEN RETURN NULL; END IF;

  IF EXISTS (SELECT 1 FROM public."User" AS account
    WHERE account."id" = v_user_id AND account."authVersion" = v_auth_version
      AND account."accountStatus"::text = 'active') THEN RETURN v_user_id; END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION app_private.app_read_runtime_feature_flag_decision(
  p_key text, p_environment text, p_plan text
) RETURNS TABLE(
  enabled boolean,
  rollout_percent integer,
  has_target_plans boolean,
  matches_current_plan boolean,
  targets_current_user boolean,
  rollback_at timestamp without time zone
) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_user_id text;
BEGIN
  v_user_id := app_private.verified_tenant_context_user_id();
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'candidate feature decision context unavailable'; END IF;
  IF p_key IS NULL OR p_environment IS NULL OR p_environment NOT IN ('development', 'staging', 'production') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT flag.enabled,
      flag."rolloutPercent",
      cardinality(COALESCE(flag."targetPlans"::text[], ARRAY[]::text[])) > 0,
      p_plan IS NOT NULL AND p_plan = ANY(COALESCE(flag."targetPlans"::text[], ARRAY[]::text[])),
      v_user_id = ANY(COALESCE(flag."targetUserIds", ARRAY[]::text[])),
      flag."rollbackAt"
    FROM public."PlatformFeatureFlag" AS flag
    WHERE flag.key = p_key
      AND flag.environment = p_environment
      AND flag.status = 'active'
      AND (flag."rollbackAt" IS NULL OR flag."rollbackAt" > clock_timestamp());
END;
$$;
CREATE OR REPLACE FUNCTION app_private.app_read_owned_application_artifact_status(
  p_user_id text, p_application_task_id text, p_job_id text, p_expected_hash text,
  p_constraint_hash text, p_manifest jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_user_id text; v_status text;
BEGIN
  v_user_id := app_private.verified_tenant_context_user_id();
  IF v_user_id IS NULL OR p_user_id IS DISTINCT FROM v_user_id
    OR p_application_task_id IS NULL OR length(p_application_task_id) = 0 OR length(p_application_task_id) > 256
    OR btrim(p_application_task_id) <> p_application_task_id
    OR p_job_id IS NULL OR length(p_job_id) = 0 OR length(p_job_id) > 256 OR btrim(p_job_id) <> p_job_id
    OR p_expected_hash IS NULL OR p_expected_hash !~ '^sha256:[a-f0-9]{64}$'
    OR p_constraint_hash IS NULL OR p_constraint_hash !~ '^sha256:[a-f0-9]{64}$'
    OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object'
    OR p_manifest->>'applicationTaskId' IS DISTINCT FROM p_application_task_id
    OR p_manifest->>'jobId' IS DISTINCT FROM p_job_id THEN
    RAISE EXCEPTION 'application artifact status context unavailable';
  END IF;
  SELECT CASE WHEN artifact."artifactType" = 'application'
      AND artifact."lifecycle" = 'base'::public."AgentArtifactLifecycle"
      AND artifact."baseId" = artifact."id" AND artifact."baseHash" = p_expected_hash
      AND artifact."hash" = p_expected_hash AND artifact."version" = 1 AND artifact."previousHash" IS NULL
      AND artifact."constraintHash" = p_constraint_hash
      AND artifact."provenanceRefs" = ARRAY['application-task:' || p_application_task_id]::text[]
      AND artifact."evidenceRefs" = ARRAY['application-task:' || p_application_task_id]::text[]
      AND artifact."content" = p_manifest THEN 'valid' ELSE 'invalid' END
    INTO v_status
    FROM public.agent_artifact AS artifact
    WHERE artifact."id" = 'application:' || p_application_task_id
      AND artifact."userId" = v_user_id AND artifact."jobId" = p_job_id;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  RETURN v_status;
END;
$$;
CREATE OR REPLACE FUNCTION app_private.app_read_owned_cover_letter_head(
  p_user_id text, p_artifact_id text, p_job_id text, p_version integer, p_content_hash text
) RETURNS TABLE(id text, content jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_user_id text;
BEGIN
  v_user_id := app_private.verified_tenant_context_user_id();
  IF v_user_id IS NULL OR p_user_id IS DISTINCT FROM v_user_id THEN RETURN; END IF;
  RETURN QUERY
    SELECT artifact."id", artifact."content"
    FROM public.agent_artifact AS artifact
    WHERE artifact."id" = p_artifact_id
      AND artifact."userId" = v_user_id
      AND artifact."jobId" = p_job_id
      AND artifact."artifactType" = 'cover_letter'
      AND artifact."lifecycle" = 'draft'::public."AgentArtifactLifecycle"
      AND artifact."version" = p_version
      AND artifact."hash" = p_content_hash;
END;
$$;
CREATE OR REPLACE FUNCTION app_private.app_read_owned_reviewed_cover_letter_version(
  p_user_id text, p_session_id text, p_job_id text, p_artifact_id text, p_version integer, p_content_hash text,
  p_source_digest text, p_writer_task_id text, p_reviewer_task_id text, p_reviewer_tool_call_id text, p_review_hash text
) RETURNS TABLE(content text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_user_id text; BEGIN v_user_id := app_private.verified_tenant_context_user_id();
  IF v_user_id IS NULL OR p_user_id IS DISTINCT FROM v_user_id OR p_version IS NULL OR p_version <= 0
    OR p_content_hash IS NULL OR p_content_hash !~ '^sha256:[a-f0-9]{64}$' OR p_source_digest IS NULL OR p_source_digest !~ '^sha256:[a-f0-9]{64}$' OR p_review_hash IS NULL OR p_review_hash !~ '^sha256:[a-f0-9]{64}$'
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY[p_session_id,p_job_id,p_artifact_id,p_writer_task_id,p_reviewer_task_id,p_reviewer_tool_call_id]) AS ids(id)
      WHERE id IS NULL OR length(id) NOT BETWEEN 1 AND 256 OR btrim(id) <> id) THEN RAISE EXCEPTION 'reviewed cover letter context unavailable'; END IF;
  RETURN QUERY SELECT version_row."content" #>> '{}' FROM public.agent_artifact_version AS version_row JOIN public.agent_artifact_review AS review
    ON (review."userId",review."sessionId",review."jobId",review."artifactId",review."version",review."contentHash",review."sourceDigest") =
       (version_row."userId",version_row."sessionId",version_row."jobId",version_row."artifactId",version_row."version",version_row."contentHash",version_row."sourceDigest")
    WHERE version_row."userId" = v_user_id AND version_row."sessionId" = p_session_id AND version_row."jobId" = p_job_id AND version_row."artifactId" = p_artifact_id
      AND version_row."version" = p_version AND version_row."artifactType" = 'cover_letter' AND version_row."contentHash" = p_content_hash AND version_row."sourceDigest" = p_source_digest
      AND version_row."taskId" = p_writer_task_id AND jsonb_typeof(version_row."content") = 'string' AND length(version_row."content" #>> '{}') <= 20000
      AND review."currentSourceDigest" = p_source_digest AND review."status" = 'passed' AND review."taskId" = p_reviewer_task_id AND review."toolCallId" = p_reviewer_tool_call_id AND review."reviewHash" = p_review_hash
    GROUP BY version_row."content" HAVING count(*) = 1; END; $$;

RESET ROLE;
REVOKE applymate_tenant_proof_owner FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = 'applymate_tenant_proof_owner'::regrole
      OR member = 'applymate_tenant_proof_owner'::regrole) THEN
    RAISE EXCEPTION 'tenant proof owner membership must not persist';
  END IF;
END $$;
REVOKE ALL ON FUNCTION app_private.verified_tenant_context_user_id(), app_private.app_read_runtime_feature_flag_decision(text, text, text), app_private.app_read_owned_application_artifact_status(text, text, text, text, text, jsonb),
  app_private.app_read_owned_cover_letter_head(text, text, text, integer, text), app_private.app_read_owned_reviewed_cover_letter_version(text, text, text, text, integer, text, text, text, text, text, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON SCHEMA app_private FROM applymate_candidate;
    REVOKE ALL ON FUNCTION app_private.verified_tenant_context_user_id(), app_private.app_read_runtime_feature_flag_decision(text, text, text), app_private.app_read_owned_application_artifact_status(text, text, text, text, text, jsonb),
      app_private.app_read_owned_cover_letter_head(text, text, text, integer, text), app_private.app_read_owned_reviewed_cover_letter_version(text, text, text, text, integer, text, text, text, text, text, text) FROM applymate_candidate;
  END IF;
END $$;
GRANT SELECT ON app_private.tenant_context_signing_keys TO applymate_tenant_proof_owner;
GRANT EXECUTE ON FUNCTION public.hmac(bytea, bytea, text) TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "authVersion", "accountStatus") ON public."User" TO applymate_tenant_proof_owner;
GRANT SELECT ("key", environment, enabled, "rolloutPercent", "targetPlans", "targetUserIds", status, "rollbackAt")
  ON public."PlatformFeatureFlag" TO applymate_tenant_proof_owner;
GRANT SELECT ("id", "content", "userId", "jobId", "artifactType", "lifecycle", "version", "hash",
  "baseId", "baseHash", "previousHash", "constraintHash", "provenanceRefs", "evidenceRefs")
  ON public.agent_artifact TO applymate_tenant_proof_owner;
GRANT SELECT ("content", "userId", "sessionId", "jobId", "artifactId", "version", "artifactType", "contentHash", "sourceDigest", "taskId") ON public.agent_artifact_version TO applymate_tenant_proof_owner;
GRANT SELECT ("userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest", "currentSourceDigest", "status", "taskId", "toolCallId", "reviewHash") ON public.agent_artifact_review TO applymate_tenant_proof_owner;
