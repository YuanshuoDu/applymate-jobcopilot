DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_recovery_scanner') THEN
    CREATE ROLE applymate_recovery_scanner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'applymate_recovery_scanner'
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolbypassrls)) THEN
    RAISE EXCEPTION 'applymate_recovery_scanner_role_attributes_unsafe' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      WHERE membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'applymate_recovery_scanner')) THEN
    RAISE EXCEPTION 'applymate_recovery_scanner_has_parent_role' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
      JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
      JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
      WHERE member.rolname = 'applymate_candidate' AND granted.rolname = 'applymate_recovery_scanner') THEN
    RAISE EXCEPTION 'applymate_candidate_has_recovery_scanner_membership' USING ERRCODE = '55000';
  END IF;
END $$;

CREATE TABLE "agent_recovery_scanner_scheduler" (
  "id" INTEGER NOT NULL,
  "nextLane" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "agent_recovery_scanner_scheduler_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_recovery_scanner_scheduler_singleton" CHECK ("id" = 1),
  CONSTRAINT "agent_recovery_scanner_scheduler_lane_check" CHECK ("nextLane" BETWEEN 0 AND 2)
);

CREATE TABLE "agent_recovery_scanner_cursors" (
  "lane" VARCHAR(32) NOT NULL,
  "cursorUpdatedAt" TIMESTAMP(3),
  "cursorTurnId" TEXT,
  "throughUpdatedAt" TIMESTAMP(3),
  "throughTurnId" TEXT,
  CONSTRAINT "agent_recovery_scanner_cursors_pkey" PRIMARY KEY ("lane"),
  CONSTRAINT "agent_recovery_scanner_cursors_lane_check"
    CHECK ("lane" IN ('reviewed_fill_terminal', 'stale_in_progress', 'scheduled_gate')),
  CONSTRAINT "agent_recovery_scanner_cursors_cursor_pair_check"
    CHECK (("cursorUpdatedAt" IS NULL) = ("cursorTurnId" IS NULL)),
  CONSTRAINT "agent_recovery_scanner_cursors_through_pair_check"
    CHECK (("throughUpdatedAt" IS NULL) = ("throughTurnId" IS NULL)),
  CONSTRAINT "agent_recovery_scanner_cursors_through_required_check"
    CHECK ("throughUpdatedAt" IS NOT NULL OR "cursorUpdatedAt" IS NULL)
);

INSERT INTO "agent_recovery_scanner_scheduler" ("id", "nextLane") VALUES (1, 0);
INSERT INTO "agent_recovery_scanner_cursors" ("lane") VALUES
  ('reviewed_fill_terminal'), ('stale_in_progress'), ('scheduled_gate');

GRANT USAGE ON SCHEMA public TO applymate_recovery_scanner;

ALTER TABLE "agent_recovery_scanner_scheduler" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_recovery_scanner_cursors" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "agent_recovery_scanner_scheduler_capability"
  ON "agent_recovery_scanner_scheduler" TO applymate_recovery_scanner
  USING (current_user = 'applymate_recovery_scanner')
  WITH CHECK (current_user = 'applymate_recovery_scanner');
CREATE POLICY "agent_recovery_scanner_cursors_capability"
  ON "agent_recovery_scanner_cursors" TO applymate_recovery_scanner
  USING (current_user = 'applymate_recovery_scanner')
  WITH CHECK (current_user = 'applymate_recovery_scanner');

REVOKE ALL ON TABLE "agent_recovery_scanner_scheduler", "agent_recovery_scanner_cursors" FROM PUBLIC;
REVOKE ALL ON TABLE "agent_recovery_scanner_scheduler", "agent_recovery_scanner_cursors" FROM applymate_recovery_scanner;
CREATE FUNCTION applymate_recovery_scan_lock_v1()
RETURNS TABLE (
  "acquired" BOOLEAN,
  "lane" TEXT,
  "cursorUpdatedAt" TEXT,
  "cursorTurnId" TEXT,
  "throughUpdatedAt" TEXT,
  "throughTurnId" TEXT,
  "nextLane" INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_next_lane INTEGER;
BEGIN
  PERFORM "id" FROM public."agent_recovery_scanner_scheduler"
    WHERE "id" = 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public."agent_recovery_scanner_scheduler" WHERE "id" = 1) THEN
      RETURN QUERY SELECT FALSE, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::INTEGER;
      RETURN;
    END IF;
    RAISE EXCEPTION 'recovery_scan_scheduler_missing' USING ERRCODE = '55000';
  END IF;
  SELECT scheduler."nextLane" INTO v_next_lane
    FROM public."agent_recovery_scanner_scheduler" AS scheduler WHERE scheduler."id" = 1;
  RETURN QUERY
    SELECT TRUE, cursor."lane"::TEXT,
      CASE WHEN cursor."cursorUpdatedAt" IS NULL THEN NULL
        ELSE to_char(cursor."cursorUpdatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END,
      cursor."cursorTurnId",
      CASE WHEN cursor."throughUpdatedAt" IS NULL THEN NULL
        ELSE to_char(cursor."throughUpdatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END,
      cursor."throughTurnId", v_next_lane
    FROM public."agent_recovery_scanner_cursors" AS cursor
    ORDER BY cursor."lane" FOR UPDATE OF cursor;
END;
$$;

CREATE FUNCTION applymate_recovery_scan_write_v1(
  p_lane TEXT, p_cursor_updated_at TEXT, p_cursor_turn_id TEXT,
  p_through_updated_at TEXT, p_through_turn_id TEXT, p_next_lane INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_rows INTEGER;
BEGIN
  IF p_lane NOT IN ('reviewed_fill_terminal', 'stale_in_progress', 'scheduled_gate')
    OR p_next_lane NOT BETWEEN 0 AND 2
    OR ((p_cursor_updated_at IS NULL) <> (p_cursor_turn_id IS NULL))
    OR ((p_through_updated_at IS NULL) <> (p_through_turn_id IS NULL))
    OR (p_through_updated_at IS NULL AND p_cursor_updated_at IS NOT NULL)
    OR (p_cursor_updated_at IS NOT NULL AND
      (p_cursor_updated_at::TIMESTAMP(3), p_cursor_turn_id) >
      (p_through_updated_at::TIMESTAMP(3), p_through_turn_id)) THEN
    RAISE EXCEPTION 'invalid_recovery_scan_cursor_state' USING ERRCODE = '22023';
  END IF;
  PERFORM "id" FROM public."agent_recovery_scanner_scheduler" WHERE "id" = 1 FOR UPDATE;
  UPDATE public."agent_recovery_scanner_cursors" AS cursor
    SET "cursorUpdatedAt" = p_cursor_updated_at::TIMESTAMP(3), "cursorTurnId" = p_cursor_turn_id,
        "throughUpdatedAt" = p_through_updated_at::TIMESTAMP(3), "throughTurnId" = p_through_turn_id
    WHERE cursor."lane" = p_lane;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'recovery_scan_lane_missing' USING ERRCODE = '22023'; END IF;
  UPDATE public."agent_recovery_scanner_scheduler" AS scheduler
    SET "nextLane" = p_next_lane WHERE scheduler."id" = 1;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'recovery_scan_scheduler_missing' USING ERRCODE = '22023'; END IF;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION applymate_recovery_scan_lock_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION applymate_recovery_scan_write_v1(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION applymate_recovery_scan_lock_v1() TO applymate_recovery_scanner;
GRANT EXECUTE ON FUNCTION applymate_recovery_scan_write_v1(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) TO applymate_recovery_scanner;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION applymate_recovery_scan_lock_v1() FROM applymate_candidate';
    EXECUTE 'REVOKE ALL ON FUNCTION applymate_recovery_scan_write_v1(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) FROM applymate_candidate';
    EXECUTE 'REVOKE ALL ON TABLE "agent_recovery_scanner_scheduler", "agent_recovery_scanner_cursors" FROM applymate_candidate';
  END IF;
END $$;
