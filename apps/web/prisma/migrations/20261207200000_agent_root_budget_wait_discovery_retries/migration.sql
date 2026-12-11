GRANT SELECT ("protocolVersion") ON public.agent_root_budget_waits TO applymate_root_wait_discovery_owner;
GRANT applymate_root_wait_discovery_owner TO CURRENT_USER;
SET ROLE applymate_root_wait_discovery_owner;

ALTER TABLE root_wait_discovery.scan_state ADD COLUMN pending_page_id UUID;
ALTER TABLE root_wait_discovery.scan_state ADD COLUMN pending_capacity_limited BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_pending_page_lease_check
  CHECK ((pending_page_id IS NULL) = (lease_token IS NULL));
ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_capacity_page_check
  CHECK (NOT pending_capacity_limited OR pending_page_id IS NOT NULL);

CREATE TABLE root_wait_discovery.pending_candidates (
  page_id UUID NOT NULL,
  ordinal SMALLINT NOT NULL CHECK (ordinal BETWEEN 1 AND 100),
  delivery TEXT NOT NULL CHECK (delivery IN ('fresh', 'retry')),
  wait_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  root_task_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (disposition IN ('pending', 'completed', 'deferred')),
  PRIMARY KEY (page_id, wait_id),
  UNIQUE (page_id, ordinal)
);
ALTER TABLE root_wait_discovery.pending_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.pending_candidates FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_pending_owner_only ON root_wait_discovery.pending_candidates
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
REVOKE ALL ON root_wait_discovery.pending_candidates FROM PUBLIC, applymate_root_wait_discovery_login;

CREATE TABLE root_wait_discovery.retry_queue (
  wait_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  root_task_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  failure_category TEXT NOT NULL CHECK (failure_category IN ('resolver_error', 'resolver_uncertain', 'unsupported_protocol')),
  attempt_count SMALLINT NOT NULL CHECK (attempt_count BETWEEN 1 AND 16),
  created_at TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_deferred_page_id UUID NOT NULL
);
CREATE INDEX root_wait_discovery_retry_due_idx
  ON root_wait_discovery.retry_queue (created_at, next_attempt_at, wait_id COLLATE "C");
ALTER TABLE root_wait_discovery.retry_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.retry_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_retry_owner_only ON root_wait_discovery.retry_queue
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
REVOKE ALL ON root_wait_discovery.retry_queue FROM PUBLIC, applymate_root_wait_discovery_login;

DROP FUNCTION root_wait_discovery.claim_page(INTEGER);
CREATE FUNCTION root_wait_discovery.claim_page(p_limit INTEGER)
RETURNS TABLE("status" TEXT, "capacityLimited" BOOLEAN, "leaseToken" UUID, "delivery" TEXT, "protocolVersion" INTEGER,
  "waitId" TEXT, "userId" TEXT, "sessionId" TEXT, "turnId" TEXT, "rootTaskId" TEXT, "stepId" TEXT)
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
  v_existing_page UUID;
  v_existing_capacity_limited BOOLEAN;
  v_protocol INTEGER;
  v_prior_token UUID;
  v_prior_expiry TIMESTAMPTZ;
  v_pending_turn TEXT;
  v_pending_wait TEXT;
  v_now TIMESTAMPTZ;
  v_token UUID;
  v_page UUID;
  v_retry_limit INTEGER;
  v_retry_count INTEGER := 0;
  v_retry_queue_count INTEGER := 0;
  v_fresh_available INTEGER := 0;
  v_fresh_limit INTEGER := 0;
  v_capacity_limited BOOLEAN := FALSE;
  v_fresh_count INTEGER := 0;
  v_ordinal INTEGER := 0;
  v_row RECORD;
BEGIN
  IF p_limit IS NULL OR p_limit < 2 OR p_limit > 100 THEN
    RAISE EXCEPTION 'Root Wait discovery page limit invalid' USING ERRCODE = '22023';
  END IF;
  SELECT state.protocol_version, state.after_turn_id, state.after_wait_id, state.cycle_max_turn_id, state.cycle_max_wait_id,
    state.pending_turn_id, state.pending_wait_id, state.pending_cycle_max_turn_id, state.pending_cycle_max_wait_id,
    state.pending_page_id, state.pending_capacity_limited, state.lease_token, state.lease_expires_at
    INTO v_protocol, v_after_turn, v_after_wait, v_cycle_max_turn, v_cycle_max_wait,
      v_existing_pending_turn, v_existing_pending_wait, v_existing_pending_cycle_max_turn, v_existing_pending_cycle_max_wait,
      v_existing_page, v_existing_capacity_limited, v_prior_token, v_prior_expiry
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
    OR (v_prior_token IS NULL AND (v_existing_pending_turn IS NOT NULL OR v_existing_pending_cycle_max_turn IS NOT NULL
      OR v_existing_page IS NOT NULL OR v_existing_capacity_limited))
    OR (v_existing_capacity_limited AND v_existing_page IS NULL)
    OR ((v_prior_token IS NULL) <> (v_prior_expiry IS NULL))
    OR (v_existing_page IS NULL AND EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates))
    OR (v_existing_page IS NOT NULL AND EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id <> v_existing_page))
    OR (v_existing_page IS NOT NULL AND (SELECT pg_catalog.count(*) FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id = v_existing_page) > 100)
    OR (SELECT pg_catalog.count(*) FROM root_wait_discovery.retry_queue) > 10000 THEN
    RAISE EXCEPTION 'Root Wait discovery state invalid' USING ERRCODE = '55000';
  END IF;
  v_now := pg_catalog.clock_timestamp();
  IF v_prior_token IS NOT NULL AND v_prior_expiry > v_now THEN
    RETURN QUERY SELECT 'busy'::TEXT, FALSE, NULL::UUID, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TEXT, NULL::TEXT,
      NULL::TEXT, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;
  v_token := pg_catalog.gen_random_uuid();
  IF v_existing_page IS NOT NULL THEN
    UPDATE root_wait_discovery.scan_state AS state
      SET lease_token = v_token, lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
    IF EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id = v_existing_page AND candidate.disposition = 'pending') THEN
      RETURN QUERY SELECT 'claimed'::TEXT, v_existing_capacity_limited, v_token, candidate.delivery, candidate.protocol_version, candidate.wait_id,
        candidate.user_id, candidate.session_id, candidate.turn_id, candidate.root_task_id, candidate.step_id
        FROM root_wait_discovery.pending_candidates AS candidate
        WHERE candidate.page_id = v_existing_page AND candidate.disposition = 'pending' ORDER BY candidate.ordinal;
    ELSE
      RETURN QUERY SELECT 'claimed'::TEXT, v_existing_capacity_limited, v_token, NULL::TEXT, NULL::INTEGER, NULL::TEXT,
        NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
    END IF;
    RETURN;
  END IF;

  v_page := pg_catalog.gen_random_uuid();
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

  v_retry_limit := LEAST(5, GREATEST(1, p_limit / 4));
  WITH due AS (
    SELECT retry.* FROM root_wait_discovery.retry_queue AS retry
      WHERE retry.next_attempt_at <= v_now
      ORDER BY retry.created_at, retry.next_attempt_at, retry.wait_id COLLATE "C"
      LIMIT v_retry_limit
  )
  INSERT INTO root_wait_discovery.pending_candidates
    (page_id, ordinal, delivery, wait_id, user_id, session_id, turn_id, root_task_id, step_id, protocol_version)
  SELECT v_page, row_number() OVER (ORDER BY due.created_at, due.next_attempt_at, due.wait_id COLLATE "C")::SMALLINT,
    'retry', due.wait_id, due.user_id, due.session_id, due.turn_id, due.root_task_id, due.step_id, due.protocol_version FROM due;
  GET DIAGNOSTICS v_retry_count = ROW_COUNT;
  v_ordinal := v_retry_count;
  SELECT pg_catalog.count(*) INTO v_retry_queue_count FROM root_wait_discovery.retry_queue;
  IF p_limit > v_retry_count THEN
    SELECT pg_catalog.count(*) INTO v_fresh_available FROM (
      SELECT wait."id" FROM public.agent_root_budget_waits AS wait
        WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
          AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
          AND v_pending_cycle_max_turn IS NOT NULL
          AND (wait."turnId" COLLATE "C", wait."id" COLLATE "C") <= (v_pending_cycle_max_turn COLLATE "C", v_pending_cycle_max_wait COLLATE "C")
          AND (v_after_turn IS NULL OR (wait."turnId" COLLATE "C", wait."id" COLLATE "C") > (v_after_turn COLLATE "C", v_after_wait COLLATE "C"))
          AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = wait."id")
        ORDER BY wait."turnId" COLLATE "C", wait."id" COLLATE "C" LIMIT (p_limit - v_retry_count)
    ) AS eligible;
  END IF;
  v_fresh_limit := LEAST(p_limit - v_retry_count, GREATEST(0, 10000 - v_retry_queue_count));
  v_capacity_limited := v_fresh_available > v_fresh_limit;

  FOR v_row IN
    SELECT wait."id", wait."userId", wait."sessionId", wait."turnId", wait."rootTaskId", wait."stepId", wait."protocolVersion"
      FROM public.agent_root_budget_waits AS wait
      WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
        AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
        AND v_pending_cycle_max_turn IS NOT NULL
        AND (wait."turnId" COLLATE "C", wait."id" COLLATE "C") <= (v_pending_cycle_max_turn COLLATE "C", v_pending_cycle_max_wait COLLATE "C")
        AND (v_after_turn IS NULL OR (wait."turnId" COLLATE "C", wait."id" COLLATE "C") > (v_after_turn COLLATE "C", v_after_wait COLLATE "C"))
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = wait."id")
      ORDER BY wait."turnId" COLLATE "C", wait."id" COLLATE "C" LIMIT v_fresh_limit
  LOOP
    v_ordinal := v_ordinal + 1;
    v_fresh_count := v_fresh_count + 1;
    v_pending_turn := v_row."turnId";
    v_pending_wait := v_row."id";
    INSERT INTO root_wait_discovery.pending_candidates
      (page_id, ordinal, delivery, wait_id, user_id, session_id, turn_id, root_task_id, step_id, protocol_version)
    VALUES (v_page, v_ordinal, 'fresh', v_row."id", v_row."userId", v_row."sessionId", v_row."turnId",
      v_row."rootTaskId", v_row."stepId", v_row."protocolVersion");
  END LOOP;
  IF v_fresh_count = 0 THEN
    v_pending_turn := NULL;
    v_pending_wait := NULL;
    v_pending_cycle_max_turn := NULL;
    v_pending_cycle_max_wait := NULL;
  END IF;
  UPDATE root_wait_discovery.scan_state AS state SET pending_turn_id = v_pending_turn, pending_wait_id = v_pending_wait,
    pending_cycle_max_turn_id = v_pending_cycle_max_turn, pending_cycle_max_wait_id = v_pending_cycle_max_wait,
    pending_page_id = v_page, pending_capacity_limited = v_capacity_limited,
    lease_token = v_token, lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
  IF v_retry_count + v_fresh_count = 0 THEN
    RETURN QUERY SELECT 'empty'::TEXT, v_capacity_limited, v_token, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TEXT,
      NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
  ELSE
    RETURN QUERY SELECT 'claimed'::TEXT, v_capacity_limited, v_token, candidate.delivery, candidate.protocol_version, candidate.wait_id,
      candidate.user_id, candidate.session_id, candidate.turn_id, candidate.root_task_id, candidate.step_id
      FROM root_wait_discovery.pending_candidates AS candidate WHERE candidate.page_id = v_page ORDER BY candidate.ordinal;
  END IF;
END
$function$;

CREATE OR REPLACE FUNCTION root_wait_discovery.renew_page(p_token UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_expiry TIMESTAMPTZ;
BEGIN
  SELECT state.lease_expires_at INTO v_expiry FROM root_wait_discovery.scan_state AS state
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR v_expiry <= pg_catalog.clock_timestamp() THEN RETURN FALSE; END IF;
  UPDATE root_wait_discovery.scan_state AS state
    SET lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
  RETURN FOUND;
END
$function$;

CREATE OR REPLACE FUNCTION root_wait_discovery.ack_page(p_token UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_page UUID;
  v_expiry TIMESTAMPTZ;
BEGIN
  SELECT state.pending_page_id, state.lease_expires_at INTO v_page, v_expiry FROM root_wait_discovery.scan_state AS state
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR v_page IS NULL OR v_expiry <= pg_catalog.clock_timestamp()
    OR EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id = v_page AND candidate.disposition NOT IN ('completed', 'deferred'))
    OR EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id = v_page AND candidate.disposition = 'deferred'
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = candidate.wait_id
          AND retry.user_id = candidate.user_id AND retry.session_id = candidate.session_id AND retry.turn_id = candidate.turn_id
          AND retry.root_task_id = candidate.root_task_id AND retry.step_id = candidate.step_id
          AND retry.protocol_version = candidate.protocol_version AND retry.last_deferred_page_id = v_page))
    OR EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      JOIN root_wait_discovery.retry_queue AS retry ON retry.wait_id = candidate.wait_id
      WHERE candidate.page_id = v_page AND candidate.disposition = 'completed') THEN
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.scan_state AS state
    SET after_turn_id = state.pending_turn_id, after_wait_id = state.pending_wait_id,
      cycle_max_turn_id = state.pending_cycle_max_turn_id, cycle_max_wait_id = state.pending_cycle_max_wait_id,
      pending_turn_id = NULL, pending_wait_id = NULL, pending_cycle_max_turn_id = NULL, pending_cycle_max_wait_id = NULL,
      pending_page_id = NULL, pending_capacity_limited = FALSE, lease_token = NULL, lease_expires_at = NULL WHERE state.id;
  DELETE FROM root_wait_discovery.pending_candidates AS candidate WHERE candidate.page_id = v_page;
  RETURN TRUE;
END
$function$;

CREATE FUNCTION root_wait_discovery.complete_candidate(p_token UUID, p_wait_id TEXT, p_user_id TEXT, p_session_id TEXT,
  p_turn_id TEXT, p_root_task_id TEXT, p_step_id TEXT, p_protocol_version INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_page UUID;
  v_expiry TIMESTAMPTZ;
  v_delivery TEXT;
  v_disposition TEXT;
  v_retry root_wait_discovery.retry_queue%ROWTYPE;
BEGIN
  SELECT state.pending_page_id, state.lease_expires_at INTO v_page, v_expiry FROM root_wait_discovery.scan_state AS state
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR v_page IS NULL OR v_expiry <= pg_catalog.clock_timestamp() OR p_protocol_version <> 1 THEN RETURN FALSE; END IF;
  SELECT candidate.delivery, candidate.disposition INTO v_delivery, v_disposition
    FROM root_wait_discovery.pending_candidates AS candidate
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.user_id = p_user_id
      AND candidate.session_id = p_session_id AND candidate.turn_id = p_turn_id AND candidate.root_task_id = p_root_task_id
      AND candidate.step_id = p_step_id AND candidate.protocol_version = p_protocol_version FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  IF v_disposition <> 'pending' THEN RETURN v_disposition = 'completed'; END IF;
  SELECT retry.* INTO v_retry FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = p_wait_id FOR UPDATE;
  IF FOUND THEN
    IF v_retry.user_id <> p_user_id OR v_retry.session_id <> p_session_id OR v_retry.turn_id <> p_turn_id
      OR v_retry.root_task_id <> p_root_task_id OR v_retry.step_id <> p_step_id OR v_retry.protocol_version <> p_protocol_version THEN
      RETURN FALSE;
    END IF;
    DELETE FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = p_wait_id;
  ELSIF v_delivery = 'retry' THEN
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.pending_candidates AS candidate SET disposition = 'completed'
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id;
  RETURN FOUND;
END
$function$;

CREATE FUNCTION root_wait_discovery.defer_candidate(p_token UUID, p_wait_id TEXT, p_user_id TEXT, p_session_id TEXT,
  p_turn_id TEXT, p_root_task_id TEXT, p_step_id TEXT, p_protocol_version INTEGER, p_failure_category TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_page UUID;
  v_expiry TIMESTAMPTZ;
  v_delivery TEXT;
  v_disposition TEXT;
  v_retry root_wait_discovery.retry_queue%ROWTYPE;
  v_now TIMESTAMPTZ;
  v_attempts SMALLINT;
BEGIN
  IF p_failure_category NOT IN ('resolver_error', 'resolver_uncertain', 'unsupported_protocol') OR p_protocol_version IS NULL THEN RETURN FALSE; END IF;
  SELECT state.pending_page_id, state.lease_expires_at INTO v_page, v_expiry FROM root_wait_discovery.scan_state AS state
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR v_page IS NULL OR v_expiry <= pg_catalog.clock_timestamp() THEN RETURN FALSE; END IF;
  v_now := pg_catalog.clock_timestamp();
  SELECT candidate.delivery, candidate.disposition INTO v_delivery, v_disposition
    FROM root_wait_discovery.pending_candidates AS candidate
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.user_id = p_user_id
      AND candidate.session_id = p_session_id AND candidate.turn_id = p_turn_id AND candidate.root_task_id = p_root_task_id
      AND candidate.step_id = p_step_id AND candidate.protocol_version = p_protocol_version FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  SELECT retry.* INTO v_retry FROM root_wait_discovery.retry_queue AS retry WHERE retry.wait_id = p_wait_id FOR UPDATE;
  IF v_disposition = 'deferred' THEN
    RETURN FOUND AND v_retry.user_id = p_user_id AND v_retry.session_id = p_session_id AND v_retry.turn_id = p_turn_id
      AND v_retry.root_task_id = p_root_task_id AND v_retry.step_id = p_step_id AND v_retry.protocol_version = p_protocol_version
      AND v_retry.last_deferred_page_id = v_page;
  END IF;
  IF v_disposition <> 'pending' THEN RETURN FALSE; END IF;
  IF v_delivery = 'fresh' AND NOT FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM root_wait_discovery.retry_queue) >= 10000 THEN RETURN FALSE; END IF;
    v_attempts := 1;
    INSERT INTO root_wait_discovery.retry_queue
      (wait_id, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category,
        attempt_count, created_at, next_attempt_at, last_deferred_page_id)
    VALUES (p_wait_id, p_user_id, p_session_id, p_turn_id, p_root_task_id, p_step_id, p_protocol_version,
      p_failure_category, v_attempts, v_now, v_now + INTERVAL '1 millisecond' * (1000 * (1 << v_attempts)), v_page);
  ELSIF v_delivery = 'fresh' AND FOUND THEN
    RETURN FALSE;
  ELSIF v_delivery = 'retry' AND FOUND THEN
    IF v_retry.user_id <> p_user_id OR v_retry.session_id <> p_session_id OR v_retry.turn_id <> p_turn_id
      OR v_retry.root_task_id <> p_root_task_id OR v_retry.step_id <> p_step_id OR v_retry.protocol_version <> p_protocol_version THEN RETURN FALSE; END IF;
    IF v_retry.last_deferred_page_id <> v_page THEN
      v_attempts := LEAST(16, v_retry.attempt_count + 1);
      UPDATE root_wait_discovery.retry_queue AS retry SET failure_category = p_failure_category, attempt_count = v_attempts,
        next_attempt_at = v_now + INTERVAL '1 millisecond' * LEAST(300000, 1000 * (1 << LEAST(8, v_attempts))),
        last_deferred_page_id = v_page WHERE retry.wait_id = p_wait_id;
    END IF;
  ELSE
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.pending_candidates AS candidate SET disposition = 'deferred'
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id;
  RETURN FOUND;
END
$function$;

REVOKE ALL ON FUNCTION root_wait_discovery.claim_page(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.renew_page(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.ack_page(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.complete_candidate(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.defer_candidate(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION root_wait_discovery.claim_page(INTEGER) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.renew_page(UUID) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.ack_page(UUID) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.complete_candidate(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.defer_candidate(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) TO applymate_root_wait_discovery_login;

ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON TABLES FROM PUBLIC;
RESET ROLE;
REVOKE applymate_root_wait_discovery_owner FROM CURRENT_USER;
