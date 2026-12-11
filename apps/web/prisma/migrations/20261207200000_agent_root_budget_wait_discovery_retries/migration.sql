BEGIN;
GRANT SELECT ("protocolVersion") ON public.agent_root_budget_waits TO applymate_root_wait_discovery_owner;
GRANT applymate_root_wait_discovery_owner TO CURRENT_USER;
LOCK TABLE public.agent_root_budget_waits IN SHARE ROW EXCLUSIVE MODE;
GRANT TRIGGER ON public.agent_root_budget_waits TO applymate_root_wait_discovery_owner;
SET ROLE applymate_root_wait_discovery_owner;

ALTER TABLE root_wait_discovery.scan_state
  DROP CONSTRAINT root_wait_discovery_cursor_pair_check,
  DROP CONSTRAINT root_wait_discovery_cycle_max_pair_check,
  DROP CONSTRAINT root_wait_discovery_cursor_cycle_check,
  DROP CONSTRAINT root_wait_discovery_pending_pair_check,
  DROP CONSTRAINT root_wait_discovery_pending_cycle_max_pair_check,
  DROP CONSTRAINT root_wait_discovery_pending_cursor_cycle_check,
  DROP CONSTRAINT root_wait_discovery_pending_lease_check,
  DROP COLUMN after_turn_id,
  DROP COLUMN after_wait_id,
  DROP COLUMN cycle_max_turn_id,
  DROP COLUMN cycle_max_wait_id,
  DROP COLUMN pending_turn_id,
  DROP COLUMN pending_wait_id,
  DROP COLUMN pending_cycle_max_turn_id,
  DROP COLUMN pending_cycle_max_wait_id,
  ADD COLUMN after_sequence BIGINT,
  ADD COLUMN cycle_max_sequence BIGINT,
  ADD COLUMN pending_sequence BIGINT,
  ADD COLUMN pending_cycle_max_sequence BIGINT;
ALTER TABLE root_wait_discovery.scan_state
  ADD CONSTRAINT root_wait_discovery_cursor_cycle_check
    CHECK ((after_sequence IS NULL) = (cycle_max_sequence IS NULL)
      AND (after_sequence IS NULL OR after_sequence <= cycle_max_sequence)),
  ADD CONSTRAINT root_wait_discovery_pending_cursor_cycle_check
    CHECK ((pending_sequence IS NULL) = (pending_cycle_max_sequence IS NULL)
      AND (pending_sequence IS NULL OR pending_sequence <= pending_cycle_max_sequence)),
  ADD CONSTRAINT root_wait_discovery_pending_lease_check
    CHECK (lease_token IS NOT NULL OR (pending_sequence IS NULL AND pending_cycle_max_sequence IS NULL));

ALTER TABLE root_wait_discovery.scan_state ADD COLUMN pending_page_id UUID;
ALTER TABLE root_wait_discovery.scan_state ADD COLUMN pending_capacity_limited BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_pending_page_lease_check
  CHECK ((pending_page_id IS NULL) = (lease_token IS NULL));
ALTER TABLE root_wait_discovery.scan_state ADD CONSTRAINT root_wait_discovery_capacity_page_check
  CHECK (NOT pending_capacity_limited OR pending_page_id IS NOT NULL);

CREATE SEQUENCE root_wait_discovery.wait_discovery_sequence AS BIGINT START WITH 1 INCREMENT BY 1 NO CYCLE;
REVOKE ALL ON SEQUENCE root_wait_discovery.wait_discovery_sequence
  FROM PUBLIC, applymate_root_wait_discovery_login, applymate_candidate;
CREATE TABLE root_wait_discovery.wait_sequences (
  wait_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  discovery_sequence BIGINT NOT NULL UNIQUE CHECK (discovery_sequence > 0)
);
ALTER TABLE root_wait_discovery.wait_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.wait_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_wait_sequence_owner_only ON root_wait_discovery.wait_sequences
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY root_wait_discovery_wait_sequence_candidate_read ON root_wait_discovery.wait_sequences
  FOR SELECT TO applymate_candidate
  USING (user_id = NULLIF(current_setting('app.user_id', true), ''));
GRANT USAGE ON SCHEMA root_wait_discovery TO applymate_candidate;
GRANT SELECT ON root_wait_discovery.wait_sequences TO applymate_candidate;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON root_wait_discovery.wait_sequences
  FROM PUBLIC, applymate_root_wait_discovery_login, applymate_candidate;

INSERT INTO root_wait_discovery.wait_sequences (wait_id, user_id, discovery_sequence)
  SELECT wait."id", wait."userId", row_number() OVER (ORDER BY wait."id" COLLATE "C")
  FROM public.agent_root_budget_waits AS wait;
SELECT pg_catalog.setval('root_wait_discovery.wait_discovery_sequence'::regclass,
  COALESCE((SELECT max(discovery_sequence) FROM root_wait_discovery.wait_sequences), 1),
  EXISTS (SELECT 1 FROM root_wait_discovery.wait_sequences));

CREATE FUNCTION root_wait_discovery.assign_wait_discovery_sequence()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM state.id FROM root_wait_discovery.scan_state AS state WHERE state.id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Root Wait discovery state missing'; END IF;
    INSERT INTO root_wait_discovery.wait_sequences (wait_id, user_id, discovery_sequence)
      VALUES (NEW."id", NEW."userId", pg_catalog.nextval('root_wait_discovery.wait_discovery_sequence'::regclass));
    RETURN NEW;
  END IF;
  DELETE FROM root_wait_discovery.wait_sequences AS sequence
    WHERE sequence.wait_id = OLD."id" AND sequence.user_id = OLD."userId";
  IF NOT FOUND THEN RAISE EXCEPTION 'Root Wait discovery sequence identity missing'; END IF;
  RETURN OLD;
END
$function$;
REVOKE ALL ON FUNCTION root_wait_discovery.assign_wait_discovery_sequence() FROM PUBLIC, applymate_root_wait_discovery_login, applymate_candidate;
CREATE TRIGGER root_wait_discovery_wait_sequence
  AFTER INSERT OR DELETE ON public.agent_root_budget_waits
  FOR EACH ROW EXECUTE FUNCTION root_wait_discovery.assign_wait_discovery_sequence();

CREATE TABLE root_wait_discovery.pending_candidates (
  page_id UUID NOT NULL,
  ordinal SMALLINT NOT NULL CHECK (ordinal BETWEEN 1 AND 100),
  delivery TEXT NOT NULL CHECK (delivery IN ('fresh', 'retry')),
  wait_id TEXT NOT NULL,
  discovery_sequence BIGINT NOT NULL CHECK (discovery_sequence > 0),
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  root_task_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (disposition IN ('pending', 'completed', 'deferred')),
  PRIMARY KEY (page_id, wait_id, discovery_sequence),
  UNIQUE (page_id, ordinal)
);
ALTER TABLE root_wait_discovery.pending_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.pending_candidates FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_pending_owner_only ON root_wait_discovery.pending_candidates
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
REVOKE ALL ON root_wait_discovery.pending_candidates FROM PUBLIC, applymate_root_wait_discovery_login;

CREATE TABLE root_wait_discovery.retry_queue (
  wait_id TEXT NOT NULL,
  discovery_sequence BIGINT NOT NULL CHECK (discovery_sequence > 0),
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
  last_deferred_page_id UUID NOT NULL,
  PRIMARY KEY (wait_id, discovery_sequence)
);
CREATE INDEX root_wait_discovery_retry_due_idx
  ON root_wait_discovery.retry_queue (created_at, next_attempt_at, wait_id COLLATE "C", discovery_sequence);
ALTER TABLE root_wait_discovery.retry_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE root_wait_discovery.retry_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY root_wait_discovery_retry_owner_only ON root_wait_discovery.retry_queue
  FOR ALL TO applymate_root_wait_discovery_owner USING (TRUE) WITH CHECK (TRUE);
REVOKE ALL ON root_wait_discovery.retry_queue FROM PUBLIC, applymate_root_wait_discovery_login;

DROP FUNCTION root_wait_discovery.claim_page(INTEGER);
CREATE FUNCTION root_wait_discovery.claim_page(p_limit INTEGER)
RETURNS TABLE("status" TEXT, "capacityLimited" BOOLEAN, "leaseToken" UUID, "delivery" TEXT, "protocolVersion" INTEGER,
  "waitId" TEXT, "discoverySequence" TEXT, "userId" TEXT, "sessionId" TEXT, "turnId" TEXT, "rootTaskId" TEXT, "stepId" TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  v_after_sequence BIGINT;
  v_cycle_max_sequence BIGINT;
  v_pending_cycle_max_sequence BIGINT;
  v_existing_pending_sequence BIGINT;
  v_existing_pending_cycle_max_sequence BIGINT;
  v_existing_page UUID;
  v_existing_capacity_limited BOOLEAN;
  v_protocol INTEGER;
  v_prior_token UUID;
  v_prior_expiry TIMESTAMPTZ;
  v_pending_sequence BIGINT;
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
  SELECT state.protocol_version, state.after_sequence, state.cycle_max_sequence, state.pending_sequence,
    state.pending_cycle_max_sequence,
    state.pending_page_id, state.pending_capacity_limited, state.lease_token, state.lease_expires_at
    INTO v_protocol, v_after_sequence, v_cycle_max_sequence, v_existing_pending_sequence,
      v_existing_pending_cycle_max_sequence,
      v_existing_page, v_existing_capacity_limited, v_prior_token, v_prior_expiry
    FROM root_wait_discovery.scan_state AS state WHERE state.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Root Wait discovery state missing'; END IF;
  IF v_protocol <> 1
    OR ((v_after_sequence IS NULL) <> (v_cycle_max_sequence IS NULL))
    OR (v_after_sequence IS NOT NULL AND v_after_sequence > v_cycle_max_sequence)
    OR ((v_existing_pending_sequence IS NULL) <> (v_existing_pending_cycle_max_sequence IS NULL))
    OR (v_existing_pending_sequence IS NOT NULL AND v_existing_pending_sequence > v_existing_pending_cycle_max_sequence)
    OR (v_prior_token IS NULL AND (v_existing_pending_sequence IS NOT NULL OR v_existing_pending_cycle_max_sequence IS NOT NULL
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
    RETURN QUERY SELECT 'busy'::TEXT, FALSE, NULL::UUID, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TEXT,
      NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
    RETURN;
  END IF;
  v_token := pg_catalog.gen_random_uuid();
  IF v_existing_page IS NOT NULL THEN
    UPDATE root_wait_discovery.scan_state AS state
      SET lease_token = v_token, lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
    IF EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      WHERE candidate.page_id = v_existing_page AND candidate.disposition = 'pending') THEN
      RETURN QUERY SELECT 'claimed'::TEXT, v_existing_capacity_limited, v_token, candidate.delivery, candidate.protocol_version,
        candidate.wait_id, candidate.discovery_sequence::TEXT, candidate.user_id, candidate.session_id, candidate.turn_id,
        candidate.root_task_id, candidate.step_id
        FROM root_wait_discovery.pending_candidates AS candidate
        WHERE candidate.page_id = v_existing_page AND candidate.disposition = 'pending' ORDER BY candidate.ordinal;
    ELSE
      RETURN QUERY SELECT 'claimed'::TEXT, v_existing_capacity_limited, v_token, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TEXT,
        NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
    END IF;
    RETURN;
  END IF;

  v_page := pg_catalog.gen_random_uuid();
  v_pending_sequence := v_after_sequence;
  v_pending_cycle_max_sequence := v_cycle_max_sequence;
  IF v_cycle_max_sequence IS NULL THEN
    SELECT max(identity.discovery_sequence) INTO v_cycle_max_sequence
      FROM root_wait_discovery.wait_sequences AS identity;
    v_pending_cycle_max_sequence := v_cycle_max_sequence;
  END IF;

  v_retry_limit := LEAST(5, GREATEST(1, p_limit / 4));
  WITH due AS (
    SELECT retry.* FROM root_wait_discovery.retry_queue AS retry
      WHERE retry.next_attempt_at <= v_now
      ORDER BY retry.created_at, retry.next_attempt_at, retry.wait_id COLLATE "C", retry.discovery_sequence
      LIMIT v_retry_limit
  )
  INSERT INTO root_wait_discovery.pending_candidates
    (page_id, ordinal, delivery, wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version)
  SELECT v_page, row_number() OVER (ORDER BY due.created_at, due.next_attempt_at, due.wait_id COLLATE "C", due.discovery_sequence)::SMALLINT,
    'retry', due.wait_id, due.discovery_sequence, due.user_id, due.session_id, due.turn_id, due.root_task_id, due.step_id, due.protocol_version FROM due;
  GET DIAGNOSTICS v_retry_count = ROW_COUNT;
  v_ordinal := v_retry_count;
  SELECT pg_catalog.count(*) INTO v_retry_queue_count FROM root_wait_discovery.retry_queue;
  IF p_limit > v_retry_count THEN
    SELECT pg_catalog.count(*) INTO v_fresh_available FROM (
      SELECT wait."id" FROM public.agent_root_budget_waits AS wait
        JOIN root_wait_discovery.wait_sequences AS identity ON identity.wait_id = wait."id" AND identity.user_id = wait."userId"
        WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
          AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
          AND v_pending_cycle_max_sequence IS NOT NULL AND identity.discovery_sequence <= v_pending_cycle_max_sequence
          AND (v_after_sequence IS NULL OR identity.discovery_sequence > v_after_sequence)
          AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry
            WHERE retry.wait_id = wait."id" AND retry.discovery_sequence = identity.discovery_sequence)
        ORDER BY identity.discovery_sequence LIMIT (p_limit - v_retry_count)
    ) AS eligible;
  END IF;
  v_fresh_limit := LEAST(p_limit - v_retry_count, GREATEST(0, 10000 - v_retry_queue_count));
  v_capacity_limited := v_fresh_available > v_fresh_limit;

  FOR v_row IN
    SELECT wait."id", identity.discovery_sequence, wait."userId", wait."sessionId", wait."turnId",
      wait."rootTaskId", wait."stepId", wait."protocolVersion"
      FROM public.agent_root_budget_waits AS wait
      JOIN root_wait_discovery.wait_sequences AS identity ON identity.wait_id = wait."id" AND identity.user_id = wait."userId"
      WHERE wait."consumedAt" IS NULL AND wait."suspendedAt" IS NULL
        AND wait."status" IN ('waiting', 'ready', 'timed_out', 'interrupted', 'closed', 'scope_conflict')
        AND v_pending_cycle_max_sequence IS NOT NULL AND identity.discovery_sequence <= v_pending_cycle_max_sequence
        AND (v_after_sequence IS NULL OR identity.discovery_sequence > v_after_sequence)
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry
          WHERE retry.wait_id = wait."id" AND retry.discovery_sequence = identity.discovery_sequence)
      ORDER BY identity.discovery_sequence LIMIT v_fresh_limit
  LOOP
    v_ordinal := v_ordinal + 1;
    v_fresh_count := v_fresh_count + 1;
    v_pending_sequence := v_row.discovery_sequence;
    INSERT INTO root_wait_discovery.pending_candidates
      (page_id, ordinal, delivery, wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version)
    VALUES (v_page, v_ordinal, 'fresh', v_row."id", v_row.discovery_sequence, v_row."userId", v_row."sessionId", v_row."turnId",
      v_row."rootTaskId", v_row."stepId", v_row."protocolVersion");
  END LOOP;
  IF v_fresh_count = 0 THEN
    v_pending_sequence := NULL;
    v_pending_cycle_max_sequence := NULL;
  END IF;
  UPDATE root_wait_discovery.scan_state AS state SET pending_sequence = v_pending_sequence,
    pending_cycle_max_sequence = v_pending_cycle_max_sequence,
    pending_page_id = v_page, pending_capacity_limited = v_capacity_limited,
    lease_token = v_token, lease_expires_at = pg_catalog.clock_timestamp() + INTERVAL '60 seconds' WHERE state.id;
  IF v_retry_count + v_fresh_count = 0 THEN
    RETURN QUERY SELECT 'empty'::TEXT, v_capacity_limited, v_token, NULL::TEXT, NULL::INTEGER, NULL::TEXT, NULL::TEXT,
      NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
  ELSE
    RETURN QUERY SELECT 'claimed'::TEXT, v_capacity_limited, v_token, candidate.delivery, candidate.protocol_version,
      candidate.wait_id, candidate.discovery_sequence::TEXT, candidate.user_id, candidate.session_id, candidate.turn_id,
      candidate.root_task_id, candidate.step_id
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
        AND NOT EXISTS (SELECT 1 FROM root_wait_discovery.retry_queue AS retry
          WHERE retry.wait_id = candidate.wait_id AND retry.discovery_sequence = candidate.discovery_sequence
          AND retry.user_id = candidate.user_id AND retry.session_id = candidate.session_id AND retry.turn_id = candidate.turn_id
          AND retry.root_task_id = candidate.root_task_id AND retry.step_id = candidate.step_id
          AND retry.protocol_version = candidate.protocol_version AND retry.last_deferred_page_id = v_page))
    OR EXISTS (SELECT 1 FROM root_wait_discovery.pending_candidates AS candidate
      JOIN root_wait_discovery.retry_queue AS retry
        ON retry.wait_id = candidate.wait_id AND retry.discovery_sequence = candidate.discovery_sequence
      WHERE candidate.page_id = v_page AND candidate.disposition = 'completed') THEN
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.scan_state AS state
    SET after_sequence = state.pending_sequence, cycle_max_sequence = state.pending_cycle_max_sequence,
      pending_sequence = NULL, pending_cycle_max_sequence = NULL,
      pending_page_id = NULL, pending_capacity_limited = FALSE, lease_token = NULL, lease_expires_at = NULL WHERE state.id;
  DELETE FROM root_wait_discovery.pending_candidates AS candidate WHERE candidate.page_id = v_page;
  RETURN TRUE;
END
$function$;

CREATE FUNCTION root_wait_discovery.complete_candidate(p_token UUID, p_wait_id TEXT, p_discovery_sequence BIGINT, p_user_id TEXT, p_session_id TEXT,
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
  IF NOT FOUND OR v_page IS NULL OR v_expiry <= pg_catalog.clock_timestamp()
    OR p_discovery_sequence IS NULL OR p_discovery_sequence <= 0 OR p_protocol_version <> 1 THEN RETURN FALSE; END IF;
  SELECT candidate.delivery, candidate.disposition INTO v_delivery, v_disposition
    FROM root_wait_discovery.pending_candidates AS candidate
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.discovery_sequence = p_discovery_sequence
      AND candidate.user_id = p_user_id
      AND candidate.session_id = p_session_id AND candidate.turn_id = p_turn_id AND candidate.root_task_id = p_root_task_id
      AND candidate.step_id = p_step_id AND candidate.protocol_version = p_protocol_version FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  IF v_disposition <> 'pending' THEN RETURN v_disposition = 'completed'; END IF;
  SELECT retry.* INTO v_retry FROM root_wait_discovery.retry_queue AS retry
    WHERE retry.wait_id = p_wait_id AND retry.discovery_sequence = p_discovery_sequence FOR UPDATE;
  IF FOUND THEN
    IF v_retry.user_id <> p_user_id OR v_retry.session_id <> p_session_id OR v_retry.turn_id <> p_turn_id
      OR v_retry.root_task_id <> p_root_task_id OR v_retry.step_id <> p_step_id OR v_retry.protocol_version <> p_protocol_version THEN
      RETURN FALSE;
    END IF;
    DELETE FROM root_wait_discovery.retry_queue AS retry
      WHERE retry.wait_id = p_wait_id AND retry.discovery_sequence = p_discovery_sequence;
  ELSIF v_delivery = 'retry' THEN
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.pending_candidates AS candidate SET disposition = 'completed'
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.discovery_sequence = p_discovery_sequence;
  RETURN FOUND;
END
$function$;

CREATE FUNCTION root_wait_discovery.defer_candidate(p_token UUID, p_wait_id TEXT, p_discovery_sequence BIGINT, p_user_id TEXT, p_session_id TEXT,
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
  IF p_failure_category NOT IN ('resolver_error', 'resolver_uncertain', 'unsupported_protocol')
    OR p_discovery_sequence IS NULL OR p_discovery_sequence <= 0 OR p_protocol_version IS NULL THEN RETURN FALSE; END IF;
  SELECT state.pending_page_id, state.lease_expires_at INTO v_page, v_expiry FROM root_wait_discovery.scan_state AS state
    WHERE state.id AND p_token IS NOT NULL AND state.lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR v_page IS NULL OR v_expiry <= pg_catalog.clock_timestamp() THEN RETURN FALSE; END IF;
  v_now := pg_catalog.clock_timestamp();
  SELECT candidate.delivery, candidate.disposition INTO v_delivery, v_disposition
    FROM root_wait_discovery.pending_candidates AS candidate
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.discovery_sequence = p_discovery_sequence
      AND candidate.user_id = p_user_id
      AND candidate.session_id = p_session_id AND candidate.turn_id = p_turn_id AND candidate.root_task_id = p_root_task_id
      AND candidate.step_id = p_step_id AND candidate.protocol_version = p_protocol_version FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  SELECT retry.* INTO v_retry FROM root_wait_discovery.retry_queue AS retry
    WHERE retry.wait_id = p_wait_id AND retry.discovery_sequence = p_discovery_sequence FOR UPDATE;
  IF v_disposition = 'deferred' THEN
    RETURN FOUND AND v_retry.user_id = p_user_id AND v_retry.session_id = p_session_id AND v_retry.turn_id = p_turn_id
      AND v_retry.discovery_sequence = p_discovery_sequence
      AND v_retry.root_task_id = p_root_task_id AND v_retry.step_id = p_step_id AND v_retry.protocol_version = p_protocol_version
      AND v_retry.last_deferred_page_id = v_page;
  END IF;
  IF v_disposition <> 'pending' THEN RETURN FALSE; END IF;
  IF v_delivery = 'fresh' AND NOT FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM root_wait_discovery.retry_queue) >= 10000 THEN RETURN FALSE; END IF;
    v_attempts := 1;
    INSERT INTO root_wait_discovery.retry_queue
      (wait_id, discovery_sequence, user_id, session_id, turn_id, root_task_id, step_id, protocol_version, failure_category,
        attempt_count, created_at, next_attempt_at, last_deferred_page_id)
    VALUES (p_wait_id, p_discovery_sequence, p_user_id, p_session_id, p_turn_id, p_root_task_id, p_step_id, p_protocol_version,
      p_failure_category, v_attempts, v_now, v_now + INTERVAL '1 millisecond' * (1000 * (1 << v_attempts)), v_page);
  ELSIF v_delivery = 'fresh' AND FOUND THEN
    RETURN FALSE;
  ELSIF v_delivery = 'retry' AND FOUND THEN
    IF v_retry.user_id <> p_user_id OR v_retry.session_id <> p_session_id OR v_retry.turn_id <> p_turn_id
      OR v_retry.discovery_sequence <> p_discovery_sequence OR v_retry.root_task_id <> p_root_task_id
      OR v_retry.step_id <> p_step_id OR v_retry.protocol_version <> p_protocol_version THEN RETURN FALSE; END IF;
    IF v_retry.last_deferred_page_id <> v_page THEN
      v_attempts := LEAST(16, v_retry.attempt_count + 1);
      UPDATE root_wait_discovery.retry_queue AS retry SET failure_category = p_failure_category, attempt_count = v_attempts,
        next_attempt_at = v_now + INTERVAL '1 millisecond' * LEAST(300000, 1000 * (1 << LEAST(8, v_attempts))),
        last_deferred_page_id = v_page WHERE retry.wait_id = p_wait_id AND retry.discovery_sequence = p_discovery_sequence;
    END IF;
  ELSE
    RETURN FALSE;
  END IF;
  UPDATE root_wait_discovery.pending_candidates AS candidate SET disposition = 'deferred'
    WHERE candidate.page_id = v_page AND candidate.wait_id = p_wait_id AND candidate.discovery_sequence = p_discovery_sequence;
  RETURN FOUND;
END
$function$;

REVOKE ALL ON FUNCTION root_wait_discovery.claim_page(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.renew_page(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.ack_page(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.complete_candidate(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION root_wait_discovery.defer_candidate(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION root_wait_discovery.claim_page(INTEGER) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.renew_page(UUID) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.ack_page(UUID) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.complete_candidate(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) TO applymate_root_wait_discovery_login;
GRANT EXECUTE ON FUNCTION root_wait_discovery.defer_candidate(UUID, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT) TO applymate_root_wait_discovery_login;

ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE applymate_root_wait_discovery_owner IN SCHEMA root_wait_discovery
  REVOKE ALL ON TABLES FROM PUBLIC;
RESET ROLE;
REVOKE TRIGGER ON public.agent_root_budget_waits FROM applymate_root_wait_discovery_owner;
COMMENT ON TRIGGER root_wait_discovery_wait_sequence ON public.agent_root_budget_waits IS
  'Assigns committed-cycle order only for Root Wait inserts and removes deleted identities. The scan_state row lock serializes inserts while the default-off discovery flag is disabled; it is required to keep cycle membership finite.';
REVOKE applymate_root_wait_discovery_owner FROM CURRENT_USER;
COMMIT;
