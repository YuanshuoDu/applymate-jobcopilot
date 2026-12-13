import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMPLETED_FILL_DISPATCH_TOPIC } from "../db/completed-fill-dispatch-intent.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"

const mocks = vi.hoisted(() => ({
  workerCalls: [] as unknown[][],
  workerInstance: { close: vi.fn(async () => undefined), run: vi.fn(), on: vi.fn() },
  guardedQueue: null as object | null,
  isPrivateQueue: vi.fn(),
  processor: vi.fn(), admission: Object.freeze({ privateAdmission: true }),
  createProcessor: vi.fn(), createAdmission: vi.fn(),
}))

vi.mock("bullmq", async importOriginal => {
  const actual = await importOriginal<typeof import("bullmq")>()
  return { ...actual, Worker: class {
    constructor(...args: unknown[]) { mocks.workerCalls.push(args); return mocks.workerInstance }
  } }
})
vi.mock("./apply-queue.js", () => ({ isCompletedFillDispatchQueue: mocks.isPrivateQueue }))
vi.mock("./apply-job-runner.js", () => ({ createApplyJobProcessor: mocks.createProcessor }))
vi.mock("./application-completed-fill-admission.js", () => ({ createCompletedFillAdmission: mocks.createAdmission }))

import { createGuardedCompletedFillWorker } from "./application-task-full-loop.completed-fill-worker.fixture.mjs"

const SYNTHETIC_URL = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1"
const identity = Object.freeze({
  applicationTaskId: "full-loop-task-1", constraintHash: "a".repeat(64), fillTurnId: "full-loop-fill-1",
  jobId: "full-loop-job-1", receiptId: "full-loop-approval-1", sessionId: "full-loop-session-1", userId: "full-loop-user-1",
})

function target(overrides: Record<string, unknown> = {}) {
  const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify([
    identity.applicationTaskId, identity.fillTurnId, identity.receiptId,
  ])).digest("hex")}`
  const submitPayload = Object.freeze({ ...identity, applyUrl: SYNTHETIC_URL, operation: "submit", personaId: "server-side", resumePath: "" })
  return Object.freeze({ ...identity, workerTaskId, submitPayload, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC, ...overrides })
}

function setup(overrides: Readonly<Record<string, unknown>> = {}) {
  const persistedTarget = target()
  const job = { id: persistedTarget.workerTaskId, data: persistedTarget.submitPayload as unknown,
    getState: vi.fn(async () => "paused" as const) }
  const connection = { fixtureConnection: true }
  const queue = {
    name: COMPLETED_FILL_DISPATCH_QUEUE_NAME, opts: { connection },
    isPaused: vi.fn(async () => true),
    getJobCounts: vi.fn(async () => ({ waiting: 0, active: 0, delayed: 0, paused: 1, "waiting-children": 0, prioritized: 0 })),
    getJobs: vi.fn(async () => [job]), getJob: vi.fn(async () => job),
  }
  mocks.guardedQueue = queue
  const ordinaryWorker = { name: "apply-tasks", isRunning: vi.fn(() => false) }
  const pool = { connect: vi.fn() }
  const onReady = vi.fn()
  mocks.createAdmission.mockReturnValue(mocks.admission)
  mocks.createProcessor.mockReturnValue(mocks.processor)
  const input = { queue, ordinaryWorker, target: persistedTarget, pool, onReady, ...overrides }
  return { input, queue, job, ordinaryWorker, pool, onReady, connection, persistedTarget }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCalls.length = 0
  mocks.guardedQueue = null
  mocks.isPrivateQueue.mockImplementation((queue: unknown) => queue === mocks.guardedQueue)
  vi.stubEnv("CI", "true")
  vi.stubEnv("APPLICATION_TASK_FULL_LOOP_USER_ID", "full-loop-user-1")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_DISPOSABLE", "true")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_REQUIRED", "true")
  vi.stubEnv("AGENT_TURN_REDIS_TEST_DISPOSABLE", "true")
  vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
  vi.stubEnv("CLOAK_PROXY_URL", "http://127.0.0.1:9443")
  vi.stubEnv("AGENT_RUNTIME_PG_TEST_URL", "postgresql://disposable.invalid/full_loop")
  vi.stubEnv("DATABASE_URL", "postgresql://disposable.invalid/full_loop")
  vi.stubEnv("AGENT_TURN_REDIS_TEST_URL", "redis://disposable.invalid/0")
  vi.stubEnv("REDIS_URL", "redis://disposable.invalid/0")
})

afterEach(() => vi.unstubAllEnvs())

describe("guarded completed Fill fixture Worker", () => {
  it("builds one autorun-disabled private Worker with only the process-owned admission", async () => {
    const fixture = setup()
    const result = await createGuardedCompletedFillWorker(fixture.input as never)

    expect(result).toEqual({ worker: mocks.workerInstance, admission: mocks.admission })
    expect(mocks.createAdmission).toHaveBeenCalledWith({ target: fixture.persistedTarget, pool: fixture.pool, onReady: fixture.onReady })
    expect(mocks.createProcessor).toHaveBeenCalledWith({ completedFillAdmission: mocks.admission, isQueuePaused: expect.any(Function) })
    expect(mocks.workerCalls).toHaveLength(1)
    expect(mocks.workerCalls[0]?.[0]).toBe(COMPLETED_FILL_DISPATCH_QUEUE_NAME)
    expect(mocks.workerCalls[0]?.[1]).toBe(mocks.processor)
    expect(mocks.workerCalls[0]?.[2]).toMatchObject({ connection: fixture.connection, autorun: false, skipVersionCheck: true, concurrency: 1 })
    expect(mocks.workerInstance.run).not.toHaveBeenCalled()
    expect(mocks.workerInstance.on).not.toHaveBeenCalled()
    expect(fixture.queue.isPaused).toHaveBeenCalledTimes(5)
    expect(fixture.queue.getJobs).toHaveBeenCalledWith(["waiting", "paused"], 0, 1, false)
    expect(fixture.queue.getJobCounts).toHaveBeenCalledTimes(2)
    expect(fixture.ordinaryWorker.isRunning).toHaveBeenCalledTimes(5)
  })

  type GuardChange = Readonly<{ env?: boolean; ci?: boolean; unregistered?: boolean; ordinary?: boolean; unpaused?: boolean;
    foreign?: boolean; active?: boolean; payload?: boolean; malformed?: boolean; legacyDestination?: boolean }>
  const rejectedChanges: ReadonlyArray<readonly [string, GuardChange]> = [
    ["not disposable", { env: true }],
    ["not in CI", { ci: true }],
    ["unregistered private queue", { unregistered: true }],
    ["active ordinary Worker", { ordinary: true }],
    ["unpaused queue", { unpaused: true }],
    ["foreign waiting job", { foreign: true }],
    ["active private job", { active: true }],
    ["payload mismatch", { payload: true }],
    ["malformed private target", { malformed: true }],
    ["legacy destination", { legacyDestination: true }],
  ]
  it.each(rejectedChanges)("fails closed for %s before constructing a consumer", async (_label, change) => {
    const fixture = setup()
    if (change.env) vi.stubEnv("DATABASE_URL", "postgresql://other.invalid/app")
    if (change.ci) vi.stubEnv("CI", "false")
    if (change.unregistered) mocks.guardedQueue = {}
    if (change.ordinary) fixture.ordinaryWorker.isRunning.mockReturnValue(true)
    if (change.unpaused) fixture.queue.isPaused.mockResolvedValue(false)
    if (change.foreign) fixture.queue.getJobCounts.mockResolvedValue({ waiting: 1, active: 0, delayed: 0, paused: 1, "waiting-children": 0, prioritized: 0 })
    if (change.active) fixture.queue.getJobCounts.mockResolvedValue({ waiting: 0, active: 1, delayed: 0, paused: 0, "waiting-children": 0, prioritized: 0 })
    if (change.payload) fixture.job.data = { ...(fixture.job.data as Record<string, unknown>), extra: true } as typeof fixture.job.data
    if (change.malformed) fixture.input.target = target({ dispatchTopic: "application.submit.dispatch" })
    if (change.legacyDestination) fixture.input.target = target({
      submitPayload: Object.freeze({ ...fixture.persistedTarget.submitPayload, applyUrl: "https://boards.greenhouse.io/example/jobs/1" }),
    })

    await expect(createGuardedCompletedFillWorker(fixture.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")
    expect(mocks.workerCalls).toHaveLength(0)
    expect(mocks.createProcessor).not.toHaveBeenCalled()
  })

  it("rejects a second queued job and a job whose persisted Bull state changed", async () => {
    const multiple = setup()
    multiple.queue.getJobCounts.mockResolvedValue({ waiting: 0, active: 0, delayed: 0, paused: 2, "waiting-children": 0, prioritized: 0 })
    await expect(createGuardedCompletedFillWorker(multiple.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")

    const stale = setup()
    stale.job.getState.mockResolvedValue("active" as never)
    await expect(createGuardedCompletedFillWorker(stale.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")
    expect(mocks.workerCalls).toHaveLength(0)
  })

  it("rejects invalid negative queue state counts", async () => {
    const fixture = setup()
    fixture.queue.getJobCounts.mockResolvedValue({ waiting: -1, active: 0, delayed: 0, paused: 2, "waiting-children": 0, prioritized: 0 })
    await expect(createGuardedCompletedFillWorker(fixture.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")
    expect(mocks.workerCalls).toHaveLength(0)
  })

  it("rechecks the exact job after construction and closes if queue state changed", async () => {
    const fixture = setup()
    fixture.queue.getJobCounts.mockResolvedValueOnce({ waiting: 0, active: 0, delayed: 0, paused: 1, "waiting-children": 0, prioritized: 0 })
      .mockResolvedValueOnce({ waiting: 0, active: 1, delayed: 0, paused: 0, "waiting-children": 0, prioritized: 0 })
    await expect(createGuardedCompletedFillWorker(fixture.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")
    expect(mocks.workerCalls).toHaveLength(1)
    expect(mocks.workerInstance.close).toHaveBeenCalledOnce()
    expect(mocks.workerInstance.run).not.toHaveBeenCalled()
  })

  it("closes if the ordinary Worker starts during construction", async () => {
    const fixture = setup()
    fixture.ordinaryWorker.isRunning.mockReturnValueOnce(false).mockReturnValueOnce(false)
      .mockReturnValueOnce(false).mockReturnValueOnce(true)
    await expect(createGuardedCompletedFillWorker(fixture.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed")
    expect(mocks.workerCalls).toHaveLength(1)
    expect(mocks.workerInstance.close).toHaveBeenCalledOnce()
    expect(mocks.workerInstance.run).not.toHaveBeenCalled()
  })

  it("surfaces unconfirmed cleanup when a post-construction guard fails", async () => {
    const fixture = setup()
    fixture.queue.getJobCounts.mockResolvedValueOnce({ waiting: 0, active: 0, delayed: 0, paused: 1, "waiting-children": 0, prioritized: 0 })
      .mockResolvedValueOnce({ waiting: 0, active: 1, delayed: 0, paused: 0, "waiting-children": 0, prioritized: 0 })
    mocks.workerInstance.close.mockRejectedValueOnce(new Error("synthetic close failure"))
    await expect(createGuardedCompletedFillWorker(fixture.input as never)).rejects.toThrow("application_task_full_loop_private_worker_guard_failed_close_unconfirmed")
    expect(mocks.workerInstance.run).not.toHaveBeenCalled()
  })
})
