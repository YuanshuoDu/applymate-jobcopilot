import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"

import type { LeasePool, TurnJobPayload } from "./lease.js"
import { claimTurnLease, claimTurnLeaseForDispatch, TurnLeaseError } from "./lease.js"
import { dispatchPendingTurnOutbox, reclaimExpiredTurns } from "./recovery-scanner.js"
import { ensureQueuedTurnDispatches } from "./recovery-scanner-queue-repair.js"
import { TURN_DISPATCH_LINEAGE_ERROR, TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId, type TurnDispatchQueue } from "./recovery-scanner-common.js"
import { persistTurnDispatch } from "./recovery-scanner-storage.js"

function disposableTestUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") {
      throw new Error("AGENT_RUNTIME_PG_TEST_REQUIRED=true needs AGENT_RUNTIME_PG_TEST_URL")
    }
    return null
  }
  const url = new URL(value)
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname)
  const database = decodeURIComponent(url.pathname.slice(1))
  const dedicatedDatabase = process.env.CI === "true"
    ? database === "applymate_agent_brain_ci" && url.port === "5432"
    : database === "applymate_turn_lock_521"
  if (
    url.protocol !== "postgresql:"
    || !loopback
    || url.username !== "postgres"
    || url.search !== ""
    || url.hash !== ""
    || !dedicatedDatabase
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
  ) {
    throw new Error("Turn lock-order PostgreSQL integration requires an explicitly disposable loopback database")
  }
  return value
}

const databaseUrl = disposableTestUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const repeats = 12

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function withinFiveSeconds(promise: Promise<void>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 5_000) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function codeOf(error: unknown): string | null {
  if (!error || typeof error !== "object") return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

describeWithPostgres("Turn dispatch and claim lock order on disposable PostgreSQL", () => {
  let schema = ""
  const pool = new PgPool({ connectionString: databaseUrl!, max: 8 })
  const appPrefix = `turn521_${process.pid}_${randomUUID().slice(0, 8)}`

  beforeEach(async () => {
    schema = `turn_lock_${randomUUID().replaceAll("-", "")}`
    const client = await pool.connect()
    try {
      await client.query(`CREATE SCHEMA "${schema}"`)
      await client.query(`SET search_path TO "${schema}"`)
      await client.query(`CREATE TABLE "agent_sessions" (
        "id" text PRIMARY KEY, "userId" text NOT NULL, "status" text NOT NULL
      )`)
      await client.query(`CREATE TABLE "agent_turns" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "userId" text NOT NULL,
        "source" text NOT NULL, "executionMode" text,
        "status" text NOT NULL DEFAULT 'queued', "leaseOwnerId" text,
        "leaseStartedAt" timestamptz, "leaseExpiresAt" timestamptz,
        "leaseVersion" integer NOT NULL DEFAULT 0, "revision" integer NOT NULL DEFAULT 0,
        "startedAt" timestamptz, "completedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      )`)
      await client.query(`CREATE TABLE "agent_events" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL,
        "sequence" bigint NOT NULL, "type" text NOT NULL
      )`)
      await client.query(`CREATE TABLE "agent_outbox" (
        "id" text PRIMARY KEY, "topic" text NOT NULL, "aggregateId" text NOT NULL,
        "idempotencyKey" text NOT NULL UNIQUE, "payload" jsonb NOT NULL,
        "publishedAt" timestamptz, "lastError" text, "attemptCount" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`)
    } finally {
      client.release()
    }
  })

  afterEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  })

  afterAll(async () => { await pool.end() })

  function scopedPool(
    applicationName: string,
    holdClaim?: { locked: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> },
    afterSessionLock?: () => Promise<void>,
  ): LeasePool {
    return {
      connect: async () => {
        const client = await pool.connect()
        await client.query(`SET search_path TO "${schema}"`)
        await client.query("SELECT set_config('application_name', $1, false)", [applicationName])
        if (!holdClaim && !afterSessionLock) return client
        const originalQuery = client.query.bind(client) as (query: string, values?: unknown[]) => Promise<unknown>
        return {
          query: async (query: string, values?: unknown[]) => {
            const result = await originalQuery(query, values)
            if (query.includes('SELECT session."userId"') && query.includes("FOR UPDATE")) {
              if (holdClaim) {
                holdClaim.locked.resolve()
                await holdClaim.release.promise
              }
            }
            if (afterSessionLock && query.includes('SELECT session."id" FROM "agent_sessions"') && query.includes("FOR UPDATE")) await afterSessionLock()
            return result
          },
          release: () => client.release(),
        } as unknown as PoolClient
      },
    } as unknown as LeasePool
  }

  async function waitUntilApplicationIsLockBlocked(applicationName: string, label: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const result = await pool.query<{ wait_event_type: string | null; state: string }>(
        `SELECT wait_event_type, state FROM pg_stat_activity WHERE application_name = $1`,
        [applicationName],
      )
      if (result.rows.some(row => row.state === "active" && row.wait_event_type === "Lock")) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`${label} did not reach its expected PostgreSQL lock wait within five seconds`)
  }

  it(`serializes ${repeats} forced dispatch/claim interleavings without deadlocks`, async () => {
    let deadlocks = 0
    const unexpectedFailures: string[] = []
    let turnLocksHeldByDispatch = 0

    for (let index = 0; index < repeats; index += 1) {
      const sessionId = `session-${index}-${randomUUID()}`
      const turnId = `turn-${index}-${randomUUID()}`
      const userId = `user-${index}`
      const payload: TurnJobPayload = { turnId, sessionId, ownerId: `owner-${index}` }
      const app = `${appPrefix}_${index}`
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [sessionId, userId])
      await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode") VALUES ($1, $2, $3, 'user', NULL)`, [turnId, sessionId, userId])

      const locked = deferred()
      const release = deferred()
      const claimPromise = claimTurnLease(scopedPool(`${app}_claim`, { locked, release }), payload)
      let dispatchPromise: Promise<void> | undefined
      try {
        await withinFiveSeconds(locked.promise, "Lease claim did not acquire its session lock within five seconds")
        dispatchPromise = persistTurnDispatch(scopedPool(`${app}_dispatch`), payload)
        await waitUntilApplicationIsLockBlocked(`${app}_dispatch`, "Dispatch")

        try {
          await pool.query(`SELECT "id" FROM "${schema}"."agent_turns" WHERE "id" = $1 FOR UPDATE NOWAIT`, [turnId])
        } catch (error) {
          if (codeOf(error) === "55P03") turnLocksHeldByDispatch += 1
          else unexpectedFailures.push(`${turnId}: turn-lock probe ${codeOf(error) ?? "unknown error"}`)
        }
      } catch (error) {
        unexpectedFailures.push(`${turnId}: interleaving setup ${codeOf(error) ?? "timeout"}`)
      } finally {
        release.resolve()
      }

      const outcomes = await Promise.allSettled([claimPromise, ...(dispatchPromise ? [dispatchPromise] : [])])
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
          const code = codeOf(outcome.reason)
          if (code === "40P01") deadlocks += 1
          else unexpectedFailures.push(`${turnId}: transaction ${code ?? "unknown error"}`)
        }
      }
      if (outcomes.some(outcome => outcome.status !== "fulfilled")) unexpectedFailures.push(`${turnId}: expected both transactions to commit`)
    }

    expect({ turnLocksHeldByDispatch, deadlock40P01: deadlocks, unexpectedFailures },
      "dispatch and claim must serialize session-first with zero PostgreSQL deadlocks").toEqual({
      turnLocksHeldByDispatch: 0,
      deadlock40P01: 0,
      unexpectedFailures: [],
    })
  }, 60_000)

  it("fences scanner-reclaimed lease claims to the published outbox generation", async () => {
    const sessionId = `generation-session-${randomUUID()}`
    const turnId = `generation-turn-${randomUUID()}`
    const userId = `generation-user-${randomUUID()}`
    const oldPayload: TurnJobPayload = { turnId, sessionId, ownerId: "worker-old" }
    const nextPayload: TurnJobPayload = { turnId, sessionId, ownerId: "worker-current" }
    await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [sessionId, userId])
    await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode") VALUES ($1, $2, $3, 'user', NULL)`, [turnId, sessionId, userId])
    const scoped = scopedPool(`generation_${randomUUID().slice(0, 8)}`)

    await persistTurnDispatch(scoped, oldPayload)
    await expect(claimTurnLeaseForDispatch(scoped, oldPayload, 1)).rejects.toMatchObject({ code: "lease_not_available" })
    const stillPending = await readGenerationState(turnId)
    expect(stillPending).toMatchObject({ status: "queued", leaseOwnerId: null, attemptCount: 0, publishedAt: null })

    const first = await claimTurnLeaseForDispatch(scoped, oldPayload, 0)
    expect(first).toMatchObject({ turnId, sessionId, ownerId: oldPayload.ownerId, leaseVersion: 1 })
    const firstPublished = await readGenerationState(turnId)
    expect(firstPublished).toMatchObject({ status: "in_progress", leaseOwnerId: oldPayload.ownerId, attemptCount: 1 })
    expect(firstPublished.publishedAt).not.toBeNull()

    await pool.query(`UPDATE "${schema}"."agent_turns" SET "leaseExpiresAt" = $3
      WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $4`,
    [turnId, sessionId, new Date(Date.now() - 1_000), oldPayload.ownerId])
    await expect(reclaimExpiredTurns(scoped, new Date(), 1)).resolves.toEqual([
      { turnId, sessionId, previousLeaseVersion: 1 },
    ])
    expect(await readGenerationState(turnId)).toMatchObject({ status: "queued", leaseOwnerId: null, leaseVersion: 2 })
    await persistTurnDispatch(scoped, nextPayload, true)
    await expect(claimTurnLeaseForDispatch(scoped, oldPayload, 0)).rejects.toBeInstanceOf(TurnLeaseError)
    await expect(claimTurnLeaseForDispatch(scoped, nextPayload, 1)).rejects.toMatchObject({ code: "lease_not_available" })
    expect(await readGenerationState(turnId)).toMatchObject({ status: "queued", leaseOwnerId: null, leaseVersion: 2, attemptCount: 2, publishedAt: null })

    let publishObservedPending = false
    const publishedJobs: Array<{ name: string; payload: TurnJobPayload; options: { jobId?: string; attempts?: number } | undefined }> = []
    const queue: TurnDispatchQueue = {
      add: async (name, payload, options) => {
        publishedJobs.push({ name, payload, options })
        const duringAdd = await readGenerationState(turnId)
        publishObservedPending = duringAdd.attemptCount === 2 && duringAdd.publishedAt === null
      },
    }
    await expect(dispatchPendingTurnOutbox(scoped, queue)).resolves.toBe(1)
    expect(publishedJobs).toEqual([{
      name: "turn", payload: nextPayload, options: { jobId: turnJobId(turnId, 2), attempts: 5 },
    }])
    expect(publishObservedPending).toBe(true)
    expect(await readGenerationState(turnId)).toMatchObject({ status: "queued", leaseOwnerId: null, attemptCount: 3 })
    expect((await readGenerationState(turnId)).publishedAt).not.toBeNull()

    await expect(claimTurnLeaseForDispatch(scoped, oldPayload, 0)).rejects.toMatchObject({ code: "lease_not_available" })
    await expect(claimTurnLeaseForDispatch(scoped, nextPayload, 1)).rejects.toMatchObject({ code: "lease_not_available" })
    expect(await readGenerationState(turnId)).toMatchObject({ status: "queued", leaseOwnerId: null, attemptCount: 3 })

    const duplicateClaims = await Promise.allSettled([
      claimTurnLeaseForDispatch(scoped, nextPayload, 2),
      claimTurnLeaseForDispatch(scoped, nextPayload, 2),
    ])
    const winners = duplicateClaims.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof claimTurnLeaseForDispatch>>> => result.status === "fulfilled")
    const losers = duplicateClaims.filter(result => result.status === "rejected")
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(losers[0]).toMatchObject({ status: "rejected", reason: { code: "lease_not_available" } })
    const current = winners[0]!.value
    expect(current).toMatchObject({ ownerId: nextPayload.ownerId, leaseVersion: 3 })
    const published = await readGenerationState(turnId)
    expect(published).toMatchObject({ status: "in_progress", leaseOwnerId: nextPayload.ownerId, leaseVersion: 3, attemptCount: 3 })
    expect(published.publishedAt).not.toBeNull()

    await pool.query(`UPDATE "${schema}"."agent_turns" SET "status" = 'queued', "leaseOwnerId" = NULL,
      "leaseStartedAt" = NULL, "leaseExpiresAt" = NULL WHERE "id" = $1 AND "sessionId" = $2`, [turnId, sessionId])
    expect(await readGenerationState(turnId)).toMatchObject({ status: "queued", leaseOwnerId: null, leaseVersion: 3, attemptCount: 3 })
    const publishedRetry = await claimTurnLeaseForDispatch(scoped, nextPayload, 2)
    expect(publishedRetry).toMatchObject({ ownerId: nextPayload.ownerId, leaseVersion: 4 })
    expect(await readGenerationState(turnId)).toMatchObject({ attemptCount: 3, publishedAt: published.publishedAt })

    async function readGenerationState(id: string) {
      const result = await pool.query<{ status: string; leaseOwnerId: string | null; leaseVersion: number; attemptCount: number; publishedAt: string | null }>(
        `SELECT turn."status", turn."leaseOwnerId", turn."leaseVersion", dispatch."attemptCount", dispatch."publishedAt"::text AS "publishedAt"
         FROM "${schema}"."agent_turns" AS turn
         JOIN "${schema}"."agent_outbox" AS dispatch ON dispatch."aggregateId" = turn."sessionId"
           AND dispatch."topic" = $2 AND dispatch."idempotencyKey" = $3
         WHERE turn."id" = $1`,
        [id, TURN_DISPATCH_TOPIC, turnDispatchKey(id)],
      )
      if (result.rows.length !== 1) throw new Error("generation_witness_row_missing")
      return result.rows[0]!
    }
  }, 20_000)

  it("does not admit a quarantined published generation or mutate the queued Turn/outbox", async () => {
    const sessionId = `quarantine-session-${randomUUID()}`
    const turnId = `quarantine-turn-${randomUUID()}`
    const userId = `quarantine-user-${randomUUID()}`
    const payload: TurnJobPayload = { turnId, sessionId, ownerId: "quarantined-owner" }
    const dispatchId = `quarantine-dispatch-${randomUUID()}`
    await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [sessionId, userId])
    await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode") VALUES ($1, $2, $3, 'user', NULL)`, [turnId, sessionId, userId])
    await pool.query(
      `INSERT INTO "${schema}"."agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "lastError", "attemptCount")
       VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6, 1)`,
      [dispatchId, TURN_DISPATCH_TOPIC, sessionId, turnDispatchKey(turnId), JSON.stringify(payload), TURN_DISPATCH_LINEAGE_ERROR],
    )

    await expect(claimTurnLeaseForDispatch(scopedPool(`quarantine_${randomUUID().slice(0, 8)}`), payload, 0))
      .rejects.toMatchObject({ code: "lease_not_available" })

    const result = await pool.query<{ status: string; leaseOwnerId: string | null; attemptCount: number; publishedAt: string | null; lastError: string | null }>(
      `SELECT turn."status", turn."leaseOwnerId", dispatch."attemptCount", dispatch."publishedAt"::text AS "publishedAt", dispatch."lastError"
       FROM "${schema}"."agent_turns" AS turn
       JOIN "${schema}"."agent_outbox" AS dispatch ON dispatch."aggregateId" = turn."sessionId"
         AND dispatch."topic" = $2 AND dispatch."idempotencyKey" = $3
       WHERE turn."id" = $1 AND dispatch."id" = $4`,
      [turnId, TURN_DISPATCH_TOPIC, turnDispatchKey(turnId), dispatchId],
    )
    expect(result.rows).toEqual([{
      status: "queued", leaseOwnerId: null, attemptCount: 1,
      publishedAt: expect.any(String), lastError: TURN_DISPATCH_LINEAGE_ERROR,
    }])
  }, 20_000)

  it("re-arms a published queued Turn behind the Session-first dispatch lock without taking the Turn lock first", async () => {
    const quarantinedSessionId = `repair-quarantine-session-${randomUUID()}`
    const quarantinedTurnId = `repair-quarantine-turn-${randomUUID()}`
    const quarantinedDispatchId = `repair-quarantine-dispatch-${randomUUID()}`
    const quarantinedUserId = `repair-quarantine-user-${randomUUID()}`
    const sessionId = `repair-session-${randomUUID()}`
    const turnId = `repair-turn-${randomUUID()}`
    const userId = `repair-user-${randomUUID()}`
    const dispatchId = `dispatch-${randomUUID()}`
    const payload: TurnJobPayload = { turnId, sessionId, ownerId: "recovery" }
    const repairApp = `${appPrefix}_repair`
    const dispatchApp = `${appPrefix}_persist`
    const quarantinedPayload: TurnJobPayload = {
      turnId: quarantinedTurnId, sessionId: quarantinedSessionId, ownerId: "quarantined-owner",
    }
    await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [quarantinedSessionId, quarantinedUserId])
    await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode", "createdAt")
      VALUES ($1, $2, $3, 'user', NULL, now() - interval '1 minute')`, [quarantinedTurnId, quarantinedSessionId, quarantinedUserId])
    await pool.query(
      `INSERT INTO "${schema}"."agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "lastError", "attemptCount")
       VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6, 1)`,
      [quarantinedDispatchId, TURN_DISPATCH_TOPIC, quarantinedSessionId, turnDispatchKey(quarantinedTurnId), JSON.stringify(quarantinedPayload), TURN_DISPATCH_LINEAGE_ERROR],
    )
    const quarantinedBefore = await pool.query<{
      id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: string
      publishedAt: string; lastError: string; attemptCount: number; createdAt: string
    }>(
      `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"::text AS "payload",
              "publishedAt"::text AS "publishedAt", "lastError", "attemptCount", "createdAt"::text AS "createdAt"
       FROM "${schema}"."agent_outbox" WHERE "id" = $1`,
      [quarantinedDispatchId],
    )
    expect(quarantinedBefore.rows).toHaveLength(1)
    await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [sessionId, userId])
    await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode", "status") VALUES ($1, $2, $3, 'user', NULL, 'queued')`, [turnId, sessionId, userId])
    await pool.query(
      `INSERT INTO "${schema}"."agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount")
       VALUES ($1, $2, $3, $4, $5::jsonb, now(), 3)`,
      [dispatchId, TURN_DISPATCH_TOPIC, sessionId, turnDispatchKey(turnId), JSON.stringify(payload)],
    )

    const repairProbeStarted = deferred()
    const continueRepair = deferred()
    const probedJobIds: string[] = []
    const queue: TurnDispatchQueue = {
      add: async () => undefined,
      getJobState: async jobId => {
        probedJobIds.push(jobId)
        repairProbeStarted.resolve()
        await continueRepair.promise
        return "unknown"
      },
    }
    const repairPromise = ensureQueuedTurnDispatches(scopedPool(repairApp), queue, "recovery", 1)
    const dispatchHasSessionLock = deferred()
    const continueDispatch = deferred()
    let dispatchPromise: Promise<void> | undefined

    try {
      await withinFiveSeconds(repairProbeStarted.promise, "Repair scan did not reach its queue-state probe")
      dispatchPromise = persistTurnDispatch(
        scopedPool(dispatchApp, undefined, async () => {
          dispatchHasSessionLock.resolve()
          await continueDispatch.promise
        }),
        payload,
      )
      await withinFiveSeconds(dispatchHasSessionLock.promise, "Dispatch did not hold the Session lock")
      continueRepair.resolve()
      await waitUntilApplicationIsLockBlocked(repairApp, "Queue repair")

      let turnAvailable = true
      try {
        await pool.query(`SELECT "id" FROM "${schema}"."agent_turns" WHERE "id" = $1 FOR UPDATE NOWAIT`, [turnId])
      } catch (error) {
        if (codeOf(error) === "55P03") turnAvailable = false
        else throw error
      }
      expect(turnAvailable, "queue repair must wait for Session before locking the queued Turn").toBe(true)
    } finally {
      continueDispatch.resolve()
      continueRepair.resolve()
    }

    if (!dispatchPromise) throw new Error("Dispatch did not start")
    await expect(dispatchPromise).resolves.toBeUndefined()
    await expect(repairPromise).resolves.toBe(1)
    expect(probedJobIds).toEqual([turnJobId(turnId, 2)])
    const repaired = await pool.query<{ attemptCount: number; publishedAt: string | null }>(
      `SELECT "attemptCount", "publishedAt"::text AS "publishedAt" FROM "${schema}"."agent_outbox" WHERE "id" = $1`,
      [dispatchId],
    )
    expect(repaired.rows[0]).toMatchObject({ attemptCount: 4, publishedAt: null })
    const quarantinedAfter = await pool.query<{
      id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: string
      publishedAt: string; lastError: string; attemptCount: number; createdAt: string
    }>(
      `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"::text AS "payload",
              "publishedAt"::text AS "publishedAt", "lastError", "attemptCount", "createdAt"::text AS "createdAt"
       FROM "${schema}"."agent_outbox" WHERE "id" = $1`,
      [quarantinedDispatchId],
    )
    expect(quarantinedAfter.rows).toEqual(quarantinedBefore.rows)
  }, 15_000)
})
