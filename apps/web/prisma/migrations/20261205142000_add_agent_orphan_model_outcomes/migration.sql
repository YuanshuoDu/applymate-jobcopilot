-- Persist only the existing authenticated ciphertext envelope. The signed
-- model-start authority remains in its existing store and lifecycle.
-- This redundant composite key supports the exact Root+Turn+Session FK below.
CREATE UNIQUE INDEX "sub_agent_tasks_id_turnId_sessionId_key"
  ON "sub_agent_tasks"("id", "turnId", "sessionId");

CREATE TABLE "agent_orphan_model_outcomes" (
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "turnId" TEXT NOT NULL,
  "rootTaskId" TEXT NOT NULL,
  "stepId" TEXT NOT NULL,
  "attempt" INTEGER NOT NULL,
  "modelStartedEventId" TEXT NOT NULL,
  "leaseOwnerId" TEXT NOT NULL,
  "leaseVersion" INTEGER NOT NULL,
  "leaseStartedAt" VARCHAR(64) NOT NULL,
  "sealedOutcome" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "agent_orphan_model_outcomes_pkey" PRIMARY KEY ("stepId"),
  CONSTRAINT "agent_orphan_model_outcomes_identity_check" CHECK (
    octet_length("userId") BETWEEN 1 AND 256
    AND octet_length("sessionId") BETWEEN 1 AND 256
    AND octet_length("turnId") BETWEEN 1 AND 256
    AND octet_length("rootTaskId") BETWEEN 1 AND 256
    AND octet_length("stepId") BETWEEN 1 AND 256
    AND octet_length("modelStartedEventId") BETWEEN 1 AND 256
    AND octet_length("leaseOwnerId") BETWEEN 1 AND 256
    AND octet_length("leaseStartedAt") BETWEEN 1 AND 64
  ),
  CONSTRAINT "agent_orphan_model_outcomes_attempt_check" CHECK (
    "attempt" >= 1 AND "leaseVersion" >= 0
  ),
  CONSTRAINT "agent_orphan_model_outcomes_sealed_envelope_check" CHECK ((
    jsonb_typeof("sealedOutcome") = 'object'
    AND "sealedOutcome" ?& ARRAY[
      'schemaVersion', 'algorithm', 'keyId', 'nonce', 'tag', 'ciphertext', 'plaintextSha256'
    ]::TEXT[]
    AND ("sealedOutcome" - ARRAY[
      'schemaVersion', 'algorithm', 'keyId', 'nonce', 'tag', 'ciphertext', 'plaintextSha256'
    ]::TEXT[]) = '{}'::JSONB
    AND jsonb_typeof("sealedOutcome"->'schemaVersion') = 'string'
    AND jsonb_typeof("sealedOutcome"->'algorithm') = 'string'
    AND jsonb_typeof("sealedOutcome"->'keyId') = 'string'
    AND jsonb_typeof("sealedOutcome"->'nonce') = 'string'
    AND jsonb_typeof("sealedOutcome"->'tag') = 'string'
    AND jsonb_typeof("sealedOutcome"->'ciphertext') = 'string'
    AND jsonb_typeof("sealedOutcome"->'plaintextSha256') = 'string'
    AND "sealedOutcome"->>'schemaVersion' = 'applymate.orphan-model-outcome.sealed.v1'
    AND "sealedOutcome"->>'algorithm' = 'aes-256-gcm'
    AND octet_length("sealedOutcome"->>'keyId') BETWEEN 1 AND 256
    AND "sealedOutcome"->>'keyId' = btrim("sealedOutcome"->>'keyId',
      E'\011\012\013\014\015\040' || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194)
      || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201)
      || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))
    AND translate("sealedOutcome"->>'keyId',
      E'\001\002\003\004\005\006\007\010\011\012\013\014\015\016\017\020\021\022\023\024\025\026\027\030\031\032\033\034\035\036\037',
      '') = "sealedOutcome"->>'keyId'
    AND "sealedOutcome"->>'nonce' ~ '^[A-Za-z0-9_-]{16}$'
    AND "sealedOutcome"->>'tag' ~ '^[A-Za-z0-9_-]{22}$'
    AND right("sealedOutcome"->>'tag', 1) ~ '^[AQgw]$'
    AND octet_length("sealedOutcome"->>'ciphertext') BETWEEN 1 AND 1398102
    AND "sealedOutcome"->>'ciphertext' ~ '^[A-Za-z0-9_-]+$'
    AND octet_length("sealedOutcome"->>'ciphertext') % 4 <> 1
    AND (
      octet_length("sealedOutcome"->>'ciphertext') % 4 = 0
      OR (octet_length("sealedOutcome"->>'ciphertext') % 4 = 2 AND right("sealedOutcome"->>'ciphertext', 1) ~ '^[AQgw]$')
      OR (octet_length("sealedOutcome"->>'ciphertext') % 4 = 3 AND right("sealedOutcome"->>'ciphertext', 1) ~ '^[AEIMQUYcgkosw048]$')
    )
    AND "sealedOutcome"->>'plaintextSha256' ~ '^[0-9a-f]{64}$'
    AND octet_length("sealedOutcome"::TEXT) <= 1400000
  ) IS TRUE),
  CONSTRAINT "agent_orphan_model_outcomes_user_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "agent_orphan_model_outcomes_session_user_fkey"
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions"("id", "userId") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "agent_orphan_model_outcomes_turn_session_user_fkey"
    FOREIGN KEY ("turnId", "sessionId", "userId") REFERENCES "agent_turns"("id", "sessionId", "userId") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "agent_orphan_model_outcomes_root_turn_session_fkey"
    FOREIGN KEY ("rootTaskId", "turnId", "sessionId") REFERENCES "sub_agent_tasks"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "agent_orphan_model_outcomes_step_turn_session_fkey"
    FOREIGN KEY ("stepId", "turnId", "sessionId") REFERENCES "agent_steps"("id", "turnId", "sessionId") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX "agent_orphan_model_outcomes_step_turn_session_key"
  ON "agent_orphan_model_outcomes"("stepId", "turnId", "sessionId");
CREATE INDEX "agent_orphan_model_outcomes_user_turn_root_idx"
  ON "agent_orphan_model_outcomes"("userId", "turnId", "rootTaskId");

ALTER TABLE "agent_orphan_model_outcomes" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "agent_orphan_model_outcomes_tenant_select"
  ON "agent_orphan_model_outcomes"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "agent_orphan_model_outcomes_tenant_insert"
  ON "agent_orphan_model_outcomes"
  FOR INSERT
  WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), ''));
-- FOR SHARE needs a narrowly-scoped UPDATE privilege for row locking. The
-- false check and immutable trigger prevent changing any outcome row.
CREATE POLICY "agent_orphan_model_outcomes_lock_only"
  ON "agent_orphan_model_outcomes"
  FOR UPDATE
  USING ("userId" = NULLIF(current_setting('app.user_id', true), ''))
  WITH CHECK (false);

CREATE OR REPLACE FUNCTION "reject_agent_orphan_model_outcome_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'agent orphan model outcomes are immutable'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER "agent_orphan_model_outcomes_immutable_update"
BEFORE UPDATE ON "agent_orphan_model_outcomes"
FOR EACH ROW
EXECUTE FUNCTION "reject_agent_orphan_model_outcome_update"();

REVOKE ALL ON TABLE "agent_orphan_model_outcomes" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    REVOKE ALL ON TABLE "agent_orphan_model_outcomes" FROM applymate_candidate;
    GRANT SELECT, INSERT ON TABLE "agent_orphan_model_outcomes" TO applymate_candidate;
    GRANT UPDATE ("stepId") ON TABLE "agent_orphan_model_outcomes" TO applymate_candidate;
  END IF;
END
$$;
