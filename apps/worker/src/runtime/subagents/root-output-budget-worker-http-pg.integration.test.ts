import { EventEmitter } from "node:events"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { describe, expect, it, vi } from "vitest"

const usageRouteMocks = vi.hoisted(() => ({ loadAgentRoute: vi.fn(), useActualAgentRoute: false }))

vi.mock("@/lib/entitlements", () => ({
  resolveAiAccess: async () => "allowed",
  getEffectiveEntitlements: async () => ({ limits: { ai_credits: 10 } }),
}))
vi.mock("@jobcopilot/shared/llm", async importOriginal => {
  const actual = await importOriginal<typeof import("@jobcopilot/shared/llm")>()
  return {
    ...actual,
    loadWorkerAgentAiRoute: (...args: Parameters<typeof actual.loadWorkerAgentAiRoute>) => usageRouteMocks.useActualAgentRoute
      ? actual.loadWorkerAgentAiRoute(...args)
      : usageRouteMocks.loadAgentRoute(...args),
  }
})

const database = process.env.AGENT_RUNTIME_PG_TEST_URL
const redis = process.env.AGENT_TURN_REDIS_TEST_URL
const disposablePair = [["5432", "6379"], ["15432", "16379"]].some(([pgPort, redisPort]) =>
  database === `postgresql://nested_fixture:nested_fixture_only@127.0.0.1:${pgPort}/applymate_nested_delegation_ci`
  && redis === `redis://127.0.0.1:${redisPort}/15`)
const usagePath = "/api/internal/agent-runtime/usage"
const fixture = fileURLToPath(new URL("./root-output-budget-worker-http.fixture.mjs", import.meta.url))
const enabled = process.env.AGENT_RUNTIME_PG_TEST_URL !== undefined || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
if (enabled && (
  process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
  || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || !disposablePair
  || process.env.DATABASE_URL !== database || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
  || process.env.REDIS_URL !== redis
)) throw new Error("The Worker HTTP budget test requires the catalog's disposable loopback PostgreSQL and Redis services")

type UsageInput = {
  userId: string; provider?: string; model?: string; modelSettingsVersion?: string; sessionId?: string; turnId?: string; stepId?: string; attemptId?: string
  operationId?: string; startProtocolVersion?: number; outputTokens?: number; leaseOwnerId?: string; leaseVersion?: number
  executionOwner?: {
    kind: "turn" | "task"; leaseOwnerId?: string; leaseVersion?: number
    taskId?: string; rootTaskId?: string; ownerId?: string; attemptCount?: number
  }
}
type Exchange = {
  operation: "authorize" | "start" | "settle" | "release"; input: UsageInput
  status: number; code?: string; cap?: number; operationId?: string; modelSettingsVersion?: string
  boundaryMode: "current" | "omit_authorize_request_version" | "omit_authorize_response_version"
  workerRequestHadSettingsVersion: boolean; brokerRequestHadSettingsVersion: boolean
  webResponseHadSettingsVersion: boolean; workerReceivedSettingsVersion: boolean; webEchoMatchedWorkerRequest: boolean
}
type Marker = { type: "worker_ready" | "root_started" | "scout_spawned" | "unexpected_execution" | "worker_failed"; cap?: number; stage?: string }
type WorkerExit = Readonly<{ state: "exited"; code: number | null; signal: NodeJS.Signals | null }>
  | Readonly<{ state: "spawn_failed" | "unconfirmed" }>

type BoundaryMode = Exchange["boundaryMode"]

function observeExit(child: ChildProcess): Promise<WorkerExit> {
  return new Promise(resolve => child.once("exit", (code, signal) => resolve({ state: "exited", code, signal })))
}

function waitForExitBefore(exit: Promise<WorkerExit>, timeoutMs: number): Promise<WorkerExit | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs)
    void exit.then(result => { clearTimeout(timer); resolve(result) })
  })
}

function fakeChildProcess(connected: boolean, exitsAfterKill: boolean): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess
  const kill = vi.fn((signal: NodeJS.Signals) => {
    if (exitsAfterKill) {
      Object.assign(child, { signalCode: signal })
      child.emit("exit", null, signal)
    }
    return true
  })
  Object.assign(child, { connected, exitCode: null, signalCode: null, pid: 1, kill })
  return child
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > 16_384) throw new Error("Fixture usage request exceeded its byte limit")
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function loopbackRoute(post: (request: Request) => Promise<Response>, exchanges: Exchange[], boundaryMode: BoundaryMode = "current") {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== usagePath || request.socket.remoteAddress !== "127.0.0.1") {
        response.writeHead(404).end()
        return
      }
      const raw = await body(request)
      const { operation, input } = JSON.parse(raw) as Pick<Exchange, "operation" | "input">
      const forwarded = JSON.parse(raw) as Pick<Exchange, "operation" | "input">
      const workerRequestHadSettingsVersion = Object.hasOwn(input, "modelSettingsVersion")
      if (boundaryMode === "omit_authorize_request_version" && operation === "authorize") {
        delete forwarded.input.modelSettingsVersion
      }
      const brokerRequestHadSettingsVersion = Object.hasOwn(forwarded.input, "modelSettingsVersion")
      const secret = request.headers["x-agent-worker-secret"]
      const actual = await post(new Request(`http://127.0.0.1${usagePath}`, {
        method: "POST", headers: { "content-type": "application/json", "x-agent-worker-secret": typeof secret === "string" ? secret : "" },
        body: JSON.stringify(forwarded),
      }))
      const actualPayload = JSON.parse(await actual.text()) as {
        code?: string; maxOutputTokens?: number; operationId?: string; modelSettingsVersion?: string
      }
      const webResponseHadSettingsVersion = Object.hasOwn(actualPayload, "modelSettingsVersion")
      const webEchoMatchedWorkerRequest = typeof input.modelSettingsVersion === "string"
        && actualPayload.modelSettingsVersion === input.modelSettingsVersion
      const deliveredPayload = { ...actualPayload }
      if (boundaryMode === "omit_authorize_response_version" && operation === "authorize" && actual.status === 200) {
        delete deliveredPayload.modelSettingsVersion
      }
      const { code, maxOutputTokens: cap, operationId, modelSettingsVersion } = deliveredPayload
      const workerReceivedSettingsVersion = Object.hasOwn(deliveredPayload, "modelSettingsVersion")
      const { userId, provider, model, modelSettingsVersion: inputSettingsVersion, sessionId, turnId, stepId, attemptId,
        startProtocolVersion, outputTokens, leaseOwnerId, leaseVersion, executionOwner } = input
      const owner = executionOwner && {
        kind: executionOwner.kind, taskId: executionOwner.taskId, rootTaskId: executionOwner.rootTaskId,
        ownerId: executionOwner.ownerId, attemptCount: executionOwner.attemptCount,
      }
      exchanges.push({ operation, status: actual.status, code, cap, operationId, modelSettingsVersion, boundaryMode,
        workerRequestHadSettingsVersion, brokerRequestHadSettingsVersion, webResponseHadSettingsVersion,
        workerReceivedSettingsVersion, webEchoMatchedWorkerRequest, input: {
        userId, provider, model, modelSettingsVersion: inputSettingsVersion, sessionId, turnId, stepId, attemptId, startProtocolVersion, outputTokens, leaseOwnerId, leaseVersion,
        executionOwner: owner, operationId: input.operationId,
      } })
      response.writeHead(actual.status, { "content-type": "application/json" }).end(JSON.stringify(deliveredPayload))
    } catch {
      response.writeHead(500).end()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback listener")
  return {
    url: `http://127.0.0.1:${address.port}${usagePath}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

function launchWorker(ids: { userId: string; sessionId: string; turnId: string; jobId: string; settingsVersion: string; expectNoProvider?: boolean }, url: string, secret: string) {
  const markers: Marker[] = []
  // Only synthetic fixture settings enter the subprocess. The usage bridge uses native fetch.
  const env = {
    SystemRoot: process.env.SystemRoot, Path: process.env.Path, PATH: process.env.PATH,
    CI: "true", NODE_ENV: "test", DATABASE_URL: database, AGENT_RUNTIME_PG_TEST_URL: database,
    AGENT_RUNTIME_PG_TEST_REQUIRED: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
    REDIS_URL: redis, AGENT_TURN_REDIS_TEST_URL: redis, AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
    AGENT_RUNTIME_USAGE_URL: url, AGENT_WORKER_SECRET: secret,
  }
  const child = spawn(process.execPath, ["--import", "tsx", fixture, JSON.stringify(ids)], {
    cwd: process.cwd(), env, stdio: ["ignore", "ignore", "ignore", "ipc"],
  })
  child.on("message", message => markers.push(message as Marker))
  let spawnFailed = false
  const exit = new Promise<WorkerExit>(resolve => {
    child.on("error", () => {
      if (child.pid === undefined) {
        spawnFailed = true
        resolve({ state: "spawn_failed" })
      }
    })
    child.once("exit", (code, signal) => resolve({ state: "exited", code, signal }))
  })
  function send(command: string) {
    if (!child.connected) throw new Error("The fixture Worker lost its IPC channel")
    child.send(command)
  }
  async function waitForMarker(type: Marker["type"], timeout = 20_000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const failure = markers.find(marker => marker.type === "worker_failed" || marker.type === "unexpected_execution")
      if (failure) throw new Error(`Fixture Worker failed before ${type}: ${failure.stage ?? failure.type}`)
      if (markers.some(marker => marker.type === type)) return
      if (spawnFailed) throw new Error("Fixture Worker could not start")
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Fixture Worker exited before ${type}`)
      await delay(50)
    }
    throw new Error(`Fixture Worker did not reach ${type}`)
  }
  return { child, markers, send, exit, waitForMarker }
}

async function shutdown(child: ChildProcess, exit: Promise<WorkerExit>, send: () => void,
  gracefulTimeoutMs = 8_000, forcedTimeoutMs = 2_000): Promise<WorkerExit> {
  const gracefulWait = waitForExitBefore(exit, gracefulTimeoutMs)
  if (child.connected) {
    try { send() } catch { /* The exit wait and forced-stop deadline still apply. */ }
  }
  const gracefulExit = await gracefulWait
  if (gracefulExit) return gracefulExit
  const forcedWait = waitForExitBefore(exit, forcedTimeoutMs)
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill("SIGKILL") } catch { /* Wait for exit until the bounded deadline. */ }
  }
  return await forcedWait ?? { state: "unconfirmed" }
}

if (!enabled) {
  describe("Worker HTTP fixture shutdown", () => {
    it("joins process exit when IPC has already disconnected", async () => {
      const child = fakeChildProcess(false, false)
      const exit = observeExit(child)
      const send = vi.fn()
      const stopped = shutdown(child, exit, send, 50, 50)
      queueMicrotask(() => {
        Object.assign(child, { exitCode: 0 })
        child.emit("exit", 0, null)
      })
      await expect(stopped).resolves.toEqual({ state: "exited", code: 0, signal: null })
      expect(send).not.toHaveBeenCalled()
      expect(child.kill).not.toHaveBeenCalled()
    })

    it("keeps the deadline armed when shutdown IPC throws and never treats SIGKILL as success", async () => {
      const child = fakeChildProcess(true, true)
      const exit = observeExit(child)
      const send = vi.fn(() => { throw new Error("fixture IPC closed") })
      const stopped = await shutdown(child, exit, send, 5, 50)
      expect(send).toHaveBeenCalledOnce()
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
      expect(stopped).toEqual({ state: "exited", code: null, signal: "SIGKILL" })
      expect(stopped).not.toEqual({ state: "exited", code: 0, signal: null })
    })

    it("returns a bounded unconfirmed outcome when the child does not emit exit after termination", async () => {
      const child = fakeChildProcess(false, false)
      const stopped = await shutdown(child, observeExit(child), vi.fn(), 5, 5)
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
      expect(stopped).toEqual({ state: "unconfirmed" })
    })
  })
}

type Reservation = {
  id: string; userId: string; rootTaskId: string; taskId: string; sessionId: string; turnId: string; stepId: string
  executionOwnerKind: string; executionOwnerId: string; executionOwnerVersion: number; attempt: number; attemptId: string
  status: string; reservedOutputTokens: number; actualOutputTokens: number | null
  startedAt: Date | null; settledAt: Date | null; outcomeStatus: string | null
}

const describePg = enabled ? describe : describe.skip
describePg("Worker HTTP shared Root output budget on disposable services", () => {
  it("denies a first-level Scout over HTTP while its Root holds all output tokens", async () => {
    const pool = new Pool({ connectionString: database, max: 4 })
    const suffix = randomUUID()
    const userId = `root-http-user-${suffix}`
    const sessionId = `root-http-session-${suffix}`
    const jobId = `root-http-job-${suffix}`
    const rootModelProfile = { provider: "anthropic", model: "fixture-root-http-budget" }
    const secret = randomUUID()
    const exchanges: Exchange[] = []
    let server: Awaited<ReturnType<typeof loopbackRoute>> | undefined
    let worker: ReturnType<typeof launchWorker> | undefined
    let workerStop: Promise<WorkerExit> | undefined
    const stopWorker = () => {
      if (!worker) return Promise.resolve<WorkerExit>({ state: "spawn_failed" })
      workerStop ??= shutdown(worker.child, worker.exit, () => worker!.send("shutdown"))
      return workerStop
    }
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    vi.stubEnv("AGENT_ROOT_MAX_OUTPUT_TOKENS", "64")
    usageRouteMocks.loadAgentRoute.mockReset()
    // @ts-expect-error The Worker Vitest alias loads the Web module at runtime.
    const { db } = await import("@/lib/db")
    try {
      // @ts-expect-error The Worker Vitest alias loads the Web command service at runtime.
      const { AgentCommandService } = await import("@/lib/agent/control-plane/commands/agent-command-service")
      // @ts-expect-error The Worker Vitest alias loads the actual Web POST handler at runtime.
      const { POST } = await import("@/app/api/internal/agent-runtime/usage/route")
      usageRouteMocks.useActualAgentRoute = false
      await pool.query('INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)', [userId, `${userId}@example.invalid`])
      await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "updatedAt")
        VALUES ($1, $2, 'Synthetic fixture employer', 'Software Engineer', CURRENT_TIMESTAMP)`, [jobId, userId])
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, 'Verify isolated budget admission', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
      const { turnId } = await new AgentCommandService(db).start({
        sessionId, userId, source: "user", clientMessageId: suffix,
        content: [{ type: "text", text: "Summarize the saved fixture record." }],
      }) as { turnId: string }
      const persistedSnapshot = await pool.query<{ modelProfileSnapshot: unknown }>(`SELECT "modelProfileSnapshot" FROM "agent_turns"
        WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'queued' AND "leaseOwnerId" IS NULL`,
      [turnId, sessionId, userId])
      expect(persistedSnapshot.rows).toEqual([{ modelProfileSnapshot: {} }])
      const { rows: [ownerVersion] } = await pool.query<{ settingsVersion: string }>(
        'SELECT xmin::text AS "settingsVersion" FROM "User" WHERE "id" = $1', [userId],
      )
      const settingsVersion = ownerVersion?.settingsVersion
      if (!settingsVersion || !/^[1-9][0-9]{0,9}$/.test(settingsVersion) || Number(settingsVersion) > 0xffff_ffff) {
        throw new Error("fixture_settings_version_unavailable")
      }
      usageRouteMocks.loadAgentRoute.mockImplementation(async (routeUserId: string) => {
        if (routeUserId !== userId) throw new Error("fixture_route_owner_mismatch")
        const { rows: [currentOwner] } = await pool.query<{ settingsVersion: string }>(
          'SELECT xmin::text AS "settingsVersion" FROM "User" WHERE "id" = $1', [routeUserId],
        )
        if (!currentOwner?.settingsVersion) throw new Error("fixture_route_version_unavailable")
        return { source: "agent", config: { ...rootModelProfile, credentialSource: "platform" }, settingsVersion: currentOwner.settingsVersion }
      })
      server = await loopbackRoute(POST, exchanges)
      worker = launchWorker({ userId, sessionId, turnId, jobId, settingsVersion }, server.url, secret)
      await worker.waitForMarker("worker_ready", 60_000)
      await worker.waitForMarker("root_started")
      expect(worker.markers.filter(marker => marker.type === "root_started")).toEqual([{ type: "root_started", cap: 64 }])
      expect(exchanges.map(({ operation, status, cap }) => ({ operation, status, cap }))).toEqual([
        { operation: "authorize", status: 200, cap: 64 }, { operation: "start", status: 200, cap: 64 },
      ])
      expect(usageRouteMocks.loadAgentRoute).toHaveBeenCalledWith(userId, { expectedVersion: settingsVersion })
      expect(exchanges[0]?.input).toMatchObject(rootModelProfile)
      expect(exchanges[0]?.input.modelSettingsVersion).toBe(settingsVersion)
      expect(exchanges[0]?.modelSettingsVersion).toBe(settingsVersion)

      const reservations = () => pool.query<Reservation>(`SELECT "id", "userId", "rootTaskId", "taskId", "sessionId", "turnId", "stepId",
        "executionOwnerKind", "executionOwnerId", "executionOwnerVersion", "attempt", "attemptId", "status",
        "reservedOutputTokens", "actualOutputTokens", "startedAt", "settledAt", "outcomeStatus" FROM "agent_root_usage_reservations"
        WHERE "sessionId" = $1 AND "turnId" = $2`, [sessionId, turnId])
      const { rows: [held, ...extra] } = await reservations()
      expect(extra).toEqual([])
      expect(held).toMatchObject({
        userId, sessionId, turnId, status: "started", reservedOutputTokens: 64, actualOutputTokens: null,
        executionOwnerKind: "turn", startedAt: expect.any(Date), attempt: 1, attemptId: "route-1",
      })
      const root = held!
      expect(root.taskId).toBe(root.rootTaskId)
      const rootOwner = { leaseOwnerId: root.executionOwnerId, leaseVersion: root.executionOwnerVersion }
      for (const exchange of exchanges) expect(exchange.input).toMatchObject({
        userId, sessionId, turnId, stepId: root.stepId, ...rootOwner, attemptId: root.attemptId, startProtocolVersion: 1,
      })
      expect(exchanges[0]?.operationId).toBe(root.id)
      expect(exchanges[1]?.input.operationId).toBe(root.id)
      expect((await pool.query(`SELECT turn."leaseOwnerId", turn."leaseVersion", turn."budgetSnapshot", task."outputTokenReservationVersion"
        FROM "agent_turns" turn JOIN "sub_agent_tasks" task ON task."id" = turn."rootTaskId"
        WHERE turn."id" = $1 AND turn."rootTaskId" = $2 AND turn."leaseExpiresAt" > CURRENT_TIMESTAMP`, [turnId, root.taskId])).rows).toEqual([{
        leaseOwnerId: root.executionOwnerId, leaseVersion: root.executionOwnerVersion,
        budgetSnapshot: { limits: { maxOutputTokens: 64 } }, outputTokenReservationVersion: 1,
      }])

      worker.send("run_scout")
      await worker.waitForMarker("scout_spawned")
      await expect.poll(() => exchanges[2] && [exchanges[2].operation, exchanges[2].status, exchanges[2].code],
        { timeout: 20_000 }).toEqual(["authorize", 429, "output_budget_exhausted"])
      const denied = exchanges[2]!
      expect(denied.input.modelSettingsVersion).toBe(settingsVersion)
      expect(denied).toMatchObject({ operation: "authorize", status: 429, code: "output_budget_exhausted", input: {
        userId, sessionId, turnId, startProtocolVersion: 1,
        executionOwner: { kind: "task", rootTaskId: root.taskId, attemptCount: 1 },
      } })
      const scoutId = denied.input.executionOwner?.taskId
      expect(scoutId).toEqual(expect.any(String))
      await expect.poll(async () => (await pool.query(
        'SELECT "status" FROM "sub_agent_tasks" WHERE "id" = $1 AND "parentTaskId" = $2',
        [scoutId, root.taskId],
      )).rows[0]?.status, { timeout: 15_000 }).toBe("failed")
      expect((await pool.query(`SELECT scout."depth", scout."role", scout."attemptCount", step."attempt"
        FROM "sub_agent_tasks" scout JOIN "agent_steps" step
          ON step."taskId" = scout."id" AND step."sessionId" = scout."sessionId" AND step."turnId" = scout."turnId"
        WHERE scout."id" = $1 AND scout."parentTaskId" = $2 AND scout."rootTaskId" = $2 AND step."id" = $3`,
      [scoutId, root.taskId, denied.input.stepId])).rows).toEqual([{ depth: 1, role: "scout", attemptCount: 1, attempt: 1 }])
      expect((await reservations()).rows).toEqual([root])
      expect((await pool.query('SELECT id, status, output_tokens FROM ai_usage_events WHERE user_id = $1', [userId])).rows)
        .toEqual([{ id: root.id, status: "reserved", output_tokens: 0 }])

      worker.send("release_root")
      await expect.poll(() => exchanges[3] && [exchanges[3].operation, exchanges[3].status, exchanges[3].code],
        { timeout: 15_000 }).toEqual(["settle", 200, undefined])
      await expect.poll(async () => {
        const { rows: [turn] } = await pool.query<{ status: string; error: string | null }>(
          'SELECT status, error FROM "agent_turns" WHERE id = $1', [turnId],
        )
        return { status: turn?.status, code: /^[a-z_]+$/.test(turn?.error ?? "") ? turn?.error : null }
      }, { timeout: 10_000 }).toEqual({ status: "completed", code: null })
      expect(await stopWorker()).toEqual({ state: "exited", code: 0, signal: null })
      expect(worker.markers.map(marker => marker.type).sort()).toEqual(["root_started", "scout_spawned", "worker_ready"])
      expect(exchanges.map(({ operation, status }) => [operation, status])).toEqual([
        ["authorize", 200], ["start", 200], ["authorize", 429], ["settle", 200],
      ])
      expect(exchanges[3]?.input).toMatchObject({ operationId: root.id, outputTokens: 4 })
      expect((await reservations()).rows).toEqual([{
        ...root, status: "settled", actualOutputTokens: 4, outcomeStatus: "success", settledAt: expect.any(Date),
      }])
      expect((await pool.query('SELECT id, status, input_tokens, output_tokens, estimated_cost_usd FROM ai_usage_events WHERE user_id = $1', [userId])).rows)
        .toEqual([{ id: root.id, status: "success", input_tokens: 8, output_tokens: 4, estimated_cost_usd: 0.001 }])
      expect((await pool.query('SELECT used FROM ai_budgets WHERE user_id = $1', [userId])).rows).toEqual([{ used: 1 }])
      expect((await pool.query(`SELECT count(*)::int AS calls FROM "agent_items"
        WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'tool_call'`, [sessionId, turnId])).rows).toEqual([{ calls: 0 }])
    } finally {
      const workerExit = await stopWorker()
      await server?.close()
      try {
        if (workerExit.state !== "unconfirmed") {
          await pool.query('DELETE FROM "agent_outbox" WHERE "aggregateId" = $1', [sessionId])
          await pool.query("DELETE FROM ai_usage_events WHERE user_id = $1", [userId])
          await pool.query('DELETE FROM "User" WHERE "id" = $1', [userId])
        }
      } finally {
        await db.$disconnect()
        await pool.end()
        vi.unstubAllEnvs()
      }
    }
  }, 150_000)

  it("fails closed across versionless Worker and older broker HTTP boundaries", async () => {
    const pool = new Pool({ connectionString: database, max: 8 })
    const suffix = randomUUID()
    const userId = `mixed-version-user-${suffix}`
    const jobId = `mixed-version-job-${suffix}`
    const secret = randomUUID()
    const rootModelProfile = { provider: "anthropic", model: "fixture-root-http-budget" }
    const scenarios = [
      { name: "versionless-worker", boundaryMode: "omit_authorize_request_version" as const },
      { name: "older-broker", boundaryMode: "omit_authorize_response_version" as const },
    ]
    const sessionIds: string[] = []
    const exchanges: Exchange[] = []
    let activeServer: Awaited<ReturnType<typeof loopbackRoute>> | undefined
    let activeWorker: ReturnType<typeof launchWorker> | undefined
    let disconnectWebDb: (() => Promise<void>) | undefined
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    vi.stubEnv("AGENT_ROOT_MAX_OUTPUT_TOKENS", "64")
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-mixed-version-http-key")
    usageRouteMocks.loadAgentRoute.mockReset()
    usageRouteMocks.useActualAgentRoute = true
    try {
      // @ts-expect-error The Worker Vitest alias loads the Web command service at runtime.
      const { AgentCommandService } = await import("@/lib/agent/control-plane/commands/agent-command-service")
      // @ts-expect-error The Worker Vitest alias loads the actual Web POST handler at runtime.
      const { POST } = await import("@/app/api/internal/agent-runtime/usage/route")
      // @ts-expect-error The Worker Vitest alias loads the Web Prisma client at runtime.
      const { db: webDb } = await import("@/lib/db")
      disconnectWebDb = () => webDb.$disconnect()
      await pool.query(`INSERT INTO "User" ("id", "email", "preferences", "updatedAt")
        VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`, JSON.stringify({
        aiSettings: { features: { agent: rootModelProfile } },
      })])
      await pool.query(`INSERT INTO "Job" ("id", "userId", "company", "role", "updatedAt")
        VALUES ($1, $2, 'Synthetic fixture employer', 'Software Engineer', CURRENT_TIMESTAMP)`, [jobId, userId])
      const { rows: [owner] } = await pool.query<{ settingsVersion: string }>(
        'SELECT xmin::text AS "settingsVersion" FROM "User" WHERE "id" = $1', [userId],
      )
      const settingsVersion = owner?.settingsVersion
      if (!settingsVersion || !/^[1-9][0-9]{0,9}$/.test(settingsVersion) || Number(settingsVersion) > 0xffff_ffff) {
        throw new Error("fixture_settings_version_unavailable")
      }

      for (const scenario of scenarios) {
        const sessionId = `mixed-version-session-${scenario.name}-${suffix}`
        sessionIds.push(sessionId)
        await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
          VALUES ($1, $2, 'Verify mixed-version usage admission', 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId])
        const { turnId } = await new AgentCommandService(webDb).start({
          sessionId, userId, source: "user", clientMessageId: `${suffix}-${scenario.name}`,
          content: [{ type: "text", text: "Use the synthetic fixture route." }],
        }) as { turnId: string }
        const { rows: [persisted] } = await pool.query<{ modelProfileSnapshot: unknown }>(`SELECT "modelProfileSnapshot" FROM "agent_turns"
          WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 AND "status" = 'queued' AND "leaseOwnerId" IS NULL`,
        [turnId, sessionId, userId])
        expect(persisted?.modelProfileSnapshot).toEqual({})
        const exchangeStart = exchanges.length
        activeServer = await loopbackRoute(POST, exchanges, scenario.boundaryMode)
        activeWorker = launchWorker({ userId, sessionId, turnId, jobId, settingsVersion, expectNoProvider: true }, activeServer.url, secret)
        await activeWorker.waitForMarker("worker_ready", 60_000)
        await expect.poll(async () => {
          const { rows: [turn] } = await pool.query<{ status: string }>(
            'SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
            [turnId, sessionId, userId],
          )
          return turn?.status
        }, { timeout: 30_000 }).toBe("failed")

        const observed = exchanges.slice(exchangeStart)
        const boundaryProjection = (exchange: Exchange | undefined) => exchange ? {
          operation: exchange.operation, status: exchange.status, code: exchange.code ?? null,
          boundaryMode: exchange.boundaryMode, workerRequestHadSettingsVersion: exchange.workerRequestHadSettingsVersion,
          brokerRequestHadSettingsVersion: exchange.brokerRequestHadSettingsVersion,
          webResponseHadSettingsVersion: exchange.webResponseHadSettingsVersion,
          workerReceivedSettingsVersion: exchange.workerReceivedSettingsVersion,
          webEchoMatchedWorkerRequest: exchange.webEchoMatchedWorkerRequest,
        } : null
        expect(activeWorker.markers.some(marker => marker.type === "root_started" || marker.type === "unexpected_execution")).toBe(false)
        expect(observed.some(exchange => exchange.operation === "start")).toBe(false)
        if (scenario.boundaryMode === "omit_authorize_request_version") {
          expect(observed).toHaveLength(1)
          expect(boundaryProjection(observed[0])).toEqual({
            operation: "authorize", status: 409, code: "model_settings_version_conflict",
            boundaryMode: scenario.boundaryMode, workerRequestHadSettingsVersion: true,
            brokerRequestHadSettingsVersion: false, webResponseHadSettingsVersion: false,
            workerReceivedSettingsVersion: false, webEchoMatchedWorkerRequest: false,
          })
          const { rows: [usageCount] } = await pool.query<{ count: number }>(
            'SELECT count(*)::int AS "count" FROM ai_usage_events WHERE "user_id" = $1', [userId],
          )
          const { rows: [reservationCount] } = await pool.query<{ count: number }>(
            'SELECT count(*)::int AS "count" FROM "agent_root_usage_reservations" WHERE "sessionId" = $1', [sessionId],
          )
          expect(usageCount?.count).toBe(0)
          expect(reservationCount?.count).toBe(0)
        } else {
          expect(observed.map(({ operation, status }) => [operation, status])).toEqual([["authorize", 200], ["release", 200]])
          expect(boundaryProjection(observed[0])).toEqual({
            operation: "authorize", boundaryMode: scenario.boundaryMode, workerRequestHadSettingsVersion: true,
            brokerRequestHadSettingsVersion: true, webResponseHadSettingsVersion: true,
            webEchoMatchedWorkerRequest: true, workerReceivedSettingsVersion: false,
            status: 200, code: null,
          })
          expect(boundaryProjection(observed[1])).toEqual({
            operation: "release", status: 200, boundaryMode: scenario.boundaryMode,
            workerRequestHadSettingsVersion: false, brokerRequestHadSettingsVersion: false,
            webResponseHadSettingsVersion: false, workerReceivedSettingsVersion: false, webEchoMatchedWorkerRequest: false,
            code: null,
          })
          const { rows: [releasedUsage, ...extraUsage] } = await pool.query(`SELECT status, provider_started_at AS "providerStartedAt",
            input_tokens AS "inputTokens", output_tokens AS "outputTokens", estimated_cost_usd AS "estimatedCostUsd",
            error_code AS "errorCode" FROM ai_usage_events WHERE "user_id" = $1`, [userId])
          expect(extraUsage.length).toBe(0)
          expect(releasedUsage).toEqual({ status: "released", providerStartedAt: null, inputTokens: 0, outputTokens: 0,
            estimatedCostUsd: 0, errorCode: "cancelled_before_provider" })
          const { rows: [releasedReservation, ...extraReservations] } = await pool.query(`SELECT "status", "startedAt", "releasedAt", "settledAt"
            FROM "agent_root_usage_reservations" WHERE "sessionId" = $1 AND "turnId" = $2`, [sessionId, turnId])
          expect(extraReservations.length).toBe(0)
          expect(releasedReservation).toEqual({ status: "released", startedAt: null, releasedAt: expect.any(Date), settledAt: null })
          expect((await pool.query('SELECT "used" FROM ai_budgets WHERE "user_id" = $1', [userId])).rows).toEqual([{ used: 0 }])
        }
        const stopped = await shutdown(activeWorker.child, activeWorker.exit, () => activeWorker!.send("shutdown"))
        expect(stopped).toEqual({ state: "exited", code: 0, signal: null })
        activeWorker = undefined
        await activeServer.close()
        activeServer = undefined
      }
    } finally {
      const finalWorkerExit = activeWorker
        ? await shutdown(activeWorker.child, activeWorker.exit, () => activeWorker!.send("shutdown"))
        : undefined
      activeWorker = undefined
      await activeServer?.close()
      usageRouteMocks.useActualAgentRoute = false
      try {
        const sharedLlm = await import("@jobcopilot/shared/llm")
        sharedLlm.closeSharedPool()
        if (finalWorkerExit?.state !== "unconfirmed") {
          for (const sessionId of sessionIds) await pool.query('DELETE FROM "agent_outbox" WHERE "aggregateId" = $1', [sessionId])
          await pool.query("DELETE FROM ai_usage_events WHERE user_id = $1", [userId])
          await pool.query("DELETE FROM ai_budgets WHERE user_id = $1", [userId])
          await pool.query('DELETE FROM "User" WHERE "id" = $1', [userId])
        }
      } finally {
        await disconnectWebDb?.()
        await pool.end()
        vi.unstubAllEnvs()
      }
    }
  }, 150_000)
})
