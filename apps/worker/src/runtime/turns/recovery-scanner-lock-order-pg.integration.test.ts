import { createHash, createHmac, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool as PgPool, type PoolClient } from "pg"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  applicationFillTerminalOnlyReceiptIdentity,
  hashAgentReceiptValue,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"

import type { LeasePool, TurnJobPayload } from "./lease.js"
import { claimTurnLease } from "./lease.js"
import { ensureQueuedTurnDispatches } from "./recovery-scanner-queue-repair.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey, type TurnDispatchQueue } from "./recovery-scanner-common.js"
import { persistTurnDispatch, reclaimExpiredTurns } from "./recovery-scanner-storage.js"
import { RECOVERY_SCAN_LANES, reclaimExpiredTurnsWithDurableCursor } from "./recovery-scanner-cursor-store.js"
import {
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA,
  APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
  applicationFillTerminalOnlyRecoveryKey,
} from "../wakeup/application-fill-terminal-only-recovery.js"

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
const scheduledRecoverySecret = "turn-lock-order-scheduled-recovery-fixture-secret"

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

async function scheduledGateFixture(input: {
  userId: string; sessionId: string; turnId: string; rootTaskId: string; turnLeaseExpiresAt: Date; approvalExpiresAt: Date
}) {
  const executionId = `execution-${randomUUID()}`, executionAttemptCount = 1, rootAttemptCount = 1
  const turnLeaseOwnerId = `scheduled-owner-${randomUUID()}`, turnLeaseVersion = 7
  const jobId = `job-${randomUUID()}`, revision = 3
  const resourceHash = await hashAgentReceiptValue("resource", { jobId })
  const materialHash = await hashAgentReceiptValue("material", { jobId, resume: "resume-1" })
  const answersHash = await hashAgentReceiptValue("answers", null)
  const identity = JSON.stringify([1, input.userId, input.sessionId, input.turnId, executionId, executionAttemptCount,
    [input.rootTaskId, rootAttemptCount, executionId, executionAttemptCount], jobId, "review_application",
    resourceHash, materialHash, answersHash])
  const derive = (label: string) => createHmac("sha256", scheduledRecoverySecret)
    .update(`applymate.gate-review-replay.v1:${label}\0${identity}`).digest("hex")
  const approvalId = `gate_review_${derive("approval-id")}`
  const toolCallId = `application-review:${derive("tool-call-id")}`
  const nonceHash = await hashApprovalNonce(derive("receipt-nonce"))
  const scopeHash = await hashApprovalScope({
    userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, jobId, toolCallId,
    action: "review_application", resourceHash, materialHash, answersHash, revision, nonceHash,
    expiresAt: input.approvalExpiresAt.toISOString(),
  })
  const title = "Review application: Example", body = "Review the job and materials."
  const impact = { externalSubmission: false, jobId }
  const approval = {
    id: approvalId, userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, jobId,
    type: "review_application", status: "pending", toolCallId, title, body, impact, payload: { jobId },
    resourceHash, materialHash, answersHash, scopeHash, nonceHash, revision, expiresAt: input.approvalExpiresAt,
    decidedAt: null, consumedAt: null,
  }
  const waitItem = {
    id: `agent-wait:approval:${approvalId}`, sessionId: input.sessionId, turnId: input.turnId,
    type: "approval_request", status: "started", revision: 0, startedAt: new Date("2030-01-01T00:00:00.000Z"),
    content: {
      waitKind: "approval", approvalId, toolCallId, action: "review_application", scopeHash, receiptRevision: revision,
      title, body, impact, expiresAt: input.approvalExpiresAt.toISOString(), decision: null, responseAvailable: false,
    },
    completedAt: null,
  }
  const owner = {
    userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, rootTaskId: input.rootTaskId,
    turnLeaseOwnerId, turnLeaseVersion, rootAttemptCount, executionId, executionAttemptCount,
  }
  const key = `scheduled-claim-${randomUUID()}`
  const state = {
    nextStage: "gate",
    scheduledTaskGraphClaim: {
      schemaVersion: "agent-harness.v2.scheduled-pipeline-claim.v1", key, claimToken: `token-${randomUUID()}`,
      claimedAt: new Date("2030-01-01T00:00:00.000Z").toISOString(), leaseExpiresAt: input.turnLeaseExpiresAt.toISOString(), owner,
    },
    scheduledTaskGraphContinuation: {
      schemaVersion: "agent-harness.v2.scheduled-pipeline-continuation.v1", key, owner,
      snapshotDigest: `sha256:${"a".repeat(64)}`, graphRevision: 1, evidenceDigest: "b".repeat(64),
    },
  }
  return {
    executionId, executionAttemptCount, turnLeaseOwnerId, turnLeaseVersion, rootAttemptCount, jobId,
    approval, waitItem, state,
  }
}

function terminalFillFixture(input: { userId: string; sessionId: string; turnId: string; rootTaskId: string; applicationTaskId: string; jobId: string; fillerTaskId: string }) {
  const { turnId, ...scope } = input
  const receipt: ApplicationFillTerminalOnlyReceipt = {
    schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA, ...scope,
    fillTurnId: turnId, approvalId: `application-fill:${input.applicationTaskId}:${turnId}`,
    fillerAttemptCount: 2, priorLeaseVersion: 4, constraintHash: "a".repeat(64), approvedTurnRevision: 10,
    decisionEventId: `decision-${randomUUID()}`, wakeEventId: `wake-${randomUUID()}`,
    wakeOutboxId: `wake-outbox-${randomUUID()}`, dispatchId: `dispatch-${randomUUID()}`, dispatchGeneration: 3,
  }
  const identity = applicationFillTerminalOnlyReceiptIdentity(receipt)
  const digest = createHash("sha256").update(JSON.stringify([
    receipt.schemaVersion, receipt.userId, receipt.sessionId, receipt.fillTurnId, receipt.rootTaskId,
    receipt.applicationTaskId, receipt.jobId, receipt.approvalId, receipt.fillerTaskId, receipt.fillerAttemptCount,
    receipt.priorLeaseVersion, receipt.constraintHash, receipt.approvedTurnRevision, receipt.decisionEventId,
    receipt.wakeEventId, receipt.wakeOutboxId, receipt.dispatchId, receipt.dispatchGeneration,
  ])).digest("hex")
  const dispatchOwnerId = `wakeup:${receipt.wakeEventId}`
  const recoveryKey = applicationFillTerminalOnlyRecoveryKey(receipt.fillTurnId)
  return {
    receipt, identity, dispatchOwnerId,
    recovery: {
      id: `agent-${recoveryKey}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC,
      aggregateId: receipt.sessionId, idempotencyKey: recoveryKey,
      payload: {
        schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_SCHEMA, state: "claimed", userId: receipt.userId,
        sessionId: receipt.sessionId, fillTurnId: receipt.fillTurnId, rootTaskId: receipt.rootTaskId,
        receiptId: identity.id, receiptDigest: digest, applicationTaskId: receipt.applicationTaskId,
        approvalId: receipt.approvalId, wakeEventId: receipt.wakeEventId, wakeOutboxId: receipt.wakeOutboxId,
        dispatchId: receipt.dispatchId, dispatchOwnerId, dispatchGeneration: receipt.dispatchGeneration,
        leaseOwnerId: dispatchOwnerId, turnLeaseVersion: receipt.priorLeaseVersion + 1,
        turnRevision: receipt.approvedTurnRevision + 2, recoveredLeaseVersion: null, recoveredTurnRevision: null,
      },
    },
  }
}

function codeOf(error: unknown): string | null {
  if (!error || typeof error !== "object") return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

describeWithPostgres("Turn dispatch and claim lock order on disposable PostgreSQL", () => {
  const schema = `turn_lock_${randomUUID().replaceAll("-", "")}`
  const pool = new PgPool({ connectionString: databaseUrl!, max: 8 })
  const appPrefix = `turn521_${process.pid}_${randomUUID().slice(0, 8)}`

  beforeAll(async () => {
    const client = await pool.connect()
    try {
      await client.query(`CREATE SCHEMA "${schema}"`)
      await client.query(`SET search_path TO "${schema}"`)
      await client.query(`CREATE TABLE "agent_sessions" (
        "id" text PRIMARY KEY, "userId" text NOT NULL, "status" text NOT NULL
      )`)
      await client.query(`CREATE TABLE "agent_turns" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "userId" text NOT NULL,
        "rootTaskId" text, "source" text NOT NULL, "executionMode" text,
        "input" jsonb NOT NULL DEFAULT '{}'::jsonb, "completedAt" timestamptz,
        "status" text NOT NULL DEFAULT 'queued', "leaseOwnerId" text,
        "leaseStartedAt" timestamptz, "leaseExpiresAt" timestamptz,
        "leaseVersion" integer NOT NULL DEFAULT 0, "revision" integer NOT NULL DEFAULT 0,
        "startedAt" timestamptz, "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamp(3) without time zone NOT NULL DEFAULT now()
      )`)
      await client.query(`CREATE TABLE "agent_events" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL,
        "sequence" bigint NOT NULL, "type" text NOT NULL
      )`)
      await client.query(`CREATE TABLE "agent_outbox" (
        "id" text PRIMARY KEY, "topic" text NOT NULL, "aggregateId" text NOT NULL,
        "idempotencyKey" text NOT NULL UNIQUE, "payload" jsonb NOT NULL,
        "publishedAt" timestamptz, "lastError" text, "attemptCount" integer NOT NULL DEFAULT 0
      )`)
      await client.query(`CREATE TABLE "application_tasks" (
        "id" text PRIMARY KEY, "userId" text NOT NULL, "jobId" text NOT NULL, "sessionId" text NOT NULL,
        "fillTurnId" text NOT NULL, "fillTurnSessionId" text NOT NULL, "fillTurnUserId" text NOT NULL,
        "workerTaskId" text, "status" text NOT NULL DEFAULT 'waiting_for_authorization',
        "checkpoint" text NOT NULL DEFAULT 'form_filled'
      )`)
      await client.query(`CREATE TABLE "application_task_events" (
        "id" text PRIMARY KEY, "taskId" text NOT NULL, "type" text NOT NULL, "actor" text NOT NULL,
        "body" text NOT NULL, "data" jsonb NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now()
      )`)
      await client.query(`CREATE TABLE "Job" ("id" text PRIMARY KEY, "userId" text NOT NULL)`)
      await client.query(`CREATE TABLE "sub_agent_tasks" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL, "rootTaskId" text NOT NULL,
        "parentTaskId" text, "depth" integer NOT NULL, "role" text NOT NULL, "taskType" text NOT NULL,
        "status" text NOT NULL, "attemptCount" integer NOT NULL, "leaseOwner" text, "leaseExpiresAt" timestamptz,
        "interruptRequestedAt" timestamptz, "failureReason" text, "completedAt" timestamptz, "closedAt" timestamptz,
        "nextAttemptAt" timestamptz, "result" jsonb, "absoluteDeadlineAt" timestamptz
      )`)
      await client.query(`CREATE TABLE "agent_executions" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "userId" text NOT NULL, "attemptCount" integer NOT NULL,
        "status" text NOT NULL, "checkpoint" text NOT NULL, "state" jsonb NOT NULL
      )`)
      await client.query(`CREATE TABLE "agent_approvals" (
        "id" text PRIMARY KEY, "userId" text NOT NULL, "sessionId" text NOT NULL, "turnId" text NOT NULL,
        "jobId" text NOT NULL, "type" text NOT NULL, "status" text NOT NULL, "toolCallId" text NOT NULL,
        "title" text NOT NULL, "body" text NOT NULL, "impact" jsonb NOT NULL, "payload" jsonb NOT NULL,
        "resourceHash" text NOT NULL, "materialHash" text NOT NULL, "answersHash" text NOT NULL,
        "scopeHash" text NOT NULL, "nonceHash" text NOT NULL, "revision" integer NOT NULL, "expiresAt" timestamptz NOT NULL,
        "decidedAt" timestamptz, "consumedAt" timestamptz
      )`)
      await client.query(`CREATE TABLE "agent_items" (
        "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL, "type" text NOT NULL,
        "status" text NOT NULL, "revision" integer NOT NULL, "startedAt" timestamptz NOT NULL,
        "content" jsonb NOT NULL, "completedAt" timestamptz
      )`)
      await client.query(`CREATE TABLE "submission_attempt" (
        "id" text PRIMARY KEY, "receiptId" text NOT NULL, "userId" text NOT NULL, "jobId" text NOT NULL
      )`)
    } finally {
      client.release()
    }
  })

  afterAll(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool.end()
    }
  })

  function scopedPool(
    applicationName: string,
    holdClaim?: { locked: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> },
    afterSessionLock?: () => Promise<void>,
    workerRole?: string,
  ): LeasePool {
    return {
      connect: async () => {
        const client = await pool.connect()
        await client.query(`SET search_path TO "${schema}"`)
        await client.query("SELECT set_config('application_name', $1, false)", [applicationName])
        if (!holdClaim && !afterSessionLock && !workerRole) return client
        const originalQuery = client.query.bind(client) as (query: string, values?: unknown[]) => Promise<unknown>
        return {
          query: async (query: string, values?: unknown[]) => {
            const result = await originalQuery(query, values)
            if (query === "BEGIN" && workerRole) {
              const role = `"${workerRole.replaceAll('"', '""')}"`
              await originalQuery(`SET LOCAL ROLE ${role}`)
            }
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

  function scopedLoginPool(user: string, password: string, applicationName: string): { login: PgPool; lease: LeasePool } {
    const url = new URL(databaseUrl!)
    url.username = user
    url.password = password
    const login = new PgPool({ connectionString: url.toString(), max: 4 })
    const lease = {
      connect: async () => {
        const client = await login.connect()
        await client.query(`SET search_path TO "${schema}"`)
        await client.query("SELECT set_config('application_name', $1, false)", [applicationName])
        return client
      },
    } as unknown as LeasePool
    return { login, lease }
  }

  async function createLoginRole(role: string, password: string): Promise<void> {
    await pool.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
      PASSWORD '${password}'`)
  }

  async function grantScannerTableAccess(role: string): Promise<void> {
    await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`)
    await pool.query(`GRANT SELECT,UPDATE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`)
  }

  async function waitUntilApplicationIsLockBlocked(applicationName: string, label: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const result = await pool.query<{ wait_event_type: string | null; state: string }>(
        `SELECT wait_event_type, state FROM pg_stat_activity WHERE application_name = $1`,
        [applicationName],
      )
      if (result.rows[0]?.state === "active" && result.rows[0]?.wait_event_type === "Lock") return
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

  it("re-arms a published queued Turn behind the Session-first dispatch lock without taking the Turn lock first", async () => {
    const sessionId = `repair-session-${randomUUID()}`
    const turnId = `repair-turn-${randomUUID()}`
    const userId = `repair-user-${randomUUID()}`
    const dispatchId = `dispatch-${randomUUID()}`
    const payload: TurnJobPayload = { turnId, sessionId, ownerId: "recovery" }
    const repairApp = `${appPrefix}_repair`
    const dispatchApp = `${appPrefix}_persist`
    await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id", "userId", "status") VALUES ($1, $2, 'running')`, [sessionId, userId])
    await pool.query(`INSERT INTO "${schema}"."agent_turns" ("id", "sessionId", "userId", "source", "executionMode", "status") VALUES ($1, $2, $3, 'user', NULL, 'queued')`, [turnId, sessionId, userId])
    await pool.query(
      `INSERT INTO "${schema}"."agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount")
       VALUES ($1, $2, $3, $4, $5::jsonb, now(), 3)`,
      [dispatchId, TURN_DISPATCH_TOPIC, sessionId, turnDispatchKey(turnId), JSON.stringify(payload)],
    )

    const repairProbeStarted = deferred()
    const continueRepair = deferred()
    const queue: TurnDispatchQueue = {
      add: async () => undefined,
      getJobState: async () => {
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
    const repaired = await pool.query<{ attemptCount: number; publishedAt: string | null }>(
      `SELECT "attemptCount", "publishedAt"::text AS "publishedAt" FROM "${schema}"."agent_outbox" WHERE "id" = $1`,
      [dispatchId],
    )
    expect(repaired.rows[0]).toMatchObject({ attemptCount: 4, publishedAt: null })
  }, 15_000)

  it("advances past multiple blocked reviewed pages, rolls back a failed scan, and wraps by millisecond time plus ID", async () => {
    await pool.query(`TRUNCATE TABLE "${schema}"."agent_turns", "${schema}"."agent_sessions",
      "${schema}"."application_tasks", "${schema}"."application_task_events", "${schema}"."agent_outbox"`)
    const userId = `fair-user-${randomUUID()}`, sessionId = `fair-session-${randomUUID()}`
    const prefix = `fair-turn-${randomUUID()}`, blockedIds = [1, 2, 3, 4].map(index => `${prefix}-blocked-${index}`)
    const ordinaryId = `${prefix}-ordinary`, now = new Date("2031-02-01T00:00:00.000Z")
    const seed = await pool.connect()
    try {
      await seed.query(`SET search_path TO "${schema}"`)
      await seed.query(`INSERT INTO "agent_sessions" ("id","userId","status") VALUES ($1,$2,'running')`, [sessionId, userId])
      for (const [index, turnId] of blockedIds.entries()) {
        const applicationTaskId = `fair-application-${randomUUID()}`
        await seed.query(`INSERT INTO "agent_turns"
          ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
           "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
          VALUES ($1,$2,$3,NULL,'user',NULL,'{}'::jsonb,'in_progress',NULL,NULL,NULL,1,1,$4::timestamp(3))`,
        [turnId, sessionId, userId, index < 2 ? "2031-01-30T00:00:00.000" : "2031-01-30T00:00:00.001"])
        await seed.query(`INSERT INTO "application_tasks"
          ("id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId","workerTaskId")
          VALUES ($1,$2,$3,$4,$5,$4,$2,$6)`, [applicationTaskId, userId, `fair-job-${randomUUID()}`,
          sessionId, turnId, `fair-worker-${randomUUID()}`])
        await seed.query(`INSERT INTO "application_task_events" ("id","taskId","type","actor","body","data")
          VALUES ($1,$2,'reviewed_fill_submit_generation_captured','worker','Blocked reviewed generation', '{}'::jsonb)`,
        [`fair-event-${randomUUID()}`, applicationTaskId])
      }
      await seed.query(`INSERT INTO "agent_turns"
        ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
         "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,NULL,'user',NULL,'{}'::jsonb,'in_progress','ordinary-owner',$4,$5,2,1,$6::timestamp(3))`,
      [ordinaryId, sessionId, userId, new Date("2031-01-30T00:00:00.000Z"), new Date("2031-01-31T00:00:00.000Z"), "2031-01-30T00:00:00.002"])
    } finally { seed.release() }

    const basePool = scopedPool(`${appPrefix}_fair_recovery`), scanParams: unknown[][] = []
    let scanObserved = false, failFirstScanCommit = true
    const scanPool: LeasePool = {
      connect: async () => {
        const client = await basePool.connect() as PoolClient
        const query = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<unknown>
        return {
          query: async (sql: string, values?: unknown[]) => {
            if (sql.includes('"hasReviewedGenerationCandidate"')) { scanObserved = true; scanParams.push([...(values ?? [])]) }
            if (sql === "COMMIT" && scanObserved && failFirstScanCommit) {
              failFirstScanCommit = false
              throw new Error("synthetic scan commit failure")
            }
            return query(sql, values)
          },
          release: () => client.release(),
        } as unknown as PoolClient
      },
    }
    await expect(reclaimExpiredTurns(scanPool, now, 2)).rejects.toThrow("synthetic scan commit failure")
    expect(scanParams[0]?.slice(1)).toEqual([2, null, null, false])
    await expect(reclaimExpiredTurns(scanPool, now, 2)).resolves.toEqual([])
    expect(scanParams[1]?.slice(1)).toEqual([2, null, null, false])
    await expect(reclaimExpiredTurns(scanPool, now, 2)).resolves.toEqual([])
    expect(scanParams[2]?.slice(1)).toEqual([2, "2031-01-30T00:00:00.000", blockedIds[1], false])
    await expect(reclaimExpiredTurns(scanPool, now, 2)).resolves.toEqual([
      { turnId: ordinaryId, sessionId, previousLeaseVersion: 2 },
    ])
    expect(scanParams.slice(-2).map(params => params.slice(1))).toEqual([
      [2, "2031-01-30T00:00:00.001", blockedIds[3], false],
      [1, "2031-01-30T00:00:00.001", blockedIds[3], true],
    ])
    const blocked = await pool.query(`SELECT "id","status","leaseOwnerId","leaseVersion","revision"
      FROM "${schema}"."agent_turns" WHERE "id"=ANY($1::text[]) ORDER BY "id"`, [blockedIds])
    expect(blocked.rows).toHaveLength(4)
    expect(blocked.rows.every(row => row.status === "in_progress" && row.leaseOwnerId === null
      && row.leaseVersion === 1 && row.revision === 1)).toBe(true)
    const ordinary = await pool.query(`SELECT "status","leaseOwnerId","leaseVersion","revision"
      FROM "${schema}"."agent_turns" WHERE "id"=$1`, [ordinaryId])
    expect(ordinary.rows).toEqual([{ status: "queued", leaseOwnerId: null, leaseVersion: 3, revision: 2 }])
  }, 15_000)

  it("isolates one failed reviewed receipt while ordinary and scheduled Turn recovery commit", async () => {
    await pool.query(`TRUNCATE TABLE "${schema}"."agent_turns","${schema}"."agent_sessions",
      "${schema}"."agent_outbox","${schema}"."application_tasks","${schema}"."application_task_events",
      "${schema}"."Job","${schema}"."sub_agent_tasks","${schema}"."agent_executions",
      "${schema}"."agent_approvals","${schema}"."agent_items","${schema}"."submission_attempt"`)
    const now = new Date("2031-02-01T00:00:00.000Z")
    const started = new Date("2031-01-30T00:00:00.000Z")
    const expired = new Date("2031-01-31T00:00:00.000Z")
    const approvalExpiresAt = new Date("2035-01-01T00:00:00.000Z")
    const mixedPrefix = `mixed-${randomUUID()}`
    const workerRole = `recovery_scan_mixed_${randomUUID().replaceAll("-", "")}`
    const workerPassword = randomUUID().replaceAll("-", "")
    const priorEnabled = process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
    const reviewed = {
      userId: `review-user-${randomUUID()}`, sessionId: `review-session-${randomUUID()}`,
      turnId: `${mixedPrefix}-a-reviewed`, rootTaskId: `review-root-${randomUUID()}`,
      fillerTaskId: `review-filler-${randomUUID()}`,
      workerTaskId: `review-worker-${randomUUID()}`, applicationTaskId: `review-app-${randomUUID()}`,
      jobId: `review-job-${randomUUID()}`, sourceTurnId: `source-turn-${randomUUID()}`,
      executionId: `submit-${randomUUID()}`, ownerId: `review-owner-${randomUUID()}`,
    }
    const ordinary = {
      userId: `ordinary-user-${randomUUID()}`, sessionId: `ordinary-session-${randomUUID()}`,
      turnId: `${mixedPrefix}-b-ordinary`,
    }
    const scheduled = {
      userId: `scheduled-user-${randomUUID()}`, sessionId: `scheduled-session-${randomUUID()}`,
      turnId: `scheduled-turn-${randomUUID()}`, rootTaskId: `scheduled-root-${randomUUID()}`,
    }
    const gate = await scheduledGateFixture({ ...scheduled, turnLeaseExpiresAt: expired, approvalExpiresAt })
    const previousWorkerSecret = process.env.AGENT_WORKER_SECRET
    const workerPools: Array<ReturnType<typeof scopedLoginPool>> = []
    function newWorkerPool(): ReturnType<typeof scopedLoginPool> {
      const wrapper = scopedLoginPool(workerRole, workerPassword, `${appPrefix}_mixed_${workerPools.length}`)
      workerPools.push(wrapper)
      return wrapper
    }
    async function closeWorkerPool(wrapper: ReturnType<typeof scopedLoginPool>): Promise<void> {
      const index = workerPools.indexOf(wrapper)
      if (index >= 0) workerPools.splice(index, 1)
      await wrapper.login.end().catch(() => undefined)
    }
    async function scanFresh(limit: number): Promise<Awaited<ReturnType<typeof reclaimExpiredTurns>>> {
      const wrapper = newWorkerPool()
      try { return await reclaimExpiredTurns(wrapper.lease, now, limit) }
      finally { await closeWorkerPool(wrapper) }
    }
    async function resetCursor(): Promise<void> {
      await pool.query(`UPDATE public."agent_recovery_scanner_cursors" SET "cursorUpdatedAt"=NULL,"cursorTurnId"=NULL,
        "throughUpdatedAt"=NULL,"throughTurnId"=NULL`)
      await pool.query(`UPDATE public."agent_recovery_scanner_scheduler" SET "nextLane"=0 WHERE "id"=1`)
    }
    try {
      await resetCursor()
      await createLoginRole(workerRole, workerPassword)
      await grantScannerTableAccess(workerRole)
      await pool.query(`GRANT INSERT ON TABLE "${schema}"."agent_outbox" TO "${workerRole}"`)
      await pool.query(`GRANT applymate_recovery_scanner TO "${workerRole}" WITH SET TRUE, INHERIT FALSE, ADMIN FALSE`)
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id","userId","status") VALUES
        ($1,$2,'running'),($3,$4,'running'),($5,$6,'running')`, [
        reviewed.sessionId, reviewed.userId, ordinary.sessionId, ordinary.userId, scheduled.sessionId, scheduled.userId,
      ])
      const source = {
        schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1",
        sourceTurnId: reviewed.sourceTurnId,
      }
      await pool.query(`INSERT INTO "${schema}"."agent_turns"
        ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
         "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,$4,'user','canonical_task_graph',$5::jsonb,'in_progress',$6,$7,$8,4,7,$9),
          ($10,$11,$12,NULL,'user',NULL,'{}'::jsonb,'in_progress','ordinary-owner',$7,$8,2,1,$9),
          ($13,$14,$15,$16,'automation','canonical_task_graph',$17::jsonb,'waiting_for_approval',$18,$7,$8,$19,3,$9)`, [
        reviewed.turnId, reviewed.sessionId, reviewed.userId, reviewed.rootTaskId, JSON.stringify({ reviewedApplicationMaterialSource: source }), reviewed.ownerId,
        started, expired, started, ordinary.turnId, ordinary.sessionId, ordinary.userId, scheduled.turnId, scheduled.sessionId,
        scheduled.userId, scheduled.rootTaskId, JSON.stringify({ automationRunMode: "scheduled" }), gate.turnLeaseOwnerId, gate.turnLeaseVersion,
      ])
      await pool.query(`INSERT INTO "${schema}"."sub_agent_tasks"
        ("id","sessionId","turnId","rootTaskId","parentTaskId","depth","role","taskType","status","attemptCount",
         "leaseOwner","leaseExpiresAt","interruptRequestedAt","failureReason","completedAt","closedAt","nextAttemptAt","result")
        VALUES ($1,$2,$3,$1,NULL,0,'orchestrator','root','running',1,$4,$5,NULL,NULL,NULL,NULL,NULL,NULL),
          ($6,$2,$3,$1,$1,1,'application_filler','application_fill_for_review','completed',2,NULL,NULL,NULL,NULL,$7,NULL,NULL,NULL),
          ($8,$9,$10,$8,NULL,0,'orchestrator','root','running',1,$11,$5,NULL,NULL,NULL,NULL,NULL,NULL)`, [
        reviewed.rootTaskId, reviewed.sessionId, reviewed.turnId, reviewed.ownerId, expired,
        reviewed.fillerTaskId, started, scheduled.rootTaskId, scheduled.sessionId, scheduled.turnId, gate.turnLeaseOwnerId,
      ])
      const generation = {
        schemaVersion: "agent-harness.v2.active-reviewed-fill-submit-generation.v1",
        sourceTurnId: reviewed.sourceTurnId, rootTaskId: reviewed.rootTaskId, turnOwnerId: reviewed.ownerId,
        turnLeaseVersion: 4, turnLeaseStartedAt: started.toISOString(), turnLeaseExpiresAt: expired.toISOString(), turnRevision: 7,
        rootAttemptCount: 1, rootLeaseOwnerId: reviewed.ownerId, rootLeaseExpiresAt: expired.toISOString(),
        fillerTaskId: reviewed.fillerTaskId, fillerAttemptCount: 2,
        userId: reviewed.userId, sessionId: reviewed.sessionId, turnId: reviewed.turnId, fillTurnId: reviewed.turnId,
        applicationTaskId: reviewed.applicationTaskId, jobId: reviewed.jobId, workerTaskId: reviewed.workerTaskId,
        approvalId: `approval-${randomUUID()}`, constraintHash: "c".repeat(64), reservationId: `reservation-${randomUUID()}`,
        artifactHash: "d".repeat(64), consumedAt: started.toISOString(), executionId: reviewed.executionId,
        startEventId: `evt_${reviewed.executionId}`,
      }
      await pool.query(`INSERT INTO "${schema}"."Job" ("id","userId") VALUES ($1,$2)`, [reviewed.jobId, reviewed.userId])
      await pool.query(`INSERT INTO "${schema}"."application_tasks"
        ("id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId","workerTaskId")
        VALUES ($1,$2,$3,$4,$5,$4,$2,$6)`, [reviewed.applicationTaskId, reviewed.userId, reviewed.jobId,
        reviewed.sessionId, reviewed.turnId, reviewed.workerTaskId])
      const startMarker = {
        executionId: reviewed.executionId, workerTaskId: reviewed.workerTaskId, applicationTaskId: reviewed.applicationTaskId,
        userId: reviewed.userId, jobId: reviewed.jobId, sessionId: reviewed.sessionId, fillTurnId: reviewed.turnId,
        approvalId: generation.approvalId, constraintHash: generation.constraintHash,
      }
      await pool.query(`INSERT INTO "${schema}"."application_task_events" ("id","taskId","type","actor","body","data") VALUES
        ($1,$2,'submission_execution_started','worker','Submit execution started',$3::jsonb),
        ($4,$2,'reviewed_fill_submit_generation_captured','worker','Active reviewed Fill submit generation captured',$5::jsonb)`, [
        `evt_${reviewed.executionId}`, reviewed.applicationTaskId, JSON.stringify(startMarker),
        `evt_reviewed_submit_generation_${reviewed.executionId}`, JSON.stringify(generation),
      ])
      const dispatchPayload = { turnId: reviewed.turnId, sessionId: reviewed.sessionId, ownerId: reviewed.ownerId }
      const dispatchId = `dispatch-${randomUUID()}`
      const dispatchKey = turnDispatchKey(reviewed.turnId)
      await pool.query(`INSERT INTO "${schema}"."agent_outbox"
        ("id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount")
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,3)`, [dispatchId, TURN_DISPATCH_TOPIC, reviewed.sessionId,
        dispatchKey, JSON.stringify(dispatchPayload), started])
      await pool.query(`INSERT INTO "${schema}"."agent_executions" ("id","sessionId","userId","attemptCount","status","checkpoint","state")
        VALUES ($1,$2,$3,$4,'running','gate',$5::jsonb)`, [
        gate.executionId, scheduled.sessionId, scheduled.userId, gate.executionAttemptCount, JSON.stringify(gate.state),
      ])
      await pool.query(`INSERT INTO "${schema}"."agent_approvals"
        ("id","userId","sessionId","turnId","jobId","type","status","toolCallId","title","body","impact","payload",
         "resourceHash","materialHash","answersHash","scopeHash","nonceHash","revision","expiresAt","decidedAt","consumedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21)`, [
        gate.approval.id, gate.approval.userId, gate.approval.sessionId, gate.approval.turnId, gate.approval.jobId,
        gate.approval.type, gate.approval.status, gate.approval.toolCallId, gate.approval.title, gate.approval.body,
        JSON.stringify(gate.approval.impact), JSON.stringify(gate.approval.payload), gate.approval.resourceHash,
        gate.approval.materialHash, gate.approval.answersHash, gate.approval.scopeHash, gate.approval.nonceHash,
        gate.approval.revision, gate.approval.expiresAt, gate.approval.decidedAt, gate.approval.consumedAt,
      ])
      await pool.query(`INSERT INTO "${schema}"."agent_items" ("id","sessionId","turnId","type","status","revision","startedAt","content","completedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`, [
        gate.waitItem.id, gate.waitItem.sessionId, gate.waitItem.turnId, gate.waitItem.type, gate.waitItem.status,
        gate.waitItem.revision, gate.waitItem.startedAt, JSON.stringify(gate.waitItem.content), gate.waitItem.completedAt,
      ])

      await pool.query(`CREATE FUNCTION "${schema}".reject_active_reclaim_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."topic" = 'agent.reviewed-fill.active-reclaim.v1' THEN
            RAISE EXCEPTION 'synthetic candidate-local receipt failure' USING ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END
      $$`)
      await pool.query(`CREATE TRIGGER reject_active_reclaim_receipt BEFORE INSERT ON "${schema}"."agent_outbox"
        FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_active_reclaim_receipt()`)
      process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = "true"
      process.env.AGENT_WORKER_SECRET = scheduledRecoverySecret

      await expect(scanFresh(3)).resolves.toEqual([
        { turnId: scheduled.turnId, sessionId: scheduled.sessionId, previousLeaseVersion: gate.turnLeaseVersion },
        { turnId: ordinary.turnId, sessionId: ordinary.sessionId, previousLeaseVersion: 2 },
      ])
      const failedScanCursor = await pool.query(`SELECT to_char("cursorUpdatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "cursorUpdatedAt",
        "cursorTurnId","throughTurnId" FROM public."agent_recovery_scanner_cursors" WHERE "lane"='stale_in_progress'`)
      expect(failedScanCursor.rows[0]).toMatchObject({
        cursorUpdatedAt: "2031-01-30T00:00:00.000", cursorTurnId: ordinary.turnId,
      })
      const afterFailure = await pool.query(`SELECT "id","status","leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision"
        FROM "${schema}"."agent_turns" WHERE "id"=ANY($1::text[]) ORDER BY "id"`, [[reviewed.turnId, ordinary.turnId, scheduled.turnId]])
      const failedReviewed = afterFailure.rows.find(row => row.id === reviewed.turnId)
      const recoveredOrdinary = afterFailure.rows.find(row => row.id === ordinary.turnId)
      const recoveredScheduled = afterFailure.rows.find(row => row.id === scheduled.turnId)
      expect(failedReviewed).toMatchObject({ id: reviewed.turnId, status: "in_progress", leaseOwnerId: reviewed.ownerId, leaseVersion: 4, revision: 7 })
      expect(failedReviewed?.leaseStartedAt?.toISOString()).toBe(started.toISOString())
      expect(failedReviewed?.leaseExpiresAt?.toISOString()).toBe(expired.toISOString())
      expect(recoveredOrdinary).toMatchObject({ id: ordinary.turnId, status: "queued", leaseOwnerId: null, leaseVersion: 3, revision: 2 })
      expect(recoveredScheduled).toMatchObject({ id: scheduled.turnId, status: "queued", leaseOwnerId: null, leaseVersion: 8, revision: 4 })
      const failedReceiptCount = await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."agent_outbox"
        WHERE "topic"='agent.reviewed-fill.active-reclaim.v1'`)
      const preservedDispatch = await pool.query(`SELECT "id","payload","publishedAt","attemptCount","lastError" FROM "${schema}"."agent_outbox"
        WHERE "idempotencyKey"=$1`, [dispatchKey])
      expect(failedReceiptCount.rows[0]?.count).toBe(0)
      expect(preservedDispatch.rows).toEqual([{ id: dispatchId, payload: dispatchPayload, publishedAt: started, attemptCount: 3, lastError: null }])
      const pendingApproval = await pool.query(`SELECT "status","decidedAt","consumedAt" FROM "${schema}"."agent_approvals" WHERE "id"=$1`, [gate.approval.id])
      expect(pendingApproval.rows).toEqual([{ status: "pending", decidedAt: null, consumedAt: null }])

      await pool.query(`DROP TRIGGER reject_active_reclaim_receipt ON "${schema}"."agent_outbox"`)
      // The first committed sweep must finish before the failed reviewed candidate is eligible again.
      await expect(scanFresh(3)).resolves.toEqual([])
      await expect(scanFresh(3)).resolves.toEqual([
        { turnId: reviewed.turnId, sessionId: reviewed.sessionId, previousLeaseVersion: 4, dispatchLane: "active_reviewed_fill" },
      ])
      const acceptedReceiptCount = await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."agent_outbox"
        WHERE "topic"='agent.reviewed-fill.active-reclaim.v1'`)
      expect(acceptedReceiptCount.rows[0]?.count).toBe(1)
      const reviewedQueued = await pool.query(`SELECT "status","leaseOwnerId","leaseStartedAt","leaseExpiresAt","leaseVersion","revision"
        FROM "${schema}"."agent_turns" WHERE "id"=$1`, [reviewed.turnId])
      expect(reviewedQueued.rows[0]).toMatchObject({ status: "queued", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 5, revision: 8 })
      expect((await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."agent_outbox" WHERE "idempotencyKey"=$1`, [dispatchKey])).rows[0]?.count).toBe(1)
      await expect(scanFresh(3)).resolves.toEqual([])
      expect((await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."agent_outbox"
        WHERE "topic"='agent.reviewed-fill.active-reclaim.v1'`)).rows[0]?.count).toBe(1)
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS reject_active_reclaim_receipt ON "${schema}"."agent_outbox"`)
      await pool.query(`DROP FUNCTION IF EXISTS "${schema}".reject_active_reclaim_receipt()`)
      await resetCursor().catch(() => undefined)
      for (const wrapper of [...workerPools]) await closeWorkerPool(wrapper)
      await pool.query(`REVOKE applymate_recovery_scanner FROM "${workerRole}"`).catch(() => undefined)
      await pool.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${workerRole}"`).catch(() => undefined)
      await pool.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${workerRole}"`).catch(() => undefined)
      await pool.query(`DROP ROLE "${workerRole}"`).catch(() => undefined)
      if (priorEnabled === undefined) delete process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
      else process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = priorEnabled
      if (previousWorkerSecret === undefined) delete process.env.AGENT_WORKER_SECRET
      else process.env.AGENT_WORKER_SECRET = previousWorkerSecret
    }
  })

  it("persists round-robin progress across terminal Fill, stale Turn, and scheduled Gate lanes", async () => {
    const now = new Date("2031-02-01T00:00:00.000Z")
    const started = new Date("2031-01-30T00:00:00.000Z"), expired = new Date("2031-01-31T00:00:00.000Z")
    const workerRole = `recovery_scan_worker_${randomUUID().replaceAll("-", "")}`
    const workerPassword = randomUUID().replaceAll("-", "")
    const priorEnabled = process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
    const priorSecret = process.env.AGENT_WORKER_SECRET
    let roleCreated = false
    const workerPools: Array<ReturnType<typeof scopedLoginPool>> = []
    let heldClient: PoolClient | undefined
    const companionTriggerName = `suppress_companion_${randomUUID().replaceAll("-", "")}`
    const companionFunctionName = `${companionTriggerName}_fn`
    const cursorTriggerName = `fail_cursor_${randomUUID().replaceAll("-", "")}`
    const cursorFunctionName = `${cursorTriggerName}_fn`
    const tiePrefix = `cursor-${randomUUID()}`
    const invalidTerminal = terminalFillFixture({
      userId: `terminal-invalid-user-${randomUUID()}`, sessionId: `terminal-invalid-session-${randomUUID()}`,
      turnId: `${tiePrefix}-terminal-a-proof-refusal`, rootTaskId: `terminal-invalid-root-${randomUUID()}`,
      applicationTaskId: `terminal-invalid-app-${randomUUID()}`, jobId: `terminal-invalid-job-${randomUUID()}`,
      fillerTaskId: `terminal-invalid-filler-${randomUUID()}`,
    })
    const conflictTerminal = terminalFillFixture({
      userId: `terminal-conflict-user-${randomUUID()}`, sessionId: `terminal-conflict-session-${randomUUID()}`,
      turnId: `${tiePrefix}-terminal-b-companion-conflict`, rootTaskId: `terminal-conflict-root-${randomUUID()}`,
      applicationTaskId: `terminal-conflict-app-${randomUUID()}`, jobId: `terminal-conflict-job-${randomUUID()}`,
      fillerTaskId: `terminal-conflict-filler-${randomUUID()}`,
    })
    const validTerminal = terminalFillFixture({
      userId: `terminal-valid-user-${randomUUID()}`, sessionId: `terminal-valid-session-${randomUUID()}`,
      turnId: `${tiePrefix}-terminal-c-valid`, rootTaskId: `terminal-valid-root-${randomUUID()}`,
      applicationTaskId: `terminal-valid-app-${randomUUID()}`, jobId: `terminal-valid-job-${randomUUID()}`,
      fillerTaskId: `terminal-valid-filler-${randomUUID()}`,
    })
    const reviewedRefusal = { userId: `cursor-reviewed-refusal-user-${randomUUID()}`,
      sessionId: `cursor-reviewed-refusal-session-${randomUUID()}`, turnId: `${tiePrefix}-stale-a-reviewed-refusal`,
      rootTaskId: `cursor-reviewed-refusal-root-${randomUUID()}`, applicationTaskId: `cursor-reviewed-refusal-app-${randomUUID()}`,
      jobId: `cursor-reviewed-refusal-job-${randomUUID()}`, workerTaskId: `cursor-reviewed-refusal-worker-${randomUUID()}` }
    const ordinary = { userId: `cursor-ordinary-user-${randomUUID()}`, sessionId: `cursor-ordinary-session-${randomUUID()}`,
      turnId: `${tiePrefix}-stale-b-ordinary` }
    const ordinaryTie = { userId: `cursor-ordinary-tie-user-${randomUUID()}`, sessionId: `cursor-ordinary-tie-session-${randomUUID()}`,
      turnId: `${tiePrefix}-stale-c-ordinary` }
    const lateOrdinary = { userId: `cursor-late-user-${randomUUID()}`, sessionId: `cursor-late-session-${randomUUID()}`,
      turnId: `${tiePrefix}-stale-z-after-high-water` }
    const scheduled = { userId: `cursor-scheduled-user-${randomUUID()}`, sessionId: `cursor-scheduled-session-${randomUUID()}`,
      turnId: `${tiePrefix}-scheduled-a-proof-refusal`, rootTaskId: `cursor-scheduled-root-${randomUUID()}` }
    const scheduledValid = { userId: `cursor-scheduled-valid-user-${randomUUID()}`,
      sessionId: `cursor-scheduled-valid-session-${randomUUID()}`, turnId: `${tiePrefix}-scheduled-b-valid`,
      rootTaskId: `cursor-scheduled-valid-root-${randomUUID()}` }
    const gate = await scheduledGateFixture({ ...scheduled, turnLeaseExpiresAt: expired,
      approvalExpiresAt: new Date("2035-01-01T00:00:00.000Z") })
    const validGate = await scheduledGateFixture({ ...scheduledValid, turnLeaseExpiresAt: expired,
      approvalExpiresAt: new Date("2035-01-01T00:00:00.000Z") })
    const staleTime = "2031-01-30 00:00:00.001"
    const gateTime = "2031-01-30 00:00:00.002"
    const terminalTime = "2031-01-30 00:00:00.000"

    async function insertTerminalCandidate(fixture: ReturnType<typeof terminalFillFixture>, updatedAt: string, malformed = false): Promise<void> {
      const { receipt, identity, recovery, dispatchOwnerId } = fixture
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id","userId","status") VALUES ($1,$2,'running')`,
        [receipt.sessionId, receipt.userId])
      await pool.query(`INSERT INTO "${schema}"."agent_turns"
        ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
         "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,$4,'user','canonical_task_graph','{}'::jsonb,'in_progress',$5,$6,$7,5,12,$8::timestamp(3))`,
      [receipt.fillTurnId, receipt.sessionId, receipt.userId, receipt.rootTaskId, dispatchOwnerId, started, expired, updatedAt])
      await pool.query(`INSERT INTO "${schema}"."sub_agent_tasks"
        ("id","sessionId","turnId","rootTaskId","parentTaskId","depth","role","taskType","status","attemptCount")
        VALUES ($1,$2,$3,$1,NULL,0,'orchestrator','root','waiting_for_user',1)`,
      [receipt.rootTaskId, receipt.sessionId, receipt.fillTurnId])
      await pool.query(`INSERT INTO "${schema}"."Job" ("id","userId") VALUES ($1,$2)`, [receipt.jobId, receipt.userId])
      await pool.query(`INSERT INTO "${schema}"."application_tasks"
        ("id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId","workerTaskId","status","checkpoint")
        VALUES ($1,$2,$3,$4,$5,$4,$2,NULL,'waiting_for_authorization','form_filled')`,
      [receipt.applicationTaskId, receipt.userId, receipt.jobId, receipt.sessionId, receipt.fillTurnId])
      await pool.query(`INSERT INTO "${schema}"."agent_outbox"
        ("id","topic","aggregateId","idempotencyKey","payload","publishedAt","lastError","attemptCount")
        VALUES ($1,$2,$3,$4,$5::jsonb,NULL,NULL,0),($6,$7,$3,$8,$9::jsonb,NULL,NULL,0),
          ($10,$11,$3,$12,$13::jsonb,$14,NULL,4)`, [
        identity.id, identity.topic, identity.aggregateId, identity.idempotencyKey,
        JSON.stringify(malformed ? { ...receipt, schemaVersion: "invalid" } : receipt),
        recovery.id, recovery.topic, recovery.idempotencyKey, JSON.stringify(recovery.payload),
        receipt.dispatchId, TURN_DISPATCH_TOPIC, turnDispatchKey(receipt.fillTurnId),
        JSON.stringify({ turnId: receipt.fillTurnId, sessionId: receipt.sessionId, ownerId: dispatchOwnerId }), started,
      ])
    }

    async function insertOrdinaryCandidate(candidate: typeof ordinary | typeof ordinaryTie | typeof lateOrdinary,
      updatedAt: string): Promise<void> {
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id","userId","status") VALUES ($1,$2,'running')`,
        [candidate.sessionId, candidate.userId])
      await pool.query(`INSERT INTO "${schema}"."agent_turns"
        ("id","sessionId","userId","source","executionMode","status","leaseOwnerId","leaseStartedAt",
         "leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,'user',NULL,'in_progress','ordinary-owner',$4,$5,2,3,$6::timestamp(3))`,
      [candidate.turnId, candidate.sessionId, candidate.userId, started, expired, updatedAt])
    }

    async function insertReviewedRefusalCandidate(): Promise<void> {
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id","userId","status") VALUES ($1,$2,'running')`,
        [reviewedRefusal.sessionId, reviewedRefusal.userId])
      await pool.query(`INSERT INTO "${schema}"."agent_turns"
        ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
         "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,$4,'user','canonical_task_graph','{}'::jsonb,'in_progress','reviewed-owner',$5,$6,4,7,$7::timestamp(3))`,
      [reviewedRefusal.turnId, reviewedRefusal.sessionId, reviewedRefusal.userId, reviewedRefusal.rootTaskId,
        started, expired, staleTime])
      await pool.query(`INSERT INTO "${schema}"."Job" ("id","userId") VALUES ($1,$2)`,
        [reviewedRefusal.jobId, reviewedRefusal.userId])
      await pool.query(`INSERT INTO "${schema}"."application_tasks"
        ("id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId","workerTaskId")
        VALUES ($1,$2,$3,$4,$5,$4,$2,$6)`, [reviewedRefusal.applicationTaskId, reviewedRefusal.userId,
        reviewedRefusal.jobId, reviewedRefusal.sessionId, reviewedRefusal.turnId, reviewedRefusal.workerTaskId])
      await pool.query(`INSERT INTO "${schema}"."application_task_events" ("id","taskId","type","actor","body","data")
        VALUES ($1,$2,'reviewed_fill_submit_generation_captured','worker','Malformed reviewed generation', '{}'::jsonb)`,
      [`evt_reviewed_refusal_${randomUUID()}`, reviewedRefusal.applicationTaskId])
    }

    async function insertScheduledCandidate(candidate: typeof scheduled | typeof scheduledValid,
      candidateGate: typeof gate, updatedAt: string, malformedProjection = false): Promise<void> {
      await pool.query(`INSERT INTO "${schema}"."agent_sessions" ("id","userId","status") VALUES ($1,$2,'running')`,
        [candidate.sessionId, candidate.userId])
      await pool.query(`INSERT INTO "${schema}"."agent_turns"
        ("id","sessionId","userId","rootTaskId","source","executionMode","input","status","leaseOwnerId",
         "leaseStartedAt","leaseExpiresAt","leaseVersion","revision","updatedAt")
        VALUES ($1,$2,$3,$4,'automation','canonical_task_graph',$5::jsonb,'waiting_for_approval',$6,$7,$8,$9,3,$10::timestamp(3))`,
      [candidate.turnId, candidate.sessionId, candidate.userId, candidate.rootTaskId,
        JSON.stringify({ automationRunMode: "scheduled" }), candidateGate.turnLeaseOwnerId, started, expired,
        candidateGate.turnLeaseVersion, updatedAt])
      await pool.query(`INSERT INTO "${schema}"."sub_agent_tasks"
        ("id","sessionId","turnId","rootTaskId","parentTaskId","depth","role","taskType","status","attemptCount","leaseOwner","leaseExpiresAt")
        VALUES ($1,$2,$3,$1,NULL,0,'orchestrator','root','running',1,$4,$5)`,
      [candidate.rootTaskId, candidate.sessionId, candidate.turnId, candidateGate.turnLeaseOwnerId, expired])
      await pool.query(`INSERT INTO "${schema}"."agent_executions"
        ("id","sessionId","userId","attemptCount","status","checkpoint","state")
        VALUES ($1,$2,$3,$4,'running','gate',$5::jsonb)`,
      [candidateGate.executionId, candidate.sessionId, candidate.userId, candidateGate.executionAttemptCount, JSON.stringify(candidateGate.state)])
      const approval = candidateGate.approval
      await pool.query(`INSERT INTO "${schema}"."agent_approvals"
        ("id","userId","sessionId","turnId","jobId","type","status","toolCallId","title","body","impact","payload",
         "resourceHash","materialHash","answersHash","scopeHash","nonceHash","revision","expiresAt","decidedAt","consumedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21)`, [
        approval.id, approval.userId, approval.sessionId, approval.turnId, approval.jobId, approval.type, approval.status,
        approval.toolCallId, approval.title, approval.body, JSON.stringify(approval.impact), JSON.stringify(approval.payload),
        approval.resourceHash, approval.materialHash, approval.answersHash, approval.scopeHash, approval.nonceHash,
        approval.revision, approval.expiresAt, approval.decidedAt, approval.consumedAt,
      ])
      await pool.query(`INSERT INTO "${schema}"."agent_items"
        ("id","sessionId","turnId","type","status","revision","startedAt","content","completedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`, [candidateGate.waitItem.id, candidate.sessionId, candidate.turnId,
        candidateGate.waitItem.type, candidateGate.waitItem.status, candidateGate.waitItem.revision, candidateGate.waitItem.startedAt,
        JSON.stringify(malformedProjection ? { ...candidateGate.waitItem.content, title: "mismatched synthetic title" }
          : candidateGate.waitItem.content), candidateGate.waitItem.completedAt])
    }

    async function resetCursor(): Promise<void> {
      await pool.query(`UPDATE public."agent_recovery_scanner_cursors" SET "cursorUpdatedAt"=NULL,"cursorTurnId"=NULL,
        "throughUpdatedAt"=NULL,"throughTurnId"=NULL`)
      await pool.query(`UPDATE public."agent_recovery_scanner_scheduler" SET "nextLane"=0 WHERE "id"=1`)
    }

    function newWorkerPool(label: string): ReturnType<typeof scopedLoginPool> {
      const wrapper = scopedLoginPool(workerRole, workerPassword, `${appPrefix}_${label}_${workerPools.length}`)
      workerPools.push(wrapper)
      return wrapper
    }
    async function closeWorkerPool(wrapper: ReturnType<typeof scopedLoginPool>): Promise<void> {
      const index = workerPools.indexOf(wrapper)
      if (index >= 0) workerPools.splice(index, 1)
      await wrapper.login.end().catch(() => undefined)
    }
    async function scanFresh(limit = 1): Promise<Awaited<ReturnType<typeof reclaimExpiredTurns>>> {
      const wrapper = newWorkerPool("durable_scan")
      try { return await reclaimExpiredTurns(wrapper.lease, now, limit) }
      finally { await closeWorkerPool(wrapper) }
    }
    async function scannerState(): Promise<Array<{ nextLane: number; lane: string; cursorUpdatedAt: string | null;
      cursorTurnId: string | null; throughUpdatedAt: string | null; throughTurnId: string | null }>> {
      const result = await pool.query(`SELECT scheduler."nextLane",cursor."lane",
        CASE WHEN cursor."cursorUpdatedAt" IS NULL THEN NULL ELSE to_char(cursor."cursorUpdatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END AS "cursorUpdatedAt",
        cursor."cursorTurnId",CASE WHEN cursor."throughUpdatedAt" IS NULL THEN NULL
          ELSE to_char(cursor."throughUpdatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') END AS "throughUpdatedAt",cursor."throughTurnId"
        FROM public."agent_recovery_scanner_scheduler" AS scheduler
        CROSS JOIN public."agent_recovery_scanner_cursors" AS cursor ORDER BY cursor."lane"`)
      return result.rows
    }
    async function laneState(lane: string) {
      return (await scannerState()).find(row => row.lane === lane)
    }

    try {
      await pool.query(`TRUNCATE TABLE "${schema}"."agent_turns","${schema}"."agent_sessions",
        "${schema}"."agent_outbox","${schema}"."application_tasks","${schema}"."application_task_events",
        "${schema}"."Job","${schema}"."sub_agent_tasks","${schema}"."agent_executions",
        "${schema}"."agent_approvals","${schema}"."agent_items","${schema}"."submission_attempt"`)
      await resetCursor()
      await createLoginRole(workerRole, workerPassword)
      roleCreated = true
      await grantScannerTableAccess(workerRole)
      await pool.query(`GRANT applymate_recovery_scanner TO "${workerRole}" WITH SET TRUE, INHERIT FALSE, ADMIN FALSE`)
      const scannerRole = await pool.query<{ canLogin: boolean; superuser: boolean; createDb: boolean; createRole: boolean; inherit: boolean; bypassRls: boolean }>(
        `SELECT "rolcanlogin" AS "canLogin","rolsuper" AS "superuser","rolcreatedb" AS "createDb",
          "rolcreaterole" AS "createRole","rolinherit" AS "inherit","rolbypassrls" AS "bypassRls"
         FROM pg_catalog.pg_roles WHERE "rolname"='applymate_recovery_scanner'`)
      expect(scannerRole.rows).toEqual([{ canLogin: false, superuser: false, createDb: false, createRole: false, inherit: false, bypassRls: false }])
      const workerRoleState = await pool.query<{ canLogin: boolean; superuser: boolean; inherit: boolean }>(
        `SELECT "rolcanlogin" AS "canLogin","rolsuper" AS "superuser","rolinherit" AS "inherit"
         FROM pg_catalog.pg_roles WHERE "rolname"=$1`, [workerRole])
      expect(workerRoleState.rows).toEqual([{ canLogin: true, superuser: false, inherit: false }])
      const membershipOptions = await pool.query<{ set: boolean; inherit: boolean; admin: boolean }>(
        `SELECT membership."set_option" AS "set",membership."inherit_option" AS "inherit",
          membership."admin_option" AS "admin" FROM pg_catalog.pg_auth_members AS membership
         JOIN pg_catalog.pg_roles AS scanner ON scanner.oid=membership."roleid"
         JOIN pg_catalog.pg_roles AS worker ON worker.oid=membership."member"
         WHERE scanner."rolname"='applymate_recovery_scanner' AND worker."rolname"=$1`, [workerRole])
      expect(membershipOptions.rows).toEqual([{ set: true, inherit: false, admin: false }])
      const workerAccess = await pool.query<{ member: boolean; directTable: boolean; directFunction: boolean; directAuthFunction: boolean }>(
        `SELECT pg_catalog.pg_has_role($1,'applymate_recovery_scanner','MEMBER') AS member,
          pg_catalog.has_table_privilege($1,'public.agent_recovery_scanner_cursors','SELECT') AS "directTable",
          pg_catalog.has_function_privilege($1,'public.applymate_recovery_scan_lock_v1()','EXECUTE') AS "directFunction",
          pg_catalog.has_function_privilege($1,'public.applymate_recovery_scan_authorized_v1()','EXECUTE') AS "directAuthFunction"`, [workerRole])
      expect(workerAccess.rows[0]).toEqual({ member: true, directTable: false, directFunction: false, directAuthFunction: false })
      const candidateRole = await pool.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE "rolname"='applymate_candidate'`)
      if (candidateRole.rows.length === 1) {
        const candidateAccess = await pool.query<{ tableAccess: boolean; lockFunctionAccess: boolean; writeFunctionAccess: boolean; authFunctionAccess: boolean }>(
          `SELECT pg_catalog.has_table_privilege('applymate_candidate','public.agent_recovery_scanner_cursors','SELECT') AS "tableAccess",
            pg_catalog.has_function_privilege('applymate_candidate','public.applymate_recovery_scan_lock_v1()','EXECUTE') AS "lockFunctionAccess",
            pg_catalog.has_function_privilege('applymate_candidate','public.applymate_recovery_scan_write_v1(text,text,text,text,text,integer)','EXECUTE') AS "writeFunctionAccess",
            pg_catalog.has_function_privilege('applymate_candidate','public.applymate_recovery_scan_authorized_v1()','EXECUTE') AS "authFunctionAccess"`)
        expect(candidateAccess.rows[0]).toEqual({ tableAccess: false, lockFunctionAccess: false, writeFunctionAccess: false, authFunctionAccess: false })
      }

      process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = "true"
      process.env.AGENT_WORKER_SECRET = scheduledRecoverySecret

      // Hold the oldest stale candidate with a real PostgreSQL row lock. The durable scan must skip it,
      // advance through the later candidate, finish that fixed sweep, then revisit the released row.
      await insertOrdinaryCandidate(ordinary, "2031-01-30 00:00:00.001")
      await insertOrdinaryCandidate(ordinaryTie, "2031-01-30 00:00:00.002")
      const lockedSweepStaleLaneIndex = RECOVERY_SCAN_LANES.indexOf("stale_in_progress")
      await pool.query(`UPDATE public."agent_recovery_scanner_scheduler" SET "nextLane"=$1 WHERE "id"=1`, [lockedSweepStaleLaneIndex])
      const candidateLockClient = await pool.connect()
      try {
        await candidateLockClient.query(`SET search_path TO "${schema}"`)
        await candidateLockClient.query("BEGIN")
        const heldCandidate = await candidateLockClient.query<{ id: string }>(
          `SELECT "id" FROM "${schema}"."agent_turns" WHERE "id"=$1 FOR UPDATE`, [ordinary.turnId])
        expect(heldCandidate.rows).toEqual([{ id: ordinary.turnId }])

        await expect(scanFresh()).resolves.toEqual([
          { turnId: ordinaryTie.turnId, sessionId: ordinaryTie.sessionId, previousLeaseVersion: 2 },
        ])
        expect(await laneState("stale_in_progress")).toMatchObject({
          cursorUpdatedAt: "2031-01-30T00:00:00.002", cursorTurnId: ordinaryTie.turnId,
          throughUpdatedAt: "2031-01-30T00:00:00.002", throughTurnId: ordinaryTie.turnId,
        })
        expect((await pool.query(`SELECT "status" FROM "${schema}"."agent_turns" WHERE "id"=$1`,
          [ordinary.turnId])).rows).toEqual([{ status: "in_progress" }])

        await expect(scanFresh()).resolves.toEqual([])
        expect(await laneState("stale_in_progress")).toMatchObject({
          cursorUpdatedAt: null, cursorTurnId: null, throughUpdatedAt: null, throughTurnId: null,
        })
      } finally {
        await candidateLockClient.query("ROLLBACK").catch(() => undefined)
        candidateLockClient.release()
      }

      await expect(scanFresh()).resolves.toEqual([
        { turnId: ordinary.turnId, sessionId: ordinary.sessionId, previousLeaseVersion: 2 },
      ])
      await expect(scanFresh()).resolves.toEqual([])
      expect((await pool.query(`SELECT "status","leaseVersion","revision" FROM "${schema}"."agent_turns"
        WHERE "id"=ANY($1::text[]) ORDER BY "id"`, [[ordinary.turnId, ordinaryTie.turnId]])).rows).toEqual([
        { status: "queued", leaseVersion: 3, revision: 4 },
        { status: "queued", leaseVersion: 3, revision: 4 },
      ])
      await pool.query(`TRUNCATE TABLE "${schema}"."agent_turns","${schema}"."agent_sessions",
        "${schema}"."agent_outbox","${schema}"."application_tasks","${schema}"."application_task_events",
        "${schema}"."Job","${schema}"."sub_agent_tasks","${schema}"."agent_executions",
        "${schema}"."agent_approvals","${schema}"."agent_items","${schema}"."submission_attempt"`)
      await resetCursor()

      await insertTerminalCandidate(invalidTerminal, terminalTime, true)
      await insertTerminalCandidate(conflictTerminal, terminalTime)
      await insertTerminalCandidate(validTerminal, terminalTime)
      await insertReviewedRefusalCandidate()
      await insertOrdinaryCandidate(ordinary, staleTime)
      await insertOrdinaryCandidate(ordinaryTie, staleTime)
      await insertScheduledCandidate(scheduled, gate, gateTime, true)
      await insertScheduledCandidate(scheduledValid, validGate, gateTime)
      await pool.query(`CREATE FUNCTION "${schema}"."${companionFunctionName}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD."idempotencyKey" = TG_ARGV[0] THEN RETURN NULL; END IF;
          RETURN NEW;
        END
      $$`)
      const conflictRecoveryKey = applicationFillTerminalOnlyRecoveryKey(conflictTerminal.receipt.fillTurnId)
        .replaceAll("'", "''")
      await pool.query(`CREATE TRIGGER "${companionTriggerName}" BEFORE UPDATE ON "${schema}"."agent_outbox"
        FOR EACH ROW EXECUTE FUNCTION "${schema}"."${companionFunctionName}"('${conflictRecoveryKey}')`)

      // Each bounded round uses a new Pool but the same restricted Worker LOGIN; persisted rows carry progress.
      await expect(scanFresh()).resolves.toEqual([])
      expect(await laneState("reviewed_fill_terminal")).toMatchObject({
        cursorUpdatedAt: terminalTime.replace(" ", "T"), cursorTurnId: invalidTerminal.receipt.fillTurnId,
        throughUpdatedAt: gateTime.replace(" ", "T"), throughTurnId: scheduledValid.turnId,
      })
      await expect(scanFresh()).resolves.toEqual([])
      expect(await laneState("stale_in_progress")).toMatchObject({
        cursorUpdatedAt: staleTime.replace(" ", "T"), cursorTurnId: reviewedRefusal.turnId,
        throughUpdatedAt: gateTime.replace(" ", "T"), throughTurnId: scheduledValid.turnId,
      })
      await insertOrdinaryCandidate(lateOrdinary, "2031-01-30 00:00:00.004")
      expect(await laneState("stale_in_progress")).toMatchObject({
        throughUpdatedAt: gateTime.replace(" ", "T"), throughTurnId: scheduledValid.turnId,
      })
      await expect(scanFresh()).resolves.toEqual([])
      expect(await laneState("scheduled_gate")).toMatchObject({
        cursorUpdatedAt: gateTime.replace(" ", "T"), cursorTurnId: scheduled.turnId,
      })
      await expect(scanFresh()).resolves.toEqual([])
      expect(await laneState("reviewed_fill_terminal")).toMatchObject({
        cursorUpdatedAt: terminalTime.replace(" ", "T"), cursorTurnId: conflictTerminal.receipt.fillTurnId,
      })
      await expect(scanFresh()).resolves.toEqual([
        { turnId: ordinary.turnId, sessionId: ordinary.sessionId, previousLeaseVersion: 2 },
      ])
      expect(await laneState("stale_in_progress")).toMatchObject({
        cursorUpdatedAt: staleTime.replace(" ", "T"), cursorTurnId: ordinary.turnId,
      })
      await expect(scanFresh()).resolves.toEqual([
        { turnId: scheduledValid.turnId, sessionId: scheduledValid.sessionId, previousLeaseVersion: validGate.turnLeaseVersion },
      ])
      expect(await laneState("scheduled_gate")).toMatchObject({
        cursorUpdatedAt: gateTime.replace(" ", "T"), cursorTurnId: scheduledValid.turnId,
      })
      await expect(scanFresh()).resolves.toEqual([
        { turnId: validTerminal.receipt.fillTurnId, sessionId: validTerminal.receipt.sessionId, previousLeaseVersion: 5 },
      ])
      expect(await laneState("reviewed_fill_terminal")).toMatchObject({
        cursorUpdatedAt: terminalTime.replace(" ", "T"), cursorTurnId: validTerminal.receipt.fillTurnId,
      })
      await expect(scanFresh()).resolves.toEqual([
        { turnId: ordinaryTie.turnId, sessionId: ordinaryTie.sessionId, previousLeaseVersion: 2 },
      ])
      await expect(pool.query(`SELECT "status" FROM "${schema}"."agent_turns" WHERE "id"=$1`,
        [lateOrdinary.turnId])).resolves.toMatchObject({ rows: [{ status: "in_progress" }] })
      let cursorsReset = false
      for (let scan = 0; scan < 12 && !cursorsReset; scan++) {
        await expect(scanFresh()).resolves.toEqual([])
        cursorsReset = (await scannerState()).every(row => row.cursorUpdatedAt === null && row.cursorTurnId === null
          && row.throughUpdatedAt === null && row.throughTurnId === null)
      }
      expect(cursorsReset).toBe(true)
      expect((await pool.query(`SELECT "status" FROM "${schema}"."agent_turns" WHERE "id"=$1`,
        [lateOrdinary.turnId])).rows).toEqual([{ status: "in_progress" }])
      let lateSweepResult: Awaited<ReturnType<typeof reclaimExpiredTurns>> = []
      for (let round = 0; round < 8 && !lateSweepResult.some(row => row.turnId === lateOrdinary.turnId); round++) {
        lateSweepResult = await scanFresh()
      }
      expect(lateSweepResult).toEqual([
        { turnId: lateOrdinary.turnId, sessionId: lateOrdinary.sessionId, previousLeaseVersion: 2 },
      ])
      let lateSweepCursorsReset = false
      for (let scan = 0; scan < 12 && !lateSweepCursorsReset; scan++) {
        await expect(scanFresh()).resolves.toEqual([])
        lateSweepCursorsReset = (await scannerState()).every(row => row.cursorUpdatedAt === null && row.cursorTurnId === null
          && row.throughUpdatedAt === null && row.throughTurnId === null)
      }
      expect(lateSweepCursorsReset).toBe(true)
      expect((await pool.query(`SELECT "status" FROM "${schema}"."agent_turns" WHERE "id"=$1`,
        [lateOrdinary.turnId])).rows).toEqual([{ status: "queued" }])

      const outcomes = await pool.query(`SELECT "id","status","leaseVersion","revision" FROM "${schema}"."agent_turns"
        WHERE "id"=ANY($1::text[]) ORDER BY "id"`, [[invalidTerminal.receipt.fillTurnId, conflictTerminal.receipt.fillTurnId,
        validTerminal.receipt.fillTurnId, reviewedRefusal.turnId, ordinary.turnId, ordinaryTie.turnId, lateOrdinary.turnId,
        scheduled.turnId, scheduledValid.turnId]])
      const statusOf = (id: string) => outcomes.rows.find(row => row.id === id)
      expect(statusOf(invalidTerminal.receipt.fillTurnId)).toMatchObject({ status: "in_progress", leaseVersion: 5, revision: 12 })
      expect(statusOf(conflictTerminal.receipt.fillTurnId)).toMatchObject({ status: "in_progress", leaseVersion: 5, revision: 12 })
      expect(statusOf(reviewedRefusal.turnId)).toMatchObject({ status: "in_progress", leaseVersion: 4, revision: 7 })
      expect(statusOf(ordinary.turnId)).toMatchObject({ status: "queued", leaseVersion: 3, revision: 4 })
      expect(statusOf(ordinaryTie.turnId)).toMatchObject({ status: "queued", leaseVersion: 3, revision: 4 })
      expect(statusOf(lateOrdinary.turnId)).toMatchObject({ status: "queued", leaseVersion: 3, revision: 4 })
      expect(statusOf(scheduled.turnId)).toMatchObject({ status: "waiting_for_approval", leaseVersion: gate.turnLeaseVersion, revision: 3 })
      expect(statusOf(scheduledValid.turnId)).toMatchObject({ status: "queued", leaseVersion: validGate.turnLeaseVersion + 1, revision: 4 })
      expect((await pool.query(`SELECT count(*)::int AS count FROM "${schema}"."agent_outbox"
        WHERE "topic"='agent.reviewed-fill.active-reclaim.v1'`)).rows).toEqual([{ count: 0 }])
      const refusedRecovery = await pool.query<{ payload: { state: string } }>(
        `SELECT "payload" FROM "${schema}"."agent_outbox" WHERE "idempotencyKey"=$1`,
        [applicationFillTerminalOnlyRecoveryKey(conflictTerminal.receipt.fillTurnId)])
      expect(refusedRecovery.rows[0]?.payload).toMatchObject({ state: "claimed" })
      const preservedConflictDispatch = await pool.query(`SELECT "payload","publishedAt","attemptCount","lastError"
        FROM "${schema}"."agent_outbox" WHERE "idempotencyKey"=$1`, [turnDispatchKey(conflictTerminal.receipt.fillTurnId)])
      expect(preservedConflictDispatch.rows).toEqual([{
        payload: { turnId: conflictTerminal.receipt.fillTurnId, sessionId: conflictTerminal.receipt.sessionId,
          ownerId: conflictTerminal.dispatchOwnerId },
        publishedAt: started, attemptCount: 4, lastError: null,
      }])
      const recovery = await pool.query<{ payload: { state: string; recoveredLeaseVersion: number; recoveredTurnRevision: number } }>(
        `SELECT "payload" FROM "${schema}"."agent_outbox" WHERE "idempotencyKey"=$1`,
        [applicationFillTerminalOnlyRecoveryKey(validTerminal.receipt.fillTurnId)])
      expect(recovery.rows[0]?.payload).toMatchObject({ state: "recovery_pending", recoveredLeaseVersion: 6, recoveredTurnRevision: 13 })

      const unknownCandidate = { userId: `cursor-unknown-user-${randomUUID()}`, sessionId: `cursor-unknown-session-${randomUUID()}`,
        turnId: `${tiePrefix}-stale-zz-unknown-write` }
      await insertOrdinaryCandidate(unknownCandidate, "2031-01-30 00:00:00.005")
      // Spend the older reviewed-generation refusal first, then make the injected write the next stale-lane attempt.
      const staleLaneIndex = RECOVERY_SCAN_LANES.indexOf("stale_in_progress")
      let unknownWriteReady = false
      for (let scan = 0; scan < 6 && !unknownWriteReady; scan++) {
        const state = await scannerState()
        const stale = state.find(row => row.lane === "stale_in_progress")
        unknownWriteReady = stale?.nextLane === staleLaneIndex && stale.cursorTurnId === reviewedRefusal.turnId
        if (!unknownWriteReady) await expect(scanFresh()).resolves.toEqual([])
      }
      expect(unknownWriteReady).toBe(true)
      const beforeUnknownWrite = await scannerState()
      const cursorTurnId = unknownCandidate.turnId.replaceAll("'", "''")
      await pool.query(`CREATE FUNCTION "${schema}"."${cursorFunctionName}"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."lane" = 'stale_in_progress' AND NEW."cursorTurnId" = TG_ARGV[0] THEN
            RAISE EXCEPTION 'synthetic unknown cursor commit failure' USING ERRCODE = 'XX000';
          END IF;
          RETURN NEW;
        END
      $$`)
      await pool.query(`CREATE CONSTRAINT TRIGGER "${cursorTriggerName}" AFTER UPDATE ON public."agent_recovery_scanner_cursors"
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION "${schema}"."${cursorFunctionName}"('${cursorTurnId}')`)
      try {
        await expect(scanFresh()).rejects.toThrow("synthetic unknown cursor commit failure")
        expect(await scannerState()).toEqual(beforeUnknownWrite)
        expect((await pool.query(`SELECT "status","leaseVersion","revision" FROM "${schema}"."agent_turns" WHERE "id"=$1`,
          [unknownCandidate.turnId])).rows).toEqual([{ status: "in_progress", leaseVersion: 2, revision: 3 }])
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS "${cursorTriggerName}" ON public."agent_recovery_scanner_cursors"`)
        await pool.query(`DROP FUNCTION IF EXISTS "${schema}"."${cursorFunctionName}"()`)
      }

      // Hold with one connection pool; a distinct pool using the same restricted LOGIN must observe SKIP LOCKED.
      const holderPool = newWorkerPool("lock_holder")
      const contenderPool = newWorkerPool("lock_contender")
      heldClient = await holderPool.lease.connect()
      await heldClient.query("BEGIN")
      await heldClient.query("SET LOCAL ROLE applymate_recovery_scanner")
      const loginProof = await heldClient.query<{ sessionUser: string; currentRole: string; authorized: boolean }>(
        `SELECT session_user::TEXT AS "sessionUser", current_setting('role') AS "currentRole",
          public.applymate_recovery_scan_authorized_v1() AS authorized`)
      expect(loginProof.rows).toEqual([{ sessionUser: workerRole, currentRole: "applymate_recovery_scanner", authorized: true }])
      const held = await heldClient.query<{ acquired: boolean }>("SELECT * FROM public.applymate_recovery_scan_lock_v1()")
      expect(held.rows).toHaveLength(3)
      expect(held.rows.every(row => row.acquired)).toBe(true)
      const beforeBusyScan = await pool.query(`SELECT "nextLane" FROM public."agent_recovery_scanner_scheduler" WHERE "id"=1`)
      await expect(reclaimExpiredTurns(contenderPool.lease, now, 1)).resolves.toEqual([])
      const afterBusyScan = await pool.query(`SELECT "nextLane" FROM public."agent_recovery_scanner_scheduler" WHERE "id"=1`)
      expect(afterBusyScan.rows).toEqual(beforeBusyScan.rows)
    } finally {
      if (heldClient) {
        await heldClient.query("ROLLBACK").catch(() => undefined)
        heldClient.release()
      }
      await pool.query(`DROP TRIGGER IF EXISTS "${cursorTriggerName}" ON public."agent_recovery_scanner_cursors"`).catch(() => undefined)
      await pool.query(`DROP FUNCTION IF EXISTS "${schema}"."${cursorFunctionName}"()`).catch(() => undefined)
      await pool.query(`DROP TRIGGER IF EXISTS "${companionTriggerName}" ON "${schema}"."agent_outbox"`).catch(() => undefined)
      await pool.query(`DROP FUNCTION IF EXISTS "${schema}"."${companionFunctionName}"()`).catch(() => undefined)
      if (priorEnabled === undefined) delete process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
      else process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = priorEnabled
      if (priorSecret === undefined) delete process.env.AGENT_WORKER_SECRET
      else process.env.AGENT_WORKER_SECRET = priorSecret
      await resetCursor().catch(() => undefined)
      for (const wrapper of [...workerPools]) await closeWorkerPool(wrapper)
      if (roleCreated) {
        await pool.query(`REVOKE applymate_recovery_scanner FROM "${workerRole}"`).catch(() => undefined)
        await pool.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${workerRole}"`).catch(() => undefined)
        await pool.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${workerRole}"`).catch(() => undefined)
        await pool.query(`DROP ROLE "${workerRole}"`).catch(() => undefined)
      }
    }
  }, 30_000)

  it("rejects candidate, indirect, extra, and ungranted LOGIN identities", async () => {
    const now = new Date("2031-02-02T00:00:00.000Z")
    const priorEnabled = process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
    process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = "true"
    const createdRoles: string[] = []
    const loginPools: Array<ReturnType<typeof scopedLoginPool>> = []
    const grants: Array<{ parent: string; member: string }> = []
    let candidateRoleCreated = false

    async function createLogin(prefix: string): Promise<{ role: string; session: ReturnType<typeof scopedLoginPool> }> {
      const role = `${prefix}_${randomUUID().replaceAll("-", "")}`
      const password = randomUUID().replaceAll("-", "")
      await createLoginRole(role, password)
      createdRoles.push(role)
      const session = scopedLoginPool(role, password, `${appPrefix}_${prefix}`)
      loginPools.push(session)
      return { role, session }
    }
    async function grantRole(parent: string, member: string): Promise<void> {
      await pool.query(`GRANT "${parent}" TO "${member}" WITH SET TRUE, INHERIT FALSE, ADMIN FALSE`)
      grants.push({ parent, member })
    }
    async function revokeRole(parent: string, member: string): Promise<void> {
      await pool.query(`REVOKE "${parent}" FROM "${member}"`)
      const index = grants.findIndex(grant => grant.parent === parent && grant.member === member)
      if (index >= 0) grants.splice(index, 1)
    }
    async function scannerState(): Promise<unknown[]> {
      const result = await pool.query(`SELECT scheduler."nextLane",cursor."lane",cursor."cursorUpdatedAt",
        cursor."cursorTurnId",cursor."throughUpdatedAt",cursor."throughTurnId"
        FROM public."agent_recovery_scanner_scheduler" AS scheduler
        CROSS JOIN public."agent_recovery_scanner_cursors" AS cursor ORDER BY cursor."lane"`)
      return result.rows
    }
    async function expectDenied(lease: LeasePool): Promise<void> {
      const before = await scannerState()
      await expect(reclaimExpiredTurnsWithDurableCursor(lease, now, 1))
        .rejects.toThrow("recovery_scan_authorization_denied")
      expect(await scannerState()).toEqual(before)
    }

    try {
      const candidate = await pool.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE "rolname"='applymate_candidate'`)
      if (candidate.rows.length === 0) {
        await pool.query(`CREATE ROLE "applymate_candidate" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
        candidateRoleCreated = true
      }

      const unrelated = await createLogin("recovery_scan_ungranted")
      const beforeUnrelated = await scannerState()
      await expect(reclaimExpiredTurnsWithDurableCursor(unrelated.session.lease, now, 1)).resolves.toBeNull()
      expect(await scannerState()).toEqual(beforeUnrelated)

      const candidateLogin = await createLogin("recovery_scan_candidate")
      await grantRole("applymate_candidate", candidateLogin.role)
      await grantRole("applymate_recovery_scanner", candidateLogin.role)
      await expectDenied(candidateLogin.session.lease)
      await revokeRole("applymate_recovery_scanner", candidateLogin.role)
      await revokeRole("applymate_candidate", candidateLogin.role)

      const indirectGroup = `recovery_scan_indirect_group_${randomUUID().replaceAll("-", "")}`
      await pool.query(`CREATE ROLE "${indirectGroup}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
      createdRoles.push(indirectGroup)
      await grantRole("applymate_recovery_scanner", indirectGroup)
      const indirectLogin = await createLogin("recovery_scan_indirect")
      await grantRole(indirectGroup, indirectLogin.role)
      await expectDenied(indirectLogin.session.lease)
      await revokeRole(indirectGroup, indirectLogin.role)
      await revokeRole("applymate_recovery_scanner", indirectGroup)

      const designatedWorker = await createLogin("recovery_scan_designated")
      const extraLogin = await createLogin("recovery_scan_extra")
      await grantRole("applymate_recovery_scanner", designatedWorker.role)
      await grantRole("applymate_recovery_scanner", extraLogin.role)
      await expectDenied(designatedWorker.session.lease)
    } finally {
      for (const session of loginPools) await session.login.end().catch(() => undefined)
      if (priorEnabled === undefined) delete process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED
      else process.env.APPLYMATE_DURABLE_RECOVERY_SCANNER_ENABLED = priorEnabled
      for (const grant of [...grants].reverse()) {
        await pool.query(`REVOKE "${grant.parent}" FROM "${grant.member}"`).catch(() => undefined)
      }
      for (const role of [...createdRoles].reverse()) {
        await pool.query(`DROP ROLE "${role}"`).catch(() => undefined)
      }
      if (candidateRoleCreated) await pool.query(`DROP ROLE "applymate_candidate"`).catch(() => undefined)
    }
  }, 30_000)
})
