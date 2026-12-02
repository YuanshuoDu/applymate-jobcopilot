-- Explicit installation by the trusted database provisioner. One statement keeps
-- the routine and its closed ACL atomic, including under psql autocommit.
DO $install_owner_history_nomination$
DECLARE
  provisioner oid;
  bypasses_rls boolean;
  capability oid;
  nomination oid;
BEGIN
  SELECT role.oid, role.rolsuper OR role.rolbypassrls
    INTO STRICT provisioner, bypasses_rls
    FROM pg_catalog.pg_roles AS role WHERE role.rolname = CURRENT_USER;

  IF pg_catalog.current_setting('server_encoding') <> 'UTF8'
    OR NOT pg_catalog.has_schema_privilege(provisioner, 'public', 'CREATE') OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    WHERE relation.oid IN ('public.agent_outbox'::pg_catalog.regclass, 'public.agent_sessions'::pg_catalog.regclass)
      AND (NOT pg_catalog.has_table_privilege(provisioner, relation.oid, 'SELECT')
        OR NOT (bypasses_rls OR (NOT relation.relforcerowsecurity
          AND pg_catalog.pg_has_role(provisioner, relation.relowner, 'USAGE'))))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_history_nomination_requires_trusted_definer';
  END IF;

  CREATE ROLE applymate_owner_history_build_nominator
    NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

  CREATE FUNCTION public.nominate_agent_owner_history_builds(
    after_created_at timestamptz, after_id text, page_size integer
  )
    RETURNS TABLE (user_id text, job_id text, created_at timestamptz, row_id text)
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    SET row_security = off
  AS $nominate$
  DECLARE
    intent_topic CONSTANT text := 'agent.root-task-history.owner-build.intent.v1';
    job_schema CONSTANT text := 'agent-harness.v2.root-task-history-eligible-owner-build-job.v1';
    semantics_version CONSTANT integer := 2;
    outbox_prefix CONSTANT text := 'agent-outbox-';
    row_prefix CONSTANT text := outbox_prefix || 'root-task-history-eligible-owner-build-';
    row_pattern CONSTANT text := '^agent-outbox-root-task-history-eligible-owner-build-[0-9a-f]{64}$';
    boundary_space CONSTANT text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  BEGIN
    IF page_size IS NULL OR page_size < 1 OR page_size > 64
      OR (after_created_at IS NULL) <> (after_id IS NULL)
      OR (after_id IS NOT NULL AND (
        NOT pg_catalog.isfinite(after_created_at)
        OR pg_catalog.date_trunc('milliseconds', after_created_at) <> after_created_at
        OR pg_catalog.octet_length(after_id) <> pg_catalog.octet_length(row_prefix) + 64
        OR after_id COLLATE pg_catalog."C" !~ row_pattern
      ))
    THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_owner_history_nomination_page';
    END IF;

    RETURN QUERY
      SELECT anchor."userId", wire.job_id, intent."createdAt" AT TIME ZONE 'UTC', intent."id"
      FROM public.agent_outbox AS intent
      JOIN public.agent_sessions AS anchor ON anchor."id" = intent."aggregateId"
      CROSS JOIN LATERAL (
        SELECT pg_catalog.substr(intent."id", pg_catalog.length(outbox_prefix) + 1) AS job_id,
          intent."payload"->>'kind' AS kind,
          intent."payload"->>'expectedConsentVersion' AS consent,
          intent."payload"->>'expectedSourceGeneration' AS generation
      ) AS wire
      WHERE intent."topic" COLLATE pg_catalog."C" = intent_topic
        AND intent."publishedAt" IS NULL
        AND pg_catalog.isfinite(intent."createdAt")
        AND (after_created_at IS NULL OR
          (intent."createdAt", intent."id" COLLATE pg_catalog."C")
          > (after_created_at AT TIME ZONE 'UTC', after_id COLLATE pg_catalog."C"))
        AND pg_catalog.octet_length(intent."id") = pg_catalog.octet_length(row_prefix) + 64
        AND intent."id" COLLATE pg_catalog."C" ~ row_pattern
        AND anchor."id" COLLATE pg_catalog."C" = intent."aggregateId" COLLATE pg_catalog."C"
        AND anchor."status" NOT IN ('aborted', 'archived')
        AND pg_catalog.octet_length(pg_catalog.convert_to(anchor."id", 'UTF8')) BETWEEN 1 AND 256
        AND pg_catalog.octet_length(pg_catalog.convert_to(anchor."userId", 'UTF8')) BETWEEN 1 AND 256
        AND pg_catalog.btrim(anchor."id", boundary_space) COLLATE pg_catalog."C" = anchor."id" COLLATE pg_catalog."C"
        AND pg_catalog.btrim(anchor."userId", boundary_space) COLLATE pg_catalog."C" = anchor."userId" COLLATE pg_catalog."C"
        AND pg_catalog.jsonb_typeof(intent."payload") = 'object'
        AND pg_catalog.jsonb_typeof(intent."payload"->'expectedConsentVersion') = 'number'
        AND wire.consent COLLATE pg_catalog."C" ~ '^(0|[1-9][0-9]{0,9})$'
        AND (pg_catalog.length(wire.consent) < 10 OR wire.consent COLLATE pg_catalog."C" <= '2147483647')
        AND (
          wire.kind COLLATE pg_catalog."C" = 'bootstrap'
          OR (wire.kind COLLATE pg_catalog."C" = 'advance'
            AND pg_catalog.jsonb_typeof(intent."payload"->'expectedSourceGeneration') = 'string'
            AND wire.generation COLLATE pg_catalog."C" ~ '^[1-9][0-9]{0,18}$'
            AND (pg_catalog.length(wire.generation) < 19 OR wire.generation COLLATE pg_catalog."C" <= '9223372036854775807')
          )
        )
        AND intent."payload" = (pg_catalog.jsonb_build_object(
          'schemaVersion', job_schema, 'semanticsVersion', semantics_version, 'userId', anchor."userId",
          'kind', wire.kind, 'expectedConsentVersion', intent."payload"->'expectedConsentVersion'
        ) || CASE WHEN wire.kind = 'advance' THEN
          pg_catalog.jsonb_build_object('expectedSourceGeneration', wire.generation)
        ELSE '{}'::jsonb END)
        -- These compact JSON arrays match the validated v1 job and Session-anchor digests.
        AND intent."id" COLLATE pg_catalog."C" = row_prefix || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          '[' || pg_catalog.to_json(job_schema)::text || ',' || semantics_version::text || ','
          || pg_catalog.to_json(anchor."userId")::text || ',' || wire.consent || ',' || pg_catalog.to_json(wire.kind)::text || ','
          || CASE WHEN wire.kind = 'advance' THEN pg_catalog.to_json(wire.generation)::text ELSE 'null' END || ']', 'UTF8'
        )), 'hex')
        AND intent."idempotencyKey" COLLATE pg_catalog."C" = intent_topic || ':' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          '[' || pg_catalog.to_json(wire.job_id)::text || ',' || pg_catalog.to_json(anchor."id")::text || ']', 'UTF8'
        )), 'hex')
      ORDER BY intent."createdAt", intent."id" COLLATE pg_catalog."C"
      LIMIT page_size;
  END;
  $nominate$;

  REVOKE ALL ON FUNCTION public.nominate_agent_owner_history_builds(timestamptz, text, integer) FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO applymate_owner_history_build_nominator;
  GRANT EXECUTE ON FUNCTION public.nominate_agent_owner_history_builds(timestamptz, text, integer)
    TO applymate_owner_history_build_nominator;

  SELECT role.oid INTO STRICT capability FROM pg_catalog.pg_roles AS role
  WHERE role.rolname = 'applymate_owner_history_build_nominator';
  nomination := 'public.nominate_agent_owner_history_builds(timestamptz,text,integer)'::pg_catalog.regprocedure;

  -- Refuse inherited catalog/default ACLs that would broaden the installation.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS routine
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) AS acl
    WHERE routine.oid = nomination AND acl.grantee <> provisioner
      AND (acl.grantee <> capability OR acl.privilege_type <> 'EXECUTE' OR acl.is_grantable)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members AS membership
    WHERE membership.member = capability OR (membership.roleid = capability
      AND (membership.member <> provisioner OR membership.inherit_option OR membership.set_option))
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    WHERE relation.oid IN ('public.agent_outbox'::pg_catalog.regclass, 'public.agent_sessions'::pg_catalog.regclass)
      AND (pg_catalog.has_table_privilege(capability, relation.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR pg_catalog.has_any_column_privilege(capability, relation.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
  ) OR pg_catalog.has_schema_privilege(capability, 'public', 'CREATE') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_history_nomination_acl_not_closed';
  END IF;
END;
$install_owner_history_nomination$;
