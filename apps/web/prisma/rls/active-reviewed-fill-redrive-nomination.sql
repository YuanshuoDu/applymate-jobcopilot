-- Install only with the trusted database provisioner; no runtime role is assigned.
DO $install_active_reviewed_fill_redrive_nomination$
DECLARE
  function_owner CONSTANT text := 'applymate_active_fill_redrive_function_owner';
  caller_role CONSTANT text := 'applymate_active_fill_redrive_caller';
  routine_name CONSTANT text := 'public.nominate_active_reviewed_fill_redrive_candidates(text,integer)';
  expired_routine_name CONSTANT text := 'public.nominate_active_reviewed_fill_expired_turn_candidates(text,timestamp with time zone,integer)';
  pending_routine_name CONSTANT text := 'public.nominate_active_reviewed_fill_pending_dispatch_candidates(text,timestamp with time zone,integer)';
  owner_oid oid;
  caller_oid oid;
  relation_oid oid;
  expected_columns text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'active_fill_redrive_installer_requires_superuser';
  END IF;
  IF pg_catalog.to_regrole(function_owner) IS NOT NULL OR pg_catalog.to_regrole(caller_role) IS NOT NULL
    OR pg_catalog.to_regprocedure(routine_name) IS NOT NULL
    OR pg_catalog.to_regprocedure(expired_routine_name) IS NOT NULL
    OR pg_catalog.to_regprocedure(pending_routine_name) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42710', MESSAGE = 'active_fill_redrive_nomination_installation_conflict';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES ('agent_outbox'), ('agent_sessions'), ('agent_turns')) AS required(name)
    LEFT JOIN pg_catalog.pg_class AS relation ON relation.oid = pg_catalog.to_regclass('public.' || required.name)
    WHERE relation.oid IS NULL OR NOT relation.relrowsecurity
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'active_fill_redrive_nomination_requires_rls';
  END IF;
  CREATE ROLE applymate_active_fill_redrive_function_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  CREATE ROLE applymate_active_fill_redrive_caller NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  GRANT USAGE ON SCHEMA public TO applymate_active_fill_redrive_function_owner;
  GRANT USAGE ON SCHEMA public TO applymate_active_fill_redrive_caller;
  GRANT SELECT ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "createdAt")
    ON TABLE public.agent_outbox TO applymate_active_fill_redrive_function_owner;
  GRANT SELECT ("id", "userId", "status")
    ON TABLE public.agent_sessions TO applymate_active_fill_redrive_function_owner;
  GRANT SELECT ("id", "sessionId", "userId", "source", "executionMode", "status", "leaseOwnerId", "leaseStartedAt", "leaseExpiresAt", "createdAt")
    ON TABLE public.agent_turns TO applymate_active_fill_redrive_function_owner;
  CREATE FUNCTION public.nominate_active_reviewed_fill_redrive_candidates(
    p_after_dispatch_id text, p_page_size integer
  ) RETURNS TABLE (user_id text, session_id text, turn_id text, dispatch_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    SET row_security = off
  AS $nominate$
  BEGIN
    IF p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 50
      OR (p_after_dispatch_id IS NOT NULL AND (
        pg_catalog.char_length(p_after_dispatch_id) NOT BETWEEN 1 AND 512
        OR p_after_dispatch_id <> pg_catalog.btrim(p_after_dispatch_id)
      )) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_active_fill_redrive_nomination_page';
    END IF;
    RETURN QUERY
      SELECT turn."userId", session."id", turn."id", dispatch."id"
      FROM public.agent_outbox AS dispatch
      JOIN public.agent_turns AS turn
        ON turn."id" = dispatch."payload"->>'turnId'
        AND turn."sessionId" = dispatch."payload"->>'sessionId'
      JOIN public.agent_sessions AS session
        ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
      WHERE dispatch."topic" = 'agent.turn.dispatch'
        AND dispatch."aggregateId" = session."id"
        AND dispatch."publishedAt" IS NOT NULL
        AND COALESCE(dispatch."payload"->>'ownerId', '') LIKE 'active-reviewed-fill-recovery:%'
        AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
        AND turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
        AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
        AND session."status" NOT IN ('aborted', 'archived')
        AND (p_after_dispatch_id IS NULL OR dispatch."id" COLLATE pg_catalog."C" > p_after_dispatch_id COLLATE pg_catalog."C")
        AND dispatch."id" = pg_catalog.btrim(dispatch."id")
        AND pg_catalog.char_length(dispatch."id") BETWEEN 1 AND 512
        AND pg_catalog.char_length(session."id") BETWEEN 1 AND 512
        AND pg_catalog.char_length(session."userId") BETWEEN 1 AND 512
        AND pg_catalog.char_length(turn."id") BETWEEN 1 AND 512
        AND EXISTS (
          SELECT 1 FROM public.agent_outbox AS link
          WHERE link."topic" = 'agent.reviewed-fill.active-dispatch-link.v1'
            AND link."aggregateId" = dispatch."aggregateId"
            AND link."payload"->>'dispatchId' = dispatch."id"
            AND link."payload"->>'dispatchKey' = dispatch."idempotencyKey"
            AND link."payload"->>'dispatchOwnerId' = dispatch."payload"->>'ownerId'
        )
      ORDER BY dispatch."id" COLLATE pg_catalog."C" ASC
      LIMIT p_page_size;
  END;
  $nominate$;
  CREATE FUNCTION public.nominate_active_reviewed_fill_expired_turn_candidates(
    p_after_turn_id text, p_before timestamptz, p_page_size integer
  ) RETURNS TABLE (user_id text, session_id text, turn_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    SET row_security = off
  AS $nominate_expired$
  BEGIN
    IF p_before IS NULL OR p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 50
      OR (p_after_turn_id IS NOT NULL AND (
        pg_catalog.char_length(p_after_turn_id) NOT BETWEEN 1 AND 512
        OR p_after_turn_id <> pg_catalog.btrim(p_after_turn_id)
      )) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_active_fill_expired_nomination_page';
    END IF;
    RETURN QUERY
      SELECT turn."userId", session."id", turn."id"
      FROM public.agent_turns AS turn
      JOIN public.agent_sessions AS session
        ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
      WHERE session."status" NOT IN ('aborted', 'archived')
        AND turn."status" = 'in_progress'
        AND turn."createdAt" <= p_before
        AND (turn."leaseExpiresAt" IS NULL OR turn."leaseExpiresAt" <= p_before)
        AND (turn."source" <> 'automation' OR turn."executionMode" = 'canonical_task_graph')
        AND NOT EXISTS (
          SELECT 1 FROM public.agent_outbox AS reserved_dispatch
          WHERE reserved_dispatch."idempotencyKey" = 'turn-dispatch:' || turn."id"
            AND COALESCE(reserved_dispatch."payload"->>'ownerId', '') LIKE 'active-reviewed-fill-recovery:%'
        )
        AND (p_after_turn_id IS NULL OR turn."id" COLLATE pg_catalog."C" > p_after_turn_id COLLATE pg_catalog."C")
        AND turn."id" = pg_catalog.btrim(turn."id")
        AND pg_catalog.char_length(turn."id") BETWEEN 1 AND 512
        AND session."id" = pg_catalog.btrim(session."id")
        AND pg_catalog.char_length(session."id") BETWEEN 1 AND 512
        AND session."userId" = pg_catalog.btrim(session."userId")
        AND pg_catalog.char_length(session."userId") BETWEEN 1 AND 512
      ORDER BY turn."id" COLLATE pg_catalog."C" ASC
      LIMIT p_page_size;
  END;
  $nominate_expired$;
  CREATE FUNCTION public.nominate_active_reviewed_fill_pending_dispatch_candidates(
    p_after_dispatch_id text, p_scan_started_at timestamptz, p_page_size integer
  ) RETURNS TABLE (user_id text, session_id text, turn_id text, dispatch_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    SET row_security = off
  AS $nominate_pending$
  BEGIN
    IF p_scan_started_at IS NULL OR p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 50
      OR (p_after_dispatch_id IS NOT NULL AND (
        pg_catalog.char_length(p_after_dispatch_id) NOT BETWEEN 1 AND 512
        OR p_after_dispatch_id <> pg_catalog.btrim(p_after_dispatch_id)
      )) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_active_fill_pending_nomination_page';
    END IF;
    RETURN QUERY
      SELECT turn."userId", session."id", turn."id", dispatch."id"
      FROM public.agent_outbox AS dispatch
      JOIN public.agent_sessions AS session
        ON session."id" = dispatch."aggregateId" AND session."status" NOT IN ('aborted', 'archived')
      JOIN public.agent_turns AS turn
        ON turn."id" = dispatch."payload"->>'turnId'
        AND turn."sessionId" = dispatch."payload"->>'sessionId'
        AND turn."sessionId" = session."id" AND turn."userId" = session."userId"
      WHERE dispatch."topic" = 'agent.turn.dispatch' AND dispatch."publishedAt" IS NULL
        AND dispatch."createdAt" <= p_scan_started_at
        AND COALESCE(dispatch."payload"->>'ownerId', '') LIKE 'active-reviewed-fill-recovery:%'
        AND dispatch."aggregateId" = session."id"
        AND turn."source" = 'user' AND turn."executionMode" = 'canonical_task_graph'
        AND turn."status" = 'queued' AND turn."leaseOwnerId" IS NULL
        AND turn."leaseStartedAt" IS NULL AND turn."leaseExpiresAt" IS NULL
        AND dispatch."idempotencyKey" = 'turn-dispatch:' || turn."id"
        AND dispatch."id" = pg_catalog.btrim(dispatch."id")
        AND pg_catalog.char_length(dispatch."id") BETWEEN 1 AND 512
        AND session."id" = pg_catalog.btrim(session."id")
        AND pg_catalog.char_length(session."id") BETWEEN 1 AND 512
        AND session."userId" = pg_catalog.btrim(session."userId")
        AND pg_catalog.char_length(session."userId") BETWEEN 1 AND 512
        AND turn."id" = pg_catalog.btrim(turn."id")
        AND pg_catalog.char_length(turn."id") BETWEEN 1 AND 512
        AND EXISTS (
          SELECT 1 FROM public.agent_outbox AS link
          WHERE link."topic" = 'agent.reviewed-fill.active-dispatch-link.v1'
            AND link."aggregateId" = dispatch."aggregateId"
            AND link."payload"->>'dispatchId' = dispatch."id"
            AND link."payload"->>'dispatchKey' = dispatch."idempotencyKey"
            AND link."payload"->>'dispatchOwnerId' = dispatch."payload"->>'ownerId'
        )
        AND (p_after_dispatch_id IS NULL OR dispatch."id" COLLATE pg_catalog."C" > p_after_dispatch_id COLLATE pg_catalog."C")
      ORDER BY dispatch."id" COLLATE pg_catalog."C" ASC
      LIMIT p_page_size;
  END;
  $nominate_pending$;
  GRANT CREATE ON SCHEMA public TO applymate_active_fill_redrive_function_owner;
  ALTER FUNCTION public.nominate_active_reviewed_fill_redrive_candidates(text, integer) OWNER TO applymate_active_fill_redrive_function_owner;
  ALTER FUNCTION public.nominate_active_reviewed_fill_expired_turn_candidates(text, timestamptz, integer) OWNER TO applymate_active_fill_redrive_function_owner;
  ALTER FUNCTION public.nominate_active_reviewed_fill_pending_dispatch_candidates(text, timestamptz, integer) OWNER TO applymate_active_fill_redrive_function_owner;
  REVOKE CREATE ON SCHEMA public FROM applymate_active_fill_redrive_function_owner;
  REVOKE ALL ON FUNCTION public.nominate_active_reviewed_fill_redrive_candidates(text, integer) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.nominate_active_reviewed_fill_expired_turn_candidates(text, timestamptz, integer) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.nominate_active_reviewed_fill_pending_dispatch_candidates(text, timestamptz, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.nominate_active_reviewed_fill_redrive_candidates(text, integer) TO applymate_active_fill_redrive_caller;
  GRANT EXECUTE ON FUNCTION public.nominate_active_reviewed_fill_expired_turn_candidates(text, timestamptz, integer) TO applymate_active_fill_redrive_caller;
  GRANT EXECUTE ON FUNCTION public.nominate_active_reviewed_fill_pending_dispatch_candidates(text, timestamptz, integer) TO applymate_active_fill_redrive_caller;
  SELECT oid INTO STRICT owner_oid FROM pg_catalog.pg_roles WHERE rolname = function_owner
    AND rolcanlogin = false AND rolsuper = false AND rolcreatedb = false AND rolcreaterole = false
    AND rolreplication = false AND rolbypassrls = true AND rolinherit = false;
  SELECT oid INTO STRICT caller_oid FROM pg_catalog.pg_roles WHERE rolname = caller_role
    AND rolcanlogin = false AND rolsuper = false AND rolcreatedb = false AND rolcreaterole = false
    AND rolreplication = false AND rolbypassrls = false AND rolinherit = false;
  IF (SELECT count(*) FROM pg_catalog.pg_proc WHERE oid IN (
        pg_catalog.to_regprocedure(routine_name), pg_catalog.to_regprocedure(expired_routine_name),
        pg_catalog.to_regprocedure(pending_routine_name))) <> 3
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS routine WHERE routine.oid IN (
        pg_catalog.to_regprocedure(routine_name), pg_catalog.to_regprocedure(expired_routine_name),
        pg_catalog.to_regprocedure(pending_routine_name))
      AND (routine.proowner <> owner_oid OR NOT routine.prosecdef
        OR NOT routine.proconfig @> ARRAY['search_path=pg_catalog, pg_temp', 'row_security=off']))
    OR pg_catalog.has_schema_privilege(owner_oid, 'public', 'CREATE')
    OR pg_catalog.has_schema_privilege(caller_oid, 'public', 'CREATE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid IN (owner_oid, caller_oid) OR member IN (owner_oid, caller_oid))
    OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation
      WHERE relation.oid IN ('public.agent_outbox'::pg_catalog.regclass, 'public.agent_sessions'::pg_catalog.regclass,
        'public.agent_turns'::pg_catalog.regclass)
        AND (pg_catalog.has_table_privilege(owner_oid, relation.oid, 'SELECT')
          OR pg_catalog.has_table_privilege(owner_oid, relation.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR pg_catalog.has_any_column_privilege(owner_oid, relation.oid, 'INSERT,UPDATE,REFERENCES')
          OR pg_catalog.has_table_privilege(caller_oid, relation.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR pg_catalog.has_any_column_privilege(caller_oid, relation.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
    ) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS routine
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))) AS acl
      WHERE routine.oid IN (pg_catalog.to_regprocedure(routine_name), pg_catalog.to_regprocedure(expired_routine_name),
          pg_catalog.to_regprocedure(pending_routine_name)) AND (acl.grantee = 0
        OR acl.grantee NOT IN (owner_oid, caller_oid)
        OR (acl.grantee = caller_oid AND (acl.privilege_type <> 'EXECUTE' OR acl.is_grantable))
        OR (acl.grantee = owner_oid AND acl.privilege_type <> 'EXECUTE'))
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'active_fill_redrive_nomination_acl_not_closed';
  END IF;

  FOREACH relation_oid IN ARRAY ARRAY[
    'public.agent_outbox'::pg_catalog.regclass::oid,
    'public.agent_sessions'::pg_catalog.regclass::oid,
    'public.agent_turns'::pg_catalog.regclass::oid
  ] LOOP
    expected_columns := CASE relation_oid
      WHEN 'public.agent_outbox'::pg_catalog.regclass::oid THEN ARRAY['id','topic','aggregateId','idempotencyKey','payload','publishedAt','createdAt']
      WHEN 'public.agent_sessions'::pg_catalog.regclass::oid THEN ARRAY['id','userId','status']
      ELSE ARRAY['id','sessionId','userId','source','executionMode','status','leaseOwnerId','leaseStartedAt','leaseExpiresAt','createdAt']
    END;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = relation_oid AND attribute.attnum > 0 AND NOT attribute.attisdropped
        AND pg_catalog.has_column_privilege(owner_oid, relation_oid, attribute.attnum, 'SELECT')
        AND NOT attribute.attname = ANY(expected_columns))
      OR EXISTS (SELECT 1 FROM unnest(expected_columns) AS column_name
        WHERE NOT pg_catalog.has_column_privilege(owner_oid, relation_oid, column_name, 'SELECT')) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'active_fill_redrive_nomination_columns_not_closed';
    END IF;
  END LOOP;
END;
$install_active_reviewed_fill_redrive_nomination$;
