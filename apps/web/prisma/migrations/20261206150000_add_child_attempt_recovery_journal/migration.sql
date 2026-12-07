-- Preparatory storage only. The migration principal owns these tables; it is
-- not a Worker identity proof. No runtime role is explicitly granted; the
-- owner must be shown not to be a serving runtime before any deployment.
CREATE TABLE "agent_child_attempt_recovery_journals" (
  "id" VARCHAR(256) NOT NULL,
  "schemaVersion" VARCHAR(96) NOT NULL,
  "throughSequence" INTEGER NOT NULL DEFAULT 0,
  "userId" VARCHAR(200) NOT NULL,
  "sessionId" VARCHAR(200) NOT NULL,
  "turnId" VARCHAR(200) NOT NULL,
  "rootTaskId" VARCHAR(200) NOT NULL,
  "taskId" VARCHAR(200) NOT NULL,
  "taskAttempt" INTEGER NOT NULL,
  "leaseOwnerId" VARCHAR(200) NOT NULL,
  "turnLeaseVersion" INTEGER NOT NULL,
  "stepId" VARCHAR(200) NOT NULL,
  "stepAttempt" INTEGER NOT NULL,
  "modelStartedEventId" VARCHAR(200) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_child_attempt_recovery_journals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_child_attempt_recovery_journals_schema_check" CHECK (
    "schemaVersion" = 'agent-harness.v2.child-attempt-recovery.v1'
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_sequence_watermark_check" CHECK (
    "throughSequence" BETWEEN 0 AND 10000
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_identity_check" CHECK (
    octet_length("id") BETWEEN 1 AND 256
    AND octet_length("userId") BETWEEN 1 AND 200
    AND octet_length("sessionId") BETWEEN 1 AND 200
    AND octet_length("turnId") BETWEEN 1 AND 200
    AND octet_length("rootTaskId") BETWEEN 1 AND 200
    AND octet_length("taskId") BETWEEN 1 AND 200
    AND octet_length("leaseOwnerId") BETWEEN 1 AND 200
    AND octet_length("stepId") BETWEEN 1 AND 200
    AND octet_length("modelStartedEventId") BETWEEN 1 AND 200
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_attempt_check" CHECK (
    "taskAttempt" > 0 AND "stepAttempt" > 0 AND "turnLeaseVersion" >= 0
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_task_is_child_check" CHECK (
    "taskId" <> "rootTaskId"
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_identity_key" UNIQUE (
    "userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt",
    "leaseOwnerId", "turnLeaseVersion", "stepId", "stepAttempt", "modelStartedEventId"
  ),
  CONSTRAINT "agent_child_attempt_recovery_journals_start_event_key" UNIQUE ("modelStartedEventId")
);

CREATE INDEX "agent_child_attempt_recovery_journals_scope_idx"
  ON "agent_child_attempt_recovery_journals"("userId", "sessionId", "turnId", "taskId", "taskAttempt");

CREATE TABLE "agent_child_attempt_recovery_journal_records" (
  "journalId" VARCHAR(256) NOT NULL,
  "sequence" BIGINT NOT NULL,
  "schemaVersion" VARCHAR(96) NOT NULL,
  "kind" VARCHAR(64) NOT NULL,
  "routeAttemptId" VARCHAR(16),
  "provider" VARCHAR(128),
  "model" VARCHAR(128),
  "webOperationId" VARCHAR(256),
  "outcome" VARCHAR(16),
  "settlementAck" VARCHAR(16),
  "settlement" VARCHAR(16),
  "terminalStatus" VARCHAR(16),
  "resultDigest" CHAR(64),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_child_attempt_recovery_journal_records_pkey" PRIMARY KEY ("journalId", "sequence"),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_journal_fkey"
    FOREIGN KEY ("journalId") REFERENCES "agent_child_attempt_recovery_journals"("id")
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_child_attempt_recovery_journal_records_version_check" CHECK (
    "schemaVersion" = 'agent-harness.v2.child-attempt-recovery-sequence.v1'
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_sequence_check" CHECK (
    "sequence" BETWEEN 1 AND 10000
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_kind_check" CHECK (
    "kind" IN (
      'checkpoint_pre_provider', 'checkpoint_provider_may_have_started', 'checkpoint_terminal',
      'provider_capability_absent', 'model_started', 'model_completed', 'model_failed', 'model_effect',
      'budget_reserved', 'budget_reserve_rejected', 'budget_reservation_unknown', 'budget_consumed',
      'budget_released', 'budget_settlement_unknown', 'preflight_rejected', 'web_authorized',
      'web_authorization_rejected', 'web_authorization_unknown', 'web_reservation_released',
      'web_reservation_release_unknown', 'web_start_accepted', 'web_start_rejected', 'web_start_unknown',
      'provider_may_have_started', 'provider_receipt_unknown', 'usage_settled', 'finish_attempted',
      'finish_ack_confirmed', 'finish_ack_unknown', 'finish_committed'
    )
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_route_check" CHECK (
    (
      "kind" IN (
        'preflight_rejected', 'web_authorized', 'web_authorization_rejected', 'web_authorization_unknown',
        'web_reservation_released', 'web_reservation_release_unknown', 'web_start_accepted',
        'web_start_rejected', 'web_start_unknown', 'provider_may_have_started', 'provider_receipt_unknown',
        'usage_settled'
      )
      AND "routeAttemptId" IS NOT NULL
      AND "routeAttemptId" IN ('route-1', 'route-2', 'route-3')
      AND "provider" IS NOT NULL AND octet_length("provider") BETWEEN 1 AND 128
      AND "model" IS NOT NULL AND octet_length("model") BETWEEN 1 AND 128
      AND (("kind" = 'web_authorized' AND "webOperationId" IS NOT NULL AND octet_length("webOperationId") BETWEEN 1 AND 256)
        OR ("kind" <> 'web_authorized' AND "webOperationId" IS NULL))
    ) OR (
      "kind" NOT IN (
        'preflight_rejected', 'web_authorized', 'web_authorization_rejected', 'web_authorization_unknown',
        'web_reservation_released', 'web_reservation_release_unknown', 'web_start_accepted',
        'web_start_rejected', 'web_start_unknown', 'provider_may_have_started', 'provider_receipt_unknown',
        'usage_settled'
      )
      AND "routeAttemptId" IS NULL AND "provider" IS NULL AND "model" IS NULL AND "webOperationId" IS NULL
    )
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_usage_check" CHECK (
    ("kind" = 'usage_settled' AND "outcome" IS NOT NULL AND "outcome" IN ('success', 'error')
      AND "settlementAck" IS NOT NULL AND "settlementAck" IN ('settled', 'observed', 'unknown'))
    OR ("kind" <> 'usage_settled' AND "outcome" IS NULL AND "settlementAck" IS NULL)
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_budget_check" CHECK (
    ("kind" = 'budget_settlement_unknown' AND "settlement" IS NOT NULL AND "settlement" IN ('consumed', 'released'))
    OR ("kind" <> 'budget_settlement_unknown' AND "settlement" IS NULL)
  ),
  CONSTRAINT "agent_child_attempt_recovery_journal_records_finish_check" CHECK (
    ("kind" = 'finish_committed' AND "terminalStatus" IS NOT NULL
      AND "terminalStatus" IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
      AND "resultDigest" IS NOT NULL AND "resultDigest" ~ '^[0-9a-f]{64}$')
    OR ("kind" <> 'finish_committed' AND "terminalStatus" IS NULL AND "resultDigest" IS NULL)
  )
);

-- Deny tenant, PUBLIC, and default-ACL grantees. The owner still has inherent
-- rights; production use remains blocked until its physical role is audited.
REVOKE ALL PRIVILEGES ON TABLE "agent_child_attempt_recovery_journals" FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE "agent_child_attempt_recovery_journal_records" FROM PUBLIC;

DO $$
DECLARE
  table_name TEXT;
  grant_row RECORD;
  relation_oid OID;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'agent_child_attempt_recovery_journals',
    'agent_child_attempt_recovery_journal_records'
  ] LOOP
    relation_oid := to_regclass(format('%I.%I', current_schema(), table_name));
    FOR grant_row IN
      SELECT DISTINCT privileges.grantee
      FROM pg_class AS relation
      CROSS JOIN LATERAL aclexplode(COALESCE(relation.relacl, acldefault('r', relation.relowner))) AS privileges
      WHERE relation.oid = relation_oid AND privileges.grantee <> relation.relowner
    LOOP
      IF grant_row.grantee = 0 THEN
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC CASCADE', table_name);
      ELSE
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM %I CASCADE', table_name, pg_get_userbyid(grant_row.grantee));
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM applymate_candidate CASCADE', table_name);
    END IF;
  END LOOP;
END $$;

ALTER TABLE "agent_child_attempt_recovery_journals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_child_attempt_recovery_journals" FORCE ROW LEVEL SECURITY;
ALTER TABLE "agent_child_attempt_recovery_journal_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_child_attempt_recovery_journal_records" FORCE ROW LEVEL SECURITY;
