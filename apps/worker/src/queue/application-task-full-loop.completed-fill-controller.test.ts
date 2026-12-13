import { beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"

const mocks = vi.hoisted(() => ({
  bind: vi.fn(), createWorker: vi.fn(), createReady: vi.fn(), revoke: vi.fn(),
  workerInput: undefined as Record<string, unknown> | undefined,
  readyInput: undefined as Record<string, unknown> | undefined,
  listeners: new Map<string, (...args: unknown[]) => void>(),
  finishRun: undefined as (() => void) | undefined,
  close: vi.fn(), run: vi.fn(),
  admission: Object.freeze({ privateAdmission: true }),
  worker: undefined as Record<string, unknown> | undefined,
}))

vi.mock("./application-task-full-loop.completed-fill-target.fixture.mjs", () => ({ bindGuardedCompletedFillTarget: mocks.bind }))
vi.mock("./application-task-full-loop.completed-fill-worker.fixture.mjs", () => ({ createGuardedCompletedFillWorker: mocks.createWorker }))
vi.mock("./application-completed-fill-execution.js", () => ({ createFixtureOwnedCompletedFillReadyHandler: mocks.createReady }))
vi.mock("./application-completed-fill-admission.js", () => ({ revokeCompletedFillAdmission: mocks.revoke }))

import { createCompletedFillController } from "./application-task-full-loop.completed-fill-controller.fixture.mjs"

const identity = Object.freeze({ applicationTaskId: "task-1", constraintHash: "a".repeat(64), fillTurnId: "fill-1", jobId: "job-1",
  receiptId: "approval-1", sessionId: "session-1", userId: "full-loop-user-1", workerTaskId: "worker-task-1" })
const target = Object.freeze({ ...identity, dispatchTopic: "application.completed-fill.dispatch.v1",
  submitPayload: Object.freeze({ applyUrl: "https://boards.greenhouse.io/example-reviewed-submit/jobs/1" }) })
const scope = Object.freeze({ ...identity, approvalId: identity.receiptId, turnId: identity.fillTurnId, executionId: "execution-1" })
const binding = Object.freeze({ completedFillBinding: true }), handoff = Object.freeze({ completedFillHandoff: true })

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fakeTransport(token = "one-use-token") {
  const handle = { request: undefined as unknown, attemptToken: token,
    continue: vi.fn(async (_signal?: AbortSignal) => Object.freeze({ status: "started", attemptToken: token })),
    close: vi.fn(async () => "closed" as const) }
  const adapter = Object.freeze({
    prepareHeld: vi.fn(async (request: unknown, attemptToken: string) => {
      handle.request = request; handle.attemptToken = attemptToken
      return handle
    }),
    observeReceipt: vi.fn(async () => Object.freeze({ status: "received", attemptToken: token })),
  })
  return { adapter, handle }
}

function setup(order: "stop-first" | "grant-first") {
  const queue = Object.freeze({ privateQueue: true }), ordinaryWorker = Object.freeze({ stoppedOrdinaryWorker: true })
  const pool = Object.freeze({ connect: vi.fn() }), input = { identity, order, ordinaryWorker, pool, queue, prepareInertTransport: vi.fn(async () => fakeTransport().adapter) }
  const runGate = deferred()
  const worker = { run: mocks.run, close: mocks.close, on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    mocks.listeners.set(event, handler); return worker
  }), off: vi.fn((event: string) => { mocks.listeners.delete(event); return worker }) }
  mocks.worker = worker
  mocks.finishRun = runGate.resolve
  mocks.bind.mockResolvedValue(target)
  mocks.createWorker.mockImplementation(async (value: Record<string, unknown>) => {
    mocks.workerInput = value
    return { worker, admission: mocks.admission }
  })
  mocks.createReady.mockImplementation((value: Record<string, unknown>) => {
    mocks.readyInput = value
    return async () => {
      const callbacks = mocks.readyInput as { afterArmed: (signal: AbortSignal) => Promise<void>; prepareInertTransport: (...args: unknown[]) => Promise<unknown> }
      await callbacks.afterArmed(new AbortController().signal)
      if (order === "grant-first") {
        const adapter = await callbacks.prepareInertTransport({}, {}, "one-use-token", Object.freeze({ firstName: "Ada", resumeTempPath: "resume.pdf" })) as ReturnType<typeof fakeTransport>["adapter"]
        const handle = await adapter.prepareHeld(Object.freeze({ exactSyntheticRequest: true }), "one-use-token")
        await handle.continue(new AbortController().signal)
      }
    }
  })
  mocks.run.mockImplementation(() => runGate.promise)
  mocks.close.mockImplementation(async () => { runGate.resolve() })
  return { input, queue }
}

describe("completed Fill isolated controller", () => {
  beforeEach(() => {
    vi.clearAllMocks(); mocks.listeners = new Map(); mocks.workerInput = undefined; mocks.readyInput = undefined; mocks.worker = undefined
    mocks.finishRun = undefined
  })

  it.each([["stop-first", "armed_before_grant"], ["grant-first", "ack_before_release"]] as const)(
    "starts one guarded Worker and joins the exact %s phase before settlement",
    async (order, phase) => {
      const f = setup(order), controller = await createCompletedFillController(f.input)
      expect(mocks.bind).toHaveBeenCalledWith(f.input.pool, identity)
      expect(mocks.createWorker).toHaveBeenCalledWith(expect.objectContaining({ queue: f.input.queue,
        ordinaryWorker: f.input.ordinaryWorker, target, pool: f.input.pool, onReady: expect.any(Function) }))
      expect(mocks.run).not.toHaveBeenCalled()
      expect(controller.start()).toBe("started")
      expect(mocks.run).toHaveBeenCalledOnce()

      const ready = mocks.workerInput?.onReady as (...args: unknown[]) => Promise<void>
      const running = ready(scope, binding, handoff)
      await expect(controller.waitForPhase(phase)).resolves.toBe(phase)
      expect(controller.release(phase)).toBe(true)
      await running

      let completed = false
      const settled = controller.waitForSettlement().then(value => { completed = true; return value })
      expect(completed).toBe(false)
      mocks.listeners.get("completed")?.({ id: target.workerTaskId })
      await expect(settled).resolves.toBe("completed")
      expect(f.queue).toEqual({ privateQueue: true })
      expect(mocks.revoke).not.toHaveBeenCalled()
      await expect(controller.shutdown()).resolves.toBe("closed")
      expect(mocks.revoke).toHaveBeenCalledWith(mocks.admission)
      expect(mocks.close).toHaveBeenCalledOnce()
    },
  )

  it("refuses early, wrong, duplicate and foreign lifecycle controls without running the Worker", async () => {
    const f = setup("stop-first"), controller = await createCompletedFillController(f.input)
    await expect(controller.waitForPhase("armed_before_grant")).rejects.toThrow("completed_fill_controller_unavailable")
    expect(() => controller.release("armed_before_grant")).toThrow("completed_fill_controller_unavailable")
    expect(controller.start()).toBe("started")
    expect(() => controller.start()).toThrow("completed_fill_controller_unavailable")
    const ready = mocks.workerInput?.onReady as (...args: unknown[]) => Promise<void>
    await expect(ready({ ...scope, userId: "foreign" }, binding, handoff)).rejects.toThrow("completed_fill_controller_unavailable")
    expect(mocks.createReady.mock.results[0]?.value).toBeDefined()
    await expect(controller.shutdown()).resolves.toBe("closed")
  })

  it("does not claim consumption when the exact Worker reports failure", async () => {
    const f = setup("stop-first"), controller = await createCompletedFillController(f.input)
    controller.start()
    const ready = mocks.workerInput?.onReady as (...args: unknown[]) => Promise<void>
    const running = ready(scope, binding, handoff)
    await controller.waitForPhase("armed_before_grant")
    controller.release("armed_before_grant")
    await running
    const result = controller.waitForSettlement()
    mocks.listeners.get("failed")?.({ id: target.workerTaskId }, new Error("synthetic failure"))
    await expect(result).resolves.toBe("unavailable")
    await controller.shutdown()
  })

  it("joins transport preparation and closes a handle returned after shutdown", async () => {
    const f = setup("grant-first")
    const source = fakeTransport()
    let returnTransport!: (value: ReturnType<typeof fakeTransport>["handle"]) => void
    source.adapter.prepareHeld.mockImplementation(() => new Promise(resolve => { returnTransport = resolve }))
    f.input.prepareInertTransport.mockResolvedValue(source.adapter)
    const controller = await createCompletedFillController(f.input)
    controller.start()
    const ready = mocks.workerInput?.onReady as (...args: unknown[]) => Promise<void>
    const running = ready(scope, binding, handoff)
    await vi.waitFor(() => expect(source.adapter.prepareHeld).toHaveBeenCalledOnce())

    let shutdownFinished = false
    const shutdown = controller.shutdown().then(result => { shutdownFinished = true; return result })
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledOnce())
    expect(shutdownFinished).toBe(false)
    const late = fakeTransport()
    const request = source.adapter.prepareHeld.mock.calls[0]![0]
    late.handle.request = request
    late.handle.attemptToken = "one-use-token"
    returnTransport(late.handle)
    await expect(running).rejects.toThrow()
    await expect(shutdown).resolves.toBe("closed")
    expect(late.handle.close).toHaveBeenCalledOnce()
    expect(late.handle.continue).not.toHaveBeenCalled()
  })

  it("does not close the same owned transport twice after a duplicate preparation", async () => {
    const f = setup("grant-first"), source = fakeTransport()
    f.input.prepareInertTransport.mockResolvedValue(source.adapter)
    const controller = await createCompletedFillController(f.input)
    controller.start()
    const ready = mocks.workerInput?.onReady as (...args: unknown[]) => Promise<void>
    const running = ready(scope, binding, handoff)
    await controller.waitForPhase("ack_before_release")
    const prepare = mocks.readyInput?.prepareInertTransport as (...args: unknown[]) => Promise<unknown>
    await expect(prepare({}, {}, "duplicate-token", Object.freeze({ firstName: "Ada", resumeTempPath: "resume.pdf" })))
      .rejects.toThrow("completed_fill_controller_unavailable")
    await expect(controller.shutdown()).resolves.toBe("closed")
    await expect(running).rejects.toThrow()
    expect(source.handle.close).toHaveBeenCalledOnce()
  })

  it("rejects malformed controller inputs before reading or constructing a Worker", async () => {
    const f = setup("stop-first")
    await expect(createCompletedFillController({ ...f.input, extra: true })).rejects.toThrow("completed_fill_controller_unavailable")
    expect(mocks.bind).not.toHaveBeenCalled()
    expect(mocks.createWorker).not.toHaveBeenCalled()
  })

  it.each(["constructor", "toString"])("rejects inherited controller order %s", async order => {
    const f = setup("stop-first")
    await expect(createCompletedFillController({ ...f.input, order })).rejects.toThrow("completed_fill_controller_unavailable")
    expect(mocks.bind).not.toHaveBeenCalled()
    expect(mocks.createWorker).not.toHaveBeenCalled()
  })
})

describe("completed Fill guarded component composition", () => {
  it.each([["stop-first", "armed_before_grant"], ["grant-first", "ack_before_release"]] as const)(
    "binds the persisted target through the actual guarded Worker and execution for %s",
    async (order, phase) => {
      const url = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"
      const identity = { applicationTaskId: "compose-task", constraintHash: "b".repeat(64), fillTurnId: "compose-fill",
        jobId: "compose-job", receiptId: "compose-approval", sessionId: "compose-session", userId: "full-loop-user-compose", workerTaskId: "" }
      const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
      identity.workerTaskId = `apply-submit-${digest}`
      const submitPayload = Object.freeze({ applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
        sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.receiptId, constraintHash: identity.constraintHash,
        applyUrl: url, operation: "submit", personaId: "server-side", resumePath: "" })
      const outboxPayload = Object.freeze({ ...identity, submitPayload })
      const sourceRow = { id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC,
        aggregateId: identity.sessionId, idempotencyKey: `application-submit:${digest}`, payload: outboxPayload,
        publishedAt: new Date("2026-12-01T00:00:00Z"), attemptCount: 1 }
      const databaseQueries: string[] = []
      const pool = { connect: vi.fn(async () => ({ query: vi.fn(async (sql: string) => {
        databaseQueries.push(sql)
        if (sql === "BEGIN") return { command: "BEGIN", rows: [], rowCount: 0 }
        if (sql === "COMMIT") return { command: "COMMIT", rows: [], rowCount: 0 }
        if (sql === "ROLLBACK") return { command: "ROLLBACK", rows: [], rowCount: 0 }
        if (sql.startsWith("SELECT set_config")) return { command: "SELECT", rows: [{ set_config: identity.userId }], rowCount: 1 }
        if (sql.includes('FROM "agent_outbox"')) return { command: "SELECT", rows: [sourceRow], rowCount: 1 }
        if (sql.includes('FROM "Job"')) return { command: "SELECT", rows: [{ url }], rowCount: 1 }
        throw new Error("composed_fixture_query_unexpected")
      }), release: vi.fn() })) }
      let queuePaused = true
      let wakeWorker: (() => void) | undefined
      const listeners = new Map<string, (...args: unknown[]) => void>()
      const transport = fakeTransport("composed-token")
      const job = { id: identity.workerTaskId, data: submitPayload, token: "composed-lock-token", attemptsStarted: 1, attemptsMade: 0,
        opts: { attempts: 3, backoff: 100 }, getState: vi.fn(async () => queuePaused ? "paused" as const : "waiting" as const),
        extendLock: vi.fn(async () => 1) }
      const redisConnection = Object.freeze({ fixtureRedis: true })
      const queue = {
        name: COMPLETED_FILL_DISPATCH_QUEUE_NAME, opts: { connection: redisConnection },
        isPaused: vi.fn(async () => queuePaused),
        getJobCounts: vi.fn(async () => ({ waiting: queuePaused ? 0 : 1, paused: queuePaused ? 1 : 0,
          active: 0, delayed: 0, "waiting-children": 0, prioritized: 0 })),
        getJobs: vi.fn(async () => [job]), getJob: vi.fn(async (id: string) => id === job.id ? job : null),
        resume: vi.fn(async () => { queuePaused = false; wakeWorker?.() }),
      }
      const idleWorker = { name: "apply-tasks", isRunning: () => false, on() { return this }, off() { return this } }
      let privateWorker: { run(): Promise<void>; close(): Promise<void>; on: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn> } | undefined
      let privateWorkerOptions: Record<string, unknown> | undefined
      const fakeQueueClass = class {
        constructor(name: string, options: { connection: unknown }) {
          if (name === COMPLETED_FILL_DISPATCH_QUEUE_NAME) return Object.assign(queue, { opts: options }) as never
          return { name, opts: options } as never
        }
      }
      const fakeWorkerClass = class {
        constructor(name: string, processor: (job: unknown, token: string, signal: AbortSignal) => Promise<void>, options: Record<string, unknown>) {
          if (name !== COMPLETED_FILL_DISPATCH_QUEUE_NAME) return idleWorker as never
          privateWorkerOptions = options
          const abort = new AbortController()
          const worker = {
            on: vi.fn((event: string, callback: (...args: unknown[]) => void) => { listeners.set(event, callback); return worker }),
            off: vi.fn((event: string) => { listeners.delete(event); return worker }),
            run: vi.fn(async () => {
              if (queuePaused) await new Promise<void>(resolve => { wakeWorker = resolve })
              await processor(job, job.token, abort.signal)
              listeners.get("completed")?.(job)
            }),
            close: vi.fn(async () => { abort.abort() }),
          }
          privateWorker = worker
          return worker as never
        }
      }
      const proofMap = new WeakMap<object, { scope: unknown; binding: unknown }>()
      const binding = Object.freeze({ fixtureReservationBinding: true })
      const moduleMocks = [
        "./application-task-full-loop.completed-fill-controller.fixture.mjs",
        "./application-task-full-loop.completed-fill-target.fixture.mjs",
        "./application-task-full-loop.completed-fill-worker.fixture.mjs",
        "./application-completed-fill-execution.js",
        "./application-completed-fill-admission.js",
      ]
      for (const id of moduleMocks) vi.doUnmock(id)
      for (const id of ["bullmq", "../redis.js", "../db/apply-results.js", "../db/application-task-state.js",
        "../db/reviewed-application-submit-pre-arm.js", "../db/completed-fill-dispatch-intent.js", "../rate-limit.js",
        "./unattended-apply-control.js", "./application-completed-fill-claim.js", "./application-completed-fill-runner.js",
        "./apply-browser-session.js", "./application-completed-fill-browser.js", "../db/application-completed-fill-submit-outcome.js",
        "../db/application-completed-fill-stop-outcome.js", "./apply-job-runner.js"]) vi.doUnmock(id)
      vi.doMock("bullmq", async importOriginal => ({ ...await importOriginal<typeof import("bullmq")>(), Queue: fakeQueueClass, Worker: fakeWorkerClass }))
      vi.doMock("../redis.js", () => ({ redisConnection }))
      vi.doMock("../db/apply-results.js", () => ({ getPool: () => pool }))
      vi.doMock("../db/application-task-state.js", async importOriginal => ({ ...await importOriginal<typeof import("../db/application-task-state.js")>(),
        isUserActive: async () => true }))
      vi.doMock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: async () => ({ kind: "ready" }) }))
      vi.doMock("../db/completed-fill-dispatch-intent.js", async importOriginal => ({
        ...await importOriginal<typeof import("../db/completed-fill-dispatch-intent.js")>(), lockCompletedFillPrivateSource: async () => true,
      }))
      vi.doMock("../rate-limit.js", () => ({ checkRateLimit: async () => ({ allowed: true }) }))
      vi.doMock("./unattended-apply-control.js", async importOriginal => ({
        ...await importOriginal<typeof import("./unattended-apply-control.js")>(),
        evaluateUnattendedApplyControl: async () => ({ allowed: true, flow: "greenhouse" }),
      }))
      vi.doMock("./application-completed-fill-claim.js", async importOriginal => ({
        ...await importOriginal<typeof import("./application-completed-fill-claim.js")>(),
        claimCompletedFillSubmission: async () => binding, matchesCompletedFillDelivery: async () => true,
        readCommittedCompletedFillLedgerIdentity: (_binding: unknown, scope: unknown) => ({ scope, ledgerId: "fixture-ledger",
          sourceTurnId: "fixture-source", artifactHash: "c".repeat(64), generation: 1, dispatchKey: "fixture-dispatch", queueLeaseHash: "d".repeat(64) }),
      }))
      vi.doMock("./application-completed-fill-runner.js", async () => {
        const admission = await import("./application-completed-fill-admission.js")
        return { prepareCompletedFillRun: async (handoff: never) => {
          const claim = admission.consumeCompletedFillClaimHandoff(handoff)
          if (!claim) return Object.freeze({ state: "pre_claim_unavailable" })
          return Object.freeze({ state: "ready", scope: claim.scope, binding: claim.binding, pool: claim.pool,
            context: Object.freeze({ taskContext: Object.freeze({ applyUrl: url, resumeTempPath: "fixture-resume.pdf",
              persona: Object.freeze({ firstName: "Ada" }) }) }), dispose: async () => true })
        } }
      })
      vi.doMock("./apply-browser-session.js", () => ({ runCompletedFillBrowserSession: async (_context: unknown, options: {
        afterArmed?: (signal: AbortSignal) => Promise<void>; prepareTransport: (...args: unknown[]) => Promise<{
          prepareHeld(request: unknown, token: string): Promise<{ continue(signal: AbortSignal): Promise<unknown> }> }>; scope: unknown; completedFillBinding: unknown
      }) => {
        const signal = new AbortController().signal
        await options.afterArmed?.(signal)
        if (order === "grant-first") {
          const adapter = await options.prepareTransport({}, {}, "composed-token")
          const held = await adapter.prepareHeld(Object.freeze({ synthetic: true }), "composed-token")
          await held.continue(signal)
        }
        const result = Object.freeze({ state: "uncertain" })
        proofMap.set(result, { scope: options.scope, binding: options.completedFillBinding })
        return result
      } }))
      vi.doMock("./application-completed-fill-browser.js", () => ({ consumeCompletedFillBrowserResult: (value: unknown, owner: unknown, scope: unknown) => {
        if (!value || typeof value !== "object") return null
        const proof = proofMap.get(value)
        if (!proof || proof.scope !== scope || proof.binding !== owner) return null
        proofMap.delete(value)
        return Object.freeze({ state: "uncertain" })
      } }))
      vi.doMock("../db/application-completed-fill-submit-outcome.js", () => ({ settleCompletedFillSubmission: async (_pool: unknown,
        scope: unknown, owner: unknown, input: { kind?: string; result?: object }) => {
        const proof = input.result && proofMap.get(input.result)
        if (input.kind !== "browser" || !proof || proof.scope !== scope || proof.binding !== owner) return "unavailable"
        proofMap.delete(input.result!)
        return "uncertain"
      } }))
      vi.doMock("../db/application-completed-fill-stop-outcome.js", () => ({ settleCompletedFillStop: async () => "stopped" }))
      vi.resetModules()
      for (const [key, value] of Object.entries({ CI: "true", APPLICATION_TASK_FULL_LOOP_USER_ID: identity.userId,
        AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true", AGENT_RUNTIME_PG_TEST_URL: "postgres://fixture",
        DATABASE_URL: "postgres://fixture", AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", AGENT_TURN_REDIS_TEST_URL: "redis://fixture",
        REDIS_URL: "redis://fixture", APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true", CLOAK_PROXY_URL: "http://127.0.0.1:9443" })) vi.stubEnv(key, value)

      try {
        const { createCompletedFillController: compose } = await import("./application-task-full-loop.completed-fill-controller.fixture.mjs")
        const { createCompletedFillDispatchQueue } = await import("./apply-queue.js")
        const privateQueue = createCompletedFillDispatchQueue()
        const controller = await compose({ identity: Object.freeze(identity), order, ordinaryWorker: idleWorker, pool,
          prepareInertTransport: async () => transport.adapter, queue: privateQueue })
        expect(databaseQueries.filter(sql => sql === "COMMIT")).toHaveLength(1)
        expect(privateWorker).toBeDefined()
        expect(privateWorkerOptions).toMatchObject({ connection: redisConnection, autorun: false, concurrency: 1 })
        expect(privateWorker?.run).not.toHaveBeenCalled()
        expect(privateQueue.resume).not.toHaveBeenCalled()

        expect(controller.start()).toBe("started")
        expect(privateWorker?.run).toHaveBeenCalledOnce()
        expect(privateQueue.resume).not.toHaveBeenCalled()
        const phaseWait = controller.waitForPhase(phase)
        await privateQueue.resume()
        await expect(phaseWait).resolves.toBe(phase)
        expect(privateQueue.resume).toHaveBeenCalledOnce()
        expect(transport.handle.continue).toHaveBeenCalledTimes(order === "grant-first" ? 1 : 0)
        expect(controller.release(phase)).toBe(true)
        await expect(controller.waitForSettlement()).resolves.toBe("completed")
        expect(databaseQueries.filter(sql => sql === "COMMIT")).toHaveLength(2)
        expect(pool.connect).toHaveBeenCalled()
        await expect(controller.shutdown()).resolves.toBe("closed")
        expect(transport.handle.close).toHaveBeenCalledTimes(order === "grant-first" ? 1 : 0)
      } finally { vi.unstubAllEnvs(); vi.resetModules() }
    },
  )
})
