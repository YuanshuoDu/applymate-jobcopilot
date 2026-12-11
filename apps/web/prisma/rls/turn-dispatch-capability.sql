-- Install only in the isolated Worker acceptance environment; never at Worker startup.
BEGIN;
DO $$
DECLARE capability oid; reader_owner oid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = session_user AND rolsuper) THEN
    RAISE EXCEPTION 'turn_dispatch_capability_requires_audited_superuser_installer';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN ('applymate_turn_dispatch_capability', 'applymate_turn_dispatch_reader_owner')) THEN
    RAISE EXCEPTION 'turn_dispatch_capability_role_preexisting';
  END IF;
  CREATE ROLE applymate_turn_dispatch_capability NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
  CREATE ROLE applymate_turn_dispatch_reader_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS NOREPLICATION;
  SELECT oid INTO capability FROM pg_catalog.pg_roles
   WHERE rolname = 'applymate_turn_dispatch_capability' AND NOT rolcanlogin AND NOT rolsuper
     AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls AND NOT rolreplication;
  SELECT oid INTO reader_owner FROM pg_catalog.pg_roles
   WHERE rolname = 'applymate_turn_dispatch_reader_owner' AND NOT rolcanlogin AND NOT rolsuper
     AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND rolbypassrls AND NOT rolreplication;
  IF capability IS NULL OR reader_owner IS NULL
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid IN (capability, reader_owner) OR member IN (capability, reader_owner)) THEN
    RAISE EXCEPTION 'turn_dispatch_capability_role_not_isolated';
  END IF;
END; $$;

REVOKE ALL ON TABLE public."agent_outbox", public."agent_sessions", public."agent_turns"
  FROM applymate_turn_dispatch_capability, applymate_turn_dispatch_reader_owner;
GRANT USAGE ON SCHEMA public TO applymate_turn_dispatch_capability, applymate_turn_dispatch_reader_owner;
GRANT SELECT ("id", "aggregateId", "topic", "idempotencyKey", "payload", "publishedAt", "createdAt")
  ON TABLE public."agent_outbox" TO applymate_turn_dispatch_reader_owner;
GRANT SELECT ("id", "userId", "status")
  ON TABLE public."agent_sessions" TO applymate_turn_dispatch_reader_owner;
GRANT SELECT ("id", "sessionId", "userId", "status", "source", "executionMode")
  ON TABLE public."agent_turns" TO applymate_turn_dispatch_reader_owner;

CREATE OR REPLACE FUNCTION public.agent_turn_dispatch_private_source_page_v1(p_limit integer)
RETURNS TABLE("id" text, "aggregateId" text, "userId" text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT dispatch."id", dispatch."aggregateId", session."userId"
  FROM public."agent_outbox" AS dispatch
  JOIN public."agent_sessions" AS session
    ON session."id" = dispatch."aggregateId"
   AND session."status" NOT IN ('aborted', 'archived')
  WHERE p_limit BETWEEN 1 AND 50
    AND dispatch."topic" = 'agent.turn.dispatch'
    AND dispatch."publishedAt" IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public."agent_turns" AS held_turn
      JOIN public."agent_sessions" AS held_session
        ON held_session."id" = held_turn."sessionId"
       AND held_session."userId" = held_turn."userId"
      WHERE held_turn."id" = dispatch."payload"->>'turnId'
        AND held_turn."sessionId" = dispatch."payload"->>'sessionId'
        AND held_session."id" = dispatch."aggregateId"
        AND held_turn."source" = 'automation'
        AND (held_turn."executionMode" IS NULL
          OR held_turn."executionMode" = 'legacy_pipeline_adapter')
    )
  ORDER BY dispatch."createdAt" ASC, dispatch."id" ASC
  LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION public.agent_turn_dispatch_set_claim_context_v1(p_turn_id text, p_session_id text, p_owner_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE dispatch_count integer; dispatch_user_id text;
BEGIN
  IF p_turn_id IS NULL OR p_session_id IS NULL OR p_owner_id IS NULL
    OR p_turn_id = '' OR p_session_id = '' OR p_owner_id = ''
    OR octet_length(p_turn_id) > 512 OR octet_length(p_session_id) > 512 OR octet_length(p_owner_id) > 512
    OR NULLIF(current_setting('app.user_id', true), '') IS NOT NULL THEN
    RETURN false;
  END IF;

  SELECT count(*)::integer, min(session."userId")
    INTO dispatch_count, dispatch_user_id
  FROM public."agent_outbox" AS dispatch
  JOIN public."agent_sessions" AS session
    ON session."id" = dispatch."aggregateId"
   AND session."status" NOT IN ('aborted', 'archived')
  JOIN public."agent_turns" AS turn
    ON turn."id" = p_turn_id
   AND turn."sessionId" = session."id"
   AND turn."userId" = session."userId"
   AND turn."status" = 'queued'
  WHERE dispatch."topic" = 'agent.turn.dispatch'
    AND dispatch."aggregateId" = p_session_id
    AND dispatch."idempotencyKey" = 'turn-dispatch:' || p_turn_id
    AND dispatch."payload" = jsonb_build_object('turnId', p_turn_id, 'sessionId', p_session_id, 'ownerId', p_owner_id);

  IF dispatch_count <> 1 OR dispatch_user_id IS NULL THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', dispatch_user_id, true);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.agent_turn_dispatch_private_source_page_v1(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_turn_dispatch_set_claim_context_v1(text, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON FUNCTION public.agent_turn_dispatch_private_source_page_v1(integer) FROM applymate_candidate;
    REVOKE ALL ON FUNCTION public.agent_turn_dispatch_set_claim_context_v1(text, text, text) FROM applymate_candidate;
  END IF;
END; $$;
GRANT CREATE ON SCHEMA public TO applymate_turn_dispatch_reader_owner;
ALTER FUNCTION public.agent_turn_dispatch_private_source_page_v1(integer) OWNER TO applymate_turn_dispatch_reader_owner;
ALTER FUNCTION public.agent_turn_dispatch_set_claim_context_v1(text, text, text) OWNER TO applymate_turn_dispatch_reader_owner;
REVOKE CREATE ON SCHEMA public FROM applymate_turn_dispatch_reader_owner;
GRANT EXECUTE ON FUNCTION public.agent_turn_dispatch_private_source_page_v1(integer)
  TO applymate_turn_dispatch_capability;
GRANT EXECUTE ON FUNCTION public.agent_turn_dispatch_set_claim_context_v1(text, text, text)
  TO applymate_turn_dispatch_capability;
COMMIT;
