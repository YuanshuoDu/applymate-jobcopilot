DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_root_wait_discovery_owner') THEN
    CREATE ROLE applymate_root_wait_discovery_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_root_wait_discovery_owner'
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Root Wait discovery definer role has unsafe attributes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_root_wait_discovery_login') THEN
    CREATE ROLE applymate_root_wait_discovery_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_root_wait_discovery_login'
    AND (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Root Wait discovery login has unsafe attributes';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members AS membership
    JOIN pg_roles AS member_role ON member_role.oid = membership.member
    JOIN pg_roles AS granted_role ON granted_role.oid = membership.roleid
    WHERE member_role.rolname IN ('applymate_root_wait_discovery_owner', 'applymate_root_wait_discovery_login')
      OR granted_role.rolname IN ('applymate_root_wait_discovery_owner', 'applymate_root_wait_discovery_login')) THEN
    RAISE EXCEPTION 'Root Wait discovery roles must not have role memberships';
  END IF;
END
$$;

CREATE POLICY agent_root_budget_wait_discovery_select ON public.agent_root_budget_waits
  FOR SELECT TO applymate_root_wait_discovery_owner USING (TRUE);
GRANT SELECT ("id", "userId", "sessionId", "turnId", "rootTaskId", "stepId", "status", "suspendedAt", "consumedAt")
  ON public.agent_root_budget_waits TO applymate_root_wait_discovery_owner;
GRANT USAGE ON SCHEMA public TO applymate_root_wait_discovery_owner;
GRANT applymate_root_wait_discovery_owner TO CURRENT_USER;
CREATE SCHEMA root_wait_discovery AUTHORIZATION applymate_root_wait_discovery_owner;
REVOKE ALL ON SCHEMA root_wait_discovery FROM PUBLIC;
SET ROLE applymate_root_wait_discovery_owner;
GRANT USAGE ON SCHEMA root_wait_discovery TO applymate_root_wait_discovery_login;

CREATE TABLE root_wait_discovery.scan_state (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  protocol_version INTEGER NOT NULL CHECK (protocol_version = 1),
  after_turn_id TEXT,
  after_wait_id TEXT,
  cycle_max_turn_id TEXT,
  cycle_max_wait_id TEXT,
  pending_turn_id TEXT,
  pending_wait_id TEXT,
  pending_cycle_max_turn_id TEXT,
  pending_cycle_max_wait_id TEXT,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  CONSTRAINT root_wait_discovery_cursor_pair_check CHECK ((after_turn_id IS NULL) = (after_wait_id IS NULL)),
  CONSTRAINT root_wait_discovery_cycle_max_pair_check CHECK ((cycle_max_turn_id IS NULL) = (cycle_max_wait_id IS NULL)),
  CONSTRAINT root_wait_discovery_cursor_cycle_check CHECK ((after_turn_id IS NULL) = (cycle_max_turn_id IS NULL)
    OR (after_turn_id COLLATE "C", after_wait_id COLLATE "C") <= (cycle_max_turn_id COLLATE "C", cycle_max_wait_id COLLATE "C")),
  CONSTRAINT root_wait_discovery_pending_pair_check CHECK ((pending_turn_id IS NULL) = (pending_wait_id IS NULL)),
  CONSTRAINT root_wait_discovery_pending_cycle_max_pair_check CHECK ((pending_cycle_max_turn_id IS NULL) = (pending_cycle_max_wait_id IS NULL)),
  CONSTRAINT root_wait_discovery_pending_cursor_cycle_check CHECK ((pending_turn_id IS NULL) = (pending_cycle_max_turn_id IS NULL)
    OR (pending_turn_id COLLATE "C", pending_wait_id COLLATE "C") <= (pending_cycle_max_turn_id COLLATE "C", pending_cycle_max_wait_id COLLATE "C")),
  CONSTRAINT root_wait_discovery_lease_pair_check CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CONSTRAINT root_wait_discovery_pending_lease_check CHECK (lease_token IS NOT NULL OR
    (pending_turn_id IS NULL AND pending_wait_id IS NULL AND pending_cycle_max_turn_id IS NULL AND pending_cycle_max_wait_id IS NULL))
);
INSERT INTO root_wait_discovery.scan_state (id, protocol_version) VALUES (TRUE, 1);
ALTER TABLE root_wait_discovery.scan_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.scan_state FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_state_owner_only ON root_wait_discovery.scan_state
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
REVOKE ALL ON root_wait_discovery.scan_state FROM PUBLIC, applymate_root_wait_discovery_login;

CREATE FUNCTION root_wait_discovery.claim_page(p_limit INTEGER)
RETURNS TABLE("status" TEXT, "leaseToken" UUID, "waitId" TEXT, "userId" TEXT, "sessionId" TEXT, "turnId" TEXT, "rootTaskId" TEXT, "stepId" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_after_turn TEXT;
  v_after_wait TEXT;
  v_cycle_max_turn TEXT;
  v_cycle_max_wait TEXT;
  v_pending_cycle_max_turn TEXT;
  v_pending_cycle_max_wait TEXT;
  v_existing_pending_turn TEXT;
  v_existing_pending_wait TEXT;
  v_existing_pending_cycle_max_turn TEXT;
  v_existing_pending_cycle_max_wait TEXT;
  v_protocol INTEGER;
  v_prior_token UUID;
  v_prior_expiry TIMESTAMPTZ;
  v_pending_turn TEXT;
  v_pending_wait TEXT;
  v_now TIMESTAMPTZ;
  v_token UUID;
  v_count INTEGER := 0;
  v_row RECORD;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'Root Wait discovery page limit invalid' USING ERRCODE = '22023';
  END IF;
  SELECT state.protocol_version, state.after_turn_id, state.after_wait_id, state.cycle_max_turn_id, state.cycle_max_wait_id,
    state.pending_turn_id, state.pending_wait_id, state.pending_cycle_max_turn_id, state.pending_cycle_max_wait_id,
    state.lease_token, state.lease_expires_at
    INTO v_protocol, v_after_turn, v_after_wait, v_cycle_max_turn, v_cycle_max_wait,
      v_existing_pending_turn, v_existing_pending_wait, v_existing_pending_cycle_max_turn, v_existing_pending_cycle_max_wait,
      v_prior_token, v_prior_expiry
    FROM root_wait_discovery.scan_state AS state WHERE state.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Root Wait discovery state missing'; END IF;
  IF v_protocol <> 1 OR ((v_after_turn IS NULL) <> (v_after_wait IS NULL))
    OR ((v_cycle_max_turn IS NULL) <> (v_cycle_max_wait IS NULL))
    OR ((v_after_turn IS NULL) <> (v_cycle_max_turn IS NULL))
    OR (v_after_turn IS NOT NULL AND (v_after_turn COLLATE "C", v_after_wait COLLATE "C") > (v_cycle_max_turn COLLATE "C", v_cycle_max_wait COLLATE "C"))
    OR ((v_existing_pending_turn IS NULL) <> (v_existing_pending_wait IS NULL))
    OR ((v_existing_pending_cycle_max_turn IS NULL) <> (v_existing_pending_cycle_max_wait IS NULL))
    OR ((v_existing_pending_turn IS NULL) <> (v_existing_pending_cycle_max_turn IS NULL))
    OR (v_existing_pending_turn IS NOT NULL AND (v_existing_pending_turn COLLATE "C", v_existing_pending_wait COLLATE "C")
      > (v_existing_pending_cycle_max_turn COLLATE "C", v_existing_pending_cycle_max_wait COLLATE "C"))
    OR (v_prior_token IS NULL AND (v_existing_pending_turn IS NOT NULL OR v_existing_pending_cycle_max_turn IS NOT NULL))
    OR ((v_prior_token IS NULL) <> (v_prior_expiry IS NULL)) THEN
    RAISE EXCEPTION 'Root Wait discovery state invalid' USING ERRCODE = '55000';
  END IF;
  v_now := pg_catalog.clock_timestamp();
  IF v_prior_token IS NOT NULL AND v_prior_expiry > v_now THEN
    RETURN QUERY SELECT 'busy'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;
  v_token := pg_catalog.gen_random_uuid();
  v_pending_turn := v_after_turn;
  v_pending_wait := v_after_wait;
  v_pending_cycle_max_turn := v_cycle_max_turn;
  v_pending_cycle_max_wait := v_cycle_max_wait;
  IF v_cycle_max_turn IS NULL THEN
    SELECT wait."turnId", wait."id" INTO v_cycle_max_turn, v_cycle_max_wait
      FROM public.agent_root_budget_waits AS wait
      WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
        AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
      ORDER BY wait."turnId" COLLATE "C" DESC, wait."id" COLLATE "C" DESC LIMIT 1;
    IF FOUND THEN
      v_pending_cycle_max_turn := v_cycle_max_turn;
      v_pending_cycle_max_wait := v_cycle_max_wait;
    END IF;
  END IF;
  FOR v_row IN
    SELECT wait."id", wait."userId", wait."sessionId", wait."turnId", wait."rootTaskId", wait."stepId"
      FROM public.agent_root_budget_waits AS wait
      WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
        AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
        AND v_pending_cycle_max_turn IS NOT NULL
        AND (wait."turnId" COLLATE "C", wait."id" COLLATE "C") <= (v_pending_cycle_max_turn COLLATE "C", v_pending_cycle_max_wait COLLATE "C")
        AND (v_after_turn IS NULL OR (wait."turnId" COLLATE "C", wait."id" COLLATE "C") > (v_after_turn COLLATE "C", v_after_wait COLLATE "C"))
      ORDER BY wait."turnId" COLLATE "C", wait."id" COLLATE "C" LIMIT p_limit
  LOOP
    v_count := v_count + 1;
    v_pending_turn := v_row."turnId";
    v_pending_wait := v_row."id";
    RETURN QUERY SELECT 'claimed'::TEXT, v_token, v_row."id", v_row."userId", v_row."sessionId", v_row."turnId", v_row."rootTaskId", v_row."stepId";
  END LOOP;
  IF v_count = 0 THEN
    v_pending_turn := NULL;
    v_pending_wait := NULL;
    v_pending_cycle_max_turn := NULL;
    v_pending_cycle_max_wait := NULL;
  END IF;
  UPDATE root_wait_discovery.scan_state AS state SET pending_turn_id = v_pending_turn, pending_wait_id = v_pending_wait,
    pending_cycle_max_turn_id = v_pending_cycle_max_turn, pending_cycle_max_wait_id = v_pending_cycle_max_wait,
    lease_token = v_token, lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
  IF v_count = 0 THEN
    RETURN QUERY SELECT 'empty'::TEXT, v_token, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
  END IF;
END
$function$;

CREATE FUNCTION root_wait_discovery.renew_page(p_token UUID)
RETURNS BOOLEAN
LANGUAGE SQL SECURITY DEFINER SET search_path = pg_catalog
AS $function$
  UPDATE root_wait_discovery.scan_state AS state
    SET lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds'
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token
      AND state.lease_expires_at > pg_catalog.clock_timestamp()
  RETURNING TRUE
$function$;

CREATE FUNCTION root_wait_discovery.ack_page(p_token UUID)
RETURNS BOOLEAN
LANGUAGE SQL SECURITY DEFINER SET search_path = pg_catalog
AS $function$
  UPDATE root_wait_discovery.scan_state AS state
    SET after_turn_id = state.pending_turn_id, after_wait_id = state.pending_wait_id,
      cycle_max_turn_id = state.pending_cycle_max_turn_id, cycle_max_wait_id = state.pending_cycle_max_wait_id,
      pending_turn_id = NULL, pending_wait_id = NULL, pending_cycle_max_turn_id = NULL, pending_cycle_max_wait_id = NULL,
      lease_token = NULL, lease_expires_at = NULL
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token
      AND state.lease_expires_at > pg_catalog.clock_timestamp()
  RETURNING TRUE
$function$;

REVOKE ALL ON FUNCTION root_wait_discovery.claim_page(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.renew_page(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.ack_page(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION root_wait_discovery.claim_page(INTEGER) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.renew_page(UUID) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.ack_page(UUID) TO applymate_root_wait_discovery_login;

ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON TABLES FROM PUBLIC;
RESET ROLE;
REVOKE applymate_root_wait_discovery_owner FROM CURRENT_USER;
