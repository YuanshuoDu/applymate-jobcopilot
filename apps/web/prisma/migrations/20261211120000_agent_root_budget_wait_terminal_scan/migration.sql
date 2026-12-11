-- Keep resolved v1 Waits out of fresh pages while preserving pending-page and unknown-protocol recovery.
BEGIN;
GRANT applymate_root_wait_discovery_owner TO CURRENT_USER;
SET ROLE applymate_root_wait_discovery_owner;
CREATE OR REPLACE FUNCTION root_wait_discovery.claim_page(p_limit INTEGER)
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
          AND (wait."protocolVersion" <> 1 OR wait."status" IN ('waiting', 'ready', 'timed_out', 'scope_conflict'))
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
        AND (wait."protocolVersion" <> 1 OR wait."status" IN ('waiting', 'ready', 'timed_out', 'scope_conflict'))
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
REVOKE ALL ON FUNCTION root_wait_discovery.claim_page(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION root_wait_discovery.claim_page(INTEGER) TO applymate_root_wait_discovery_login;
RESET ROLE;
REVOKE applymate_root_wait_discovery_owner FROM CURRENT_USER;
COMMIT;
