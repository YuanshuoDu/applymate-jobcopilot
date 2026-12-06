import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import { protocolScope } from "../runtime/approval/types.js"
import type { createCompletedFillExecution } from "./application-completed-fill-execution.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { COMPLETED_FILL_GRANT_FIRST_ARMED, createGuardedCompletedFillFixtureController } from "./application-task-full-loop.completed-fill-controller.fixture.mjs"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { COMPLETED_FILL_GRANT_FIRST_ACK_HELD, COMPLETED_FILL_STOP_FIRST_ARMED } from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { REVIEWED_COMPLETED_FILL_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

type Options = Parameters<typeof createCompletedFillExecution>[0]
type Ready = Readonly<ApplicationSubmissionStartScope>
type Disposition = ReturnType<ReturnType<typeof createCompletedFillExecution>["readDisposition"]>
const mocks = vi.hoisted(() => ({
  lstat: vi.fn(), readFile: vi.fn(), createWorker: vi.fn(), createProcessor: vi.fn(), admit: vi.fn(), execute: vi.fn(), provision: vi.fn(),
  connect: vi.fn(), query: vi.fn(), release: vi.fn(), getPool: vi.fn(), published: true,
}))
vi.mock("node:process", async original => {
  const actual = await original<typeof import("node:process")>()
  return { ...actual, default: { env: process.env, platform: "linux", getuid: () => 1234 } }
})
vi.mock("node:fs/promises", async original => ({ ...await original<typeof import("node:fs/promises")>(), lstat: mocks.lstat, readFile: mocks.readFile }))
vi.mock("bullmq", async original => ({ ...await original<typeof import("bullmq")>(), Worker: mocks.createWorker }))
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("./apply-job-runner.js", () => ({ createApplyJobProcessor: mocks.createProcessor }))
vi.mock("./application-completed-fill-admission.js", () => ({ createCompletedFillAdmission: mocks.admit }))
vi.mock("./application-completed-fill-execution.js", () => ({ createCompletedFillExecution: mocks.execute }))
vi.mock("./apply-job-finalization.js", () => ({ APPLY_TIMEOUT_MS: 300_000 }))
vi.mock("./application-task-full-loop.reviewed-submit-transport.mjs", async original => ({
  ...await original<Record<string, unknown>>(), provisionReviewedSubmitTransport: mocks.provision,
}))

const userId = "full-loop-user-controller"
const sessionId = "fixture-session", fillTurnId = "fixture-fill", rootTaskId = "fixture-root"
const applicationTaskId = "fixture-application", jobId = "fixture-job", sourceTurnId = "fixture-reviewed-source"
const approvalId = `application-fill:${applicationTaskId}:${fillTurnId}`
const coords = { userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, sourceTurnId, approvalId }
const database = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const ordinaryDatabase = "postgresql://applymate_full_loop_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const privateDatabase = "postgresql://applymate_full_loop_completed_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const socketPath = "/fixture/synthetic.sock.rs", caPath = "/fixture/ca.pem", ca = Buffer.from("synthetic-fixture-CA")
const env = {
  CI: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
  AGENT_RUNTIME_PG_TEST_URL: database, DATABASE_URL: ordinaryDatabase, COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL: ordinaryDatabase,
  COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL: privateDatabase, ENABLE_COMPLETED_FILL_PRIVATE_WORKER: "1",
  RLS_RUNTIME_MODE: "on", RLS_CANDIDATE_ROLE: "applymate_candidate", PGAPPNAME: "test-completed-fill-controller",
  AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
  AGENT_TURN_REDIS_TEST_URL: "redis://127.0.0.1:6379/15", REDIS_URL: "redis://127.0.0.1:6379/15",
  APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true", CLOAK_PROXY_URL: "http://127.0.0.1:9443",
  CLOAKBROWSER_AUTO_UPDATE: "false", APPLICATION_TASK_FULL_LOOP_USER_ID: userId,
  APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: "/fixture/synthetic.sock",
  AGENT_TEST_TLS_CERT_PATH: "/fixture/cert", AGENT_TEST_TLS_KEY_PATH: "/fixture/key", AGENT_TEST_TLS_CA_PATH: caPath,
  APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: "/fixture/bridge.sock",
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const approvalScope = { resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: "c".repeat(64),
  nonceHash: "d".repeat(64), revision: 1, expiresAt: new Date("2099-01-01T00:00:00Z") }
const constraintHash = await hashApprovalScope(protocolScope({ ...approvalScope,
  userId, sessionId, turnId: fillTurnId, jobId, action: "submit_application", toolCallId: `application-submit:${applicationTaskId}`,
}, approvalScope.nonceHash))
const digest = hash(JSON.stringify([applicationTaskId, fillTurnId, approvalId]))
const workerTaskId = `apply-submit-${digest}`
const identity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId: approvalId, constraintHash }
const target = { ...identity, workerTaskId, submitPayload: { ...identity, operation: "submit", applyUrl: REVIEWED_COMPLETED_FILL_URL as string,
  personaId: "server-side", resumePath: "" } } satisfies SubmitOutboxIntent
const privateTarget = { ...target, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC }
const ready: Ready = Object.freeze({ applicationTaskId, userId, jobId, sessionId, fillTurnId, turnId: fillTurnId,
  approvalId, constraintHash, workerTaskId, executionId: "fixture-original-execution" })
const stopped = { state: "stopped", written: true } as const
const submitted = { state: "submitted", written: true } as const
const uncertain = { state: "submission_uncertain", written: true } as const
const token = "00000000-0000-4000-8000-000000000001"
const facts = Object.freeze({ resumeTempPath: "/fixture/only-worker-owned.pdf", firstName: "Synthetic" })
const page = {} as Parameters<Options["prepareTransport"]>[0]
const request = {} as Parameters<NonNullable<Awaited<ReturnType<Options["prepareTransport"]>>>["prepareHeld"]>[0]
const intent = { method: "POST" as const, url: target.submitPayload.applyUrl }
const startError = "completed_fill_fixture_controller_start_unavailable"
const phaseError = "completed_fill_fixture_controller_phase_unavailable"

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed })
  return { promise, resolve, reject }
}

function queryResult(sql: string) {
  const stepId = `approved-fill-resume:${hash(fillTurnId)}:7:2`, finalItemId = `turn:${fillTurnId}:item:final:${stepId}`
  const usage = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
  const publishedAt = mocks.published ? new Date("2030-01-02T03:04:05.000Z") : null
  const final = { schemaVersion: "agent-harness.v2.final", completed: true, terminalReason: "goal_satisfied",
    evidenceRefs: ["approved-application-fill-completed"], response: "Task-reported results: synthetic.", stepCount: 2, toolCallCount: 1, usage }
  if (sql === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY") return { command: "BEGIN" }
  if (sql === "COMMIT") return { command: "COMMIT" }
  if (sql === "ROLLBACK") return { command: "ROLLBACK" }
  if (sql.startsWith("SELECT set_config")) return { command: "SELECT 1", rows: [] }
  if (sql.includes("transaction_read_only")) return { rows: [{ bound: true }] }
  if (sql.includes("completed_fill_execution_private_source_lock_v1")) return { rowCount: 1, rows: [{
    aggregateId: sessionId, applicationTaskId, attemptCount: mocks.published ? 1 : 0, constraintHash, fillTurnId,
    id: `application-submit-outbox-${digest}`, idempotencyKey: `application-submit:${digest}`, jobId,
    publishedAt, receiptId: approvalId, sessionId, topic: COMPLETED_FILL_DISPATCH_TOPIC, userId, workerTaskId,
  }] }
  if (sql.includes("completed_fill_execution_dispatch_state_v1")) return { rowCount: 1, rows: [{
    executionState: "queued", dispatchState: mocks.published ? "published" : "pending", sourcePublished: mocks.published,
  }] }
  if (sql.includes('SELECT "url" FROM "Job"')) return { rows: [{ url: REVIEWED_COMPLETED_FILL_URL }] }
  if (sql.includes('FROM "agent_sessions" AS session')) return { rows: [{ rootTaskId, stepId, finalItemId, leaseVersion: 7, ordinal: 2,
    rootCompleted: true, terminalCompleted: true, terminalPayload: { turnId: fillTurnId, taskId: rootTaskId, finalItemId, usage },
    result: { status: "completed", finalItemId, stepCount: 2, toolCallCount: 1, waitId: null },
    finalResponse: JSON.stringify(final), content: { text: final.response, final } }] }
  if (sql.includes('FROM "agent_approvals"')) return { rows: [{ ...approvalScope, id: approvalId, jobId, scopeHash: constraintHash, approved: true }] }
  if (sql.includes('SELECT "input" FROM "agent_turns"')) return { rows: [{ input: { reviewedApplicationMaterialSource: {
    schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId } } }] }
  if (sql.includes('FROM "application_tasks" AS task')) return { rows: [{ actor: "user", body: "User approved this job for background submission.",
    data: { ...identity, approvalId, workerTaskId } }] }
  if (sql.includes('FROM "agent_outbox"')) return { rows: [{ id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC,
    aggregateId: sessionId, idempotencyKey: `application-submit:${digest}`, payload: structuredClone(target), publishedAt,
    attemptCount: mocks.published ? 1 : 0, lastError: null }] }
  throw new Error("unrecognized test query")
}

const controllers: Array<{ close(): Promise<"closed" | "uncertain"> }> = []

function fixture(order: "stop-first" | "grant-first", overrides: Record<string, unknown> = {}) {
  const loop = deferred<void>(), emitter = new EventEmitter()
  let running = false
  const worker = {
    run: vi.fn(() => { running = true; return loop.promise }), isRunning: vi.fn(() => running),
    close: vi.fn(async () => { running = false; loop.resolve(undefined) }),
    on: vi.fn(emitter.on.bind(emitter)), off: vi.fn(emitter.off.bind(emitter)),
  }
  mocks.createWorker.mockImplementation(function MockWorker() { return worker })
  const connection = { options: { host: "127.0.0.1", port: 6379, db: 15 } }, name = "apply-tasks"
  const job = { id: workerTaskId, name: "apply", data: structuredClone(target.submitPayload), getState: vi.fn(async () => "waiting") }
  const applyQueue = { name, opts: { connection, prefix: "bull" }, isPaused: vi.fn(async () => true), getJob: vi.fn(async () => job),
    getJobCounts: vi.fn(async () => ({ waiting: 0, paused: 1, active: 0, delayed: 0, prioritized: 0, "waiting-children": 0 })),
    client: Promise.resolve({ get: vi.fn(async () => null) }), toKey: (key: string) => `bull:apply-tasks:${key}`,
    pause: vi.fn(), resume: vi.fn(), add: vi.fn() }
  const applyWorker = { name, opts: { connection, prefix: "bull" }, isRunning: vi.fn(() => false), close: vi.fn(), run: vi.fn() }
  const completedFillQueue = { name: "apply-completed-fill-v1", opts: { connection, prefix: "bull" },
    isPaused: vi.fn(async () => false), getJob: vi.fn(async () => job),
    getJobCounts: vi.fn(async () => ({ waiting: 1, paused: 0, active: 0, delayed: 0, prioritized: 0, "waiting-children": 0 })),
    client: Promise.resolve({ get: vi.fn(async () => null) }), toKey: (key: string) => `bull:apply-completed-fill-v1:${key}` }
  const queue = { QUEUE_NAME: name, connection, applyQueue, applyWorker, completedFillQueue }
  const report = vi.fn(), handle = { attemptToken: token, continue: vi.fn(async () => ({ status: "started", attemptToken: token })),
    close: vi.fn(async (): Promise<"closed" | "uncertain"> => "closed") }
  const original = { prepareHeld: vi.fn(async () => handle),
    observeReceipt: vi.fn(async () => ({ status: "received", attemptToken: token })),
    placeApprovedResume: vi.fn(async (_signal: AbortSignal) => true), release: vi.fn() }
  const originalPreparation = vi.fn(async () => original)
  mocks.provision.mockReturnValue(originalPreparation)
  const runSettlement = vi.fn(async (): Promise<void> => undefined), arm = new AbortController()
  mocks.execute.mockImplementation((options: Options) => {
    let disposition: Disposition = null
    return { async onReady(scope: Ready) {
      expect(scope).toBe(ready)
      try {
        await expect(options.prepareTransport(page, { ...intent, method: "GET" }, token, facts)).resolves.toBeNull()
        const adapter = await options.prepareTransport(page, intent, token, facts)
        expect(await options.prepareTransport(page, intent, token, facts)).toBeNull()
        expect(original.placeApprovedResume).not.toHaveBeenCalled()
        await expect(adapter?.placeApprovedResume?.(options.signal!)).resolves.toBe(true)
        const held = await adapter!.prepareHeld(request, token)
        await options.afterArmed?.(AbortSignal.any([options.signal!, arm.signal]))
        if (order === "stop-first") {
          await held!.close()
          disposition = stopped
        } else {
          const ack = await held!.continue(options.signal!)
          expect(ack).toEqual({ status: "started", attemptToken: token })
          const receipt = await adapter!.observeReceipt(options.signal!)
          disposition = receipt.status === "received" && receipt.attemptToken === token ? submitted : uncertain
        }
      } catch {
        disposition = uncertain
      }
      await runSettlement()
    }, readDisposition: () => disposition }
  })
  const pool = mocks.getPool() as { options: { connectionString: string }; connect: typeof mocks.connect }
  const controller = createGuardedCompletedFillFixtureController({ order, queue, pool, coordinates: coords, socketPath, ca, report, ...overrides })
  controllers.push(controller)
  const onReady = () => mocks.admit.mock.calls[0]?.[0].onReady(ready) as Promise<void>
  return { controller, worker, queue, job, pool, report, handle, original, originalPreparation, runSettlement, onReady, loop, arm }
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  mocks.published = true
  mocks.lstat.mockReset().mockResolvedValue({ isSocket: () => true, mode: 0o140600, uid: 1234 })
  mocks.readFile.mockReset().mockResolvedValue(ca)
  mocks.query.mockReset().mockImplementation(async (sql: string) => queryResult(sql))
  mocks.connect.mockReset().mockResolvedValue({ query: mocks.query, release: mocks.release })
  mocks.getPool.mockReset().mockReturnValue({ options: { connectionString: privateDatabase }, connect: mocks.connect })
  mocks.createProcessor.mockReturnValue(vi.fn())
  mocks.admit.mockReturnValue(Object.freeze({}))
})
afterEach(async () => {
  await Promise.all(controllers.splice(0).map(controller => controller.close()))
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("guarded completed Fill fixture controller", () => {
  it("forwards only fixed route-boundary labels from its private execution observer", async () => {
    const test = fixture("stop-first")
    await test.controller.start()
    const observer = mocks.execute.mock.calls[0]?.[0].observeRouteBoundary
    expect(observer).toEqual(expect.any(Function))
    observer?.("route_install_registered")
    ;(observer as ((value: string) => void) | undefined)?.("untrusted route or request details")
    expect(test.report.mock.calls).toEqual([["COMPLETED_FILL_ROUTE_BOUNDARY route_install_registered"]])
  })

  it.each(["stop-first", "grant-first"] as const)("runs the exact paused intent through the %s barrier once", async order => {
    const observeMilestone = vi.fn()
    const test = fixture(order, { observeMilestone }), { controller } = test
    const phase = order === "stop-first" ? COMPLETED_FILL_STOP_FIRST_ARMED : COMPLETED_FILL_GRANT_FIRST_ACK_HELD
    const wrong = order === "stop-first" ? COMPLETED_FILL_GRANT_FIRST_ACK_HELD : COMPLETED_FILL_STOP_FIRST_ARMED
    await expect(controller.waitForPhase()).rejects.toThrow(phaseError)
    await expect(controller.waitForSettlement()).rejects.toThrow("completed_fill_fixture_controller_settlement_unavailable")
    expect(controller.release(phase)).toBe(false)
    await controller.start()
    await expect(controller.start()).rejects.toThrow(startError)
    expect(test.worker.run).toHaveBeenCalledOnce()
    expect(mocks.createWorker).toHaveBeenCalledExactlyOnceWith("apply-completed-fill-v1", expect.any(Function), expect.objectContaining({ autorun: false, concurrency: 1 }))
    expect(mocks.query.mock.calls.at(0)).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"])
    expect(mocks.query.mock.calls.at(1)).toEqual(["SELECT set_config($1, $2, true)", ["app.user_id", userId]])
    expect(mocks.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
    expect(mocks.release.mock.invocationCallOrder[0]).toBeLessThan(test.worker.run.mock.invocationCallOrder[0]!)
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith({ target: privateTarget, signal: expect.any(AbortSignal),
      prepareTransport: expect.any(Function), afterArmed: expect.any(Function), observeMilestone,
      observeRouteBoundary: expect.any(Function) })
    expect(observeMilestone).not.toHaveBeenCalled()
    expect(mocks.provision).not.toHaveBeenCalled()
    expect(test.queue.applyQueue.resume).not.toHaveBeenCalled()
    expect(test.queue.applyQueue.add).not.toHaveBeenCalled()
    expect(test.queue.applyWorker.run).not.toHaveBeenCalled()
    expect(test.queue.applyWorker.close).not.toHaveBeenCalled()
    expect(controller.release(phase)).toBe(false)

    const running = test.onReady()
    if (order === "grant-first") {
      const reachedAck = vi.fn()
      const ackPhase = controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ACK_HELD).then(reachedAck)
      await expect(controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ARMED)).resolves.toBe(COMPLETED_FILL_GRANT_FIRST_ARMED)
      expect(test.report).toHaveBeenCalledExactlyOnceWith(COMPLETED_FILL_GRANT_FIRST_ARMED)
      expect(test.handle.continue).not.toHaveBeenCalled()
      expect(reachedAck).not.toHaveBeenCalled()
      expect(controller.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
      expect(controller.release(COMPLETED_FILL_GRANT_FIRST_ARMED)).toBe(true)
      expect(controller.release(COMPLETED_FILL_GRANT_FIRST_ARMED)).toBe(false)
      await ackPhase
      expect(reachedAck).toHaveBeenCalledExactlyOnceWith(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)
    }
    await expect(controller.waitForPhase(phase)).resolves.toBe(phase)
    expect(observeMilestone.mock.calls).toEqual([["transport_ready"], ["arm_committed"]])
    expect(test.report.mock.calls).toEqual(order === "stop-first" ? [[phase]] : [[COMPLETED_FILL_GRANT_FIRST_ARMED], [phase]])
    expect(mocks.provision).toHaveBeenCalledExactlyOnceWith({ socketPath, ca, resumePath: facts.resumeTempPath,
      expectedFirstName: facts.firstName, nativeResume: true, report: expect.any(Function) })
    expect(test.originalPreparation).toHaveBeenCalledExactlyOnceWith(page, intent, token)
    expect(test.original.placeApprovedResume).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    expect(test.original.prepareHeld).toHaveBeenCalledExactlyOnceWith(request, token)
    expect(test.handle.continue).toHaveBeenCalledTimes(order === "grant-first" ? 1 : 0)
    expect(test.original.observeReceipt).not.toHaveBeenCalled()
    expect(test.original.release).not.toHaveBeenCalled()
    expect(controller.release(wrong)).toBe(false)
    expect(controller.release(phase)).toBe(true)
    expect(controller.release(phase)).toBe(false)
    const senderReport = mocks.provision.mock.calls[0]?.[0].report as (value: string) => void
    senderReport("untrusted identifier and material")
    expect(test.report).toHaveBeenCalledTimes(order === "stop-first" ? 1 : 2)
    senderReport("REVIEWED_MULTIPART_CAPTURE bound")
    expect(test.report).toHaveBeenLastCalledWith("REVIEWED_MULTIPART_CAPTURE bound")
    await running
    await expect(controller.waitForSettlement()).resolves.toEqual(order === "stop-first" ? stopped : submitted)
    expect(test.original.observeReceipt).toHaveBeenCalledTimes(order === "grant-first" ? 1 : 0)
    await expect(test.onReady()).rejects.toThrow("completed_fill_fixture_controller_ready_unavailable")
    const closing = controller.close()
    expect(controller.close()).toBe(closing)
    await expect(closing).resolves.toBe("closed")
    expect(test.worker.close).toHaveBeenCalledOnce()
    expect(test.worker.on.mock.calls.map(([event]) => event)).toEqual(["error"])
  })

  it.each(["unprotected environment", "queue unpaused", "ordinary Worker live", "foreign owner", "wrong socket", "unsafe socket", "wrong CA", "non-fixture pool", "unpublished", "wrong queued payload", "rollback unconfirmed"] as const)
    ("refuses startup for %s", async fault => {
      const overrides: Record<string, unknown> = {}
      if (fault === "foreign owner") overrides.coordinates = { ...coords, userId: "full-loop-user-foreign" }
      if (fault === "wrong socket") overrides.socketPath = "/fixture/unrelated.sock"
      const test = fixture("grant-first", overrides)
      if (fault === "unprotected environment") vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "false")
      if (fault === "queue unpaused") test.queue.applyQueue.isPaused.mockResolvedValue(false)
      if (fault === "ordinary Worker live") test.queue.applyWorker.isRunning.mockReturnValue(true)
      if (fault === "unsafe socket") mocks.lstat.mockResolvedValue({ isSocket: () => true, mode: 0o140666, uid: 1234 })
      if (fault === "wrong CA") mocks.readFile.mockResolvedValue(Buffer.from("different authority"))
      if (fault === "non-fixture pool") test.pool.options.connectionString = database
      if (fault === "unpublished") mocks.published = false
      if (fault === "wrong queued payload") test.job.data = { ...test.job.data, personaId: "other-payload" }
      if (fault === "rollback unconfirmed") mocks.query.mockImplementation(async (sql: string) => sql === "ROLLBACK" ? {} : queryResult(sql))
      await expect(test.controller.start()).rejects.toThrow(startError)
      expect(mocks.createWorker).not.toHaveBeenCalled()
      expect(test.worker.run).not.toHaveBeenCalled()
      expect(mocks.provision).not.toHaveBeenCalled()
      if (!["unpublished", "wrong queued payload", "rollback unconfirmed"].includes(fault)) expect(mocks.connect).not.toHaveBeenCalled()
      if (fault === "rollback unconfirmed") expect(mocks.release).toHaveBeenCalledExactlyOnceWith(true)
      expect(test.controller.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
      await expect(test.controller.close()).resolves.toBe("closed")
    })

  it("cancels the held ACK and joins both active settlement and transport shutdown", async () => {
    const test = fixture("grant-first")
    const cleanupEntered = deferred<void>(), transport = deferred<"closed">(), settlement = deferred<void>()
    const completed = vi.fn()
    test.handle.close.mockImplementationOnce(() => { cleanupEntered.resolve(undefined); return transport.promise })
    test.runSettlement.mockImplementationOnce(() => settlement.promise)
    await test.controller.start()
    const active = test.onReady()
    await test.controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ARMED)
    expect(test.controller.release(COMPLETED_FILL_GRANT_FIRST_ARMED)).toBe(true)
    await test.controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)
    const closing = test.controller.close()
    void closing.then(completed)
    try {
      await cleanupEntered.promise
      expect(test.controller.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
      expect(test.original.observeReceipt).not.toHaveBeenCalled()
      expect(completed).not.toHaveBeenCalled()
      transport.resolve("closed")
      await transport.promise
      expect(completed).not.toHaveBeenCalled()
    } finally {
      transport.resolve("closed")
      settlement.resolve(undefined)
    }
    await active
    await expect(test.controller.waitForSettlement()).resolves.toEqual(uncertain)
    await expect(closing).resolves.toBe("closed")
    expect(test.handle.close).toHaveBeenCalledOnce()
  })

  it.each(["native arm signal", "controller close"] as const)("cancels the pregrant latch on %s without starting transport", async channel => {
    const test = fixture("grant-first")
    await test.controller.start()
    const active = test.onReady()
    await test.controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ARMED)
    const noAck = expect(test.controller.waitForPhase(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).rejects.toThrow(phaseError)
    if (channel === "native arm signal") test.arm.abort()
    else void test.controller.close()
    expect(test.controller.release(COMPLETED_FILL_GRANT_FIRST_ARMED)).toBe(false)
    await noAck
    await active
    await expect(test.controller.waitForSettlement()).resolves.toEqual(uncertain)
    await expect(test.controller.close()).resolves.toBe("closed")
    expect(test.handle.continue).not.toHaveBeenCalled()
    expect(test.original.observeReceipt).not.toHaveBeenCalled()
    expect(test.handle.close).toHaveBeenCalledOnce()
  })

  it("aborts pending startup by the fixture signal and releases the late tenant client before shutdown joins", async () => {
    const host = new AbortController(), test = fixture("stop-first", { signal: host.signal })
    const entered = deferred<void>(), connect = deferred<{ query: typeof mocks.query; release: typeof mocks.release }>()
    const joined = vi.fn()
    mocks.connect.mockImplementationOnce(() => { entered.resolve(undefined); return connect.promise })
    const startup = expect(test.controller.start()).rejects.toThrow(startError)
    await entered.promise
    host.abort()
    const closing = test.controller.close()
    void closing.then(joined)
    try {
      await startup
      expect(joined).not.toHaveBeenCalled()
    } finally {
      connect.resolve({ query: mocks.query, release: mocks.release })
    }
    await expect(closing).resolves.toBe("closed")
    expect(mocks.release).toHaveBeenCalledOnce()
    expect(mocks.createWorker).not.toHaveBeenCalled()
    expect(test.worker.run).not.toHaveBeenCalled()
  })

  it("contains an unexpected Worker loop rejection and rejects a phase that never occurred", async () => {
    const test = fixture("stop-first")
    await test.controller.start()
    const phase = expect(test.controller.waitForPhase()).rejects.toThrow(phaseError)
    test.loop.reject(new Error("synthetic private Worker details"))
    await phase
    await expect(test.controller.waitForSettlement()).resolves.toEqual({ state: "unavailable" })
    await expect(test.controller.close()).resolves.toBe("uncertain")
    expect(test.worker.close).toHaveBeenCalledOnce()
    expect(test.report).not.toHaveBeenCalled()
  })
})
