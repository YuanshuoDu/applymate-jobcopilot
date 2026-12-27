import { randomBytes, randomUUID } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { resolve } from "node:path"
import { writeFile } from "node:fs/promises"
import { SignJWT } from "jose"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { EXTENSION_TOKEN_AUDIENCE, EXTENSION_TOKEN_ISSUER, getAuthJwtSecret } from "@/lib/auth-secret"
import { isPrivateV2EventType } from "@/lib/agent/session/v2-private-event-filter"
import { publicAgentEventId, publicIdempotencyKey } from "@/lib/agent/session/public-tool-identity"

// This suite exercises the real bearer-token auth path. Avoid initializing
// NextAuth's framework-only cookie/session integration in Vitest's Node runtime.
vi.mock("@/lib/safe-auth", () => ({ safeAuth: async () => null }))

const DATABASE_NAME = "applymate_agent_brain_ci"
const FLAG_ENVIRONMENT = "development"
const targetEventKey = (turnId: string) => `turn:${turnId}:event:turn-started`
const chronologyWitnessEventType = "agent.plan.root_task_history_chronology_witness"
const chronologyWitnessSchemaVersion = "agent-harness.v2.root-task-history-chronology-witness.v1"

function disposableDatabaseUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.CI === "true" && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") {
      throw new Error("Worker-to-SSE integration requires the disposable PostgreSQL service")
    }
    return null
  }
  const url = new URL(value)
  if (
    process.env.CI !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1"
    || url.port !== "5432"
    || url.username !== "postgres"
    || url.password !== "postgres"
    || url.pathname !== `/${DATABASE_NAME}`
    || url.search !== ""
    || url.hash !== ""
  ) throw new Error("Worker-to-SSE integration accepts only the dedicated disposable PostgreSQL service")
  return value
}

function disposableRedisUrl(): string | null {
  const value = process.env.AGENT_TURN_REDIS_TEST_URL
  if (!value) {
    if (process.env.CI === "true" && process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") {
      throw new Error("Worker-to-SSE integration requires the disposable Redis DB 15 service")
    }
    return null
  }
  const url = new URL(value)
  if (
    process.env.CI !== "true"
    || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || url.protocol !== "redis:"
    || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || url.port !== "6379"
    || url.pathname !== "/15"
    || url.username !== ""
    || url.password !== ""
    || url.search !== ""
    || url.hash !== ""
    || process.env.REDIS_URL !== value
  ) throw new Error("Worker-to-SSE integration accepts only disposable Redis DB 15")
  return value
}

const databaseUrl = disposableDatabaseUrl()
const redisUrl = disposableRedisUrl()
const describeWithServices = databaseUrl && redisUrl ? describe : describe.skip

type FixtureChild = ChildProcess & { output: string[]; errors: string[] }
type SseFrame = { event: string | null; id: string | null; data: Record<string, unknown> }

const workerCwd = resolve(process.cwd(), "../worker")
const workerFixturePath = resolve(workerCwd, "src/queue/worker-event-sse-reconnect.fixture.mjs")
let testDb: typeof import("@/lib/db").db | undefined

function startWorker(): FixtureChild {
  const child = spawn(process.execPath, ["--import", "tsx", workerFixturePath], {
    cwd: workerCwd,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl!,
      REDIS_URL: redisUrl!,
      AGENT_RUNTIME_PG_TEST_URL: databaseUrl!,
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
      AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
      AGENT_TURN_REDIS_TEST_URL: redisUrl!,
      AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as FixtureChild
  child.output = []
  child.errors = []
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", chunk => {
    stdout += String(chunk)
    const lines = stdout.split("\n")
    stdout = lines.pop() ?? ""
    child.output.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  child.stderr?.on("data", chunk => {
    stderr += String(chunk)
    const lines = stderr.split("\n")
    stderr = lines.pop() ?? ""
    child.errors.push(...lines.map(line => line.trim()).filter(Boolean))
  })
  return child
}

function workerExited(child: FixtureChild): boolean {
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined)
}

async function workerFailureDiagnostics(db: NonNullable<typeof testDb>, sessionId: string, turnId: string): Promise<string> {
  try {
    const [turns, roots, steps, events, outbox] = await Promise.all([
      db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT "id", "status", LEFT("error", 240) AS "error", "rootTaskId", "leaseOwnerId", "leaseVersion",
               "leaseExpiresAt", "startedAt", "completedAt"
        FROM "agent_turns" WHERE "id" = ${turnId} AND "sessionId" = ${sessionId}
      `,
      db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT "id", "status", "attemptCount", "leaseOwner", "leaseExpiresAt", "interruptRequestedAt", "updatedAt"
        FROM "sub_agent_tasks" WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId} AND "parentTaskId" IS NULL
      `,
      db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT "id", "ordinal", "attempt", "status", "errorCode", "finishReason"
        FROM "agent_steps" WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId}
        ORDER BY "ordinal" DESC LIMIT 8
      `,
      db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT "id", "sequence"::text AS "sequence", "type", "taskId", "actor", "idempotencyKey", "correlationId", "causationId",
               payload ->> 'boundary' AS "historyBoundary", payload ->> 'boundaryEventId' AS "historyBoundaryEventId",
               payload ->> 'xid8' AS "historyXid8"
        FROM "agent_events" WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId}
        ORDER BY "sequence" ASC LIMIT 40
      `,
      db.$queryRaw<Array<Record<string, unknown>>>`
        SELECT "topic", "aggregateId", "idempotencyKey", "publishedAt", "attemptCount", LEFT("lastError", 240) AS "lastError"
        FROM "agent_outbox"
        WHERE ("aggregateId" = ${sessionId} OR "aggregateId" = ${turnId})
          AND "topic" IN ('agent.events', 'agent.turn.execute', 'agent.turn.dlq')
        ORDER BY "createdAt" DESC LIMIT 40
      `,
    ])
    return JSON.stringify({ turns, roots, steps, events, outbox })
  } catch (error: unknown) {
    return `diagnostic_query_failed:${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`
  }
}

function recentWorkerLines(lines: readonly string[] | undefined): string {
  return (lines ?? []).slice(-20).map(line => line.slice(0, 500)).join(" | ") || "missing"
}

const RECONNECT_CHECKPOINT_EVENTS = ["turn.started", "step.started", "model.started", "turn.completed", "turn.failed"] as const
type ReconnectCheckpointInput = Readonly<{
  turnRows: readonly { status: unknown; error: unknown; rootTaskId: unknown }[]
  rootRows: readonly { id: unknown; status: unknown; attemptCount: unknown; leaseOwner: unknown; leaseExpiresAt: unknown }[]
  stepRows: readonly { status: unknown; errorCode: unknown; finishReason: unknown }[]
  eventCounts: readonly { taskId: unknown; type: unknown; count: unknown }[]
  dlqRows: readonly { publishedAt: unknown; attemptCount: unknown }[]
  workerReady: boolean
  modelUsed: boolean
  workerProcess: "running" | "clean_exit" | "failed_exit"
}>

function safeBucket(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return "invalid"
  return value === 0 ? "none" : value === 1 ? "one" : "multiple"
}

function projectReconnectCheckpoint(input: ReconnectCheckpointInput) {
  const allowedTurn = new Set(["queued", "in_progress", "waiting_for_user", "waiting_for_approval", "completed", "failed", "cancelled", "interrupted"])
  const allowedTask = new Set(["pending", "queued", "running", "completed", "failed", "retrying", "cancelled", "waiting",
    "waiting_for_user", "waiting_for_approval", "waiting_for_dependency"])
  const allowedStep = new Set(["queued", "running", "completed", "failed", "interrupted", "waiting_for_tool", "waiting_for_user"])
  const turn = input.turnRows.length === 1 ? input.turnRows[0] : undefined
  const expectedRootId = typeof turn?.rootTaskId === "string" ? turn.rootTaskId : null
  const root = input.rootRows.length === 1 && input.rootRows[0]?.id === expectedRootId ? input.rootRows[0] : undefined
  const expiresAt = root?.leaseExpiresAt instanceof Date ? root.leaseExpiresAt.getTime() : Number.NaN
  const lease = !root ? "unavailable" : root.leaseOwner == null && root.leaseExpiresAt == null ? "unleased"
    : root.leaseOwner != null && Number.isFinite(expiresAt) ? expiresAt <= Date.now() ? "expired" : "active" : "incomplete"
  const rootCounts = input.eventCounts.filter(row => row.taskId === root?.id)
  const counts = new Map(rootCounts.map(row => [row.type, row.count] as const))
  const rootRows = root ? "one" : input.rootRows.length === 0 ? "none" : input.rootRows.length === 1 ? "unavailable" : "multiple"
  return {
    turn: { rows: safeBucket(input.turnRows.length), status: turn?.status == null ? "missing"
      : typeof turn.status === "string" && allowedTurn.has(turn.status) ? turn.status : "other", errorPresent: Boolean(turn?.error) },
    root: { rows: rootRows, status: !root ? input.rootRows.length === 0 ? "missing" : "unavailable"
      : typeof root.status === "string" && allowedTask.has(root.status) ? root.status : "other",
      attempts: root ? safeBucket(root.attemptCount) : "unavailable", lease },
    latestSteps: { rows: safeBucket(input.stepRows.length), entries: input.stepRows.slice(0, 3).map(step => ({
      status: typeof step.status === "string" && allowedStep.has(step.status) ? step.status : "other",
      errorPresent: step.errorCode != null, finishReasonPresent: step.finishReason != null,
    })) },
    eventCounts: Object.fromEntries(RECONNECT_CHECKPOINT_EVENTS.map(type => {
      const raw = counts.get(type)
      const numeric = raw === undefined ? 0 : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw
      const duplicates = rootCounts.filter(row => row.type === type).length > 1
      return [type, !root ? "unavailable" : duplicates ? "ambiguous" : safeBucket(numeric)]
    })),
    dlq: { rows: safeBucket(input.dlqRows.length), published: input.dlqRows.length === 1
      ? input.dlqRows[0]?.publishedAt != null : null,
      attempts: input.dlqRows.length === 1 ? safeBucket(input.dlqRows[0]?.attemptCount) : "unavailable" },
    worker: { ready: input.workerReady, modelUsed: input.modelUsed, process: input.workerProcess },
  }
}

async function workerReconnectTimeoutCheckpoint(
  db: NonNullable<typeof testDb>, userId: string, sessionId: string, turnId: string, worker: FixtureChild,
) {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const snapshot = await Promise.race([
      db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`
        const turnRows = await tx.$queryRaw<Array<{ status: unknown; error: unknown; rootTaskId: unknown }>>`
          SELECT "status", "error", "rootTaskId" FROM "agent_turns"
          WHERE "id" = ${turnId} AND "sessionId" = ${sessionId} AND "userId" = ${userId}`
        const rootId = turnRows.length === 1 && typeof turnRows[0]?.rootTaskId === "string" ? turnRows[0].rootTaskId : null
        const [rootRows, stepRows, eventCounts, dlqRows] = await Promise.all([
          rootId ? tx.$queryRaw<Array<{ id: unknown; status: unknown; attemptCount: unknown; leaseOwner: unknown; leaseExpiresAt: unknown }>>`
            SELECT "id", "status", "attemptCount", "leaseOwner", "leaseExpiresAt" FROM "sub_agent_tasks"
            WHERE "id" = ${rootId} AND "sessionId" = ${sessionId} AND "turnId" = ${turnId} AND "parentTaskId" IS NULL` : Promise.resolve([]),
          rootId ? tx.$queryRaw<Array<{ status: unknown; errorCode: unknown; finishReason: unknown }>>`
            SELECT "status", "errorCode", "finishReason" FROM "agent_steps"
            WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId} AND "taskId" = ${rootId}
            ORDER BY "ordinal" DESC, "attempt" DESC LIMIT 3` : Promise.resolve([]),
          rootId ? tx.$queryRaw<Array<{ taskId: unknown; type: unknown; count: unknown }>>`
            SELECT ${rootId}::text AS "taskId", event_type.type,
              CASE
                WHEN EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId}
                  AND "taskId" = ${rootId} AND "type" = event_type.type ORDER BY "sequence" LIMIT 1 OFFSET 1) THEN '2'
                WHEN EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId}
                  AND "taskId" = ${rootId} AND "type" = event_type.type LIMIT 1) THEN '1'
                ELSE '0'
              END AS "count"
            FROM (VALUES ('turn.started'::text), ('step.started'), ('model.started'), ('turn.completed'), ('turn.failed')) AS event_type(type)` : Promise.resolve([]),
          tx.$queryRaw<Array<{ publishedAt: unknown; attemptCount: unknown }>>`
            SELECT "publishedAt", "attemptCount" FROM "agent_outbox"
            WHERE "topic" = 'agent.turn.dlq' AND "aggregateId" = ${turnId} ORDER BY "createdAt" DESC LIMIT 2`,
        ])
        return { turnRows, rootRows, stepRows, eventCounts, dlqRows }
      }, { maxWait: 500, timeout: 2_000 }),
      new Promise<null>(resolveDeadline => {
        deadlineTimer = setTimeout(() => resolveDeadline(null), 3_000)
        deadlineTimer.unref?.()
      }),
    ])
    if (!snapshot) return { state: "unavailable" as const }
    return projectReconnectCheckpoint({ ...snapshot,
      workerReady: worker.output.includes("WORKER_READY"), modelUsed: worker.output.includes("FIXTURE_MODEL_USED"),
      workerProcess: !workerExited(worker) ? "running" : worker.exitCode === 0 ? "clean_exit" : "failed_exit" })
  } catch {
    return { state: "unavailable" as const }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer)
  }
}

describe("Worker reconnect timeout checkpoint", () => {
  it("keeps exact durable progress and omits fixture identity and error contents", () => {
    const projected = projectReconnectCheckpoint({
      turnRows: [{ status: "in_progress", error: "private error text", rootTaskId: "private-root" }],
      rootRows: [{ id: "private-root", status: "running", attemptCount: 2, leaseOwner: "private-owner", leaseExpiresAt: new Date(Date.now() + 60_000) }],
      stepRows: [{ status: "running", errorCode: null, finishReason: null }],
      eventCounts: [{ taskId: "private-root", type: "turn.started", count: "1" },
        { taskId: "private-child", type: "model.started", count: "1" }],
      dlqRows: [], workerReady: true, modelUsed: true, workerProcess: "running",
    })
    expect(projected).toMatchObject({ turn: { rows: "one", status: "in_progress", errorPresent: true },
      root: { rows: "one", status: "running", attempts: "multiple", lease: "active" },
      latestSteps: { rows: "one", entries: [{ status: "running", errorPresent: false, finishReasonPresent: false }] },
      eventCounts: { "turn.started": "one", "model.started": "none", "turn.completed": "none" },
      dlq: { rows: "none", published: null }, worker: { ready: true, modelUsed: true, process: "running" } })
    expect(JSON.stringify(projected)).not.toContain("private")
    const missing = projectReconnectCheckpoint({ turnRows: [], rootRows: [], stepRows: [], eventCounts: [], dlqRows: [],
      workerReady: false, modelUsed: false, workerProcess: "clean_exit" })
    expect(missing.turn.status).toBe("missing")
    expect(missing.eventCounts["model.started"]).toBe("unavailable")
    const duplicateRoot = projectReconnectCheckpoint({ turnRows: [{ status: "in_progress", error: null, rootTaskId: "private-root" }],
      rootRows: [{ id: "private-root", status: "running", attemptCount: 1, leaseOwner: "owner", leaseExpiresAt: new Date() },
        { id: "private-root", status: "failed", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null }],
      stepRows: [], eventCounts: [{ taskId: "private-root", type: "model.started", count: "invalid" }], dlqRows: [],
      workerReady: false, modelUsed: false, workerProcess: "clean_exit" })
    expect(duplicateRoot.eventCounts["model.started"]).toBe("unavailable")
    expect(duplicateRoot.root.rows).toBe("multiple")
    const wrongRoot = projectReconnectCheckpoint({ turnRows: [{ status: "in_progress", error: null, rootTaskId: "private-root" }],
      rootRows: [{ id: "other-root", status: "running", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null }],
      stepRows: [], eventCounts: [{ taskId: "private-root", type: "model.started", count: "1" }], dlqRows: [],
      workerReady: false, modelUsed: false, workerProcess: "clean_exit" })
    expect(wrongRoot.root.rows).toBe("unavailable")
    expect(wrongRoot.eventCounts["model.started"]).toBe("unavailable")
    const invalidCount = projectReconnectCheckpoint({ turnRows: [{ status: "in_progress", error: null, rootTaskId: "private-root" }],
      rootRows: [{ id: "private-root", status: "running", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null }],
      stepRows: [], eventCounts: [{ taskId: "private-root", type: "model.started", count: "unknown" }], dlqRows: [],
      workerReady: false, modelUsed: false, workerProcess: "clean_exit" })
    expect(invalidCount.eventCounts["model.started"]).toBe("invalid")
    const duplicateCount = projectReconnectCheckpoint({ turnRows: [{ status: "in_progress", error: null, rootTaskId: "private-root" }],
      rootRows: [{ id: "private-root", status: "running", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null }],
      stepRows: [], eventCounts: [{ taskId: "private-root", type: "model.started", count: "1" },
        { taskId: "private-root", type: "model.started", count: "1" }], dlqRows: [],
      workerReady: false, modelUsed: false, workerProcess: "clean_exit" })
    expect(duplicateCount.eventCounts["model.started"]).toBe("ambiguous")
  })
})

async function waitForWorkerExit(child: FixtureChild, timeoutMs: number): Promise<boolean> {
  if (workerExited(child)) return true
  return new Promise(resolveExit => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs)
    child.once("exit", () => { clearTimeout(timer); resolveExit(true) })
  })
}

async function waitForWorkerLine(child: FixtureChild, expected: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.output.includes(expected)) return
    if (workerExited(child)) throw new Error(`Worker exited before ${expected}: ${child.errors.join("\n")}`)
    await new Promise(resolveWait => setTimeout(resolveWait, 20))
  }
  throw new Error(`Worker did not emit ${expected}; stdout=${child.output.join(" | ")}; stderr=${child.errors.join(" | ")}`)
}

async function stopWorker(child: FixtureChild): Promise<void> {
  if (workerExited(child)) return
  child.stdin?.write("shutdown\n")
  if (!await waitForWorkerExit(child, 8_000)) {
    child.kill("SIGTERM")
    if (!await waitForWorkerExit(child, 1_000)) {
      child.kill("SIGKILL")
      if (!await waitForWorkerExit(child, 1_000)) throw new Error("Worker did not exit after forced termination")
    }
    throw new Error(`Worker did not stop after shutdown; stdout=${child.output.join(" | ")}; stderr=${child.errors.join(" | ")}`)
  }
  if (child.exitCode !== 0) throw new Error(`Worker exited with ${child.exitCode}; stderr=${child.errors.join(" | ")}`)
}

async function signedBearer(userId: string): Promise<string> {
  return new SignJWT({ authVersion: 1 })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(EXTENSION_TOKEN_ISSUER)
    .setAudience(EXTENSION_TOKEN_AUDIENCE)
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(getAuthJwtSecret())
}

function eventRequest(sessionId: string, afterSequence: string, token?: string, signal?: AbortSignal): NextRequest {
  const headers = token ? { authorization: `Bearer ${token}` } : undefined
  return new NextRequest(
    `http://localhost/api/agent/sessions/${sessionId}/events?afterSequence=${afterSequence}`,
    { headers, signal },
  )
}

function parseSseFrame(raw: string): SseFrame | null {
  const lines = raw.split("\n")
  const event = lines.find(line => line.startsWith("event: "))?.slice(7) ?? null
  const id = lines.find(line => line.startsWith("id: "))?.slice(4) ?? null
  const data = lines.filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n")
  if (!data) return null
  const parsed: unknown = JSON.parse(data)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  return { event, id, data: parsed as Record<string, unknown> }
}

async function readThroughTerminal(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs = 20_000): Promise<SseFrame[]> {
  const deadline = Date.now() + timeoutMs
  const decoder = new TextDecoder()
  const frames: SseFrame[] = []
  let pending = ""
  while (Date.now() < deadline) {
    const timeout = Math.max(1, deadline - Date.now())
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out waiting for replayed terminal Worker event")), timeout) }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    if (next.done) throw new Error("SSE stream closed before turn.completed")
    pending += decoder.decode(next.value, { stream: true })
    const blocks = pending.split("\n\n")
    pending = blocks.pop() ?? ""
    for (const block of blocks) {
      const frame = parseSseFrame(block)
      if (!frame) continue
      frames.push(frame)
      if (frame.event === "turn.completed") return frames
    }
  }
  throw new Error("Timed out waiting for replayed terminal Worker event")
}

describeWithServices("agent events route replays a disconnected Worker event", () => {
  const suffix = randomUUID()
  const ownerId = `worker-sse-owner-${suffix}`
  const otherOwnerId = `worker-sse-other-${suffix}`
  const sessionId = `worker-sse-session-${suffix}`
  const jobId = `worker-sse-job-${suffix}`
  const featureFlagId = `worker-sse-flag-${suffix}`
  const emailFor = (userId: string) => `${userId}@example.invalid`
  const previousAuthSecret = process.env.AUTH_SECRET
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousPlatformEnvironment = process.env.PLATFORM_ENV
  let worker: FixtureChild | undefined
  let turnId = ""
  let cursor = BigInt(0)

  beforeAll(async () => {
    process.env.AUTH_SECRET = randomBytes(32).toString("base64url")
    process.env.DATABASE_URL = databaseUrl!
    process.env.PLATFORM_ENV = FLAG_ENVIRONMENT
    testDb = (await import("@/lib/db")).db

    await testDb.user.create({ data: { id: ownerId, email: emailFor(ownerId) } })
    await testDb.user.create({ data: { id: otherOwnerId, email: emailFor(otherOwnerId) } })
    await testDb.job.create({
      data: {
        id: jobId,
        userId: ownerId,
        company: "Worker SSE Fixture",
        role: "Worker event replay fixture",
        location: "Dublin",
        source: "test",
      },
    })
    await testDb.platformFeatureFlag.create({
      data: {
        id: featureFlagId,
        key: "AGENT_EVENT_SSE_V2",
        environment: FLAG_ENVIRONMENT,
        enabled: true,
        rolloutPercent: 100,
        targetUserIds: [ownerId, otherOwnerId],
        targetPlans: [],
        status: "active",
        createdById: ownerId,
        updatedById: ownerId,
      },
    })
    await testDb.agentSession.create({
      data: {
        id: sessionId,
        userId: ownerId,
        goal: "Persist a deterministic event from the disposable production Worker",
        status: "running",
        source: "test",
      },
    })
    const { AgentCommandService } = await import("@/lib/agent/control-plane/commands/agent-command-service")
    const command = await new AgentCommandService(testDb).message({
      sessionId,
      userId: ownerId,
      clientMessageId: `worker-sse-reconnect:${suffix}`,
      source: "user",
      delivery: "follow_up",
      content: [{ type: "text", text: "Write a deterministic Worker event for SSE replay proof." }],
    })
    turnId = command.turnId
    const latest = await testDb.agentEvent.findFirst({
      where: { sessionId },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    })
    cursor = latest?.sequence ?? BigInt(0)
  }, 20_000)

  afterAll(async () => {
    const cleanupErrors: string[] = []
    if (worker && !workerExited(worker)) {
      try { await stopWorker(worker) } catch (error: unknown) {
        cleanupErrors.push(`worker shutdown: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try { await testDb?.platformFeatureFlag.deleteMany({ where: { id: featureFlagId } }) } catch (error: unknown) {
      cleanupErrors.push(`feature flag cleanup: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!worker || workerExited(worker)) {
      try { await testDb?.user.deleteMany({ where: { id: { in: [ownerId, otherOwnerId] } } }) } catch (error: unknown) {
        cleanupErrors.push(`user/session/turn cleanup: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else cleanupErrors.push("user/session/turn cleanup skipped because the Worker is still running")
    try { await testDb?.$disconnect() } catch (error: unknown) {
      cleanupErrors.push(`web database disconnect: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (previousAuthSecret === undefined) delete process.env.AUTH_SECRET
    else process.env.AUTH_SECRET = previousAuthSecret
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousPlatformEnvironment === undefined) delete process.env.PLATFORM_ENV
    else process.env.PLATFORM_ENV = previousPlatformEnvironment
    if (cleanupErrors.length > 0) throw new Error(`Worker-to-SSE fixture cleanup failed:\n${cleanupErrors.join("\n")}`)
  })

  it("replays one durable Worker event after disconnect and rejects other identities", async () => {
    const testDatabase = testDb
    if (!testDatabase) throw new Error("Disposable Web database was not initialized")
    const { GET } = await import("./route")
    const ownerToken = await signedBearer(ownerId)
    const disconnectController = new AbortController()
    const disconnectedResponse = await GET(eventRequest(sessionId, cursor.toString(), ownerToken, disconnectController.signal), {
      params: Promise.resolve({ id: sessionId }),
    })
    expect(disconnectedResponse.status).toBe(200)
    expect(disconnectedResponse.headers.get("content-type")).toContain("text/event-stream")
    const disconnectedReader = disconnectedResponse.body?.getReader()
    expect(disconnectedReader).toBeDefined()
    await disconnectedReader?.cancel()
    disconnectController.abort()

    worker = startWorker()
    await waitForWorkerLine(worker, "WORKER_READY")
    const completionDeadline = Date.now() + 25_000
    let turnStatus = ""
    while (Date.now() < completionDeadline) {
      const turn = await testDatabase.agentTurn.findUnique({ where: { id: turnId }, select: { status: true, error: true } })
      turnStatus = turn?.status ?? "missing"
      if (turnStatus === "completed") break
      if (["failed", "cancelled", "interrupted"].includes(turnStatus)) {
        const diagnostics = await testDatabase.$queryRaw<Array<{
          reasonCode: string | null
          errorCode: string | null
          attemptsMade: number | null
        }>>`
          SELECT payload ->> 'reason_code' AS "reasonCode",
                 payload ->> 'error_code' AS "errorCode",
                 (payload ->> 'attemptsMade')::integer AS "attemptsMade"
          FROM "agent_outbox"
          WHERE "topic" = 'agent.turn.dlq' AND "aggregateId" = ${turnId}
          ORDER BY "createdAt" DESC LIMIT 1
        `
        const steps = await testDatabase.$queryRaw<Array<{
          status: string
          errorCode: string | null
          finishReason: string | null
        }>>`
          SELECT "status", "errorCode", "finishReason"
          FROM "agent_steps"
          WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId}
          ORDER BY "ordinal" DESC LIMIT 1
        `
        const failures = await testDatabase.$queryRaw<Array<{ errorCode: string | null }>>`
          SELECT payload ->> 'errorCode' AS "errorCode"
          FROM "agent_events"
          WHERE "sessionId" = ${sessionId} AND "turnId" = ${turnId} AND "type" = 'turn.failed'
          ORDER BY "sequence" DESC LIMIT 1
        `
        const failure = diagnostics[0]
        const lastStep = steps[0]
        const runtimeState = await workerFailureDiagnostics(testDatabase, sessionId, turnId)
        throw new Error(
          `Worker turn ${turnStatus}: ${turn?.error ?? "no error"}; `
          + `dlq=${failure ? `${failure.reasonCode ?? "unknown"}/${failure.errorCode ?? "unknown"}/attempt-${failure.attemptsMade ?? "unknown"}` : "missing"}; `
          + `turnError=${failures[0]?.errorCode ?? "missing"}; `
          + `step=${lastStep ? `${lastStep.status}/${lastStep.errorCode ?? "no-error-code"}/${lastStep.finishReason ?? "no-finish-reason"}` : "missing"}; `
          + `exit=${worker?.exitCode ?? "running"}/${worker?.signalCode ?? "no-signal"}; `
          + `stdout=${recentWorkerLines(worker?.output)}; stderr=${recentWorkerLines(worker?.errors)}; `
          + `runtime=${runtimeState}`,
        )
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 50))
    }
    if (turnStatus !== "completed") {
      const checkpoint = await workerReconnectTimeoutCheckpoint(testDatabase, ownerId, sessionId, turnId, worker)
      throw new Error(`Worker turn did not complete before reconnect window; checkpoint=${JSON.stringify(checkpoint)}`)
    }
    expect(worker.output).toContain("FIXTURE_MODEL_USED")
    await stopWorker(worker)

    const targetInDatabase = await testDatabase.agentEvent.findMany({
      where: { sessionId, turnId, idempotencyKey: targetEventKey(turnId) },
      select: { id: true, sequence: true, type: true, turnId: true },
    })
    expect(targetInDatabase).toHaveLength(1)
    expect(targetInDatabase[0]).toMatchObject({ type: "turn.started", turnId })
    expect(targetInDatabase[0].sequence).toBe(cursor + BigInt(1))
    const expectedDurableEvents = await testDatabase.agentEvent.findMany({
      where: { sessionId, sequence: { gt: cursor } },
      orderBy: { sequence: "asc" },
      select: { id: true, sequence: true, type: true, idempotencyKey: true, causationId: true, payload: true },
    })
    const chronologyWitnesses = expectedDurableEvents.filter(event => event.type === chronologyWitnessEventType)
    const privateEvents = expectedDurableEvents.filter(event => isPrivateV2EventType(event.type))
    const startWitness = chronologyWitnesses.find(event => event.idempotencyKey
      === `root-task-history-chronology-witness:turn_start:${targetInDatabase[0]!.id}:v1`)
    const terminalEvent = expectedDurableEvents.find(event => event.type === "turn.completed")
    const terminalWitness = terminalEvent && chronologyWitnesses.find(event => event.idempotencyKey
      === `root-task-history-chronology-witness:root_terminal:${terminalEvent.id}:v1`)
    expect(chronologyWitnesses).toHaveLength(2)
    expect(privateEvents.map(event => event.type)).toEqual([chronologyWitnessEventType, chronologyWitnessEventType])
    expect(startWitness).toMatchObject({
      type: chronologyWitnessEventType,
      sequence: targetInDatabase[0]!.sequence + BigInt(1),
      causationId: targetInDatabase[0]!.id,
      payload: {
        schemaVersion: chronologyWitnessSchemaVersion,
        boundary: "turn_start",
        boundaryEventId: targetInDatabase[0]!.id,
        xid8: expect.any(String),
      },
    })
    expect(terminalEvent).toBeDefined()
    expect(terminalWitness).toMatchObject({
      type: chronologyWitnessEventType,
      sequence: terminalEvent!.sequence + BigInt(1),
      causationId: terminalEvent!.id,
      payload: {
        schemaVersion: chronologyWitnessSchemaVersion,
        boundary: "root_terminal",
        boundaryEventId: terminalEvent!.id,
        xid8: expect.any(String),
      },
    })
    expect(expectedDurableEvents.at(-1)?.id).toBe(terminalWitness?.id)

    const reconnectResponse = await GET(eventRequest(sessionId, cursor.toString(), ownerToken), {
      params: Promise.resolve({ id: sessionId }),
    })
    expect(reconnectResponse.status).toBe(200)
    const reconnectReader = reconnectResponse.body?.getReader()
    expect(reconnectReader).toBeDefined()
    let replayedFrames: SseFrame[]
    try {
      replayedFrames = await readThroughTerminal(reconnectReader!)
    } finally {
      await reconnectReader?.cancel().catch(() => undefined)
    }

    const durableFrames = replayedFrames.filter(frame => frame.id !== null)
    const durableSequences = durableFrames.map(frame => BigInt(frame.id!))
    const expectedPublicEvents = expectedDurableEvents.filter(event => !isPrivateV2EventType(event.type))
    const expectedSequences = expectedPublicEvents.map(event => event.sequence)
    const observedSequenceSet = new Set(durableSequences.map(String))
    const duplicateCount = durableSequences.length - observedSequenceSet.size
    const missedDurableEvents = expectedSequences.filter(sequence => !observedSequenceSet.has(sequence.toString())).length
    expect(durableSequences[0]).toBe(cursor + BigInt(1))
    expect(durableSequences.map(String)).toEqual(expectedSequences.map(String))
    expect(durableFrames.map(frame => ({
      id: frame.data.id,
      sequence: frame.id,
      type: frame.data.type,
      idempotencyKey: frame.data.idempotencyKey,
    }))).toEqual(expectedPublicEvents.map(event => ({
      id: publicAgentEventId(sessionId, event.id),
      sequence: event.sequence.toString(),
      type: event.type,
      idempotencyKey: publicIdempotencyKey(sessionId, event.idempotencyKey),
    })))
    expect(duplicateCount).toBe(0)
    expect(missedDurableEvents).toBe(0)
    const serializedReplay = JSON.stringify(replayedFrames)
    expect(durableFrames.some(frame => frame.data.type === chronologyWitnessEventType)).toBe(false)
    expect(serializedReplay).not.toContain(chronologyWitnessSchemaVersion)
    for (const witness of chronologyWitnesses) {
      expect(serializedReplay).not.toContain(witness.id)
      expect(serializedReplay).not.toContain(witness.idempotencyKey)
    }
    const targetSequence = (cursor + BigInt(1)).toString()
    const targetFrames = replayedFrames.filter(frame => frame.event === "turn.started" && frame.id === targetSequence)
    const targetFrame = targetFrames[0]
    const targetPublicKey = publicIdempotencyKey(sessionId, targetEventKey(turnId))
    expect(targetFrames).toHaveLength(1)
    expect(targetPublicKey).toMatch(/^ik_[a-f0-9]{64}$/)
    expect(targetPublicKey).not.toBe(publicIdempotencyKey(`another:${sessionId}`, targetEventKey(turnId)))
    expect(targetFrame).toMatchObject({
      event: "turn.started",
      id: targetSequence,
      data: { type: "turn.started", sessionId, turnId, idempotencyKey: targetPublicKey },
    })
    expect(JSON.stringify(targetFrame)).not.toContain(targetEventKey(turnId))

    const unauthenticated = await GET(eventRequest(sessionId, cursor.toString()), {
      params: Promise.resolve({ id: sessionId }),
    })
    expect(unauthenticated.status).toBe(401)
    const crossOwner = await GET(eventRequest(sessionId, cursor.toString(), await signedBearer(otherOwnerId)), {
      params: Promise.resolve({ id: sessionId }),
    })
    expect(crossOwner.status).toBe(404)

    const artifactPath = process.env.AGENT_WORKER_SSE_TRACE_ARTIFACT_PATH
    if (!artifactPath) throw new Error("CI must configure the redacted Worker-to-SSE trace artifact path")
    const trace = {
      schema: "phase5.worker-sse-reconnect.v1",
      runSha: process.env.GITHUB_SHA ?? "local",
      cursorBefore: cursor.toString(),
      firstWorkerSequence: (cursor + BigInt(1)).toString(),
      eventType: targetFrame!.event,
      workerEventReplayCount: targetFrames.length,
      durableFrameCount: durableFrames.length,
      uniqueDurableSequenceCount: observedSequenceSet.size,
      duplicateCount,
      missedDurableEvents,
      sessionLineageMatched: targetFrame!.data.sessionId === sessionId,
      turnLineageMatched: targetFrame!.data.turnId === turnId,
      unauthenticatedStatus: unauthenticated.status,
      crossOwnerStatus: crossOwner.status,
      disconnectedBeforeWorkerCommit: true,
      redacted: true,
    }
    await writeFile(artifactPath, `${JSON.stringify(trace, null, 2)}\n`, "utf8")
  }, 60_000)
})
