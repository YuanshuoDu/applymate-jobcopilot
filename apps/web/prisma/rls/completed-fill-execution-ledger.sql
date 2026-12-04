-- Install only during an explicitly approved private rollout, never at Worker startup.
-- This creates no LOGIN and grants no membership or execution capability.
BEGIN;
DO $$
DECLARE capability oid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_completed_fill_capability') THEN
    CREATE ROLE applymate_completed_fill_capability NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  SELECT oid INTO capability FROM pg_catalog.pg_roles
    WHERE rolname = 'applymate_completed_fill_capability' AND NOT rolcanlogin AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls;
  IF capability IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = capability OR member = capability) THEN
    RAISE EXCEPTION 'completed_fill_capability_not_isolated';
  END IF;
END $$;

REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM PUBLIC;
REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_completed_fill_capability;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON TABLE public."submission_execution", public."submission_execution_outbox" FROM applymate_candidate;
    IF pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE')
      OR pg_catalog.has_table_privilege('applymate_candidate', 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'completed_fill_candidate_inherited_privilege';
    END IF;
  END IF;
END $$;
COMMIT;
