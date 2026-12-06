import { randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import {
  sealOrphanModelOutcome,
  type OrphanModelOutcomeIdentity,
  type OrphanModelOutcomeKey,
  type SealedOrphanModelOutcome,
} from "./turn-orphan-model-outcome.js"
import {
  createPgOrphanModelOutcomePrivateStore,
  OrphanModelOutcomePgStoreError,
} from "./turn-orphan-model-outcome-pg-store.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
const EXPECTED_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:5432/${DATABASE_NAME}`
function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true") {
    if (required) throw new Error("Required orphan model outcome acceptance needs CI=true")
    return null
  }
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
    if (required) throw new Error("Required orphan model outcome acceptance needs the disposable Agent runtime PostgreSQL URL")
    return null
  }
  const url = new URL(value)
  if (value !== EXPECTED_DATABASE_URL || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash
    || process.env.DATABASE_URL !== value) {
    throw new Error("Orphan model outcome acceptance accepts only the dedicated disposable PostgreSQL URL")
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID()
const identities: readonly OrphanModelOutcomeIdentity[] = [
  {
    userId: `orphan-outcome-user-a-${suffix}`, sessionId: `orphan-outcome-session-a-${suffix}`,
    turnId: `orphan-outcome-turn-a-${suffix}`, rootTaskId: `orphan-outcome-root-a-${suffix}`,
    stepId: `orphan-outcome-step-a-${suffix}`, attempt: 1, modelStartedEventId: `orphan-outcome-start-a-${suffix}`,
    leaseOwnerId: `orphan-outcome-lease-a-${suffix}`, leaseVersion: 1, leaseStartedAt: "2026-12-05T10:00:00.000Z",
  },
  {
    userId: `orphan-outcome-user-b-${suffix}`, sessionId: `orphan-outcome-session-b-${suffix}`,
    turnId: `orphan-outcome-turn-b-${suffix}`, rootTaskId: `orphan-outcome-root-b-${suffix}`,
    stepId: `orphan-outcome-step-b-${suffix}`, attempt: 1, modelStartedEventId: `orphan-outcome-start-b-${suffix}`,
    leaseOwnerId: `orphan-outcome-lease-b-${suffix}`, leaseVersion: 1, leaseStartedAt: "2026-12-05T10:00:00.000Z",
  },
]
const testKey: OrphanModelOutcomeKey = { keyId: `orphan-outcome-test-${suffix}`, bytes: randomBytes(32) }
const store = createPgOrphanModelOutcomePrivateStore()
const INSERT_ENVELOPE_SQL = `INSERT INTO "agent_orphan_model_outcomes" (
    "userId", "sessionId", "turnId", "rootTaskId", "stepId", "attempt", "modelStartedEventId",
    "leaseOwnerId", "leaseVersion", "leaseStartedAt", "sealedOutcome"
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`
let admin: Pool | undefined
let candidate: Pool | undefined

function seal(identity: OrphanModelOutcomeIdentity): SealedOrphanModelOutcome {
  return sealOrphanModelOutcome({ identity, key: testKey, outcome: {
    schemaVersion: "applymate.orphan-model-outcome.v1", kind: "failed", failureCode: "provider_error",
    usage: { kind: "unknown", reason: "provider_error" },
  } })
}

function sameSealedEnvelope(left: SealedOrphanModelOutcome | null, right: SealedOrphanModelOutcome): boolean {
  return left !== null
    && left.schemaVersion === right.schemaVersion
    && left.algorithm === right.algorithm
    && left.keyId === right.keyId
    && left.nonce === right.nonce
    && left.tag === right.tag
    && left.ciphertext === right.ciphertext
    && left.plaintextSha256 === right.plaintextSha256
}

function identityValues(identity: OrphanModelOutcomeIdentity): unknown[] {
  return [identity.userId, identity.sessionId, identity.turnId, identity.rootTaskId, identity.stepId,
    identity.attempt, identity.modelStartedEventId, identity.leaseOwnerId, identity.leaseVersion, identity.leaseStartedAt]
}

async function seedOwner(pool: Pool, identity: OrphanModelOutcomeIdentity): Promise<void> {
  await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
    [identity.userId, `${identity.userId}@example.invalid`])
  await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
    VALUES ($1, $2, 'private model outcome fixture', 'running', 'test', CURRENT_TIMESTAMP)`, [identity.sessionId, identity.userId])
  await pool.query(`INSERT INTO "agent_turns" (
      "id", "sessionId", "userId", "status", "source", "input", "modelProfileSnapshot", "toolPolicySnapshot",
      "budgetSnapshot", "rootTaskId", "leaseOwnerId", "leaseExpiresAt", "leaseStartedAt", "leaseVersion", "updatedAt"
    ) VALUES ($1, $2, $3, 'in_progress', 'user', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      NULL, $4, CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP)`,
  [identity.turnId, identity.sessionId, identity.userId, identity.leaseOwnerId])
  await pool.query(`INSERT INTO "sub_agent_tasks" (
      "id", "sessionId", "turnId", "rootTaskId", "parentTaskId", "path", "depth", "role", "taskType", "status", "goal",
      "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot",
      "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "leaseOwner", "leaseExpiresAt", "updatedAt"
    ) VALUES ($1, $2, $3, NULL, NULL, '/root', 0, 'orchestrator', 'root', 'running', 'private model outcome fixture',
      '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
      1, 1, $4, CURRENT_TIMESTAMP + INTERVAL '5 minutes', CURRENT_TIMESTAMP)`,
  [identity.rootTaskId, identity.sessionId, identity.turnId, identity.leaseOwnerId])
  await pool.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = $1 WHERE "id" = $1`, [identity.rootTaskId])
  await pool.query(`UPDATE "agent_turns" SET "rootTaskId" = $1 WHERE "id" = $2`, [identity.rootTaskId, identity.turnId])
  await pool.query(`INSERT INTO "agent_steps" (
      "id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence",
      "consumedInputIds", "modelProfileSnapshot", "startedAt"
    ) VALUES ($1, $2, $3, $4, 1, 1, 'completed', 0, '[]'::jsonb, '{}'::jsonb, CURRENT_TIMESTAMP)`,
  [identity.stepId, identity.sessionId, identity.turnId, identity.rootTaskId])
}

async function beginCandidate(client: PoolClient, userId: string): Promise<void> {
  await client.query("BEGIN")
  await client.query('SET LOCAL ROLE "applymate_candidate"')
  await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
}

async function withCandidate<T>(userId: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await candidate!.connect()
  try {
    await beginCandidate(client, userId)
    const result = await operation(client)
    await client.query("COMMIT")
    return result
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function insertEnvelope(client: PoolClient, identity: OrphanModelOutcomeIdentity, sealed: unknown): Promise<void> {
  await client.query(INSERT_ENVELOPE_SQL, [...identityValues(identity), JSON.stringify(sealed)])
}

function pgErrorField(error: unknown, field: "code" | "constraint"): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[field] : undefined
}

async function expectEnvelopeCheckFailure(client: PoolClient, identity: OrphanModelOutcomeIdentity, envelope: unknown): Promise<void> {
  await client.query("SAVEPOINT invalid_sealed_envelope")
  let failure: unknown
  try { await insertEnvelope(client, identity, envelope) } catch (error: unknown) { failure = error }
  await client.query("ROLLBACK TO SAVEPOINT invalid_sealed_envelope")
  await client.query("RELEASE SAVEPOINT invalid_sealed_envelope")
  expect(pgErrorField(failure, "code")).toBe("23514")
  expect(pgErrorField(failure, "constraint")).toBe("agent_orphan_model_outcomes_sealed_envelope_check")
}

async function expectCandidateMutationDenied(
  userId: string, sql: string, values: readonly unknown[] = [], expectedCode = "42501",
): Promise<void> {
  const client = await candidate!.connect()
  let failure: unknown
  try {
    await beginCandidate(client, userId)
    try { await client.query(sql, [...values]) } catch (error: unknown) { failure = error }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
  }
  expect(pgErrorField(failure, "code")).toBe(expectedCode)
}

async function expectCandidateStorePersistDenied(
  userId: string, identity: OrphanModelOutcomeIdentity, sealed: SealedOrphanModelOutcome,
): Promise<void> {
  const client = await candidate!.connect()
  try {
    await beginCandidate(client, userId)
    await client.query("SAVEPOINT candidate_outcome_insert")
    let failure: unknown
    try { await store.persistInEffectCloseTransaction({ transaction: client, identity, sealed }) } catch (error: unknown) { failure = error }
    await client.query("ROLLBACK TO SAVEPOINT candidate_outcome_insert")
    await client.query("RELEASE SAVEPOINT candidate_outcome_insert")
    expect(failure instanceof OrphanModelOutcomePgStoreError ? failure.code : null)
      .toBe("orphan_model_outcome_store_unavailable")
  } finally {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
  }
}

async function expectAdminUpdateTriggerDenied(sql: string, values: readonly unknown[] = []): Promise<void> {
  let failure: unknown
  try { await admin!.query(sql, [...values]) } catch (error: unknown) { failure = error }
  expect(pgErrorField(failure, "code")).toBe("23000")
}

async function waitForBlocker(waitingPid: number, blockerPid: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const result = await admin!.query<{ blocked: boolean }>(
      "SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked", [waitingPid, blockerPid])
    if (result.rows[0]?.blocked) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error("The competing sealed outcome insert did not wait on the first Step writer")
}

async function outcomeCount(stepId: string): Promise<number> {
  const result = await admin!.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM "agent_orphan_model_outcomes" WHERE "stepId" = $1`, [stepId])
  return Number(result.rows[0]?.count ?? "-1")
}

describePg("private orphan model outcome storage on disposable PostgreSQL", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl!, max: 4 })
    candidate = new Pool({ connectionString: databaseUrl!, max: 4 })
    const role = await admin.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'applymate_candidate'")
    if (role.rows.length !== 1) throw new Error("The disposable PostgreSQL job must prepare applymate_candidate before migrations")
    expect(role.rows[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false })
    await seedOwner(admin, identities[0]!)
    await seedOwner(admin, identities[1]!)
  })

  afterAll(async () => {
    await candidate?.end()
    if (!admin) return
    await admin.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [identities.map(identity => identity.userId)])
    await admin.end()
  })

  it("keeps candidate first writes closed and preserves read isolation and Step uniqueness", async () => {
    const [identityA, identityB] = identities as [OrphanModelOutcomeIdentity, OrphanModelOutcomeIdentity]
    const sealedA = seal(identityA)
    const sealedB = seal(identityB)

    const privileges = await admin!.query<{
      canSelect: boolean; canInsert: boolean; canLockByStep: boolean; canRewriteEnvelope: boolean; canDelete: boolean; canTruncate: boolean
    }>(`SELECT has_table_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'SELECT') AS "canSelect",
        has_table_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'INSERT') AS "canInsert",
        has_column_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'stepId', 'UPDATE') AS "canLockByStep",
        has_column_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'sealedOutcome', 'UPDATE') AS "canRewriteEnvelope",
        has_table_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'DELETE') AS "canDelete",
        has_table_privilege('applymate_candidate', 'agent_orphan_model_outcomes', 'TRUNCATE') AS "canTruncate"`)
    expect(privileges.rows[0]).toEqual({ canSelect: true, canInsert: false, canLockByStep: true,
      canRewriteEnvelope: false, canDelete: false, canTruncate: false })
    const rls = await admin!.query<{ rowSecurity: boolean }>(
      `SELECT relrowsecurity AS "rowSecurity" FROM pg_class WHERE oid = 'public.agent_orphan_model_outcomes'::regclass`)
    expect(rls.rows[0]?.rowSecurity).toBe(true)

    // The admin fixture connection checks only table constraints and seeds a
    // row for read-isolation coverage; it is not a trusted runtime writer.
    const seedClient = await admin!.connect()
    try {
      await seedClient.query("BEGIN")
      const invalid = [
        { ...sealedB, keyId: null },
        { ...sealedB, keyId: 17 },
        { ...sealedB, ciphertext: 17 },
        { ...sealedB, tag: `${sealedB.tag.slice(0, -1)}B` },
        { ...sealedB, ciphertext: "AB" },
        { ...sealedB, ciphertext: "AAB" },
        { ...sealedB, keyId: " key-id" },
        { ...sealedB, keyId: "key-id\t" },
        { ...sealedB, keyId: "\u0001key-id" },
        { ...sealedB, keyId: "\u00a0key-id" },
        { ...sealedB, unexpected: true },
      ]
      for (const envelope of invalid) await expectEnvelopeCheckFailure(seedClient, identityB, envelope)
      await insertEnvelope(seedClient, identityB, sealedB)
      await seedClient.query("COMMIT")
    } catch (error: unknown) {
      await seedClient.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { seedClient.release() }
    expect(await outcomeCount(identityB.stepId)).toBe(1)

    const poisonEnvelope = { ...sealedA, ciphertext: "AA" }
    await expectCandidateMutationDenied(identityA.userId, INSERT_ENVELOPE_SQL,
      [...identityValues(identityA), JSON.stringify(poisonEnvelope)])
    await expectCandidateStorePersistDenied(identityA.userId, identityA, sealedA)
    expect(await outcomeCount(identityA.stepId)).toBe(0)

    await withCandidate(identityB.userId, async client => {
      const readB = await store.readInRecoveryTransaction({ transaction: client, identity: identityB })
      expect(sameSealedEnvelope(readB, sealedB)).toBe(true)
    })
    await withCandidate(identityA.userId, async client => {
      const foreign = await client.query(`SELECT "stepId" FROM "agent_orphan_model_outcomes" WHERE "stepId" = $1`, [identityB.stepId])
      expect(foreign.rows).toEqual([])
    })

    // The two admin transactions below exercise ON CONFLICT serialization
    // only. They are not a production authority or an approved insert path.
    const first = await admin!.connect()
    const second = await admin!.connect()
    const competingA = seal(identityA)
    expect(competingA.nonce !== sealedA.nonce).toBe(true)
    let firstTransactionOpen = false
    let secondTransactionOpen = false
    let pendingSecond: Promise<"inserted" | "same" | "conflict"> | undefined
    try {
      await first.query("BEGIN")
      firstTransactionOpen = true
      await second.query("BEGIN")
      secondTransactionOpen = true
      const firstPid = (await first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid
      const secondPid = (await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid
      if (firstPid === undefined || secondPid === undefined) throw new Error("Disposable PostgreSQL did not return backend IDs")
      expect(await store.persistInEffectCloseTransaction({ transaction: first, identity: identityA, sealed: sealedA })).toBe("inserted")
      pendingSecond = store.persistInEffectCloseTransaction({ transaction: second, identity: identityA, sealed: competingA })
      await waitForBlocker(secondPid, firstPid)
      await first.query("COMMIT")
      firstTransactionOpen = false
      expect(await pendingSecond).toBe("conflict")
      await second.query("COMMIT")
      secondTransactionOpen = false
    } finally {
      if (firstTransactionOpen) await first.query("ROLLBACK").catch(() => undefined)
      if (pendingSecond) await pendingSecond.catch(() => undefined)
      if (secondTransactionOpen) await second.query("ROLLBACK").catch(() => undefined)
      first.release()
      second.release()
    }
    const storedA = await withCandidate(identityA.userId, client =>
      store.readInRecoveryTransaction({ transaction: client, identity: identityA }))
    expect(sameSealedEnvelope(storedA, sealedA)).toBe(true)
    const exactReplayClient = await admin!.connect()
    try {
      expect(await store.persistInEffectCloseTransaction({
        transaction: exactReplayClient, identity: identityA, sealed: sealedA,
      })).toBe("same")
    } finally { exactReplayClient.release() }

    const changedAttempt = { ...identityA, attempt: identityA.attempt + 1 }
    const driftClient = await admin!.connect()
    try {
      expect(await store.persistInEffectCloseTransaction({
        transaction: driftClient, identity: changedAttempt, sealed: seal(changedAttempt),
      })).toBe("conflict")
    } finally { driftClient.release() }

    await withCandidate(identityA.userId, async client => {
      const readA = await store.readInRecoveryTransaction({ transaction: client, identity: identityA })
      expect(sameSealedEnvelope(readA, sealedA)).toBe(true)
      expect(await store.readInRecoveryTransaction({ transaction: client, identity: identityB })).toBeNull()
    })
    await expectCandidateMutationDenied(identityA.userId,
      `UPDATE "agent_orphan_model_outcomes" SET "sealedOutcome" = '{}'::jsonb WHERE "stepId" = $1`, [identityA.stepId])
    await expectCandidateMutationDenied(identityA.userId,
      `UPDATE "agent_orphan_model_outcomes" SET "stepId" = $2 WHERE "stepId" = $1`,
      [identityA.stepId, `${identityA.stepId}-changed`], "23000")
    await expectCandidateMutationDenied(identityA.userId,
      `DELETE FROM "agent_orphan_model_outcomes" WHERE "stepId" = $1`, [identityA.stepId])
    await expectCandidateMutationDenied(identityA.userId, `TRUNCATE TABLE "agent_orphan_model_outcomes"`)
    await expectAdminUpdateTriggerDenied(
      `UPDATE "agent_orphan_model_outcomes" SET "sealedOutcome" = $2::jsonb WHERE "stepId" = $1`,
      [identityA.stepId, JSON.stringify(sealedA)])
    expect(await outcomeCount(identityA.stepId)).toBe(1)

    await admin!.query(`DELETE FROM "User" WHERE "id" = $1`, [identityA.userId])
    expect(await outcomeCount(identityA.stepId)).toBe(0)
    await admin!.query(`DELETE FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2`, [identityB.sessionId, identityB.userId])
    expect(await outcomeCount(identityB.stepId)).toBe(0)
    const survivingUser = await admin!.query(`SELECT 1 FROM "User" WHERE "id" = $1`, [identityB.userId])
    expect(survivingUser.rows).toHaveLength(1)
  })
})
