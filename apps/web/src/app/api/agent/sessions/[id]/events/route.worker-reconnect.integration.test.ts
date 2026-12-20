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
const OWNED_TURN_EXECUTE_MARKER = "FIXTURE_TURN_EXECUTE"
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

function startWorker(userId: string, sessionId: string, turnId: string): FixtureChild {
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
      AGENT_WORKER_SSE_FIXTURE_USER_ID: userId,
      AGENT_WORKER_SSE_FIXTURE_SESSION_ID: sessionId,
      AGENT_WORKER_SSE_FIXTURE_TURN_ID: turnId,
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

const COMPLETION_PROGRESS = [
  "leaseLive", "firstLease", "dispatchPublished", "turnStarted", "rootPresent", "stepStarted",
  "modelStarted", "modelCompleted", "toolCompleted", "rootTerminal", "turnTerminalEvent",
] as const

type CompletionProgress = (typeof COMPLETION_PROGRESS)[number]
type CompletionProbeRow = Partial<Record<CompletionProgress | "scope" | "leaseOwner", unknown>>

async function completionTimeoutEvidence(
  db: NonNullable<typeof testDb>, scope: { userId: string; sessionId: string; turnId: string }, child: FixtureChild,
) {
  const workerState = {
    worker: workerExited(child) ? "exited" : "running",
    fixtureEntered: child.output.includes(OWNED_TURN_EXECUTE_MARKER),
  }
  const fixtureOwner = child.pid && Number.isSafeInteger(child.pid) && child.pid > 0
    ? "worker-sse-reconnect-" + child.pid : null
  let rows: CompletionProbeRow[]
  try {
    rows = await db.$transaction(client => client.$queryRaw<CompletionProbeRow[]>`
      WITH owned_turn AS (
        SELECT turn."id", turn."sessionId", turn."rootTaskId", turn."leaseOwnerId", turn."leaseExpiresAt", turn."leaseVersion"
        FROM "agent_turns" AS turn
        JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
        WHERE turn."id" = ${scope.turnId} AND turn."sessionId" = ${scope.sessionId} AND turn."userId" = ${scope.userId}
      )
      SELECT CASE
               WHEN turn."id" IS NOT NULL THEN 'owned'
               WHEN EXISTS (SELECT 1 FROM "agent_turns" WHERE "id" = ${scope.turnId}) THEN 'foreign'
               ELSE 'missing'
             END AS "scope",
             CASE
               WHEN turn."id" IS NULL THEN 'unavailable'
               WHEN turn."leaseOwnerId" IS NULL THEN 'none'
               WHEN btrim(turn."leaseOwnerId") = '' THEN NULL
               WHEN fixture."ownerId" IS NULL THEN 'unavailable'
               WHEN turn."leaseOwnerId" = fixture."ownerId" THEN 'match'
               ELSE 'other'
             END AS "leaseOwner",
             COALESCE(turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt" > clock_timestamp(), false) AS "leaseLive",
             COALESCE(turn."leaseVersion" = 1, false) AS "firstLease",
             EXISTS (SELECT 1 FROM "agent_outbox" AS dispatch WHERE dispatch."topic" = 'agent.turn.dispatch'
               AND dispatch."aggregateId" = turn."sessionId" AND dispatch."idempotencyKey" = 'turn-dispatch:' || turn."id"
               AND dispatch."publishedAt" IS NOT NULL) AS "dispatchPublished",
             root."id" IS NOT NULL AS "rootPresent",
             COALESCE(root."status" IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed'), false) AS "rootTerminal",
             COALESCE(receipts."turnStarted", false) AS "turnStarted",
             COALESCE(receipts."stepStarted", false) AS "stepStarted",
             COALESCE(receipts."modelStarted", false) AS "modelStarted",
             COALESCE(receipts."modelCompleted", false) AS "modelCompleted",
             COALESCE(receipts."toolCompleted", false) AS "toolCompleted",
             COALESCE(receipts."turnTerminalEvent", false) AS "turnTerminalEvent"
      FROM (SELECT ${fixtureOwner}::text AS "ownerId") AS fixture
      LEFT JOIN owned_turn AS turn ON true
      LEFT JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId" AND root."rootTaskId" = turn."rootTaskId"
        AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."parentTaskId" IS NULL
      LEFT JOIN LATERAL (
        SELECT "id" FROM "agent_steps" WHERE "sessionId" = turn."sessionId" AND "turnId" = turn."id"
          AND "taskId" = root."id" AND "attempt" = root."attemptCount" ORDER BY "ordinal" DESC LIMIT 1
      ) AS step ON true
      LEFT JOIN LATERAL (
        SELECT bool_or(event."type" = 'turn.started' AND event."idempotencyKey" = ${targetEventKey(scope.turnId)}) AS "turnStarted",
               bool_or(event."type" = 'step.started' AND event."correlationId" = step."id") AS "stepStarted",
               bool_or(event."type" = 'model.started' AND event."correlationId" = step."id") AS "modelStarted",
               bool_or(event."type" = 'model.completed' AND event."correlationId" = step."id") AS "modelCompleted",
               bool_or(event."type" = 'tool_call.completed' AND event."itemId" IS NOT NULL
                 AND event."idempotencyKey" = 'turn:' || turn."id" || ':event:tool-finished:fixture-jobs-search') AS "toolCompleted",
               bool_or(event."type" IN ('turn.completed', 'turn.failed', 'turn.interrupted', 'turn.cancelled', 'turn.closed')) AS "turnTerminalEvent"
        FROM "agent_events" AS event
        WHERE event."sessionId" = turn."sessionId" AND event."turnId" = turn."id" AND event."taskId" = root."id"
      ) AS receipts ON true
    `, { maxWait: 1_000, timeout: 2_000 })
  } catch {
    return { ...workerState, scope: "unavailable", leaseOwner: "unavailable" }
  }
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined
  if (row?.scope === "missing" || row?.scope === "foreign") {
    return { ...workerState, scope: row.scope, leaseOwner: "unavailable" }
  }
  if (row?.scope !== "owned"
    || !["match", "other", "none", "unavailable"].some(value => value === row.leaseOwner)
    || COMPLETION_PROGRESS.some(key => typeof row[key] !== "boolean")) {
    return { ...workerState, scope: "malformed", leaseOwner: "unavailable" }
  }
  // The persisted lease label comes from the queue payload. Only the exact
  // process-local execute marker proves which fixture reached execution.
  const progress = Object.fromEntries(COMPLETION_PROGRESS.map(key => [key, row[key]]))
  return { ...workerState, scope: "owned", leaseOwner: row.leaseOwner, progress }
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

    worker = startWorker(ownerId, sessionId, turnId)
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
          WHERE "topic" = 'agent.turn.dlq'
            AND ("aggregateId" = ${turnId} OR "aggregateId" = ${sessionId})
            AND payload ->> 'turnId' = ${turnId} AND payload ->> 'sessionId' = ${sessionId}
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
    const timeoutEvidence = turnStatus !== "completed"
      ? await completionTimeoutEvidence(testDatabase, { userId: ownerId, sessionId, turnId }, worker) : undefined
    expect(turnStatus, timeoutEvidence ? "Worker completion deadline: " + JSON.stringify(timeoutEvidence) : undefined).toBe("completed")
    expect(worker.output.includes(OWNED_TURN_EXECUTE_MARKER), "worker_sse_fixture_execute_unobserved").toBe(true)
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
