import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { recoverTurnQueue } from "./recovery-scanner.js"
import { claimTurnLease, releaseTurnLease } from "./lease.js"
import { recoverProviderResultUnknown } from "./turn-provider-result-unknown-recovery.js"
import type { TurnJobPayload, TurnLease } from "./lease.js"

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Disposable PostgreSQL is required")
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/applymate_agent_brain_ci"
    || url.search !== "" || url.hash !== "") throw new Error("A dedicated disposable PostgreSQL fixture is required")
  return value
}

const databaseUrl = disposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
const fixturePath = fileURLToPath(new URL("./turn-provider-result-unknown-process.fixture.mjs", import.meta.url))
const workerCwd = fileURLToPath(new URL("../../../", import.meta.url))
const safeRecoveryStages = ["BEGIN", "CHRONOLOGY", "SESSION_LOCK", "TURN_LOCK", "ROOT_LOCK", "STEP_CANDIDATES", "STEP_READ", "AGENDA_READ",
  "MODEL_EVIDENCE", "CONTEXT_BINDING_READ", "EVENT_WRITE", "STEP_WRITE", "TURN_WRITE", "ROOT_WRITE", "INPUT_WRITE", "OUTBOX_READ", "ITEM_READ", "WAIT_READ", "EVENT_READ", "OTHER"]
const safeAckPhases = new Set([...safeRecoveryStages.map(phase => `ACK_PHASE_RECOVERY_${phase}`),
  ...safeRecoveryStages.map(phase => `ACK_PHASE_RECOVERY_QUERY_FAILED_${phase}`),
  "ACK_PHASE_RECOVERY_TRANSACTION_BOUND", "ACK_PHASE_RECOVERY_STEP_CANDIDATES_QUERY", "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_0",
  "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_1", "ACK_PHASE_RECOVERY_STEP_CANDIDATE_ROWS_MULTIPLE", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_READ",
  "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_0", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_1", "ACK_PHASE_RECOVERY_MODEL_EVIDENCE_ROWS_MULTIPLE",
  "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_0", "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_1", "ACK_PHASE_RECOVERY_CONTEXT_BINDING_ROWS_MULTIPLE",
  "ACK_PHASE_RECOVERY_TERMINAL_ROOT_WRITTEN", "ACK_PHASE_RECOVERY_COMMITTED_WITHOUT_TERMINAL", "ACK_PHASE_RECOVERY_COMMIT_ACK_DROPPED",
  "ACK_PHASE_RECOVERY_ROLLBACK_RETURNED", "ACK_PHASE_RUNTIME_READY", "ACK_PHASE_EXECUTE_ENTERED", "ACK_PHASE_EXECUTE_RETURNED",
  "ACK_PHASE_JOB_RETURNED", "ACK_PHASE_FIXTURE_CAUGHT", "ACK_PHASE_REDIS_CLOSE", "ACK_PHASE_REDIS_CLOSED", "ACK_PHASE_POOL_END", "ACK_PHASE_POOL_ENDED"])
const safeAckFailures = new Set(["ACK_PHASE_FAILURE_TERMINAL_COMMITTED", "ACK_PHASE_FAILURE_TERMINAL_UNCERTAIN", "ACK_PHASE_FAILURE_IDENTITY",
  "ACK_PHASE_FAILURE_CONTEXT", "ACK_PHASE_FAILURE_EVIDENCE", "ACK_PHASE_FAILURE_DUPLICATE", "ACK_PHASE_FAILURE_EVENT_CONFLICT",
  "ACK_PHASE_FAILURE_STEP_CONFLICT", "ACK_PHASE_FAILURE_TURN_CONFLICT", "ACK_PHASE_FAILURE_ROOT_CONFLICT",
  "ACK_PHASE_FAILURE_COMMIT_ROLLED_BACK", "ACK_PHASE_FAILURE_COMMIT_UNCONFIRMED", "ACK_PHASE_FAILURE_ROLLBACK_UNCONFIRMED",
  "ACK_PHASE_FAILURE_DATABASE", "ACK_PHASE_FAILURE_PERSISTENCE_CONFLICT", "ACK_PHASE_FAILURE_OWNER_CONFLICT", "ACK_PHASE_FAILURE_SESSION_PAUSED",
  "ACK_PHASE_FAILURE_ENGINE_CONFLICT", "ACK_PHASE_FAILURE_AFTER_NONE",
  "ACK_PHASE_FAILURE_OTHER"])
type Prisma = { $disconnect(): Promise<void> }
type Start = { start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string;
  content: readonly { type: "text"; text: string }[]; verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1";
    requirements: readonly { id: string; check: { kind: "candidate_count_gte"; minimum: number } }[] } }): Promise<{ turnId: string; inputId: string; disposition: string }> }
type Interrupt = { interrupt(input: { sessionId: string; userId: string; clientMessageId: string; source: "user";
  expectedTurnId: string; expectedRevision: number }): Promise<{ disposition: string }> }

async function createStartCommand() {
  const loaded: unknown = webRequire("@prisma/client")
  const constructor = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
  if (typeof constructor !== "function") throw new Error("Disposable Prisma client is unavailable")
  const prisma = new (constructor as new (options: { datasourceUrl: string }) => Prisma)({ datasourceUrl: databaseUrl! })
  try {
    const moduleName = "@/lib/agent/control-plane/commands/objective-start"
    const interruptModuleName = "@/lib/agent/control-plane/commands/agent-command-service"
    const [loadedModule, interruptModule]: unknown[] = await Promise.all([import(moduleName), import(interruptModuleName)])
    const service = (loadedModule as { ObjectiveStartCommandService?: unknown }).ObjectiveStartCommandService
    const interruptService = (interruptModule as { AgentCommandService?: unknown }).AgentCommandService
    if (typeof service !== "function" || typeof interruptService !== "function") throw new Error("Disposable Objective commands are unavailable")
    return { prisma, start: new (service as new (db: unknown) => Start)(prisma),
      interrupt: new (interruptService as new (db: unknown) => Interrupt)(prisma) }
  } catch (error) { await prisma.$disconnect(); throw error }
}

type Child = ChildProcessWithoutNullStreams & { lines: string[] }
function startProcess(mode: string, input: unknown): Child {
  const needsDisposableServices = mode !== "stdin-reader-probe"
  const args = needsDisposableServices ? ["--import", "tsx", fixturePath, mode, JSON.stringify(input)] : [fixturePath, mode, JSON.stringify(input)]
  const child = spawn(process.execPath, args, {
    cwd: workerCwd,
    env: {
      PATH: process.env.PATH,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      CI: "true",
      NODE_ENV: "test",
      ...(needsDisposableServices ? {
        AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
        AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
        AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
        DATABASE_URL: databaseUrl!,
      } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as Child
  child.lines = []
  let buffer = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk
    const parts = buffer.split("\n")
    buffer = parts.pop() ?? ""
    child.lines.push(...parts.map(line => line.trim()).filter(Boolean))
  })
  child.stderr.resume()
  return child
}

function observedAckPhases(child: Child): string[] {
  return [...new Set(child.lines.map(value => value.split(/[\s{]/, 1)[0]).filter(value => safeAckPhases.has(value)))]
}

async function waitForLine(child: Child, prefix: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const line = child.lines.find(value => value.startsWith(prefix))
    if (line) return line
    const failure = child.lines.find(value => safeAckFailures.has(value))
    if (failure) throw new Error(`Worker reached ${failure} before ${prefix}; phases: ${observedAckPhases(child).join(",") || "none"}`)
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Worker exited before ${prefix}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const phases = observedAckPhases(child)
  throw new Error(`Timed out waiting for ${prefix}; observed phases: ${phases.join(",") || "none"}`)
}

type ExitPhase = "initial-worker-kill" | "recovery-worker-after-ack-loss" | "stop-worker-kill" | "test-cleanup" | "stdin-reader-probe"

function safeExitStatus(child: Child): string {
  const exitCode = child.exitCode === null ? "null" : child.exitCode === 0 ? "0" : "nonzero"
  const signalCode = child.signalCode === null ? "null" : child.signalCode === "SIGKILL" ? "SIGKILL" : "other"
  const phases = observedAckPhases(child)
  return `exitCode=${exitCode};signalCode=${signalCode};redisClosed=${phases.includes("ACK_PHASE_REDIS_CLOSED")};poolEnded=${phases.includes("ACK_PHASE_POOL_ENDED")}`
}

async function waitForExit(child: Child, timeoutMs: number, phase: ExitPhase): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(
        `Worker exit timed out: ${phase}; ${safeExitStatus(child)}`)), timeoutMs) })])
  } finally { if (timer) clearTimeout(timer) }
}

async function waitForExpiry(pool: Pool, turnId: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const state = await pool.query<{ expired: boolean }>(`SELECT "leaseExpiresAt" <= clock_timestamp() AS "expired"
      FROM "agent_turns" WHERE "id"=$1`, [turnId])
    if (state.rows[0]?.expired === true) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error("Turn lease did not expire")
}

describe("provider-unknown process fixture stdin reader", () => {
  it.each([
    { command: "continue-unknown-recovery\n", marker: "STDIN_READER_ACCEPTED", exitCode: 0 },
    { command: "invalid-command\n", marker: "STDIN_READER_REJECTED", exitCode: 1 },
  ])("closes the piped reader after $marker", async ({ command, marker, exitCode }) => {
    const child = startProcess("stdin-reader-probe", {})
    let exitedNaturally = false
    try {
      child.stdin.write(command)
      await waitForExit(child, 5_000, "stdin-reader-probe")
      exitedNaturally = true
      if (!child.stdout.readableEnded) await new Promise<void>(resolve => child.stdout.once("end", () => resolve()))
      expect(child.lines).toContain(marker)
      expect(child.exitCode).toBe(exitCode)
    } finally {
      if (!exitedNaturally && child.exitCode === null && child.signalCode === null) {
        child.stdin.end()
        await waitForExit(child, 1_000, "stdin-reader-probe").catch(() => undefined)
      }
    }
  }, 10_000)
})

describeWithPostgres("provider-unknown recovery before Root rebind on disposable PostgreSQL", () => {
  let pool: Pool
  beforeAll(() => { pool = new Pool({ connectionString: databaseUrl!, max: 8 }) })
  afterAll(async () => { if (pool) await pool.end() })

  it("recovers an unknown result after Worker exit and lost COMMIT ACK without overriding a stale owner or user Stop", async () => {
    const suffix = randomUUID(), userId = `unknown-provider-owner-${suffix}`, sessionId = `unknown-provider-session-${suffix}`
    const objective = "Verify recovery of an unresolved model result"
    const commands = await createStartCommand()
    const queued: TurnJobPayload[] = []
    const queue = { add: async (_name: string, payload: TurnJobPayload) => { queued.push(payload) }, getJobState: async () => "unknown" as const }
    let first: Child | undefined, second: Child | undefined, fixtureCreated = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`,
        [userId, `${userId}@example.invalid`])
      fixtureCreated = true
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `unknown-provider-start-${suffix}`,
        source: "user", objective, content: [{ type: "text", text: objective }],
        verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("Objective fixture was not started")

      const leaseMs = 15_000, heartbeatMs = 30_000
      const initial = await recoverTurnQueue(pool, queue, `unknown-provider-worker-a-${suffix}`)
      expect(initial.dispatched).toBe(1)
      const originalJob = queued.shift()
      if (!originalJob || originalJob.turnId !== started.turnId || originalJob.sessionId !== sessionId) throw new Error("Initial Turn dispatch is unavailable")
      first = startProcess("start-unknown", { payload: originalJob, leaseMs, heartbeatMs })
      await waitForLine(first, "PROVIDER_STREAM_ENTERED", 30_000)
      const persistedStart = await pool.query<{ eventId: string; taskId: string; stepId: string; idempotencyKey: string;
        rootTaskId: string; rootOwner: string | null; stepStatus: string | null; totalModelStarts: string }>(`SELECT
        event."id" AS "eventId",event."taskId",event."correlationId" AS "stepId",event."idempotencyKey",
        root."id" AS "rootTaskId",root."leaseOwner" AS "rootOwner",step."status" AS "stepStatus",
        (SELECT COUNT(*)::text FROM "agent_events" AS started WHERE started."sessionId"=$1 AND started."turnId"=$2
          AND started."type"='model.started') AS "totalModelStarts"
        FROM "agent_events" AS event JOIN "agent_turns" AS turn ON turn."id"=event."turnId" AND turn."sessionId"=event."sessionId"
        JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
          AND root."turnId"=turn."id" AND root."parentTaskId" IS NULL
        LEFT JOIN "agent_steps" AS step ON step."id"=event."correlationId" AND step."sessionId"=event."sessionId"
          AND step."turnId"=event."turnId" AND step."taskId"=root."id"
        WHERE event."sessionId"=$1 AND event."turnId"=$2 AND event."type"='model.started'
          AND event."actor"='orchestrator' AND event."itemId" IS NULL AND event."taskId"=root."id"
        ORDER BY event."sequence"`, [sessionId, started.turnId])
      expect(persistedStart.rows).toHaveLength(1)
      const startedEvent = persistedStart.rows[0]!
      expect(startedEvent).toMatchObject({ taskId: startedEvent.rootTaskId, rootOwner: originalJob.ownerId,
        stepStatus: "streaming", totalModelStarts: "1" })
      expect(startedEvent.idempotencyKey).toBe(`turn:${started.turnId}:event:model-started:${startedEvent.stepId}`)
      const originalStepId = startedEvent.stepId
      const activeTurn = await pool.query<{ ownerId: string; leaseVersion: number; leaseStartedAt: Date | null; leaseExpiresAt: Date | null;
        revision: number }>(`SELECT "leaseOwnerId" AS "ownerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [started.turnId, sessionId, userId])
      const activeLeaseRow = activeTurn.rows[0]
      if (!activeLeaseRow?.leaseStartedAt || !activeLeaseRow.leaseExpiresAt || activeLeaseRow.ownerId !== originalJob.ownerId) {
        throw new Error("Active Turn lease could not be verified")
      }
      const activeLease: TurnLease = { turnId: started.turnId, sessionId, userId, ownerId: activeLeaseRow.ownerId,
        leaseVersion: activeLeaseRow.leaseVersion, leaseStartedAt: activeLeaseRow.leaseStartedAt,
        leaseExpiresAt: activeLeaseRow.leaseExpiresAt }
      await expect(recoverProviderResultUnknown(pool, { ...activeLease, ownerId: `stale-${suffix}` }, new Date())).resolves.toBeNull()
      const afterStaleAttempt = await pool.query<{ receipts: string; status: string }>(`SELECT turn."status",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, started.turnId])
      expect(afterStaleAttempt.rows).toEqual([{ status: "in_progress", receipts: "0" }])
      first.kill("SIGKILL")
      await waitForExit(first, 10_000, "initial-worker-kill")
      await waitForExpiry(pool, started.turnId)

      const recovery = await recoverTurnQueue(pool, queue, `unknown-provider-worker-b-${suffix}`)
      expect(recovery.reclaimed).toBe(1)
      expect(recovery.dispatched).toBe(1)
      const recoveryJob = queued.shift()
      if (!recoveryJob || recoveryJob.turnId !== started.turnId || recoveryJob.ownerId !== `unknown-provider-worker-b-${suffix}`) {
        throw new Error("Reclaimed Turn dispatch is unavailable")
      }
      const oldRoot = await pool.query<{ expired: boolean; stillOwnedByOldWorker: boolean }>(`SELECT
        root."leaseExpiresAt" <= clock_timestamp() AS "expired", root."leaseOwner"=$3 AS "stillOwnedByOldWorker"
        FROM "sub_agent_tasks" AS root WHERE root."id"=(SELECT "rootTaskId" FROM "agent_turns" WHERE "id"=$2)
          AND root."sessionId"=$1 AND root."turnId"=$2 AND root."attemptCount"=1`, [sessionId, started.turnId, originalJob.ownerId])
      expect(oldRoot.rows[0]).toEqual({ expired: true, stillOwnedByOldWorker: true })
      await expect(recoverProviderResultUnknown(pool, activeLease, new Date())).resolves.toBeNull()
      const afterReclaimStaleAttempt = await pool.query<{ ownerId: string | null; leaseVersion: number; turnStatus: string; receipts: string }>(`SELECT turn."leaseOwnerId" AS "ownerId",turn."leaseVersion",turn."status" AS "turnStatus",
        (SELECT COUNT(*)::text FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, started.turnId])
      expect(afterReclaimStaleAttempt.rows).toEqual([{
        ownerId: null, leaseVersion: activeLease.leaseVersion + 1, turnStatus: "queued", receipts: "0",
      }])

      second = startProcess("recover-unknown-ack-lost", { payload: recoveryJob, leaseMs, heartbeatMs,
        loseTerminalCommitAck: true, pauseAfterClaim: true })
      await waitForLine(second, "WORKER_B_CLAIMED", 30_000)
      const readClaimedRecovery = async () => {
        const snapshot = await pool.query<{ ownerId: string | null; leaseVersion: number; leaseStartedAt: Date | null;
          leaseExpiresAt: Date | null; turnStatus: string; rootStatus: string | null; rootOwner: string | null;
          rootLeaseExpiresAt: Date | null; rootAttemptCount: number | null; stepId: string | null; stepStatus: string | null;
          stepError: string | null; modelStarts: string; usages: string; receipts: string }>(`SELECT
          turn."leaseOwnerId" AS "ownerId",turn."leaseVersion",turn."leaseStartedAt",turn."leaseExpiresAt",turn."status" AS "turnStatus",
          root."status" AS "rootStatus",root."leaseOwner" AS "rootOwner",root."leaseExpiresAt" AS "rootLeaseExpiresAt",root."attemptCount" AS "rootAttemptCount",
          step."id" AS "stepId",step."status" AS "stepStatus",step."errorCode" AS "stepError",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "modelStarts",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
          (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
            AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
          FROM "agent_turns" AS turn
          LEFT JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
            AND root."turnId"=turn."id" AND root."parentTaskId" IS NULL
          LEFT JOIN LATERAL (SELECT "id","status","errorCode" FROM "agent_steps" AS candidate
            WHERE candidate."sessionId"=turn."sessionId" AND candidate."turnId"=turn."id" AND candidate."taskId"=root."id"
            ORDER BY candidate."ordinal" DESC,candidate."attempt" DESC LIMIT 1) AS step ON TRUE
          WHERE turn."sessionId"=$1 AND turn."id"=$2 AND turn."userId"=$3`, [sessionId, started.turnId, userId])
        if (snapshot.rows.length !== 1) throw new Error("Claimed recovery snapshot is unavailable")
        return snapshot.rows[0]!
      }
      const claimedBeforeStaleOwner = await readClaimedRecovery()
      expect(claimedBeforeStaleOwner).toMatchObject({ ownerId: recoveryJob.ownerId,
          turnStatus: "in_progress", rootStatus: "running", rootOwner: originalJob.ownerId, rootAttemptCount: 1,
        stepId: originalStepId, stepStatus: "streaming", modelStarts: "1", usages: "0", receipts: "0" })
      expect(claimedBeforeStaleOwner.leaseVersion).toBe(afterReclaimStaleAttempt.rows[0]!.leaseVersion + 1)
      if (claimedBeforeStaleOwner.ownerId === activeLease.ownerId || !claimedBeforeStaleOwner.leaseStartedAt
        || !claimedBeforeStaleOwner.leaseExpiresAt || claimedBeforeStaleOwner.leaseExpiresAt.getTime() <= Date.now()
        || !claimedBeforeStaleOwner.rootLeaseExpiresAt || claimedBeforeStaleOwner.rootLeaseExpiresAt.getTime() > Date.now()) {
        throw new Error("Worker B's exact lease or the held Step could not be verified")
      }
      await expect(recoverProviderResultUnknown(pool, activeLease, new Date())).resolves.toBeNull()
      await expect(releaseTurnLease(pool, activeLease, "queued", new Date())).resolves.toBe(false)
      const claimedAfterStaleOwner = await readClaimedRecovery()
      expect(claimedAfterStaleOwner).toEqual(claimedBeforeStaleOwner)
      expect(first.lines.filter(line => line === "PROVIDER_STREAM_ENTERED")).toHaveLength(1)
      if (!second.stdin.write("continue-unknown-recovery\n")) throw new Error("Worker B recovery barrier could not be released")
      const resultLine = await waitForLine(second, "ACK_LOST_RESULT ", 30_000)
      expect(JSON.parse(resultLine.slice("ACK_LOST_RESULT ".length))).toEqual({
        errorCode: "provider_result_unknown_recovery_commit_unconfirmed", modelFactoryCalls: 0,
      })
      expect(observedAckPhases(second)).toContain("ACK_PHASE_RECOVERY_TRANSACTION_BOUND")
      expect(observedAckPhases(second)).toContain("ACK_PHASE_RECOVERY_COMMIT_ACK_DROPPED")
      await waitForExit(second, 10_000, "recovery-worker-after-ack-loss")
      expect(second.exitCode).toBe(0)
      const terminal = await pool.query<{ turnStatus: string; turnError: string; rootStatus: string; rootError: string;
        stepId: string; stepStatus: string; stepError: string; starts: string; matchingStarts: string; usages: string; receipts: string; receiptUsage: string | null }>(`SELECT
        turn."status" AS "turnStatus", turn."error" AS "turnError", root."status" AS "rootStatus", root."failureReason" AS "rootError",
        step."id" AS "stepId",step."status" AS "stepStatus", step."errorCode" AS "stepError",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "starts",
        (SELECT COUNT(*)::text FROM "agent_events" AS started WHERE started."sessionId"=$1 AND started."turnId"=$2
          AND started."type"='model.started' AND started."actor"='orchestrator' AND started."itemId" IS NULL
          AND started."taskId"=root."id" AND started."correlationId"=$3
          AND started."idempotencyKey"='turn:' || $2 || ':event:model-started:' || $3) AS "matchingStarts",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts",
        (SELECT event."payload"->>'usage' FROM "agent_events" AS event WHERE event."sessionId"=$1 AND event."turnId"=$2
          AND event."type"='agent.plan.provider_result_unknown_receipt' LIMIT 1) AS "receiptUsage"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."turnId"=turn."id"
        JOIN "agent_steps" AS step ON step."sessionId"=turn."sessionId" AND step."turnId"=turn."id" AND step."taskId"=root."id"
        WHERE turn."sessionId"=$1 AND turn."id"=$2 AND step."id"=$3`, [sessionId, started.turnId, originalStepId])
      expect(terminal.rows).toEqual([{ turnStatus: "failed", turnError: "provider_result_unknown", rootStatus: "failed", rootError: "provider_result_unknown",
        stepId: originalStepId, stepStatus: "failed", stepError: "provider_result_unknown", starts: "1", matchingStarts: "1",
        usages: "0", receipts: "1", receiptUsage: "unknown" }])
      await expect(claimTurnLease(pool, recoveryJob, new Date(), leaseMs)).rejects.toMatchObject({ code: "lease_not_available" })
      const afterAckLoss = await recoverTurnQueue(pool, queue, `unknown-provider-worker-c-${suffix}`)
      expect(afterAckLoss.dispatched).toBe(0)
      expect(afterAckLoss.reclaimed).toBe(0)
      expect(queued).toHaveLength(0)

      const stoppedObjective = "Verify Stop remains authoritative over unresolved provider results"
      const stoppedStart = await commands.start.start({ sessionId, userId, clientMessageId: `unknown-provider-stop-${suffix}`,
        source: "user", objective: stoppedObjective, content: [{ type: "text", text: stoppedObjective }],
        verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (stoppedStart.disposition !== "started") throw new Error("Stop Objective fixture was not started")
      const nextDispatch = await recoverTurnQueue(pool, queue, `unknown-provider-stop-worker-${suffix}`)
      expect(nextDispatch.dispatched).toBe(1)
      const stopJob = queued.shift()
      if (!stopJob || stopJob.turnId !== stoppedStart.turnId || stopJob.sessionId !== sessionId) throw new Error("Stop Turn dispatch is unavailable")
      second = startProcess("start-unknown", { payload: stopJob, leaseMs, heartbeatMs })
      await waitForLine(second, "PROVIDER_STREAM_ENTERED", 30_000)
      const stopLeaseRows = await pool.query<{ ownerId: string; leaseVersion: number; leaseStartedAt: Date | null;
        leaseExpiresAt: Date | null; revision: number }>(`SELECT "leaseOwnerId" AS "ownerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision"
        FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3`, [stoppedStart.turnId, sessionId, userId])
      const stopLeaseRow = stopLeaseRows.rows[0]
      if (!stopLeaseRow?.leaseStartedAt || !stopLeaseRow.leaseExpiresAt || stopLeaseRow.ownerId !== stopJob.ownerId) {
        throw new Error("Stop Turn lease could not be verified")
      }
      const stopLease: TurnLease = { turnId: stoppedStart.turnId, sessionId, userId, ownerId: stopLeaseRow.ownerId,
        leaseVersion: stopLeaseRow.leaseVersion, leaseStartedAt: stopLeaseRow.leaseStartedAt, leaseExpiresAt: stopLeaseRow.leaseExpiresAt }
      const stop = await commands.interrupt.interrupt({ sessionId, userId, clientMessageId: `stop-unknown-provider-${suffix}`,
        source: "user", expectedTurnId: stoppedStart.turnId, expectedRevision: stopLeaseRow.revision })
      expect(stop.disposition).toBe("interrupted")
      second.kill("SIGKILL")
      await waitForExit(second, 10_000, "stop-worker-kill")
      await expect(recoverProviderResultUnknown(pool, stopLease, new Date())).resolves.toBeNull()
      const stopped = await pool.query<{ turnStatus: string; rootStop: boolean; starts: string; usages: string; receipts: string }>(`SELECT
        turn."status" AS "turnStatus", root."interruptRequestedAt" IS NOT NULL AS "rootStop",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.started') AS "starts",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='model.usage') AS "usages",
        (SELECT COUNT(*)::text FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
          AND "type"='agent.plan.provider_result_unknown_receipt') AS "receipts"
        FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."turnId"=turn."id"
        WHERE turn."sessionId"=$1 AND turn."id"=$2`, [sessionId, stoppedStart.turnId])
      expect(stopped.rows).toEqual([{ turnStatus: "interrupted", rootStop: true, starts: "1", usages: "0", receipts: "0" }])
    } finally {
      first?.kill("SIGKILL")
      second?.kill("SIGKILL")
      const childrenStopped = await Promise.all([first, second].filter((child): child is Child => !!child)
        .map(child => waitForExit(child, 5_000, "test-cleanup").then(() => true, () => false)))
      await commands.prisma.$disconnect()
      if (fixtureCreated && childrenStopped.every(Boolean)) {
        await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, [sessionId])
        await pool.query(`DELETE FROM "User" WHERE "id"=$1`, [userId])
      }
    }
  }, 120_000)
})
