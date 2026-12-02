-- Explicit v3 installation by the trusted database provisioner. The separate
-- routine and its closed ACL are installed atomically.
DO $install_explicit_owner_history_nomination$
DECLARE
  provisioner oid;
  bypasses_rls boolean;
  capability oid;
  nomination oid;
  legacy_nomination oid := pg_catalog.to_regprocedure('public.nominate_agent_owner_history_builds(timestamptz,text,integer)');
  legacy_capability oid := pg_catalog.to_regrole('applymate_owner_history_build_nominator');
BEGIN
  IF pg_catalog.current_setting('server_version_num')::integer < 160000 THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'owner_history_nomination_requires_postgresql_16';
  END IF;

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

  CREATE ROLE applymate_owner_history_build_v3_nominator
    NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

  CREATE FUNCTION public.nominate_agent_owner_history_builds_v3(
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
    job_schema CONSTANT text := 'agent-harness.v2.root-task-history-eligible-owner-build-job.v3';
    semantics_version CONSTANT integer := 3;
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
          (intent."payload"->>'schemaVersion') COLLATE pg_catalog."C" AS schema_version,
          (intent."payload"->>'kind') COLLATE pg_catalog."C" AS kind,
          intent."payload"->>'expectedConsentVersion' AS consent,
          intent."payload"->>'expectedSourceGeneration' AS generation
      ) AS wire
      CROSS JOIN LATERAL (
        SELECT intent."payload"->>'sourceTurnId' AS turn_id,
          intent."payload"->>'sourceRootTaskId' AS root_task_id,
          intent."payload"->>'nativeStartEventId' AS start_event_id,
          'turn:' || (intent."payload"->>'sourceTurnId') || ':event:turn-started' AS start_event_key,
          outbox_prefix || (intent."payload"->>'nativeStartEventId') AS start_outbox_id,
          'agent-event:' || (intent."payload"->>'nativeStartEventId') AS start_outbox_key,
          intent."payload"->>'startWitnessEventId' AS witness_event_id,
          intent."payload"->>'startWitnessXid8' AS witness_xid8
      ) AS source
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
          wire.kind = 'bootstrap'
          OR (wire.kind = 'advance'
            AND pg_catalog.jsonb_typeof(intent."payload"->'expectedSourceGeneration') = 'string'
            AND wire.generation COLLATE pg_catalog."C" ~ '^[1-9][0-9]{0,18}$'
            AND (pg_catalog.length(wire.generation) < 19 OR wire.generation COLLATE pg_catalog."C" <= '9223372036854775807')
          )
        )
        -- Nominate only a closed native reference. The tenant relay proves its persisted evidence.
        AND wire.schema_version = job_schema
        AND NOT EXISTS (
          SELECT 1
          FROM (VALUES (source.turn_id), (source.root_task_id), (source.start_event_id),
            (source.witness_event_id)) AS identifier(value)
          WHERE identifier.value IS NULL
            OR pg_catalog.octet_length(identifier.value) NOT BETWEEN 1 AND 256
            OR pg_catalog.btrim(identifier.value, boundary_space) COLLATE pg_catalog."C"
              <> identifier.value COLLATE pg_catalog."C"
        )
        AND source.witness_xid8 COLLATE pg_catalog."C" ~ '^[1-9][0-9]{0,19}$'
        AND (pg_catalog.length(source.witness_xid8) < 20
          OR source.witness_xid8 COLLATE pg_catalog."C" <= '18446744073709551615')
        AND intent."payload" = (pg_catalog.jsonb_build_object(
          'schemaVersion', wire.schema_version, 'semanticsVersion', semantics_version, 'userId', anchor."userId",
          'kind', wire.kind, 'expectedConsentVersion', intent."payload"->'expectedConsentVersion'
        ) || CASE WHEN wire.kind = 'advance' THEN
          pg_catalog.jsonb_build_object('expectedSourceGeneration', wire.generation)
        ELSE '{}'::jsonb END ||
          pg_catalog.jsonb_build_object(
            'sourceSessionId', anchor."id", 'sourceTurnId', source.turn_id, 'sourceRootTaskId', source.root_task_id,
            'nativeStartEventId', source.start_event_id, 'nativeStartEventIdempotencyKey', source.start_event_key,
            'nativeStartOutboxId', source.start_outbox_id, 'nativeStartOutboxTopic', 'agent.events',
            'nativeStartOutboxIdempotencyKey', source.start_outbox_key,
            'startWitnessEventId', source.witness_event_id, 'startWitnessXid8', source.witness_xid8
          )
        )
        -- Match the job codec's compact JSON arrays and the intent's Session-anchor digest.
        AND intent."id" COLLATE pg_catalog."C" = row_prefix || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          '[' || pg_catalog.to_json(wire.schema_version)::text || ',' || semantics_version::text || ','
          || pg_catalog.to_json(anchor."userId")::text || ',' || wire.consent || ',' || pg_catalog.to_json(wire.kind)::text || ','
          || CASE WHEN wire.kind = 'advance' THEN pg_catalog.to_json(wire.generation)::text ELSE 'null' END
          || ',' || pg_catalog.substr(
            pg_catalog.array_to_json(ARRAY[
              anchor."id", source.turn_id, source.root_task_id, source.start_event_id, source.start_event_key,
              source.start_outbox_id, 'agent.events', source.start_outbox_key, source.witness_event_id, source.witness_xid8
            ])::text, 2), 'UTF8'
        )), 'hex')
        AND intent."idempotencyKey" COLLATE pg_catalog."C" = intent_topic || ':' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          '[' || pg_catalog.to_json(wire.job_id)::text || ',' || pg_catalog.to_json(anchor."id")::text || ']', 'UTF8'
        )), 'hex')
      ORDER BY intent."createdAt", intent."id" COLLATE pg_catalog."C"
      LIMIT page_size;
  END;
  $nominate$;

  REVOKE ALL ON FUNCTION public.nominate_agent_owner_history_builds_v3(timestamptz, text, integer) FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO applymate_owner_history_build_v3_nominator;
  GRANT EXECUTE ON FUNCTION public.nominate_agent_owner_history_builds_v3(timestamptz, text, integer)
    TO applymate_owner_history_build_v3_nominator;

  SELECT role.oid INTO STRICT capability FROM pg_catalog.pg_roles AS role
  WHERE role.rolname = 'applymate_owner_history_build_v3_nominator';
  nomination := 'public.nominate_agent_owner_history_builds_v3(timestamptz,text,integer)'::pg_catalog.regprocedure;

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
  ) OR pg_catalog.has_schema_privilege(capability, 'public', 'CREATE')
    OR (legacy_nomination IS NOT NULL AND pg_catalog.has_function_privilege(capability, legacy_nomination, 'EXECUTE'))
    OR (legacy_capability IS NOT NULL AND pg_catalog.has_function_privilege(legacy_capability, nomination, 'EXECUTE')) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'owner_history_nomination_acl_not_closed';
  END IF;
END;
$install_explicit_owner_history_nomination$;
