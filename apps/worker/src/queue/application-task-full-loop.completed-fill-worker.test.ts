import { createHash } from "node:crypto"
import type { ApplyTaskPayload } from "@jobcopilot/shared"
import type { Job } from "bullmq"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createApplyJobProcessor } from "./apply-job-runner.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { createGuardedCompletedFillFixtureWorker } from "./application-task-full-loop.completed-fill-worker.fixture.mjs"
// @ts-expect-error The fixture-only ESM module is loaded directly by Vitest.
import { REVIEWED_COMPLETED_FILL_URL } from "./application-task-full-loop.reviewed-submit-transport.mjs"

const mocks = vi.hoisted(() => {
  const dedicatedWorker = { run: vi.fn(), resume: vi.fn(), close: vi.fn(), on: vi.fn() }
  const client = { query: vi.fn(), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) }
  return {
    worker: vi.fn(), dedicatedWorker, processor: vi.fn(), admit: vi.fn(), platform: "linux", client, pool,
    getPool: vi.fn(() => pool), inspect: vi.fn(), browser: vi.fn(), ordinaryFailure: vi.fn(),
  }
})
vi.mock("node:process", async original => {
  const actual = await original<typeof import("node:process")>()
  return { ...actual, default: { env: process.env, get platform() { return mocks.platform } } }
})
vi.mock("bullmq", async original => ({ ...await original<typeof import("bullmq")>(), Worker: mocks.worker }))
vi.mock("../redis.js", () => ({ redisConnection: {}, redisCommandConnection: {}, closeSharedRedisConnections: vi.fn() }))
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("../db/application-task-state.js", () => ({ isUserActive: vi.fn(async () => true) }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.inspect }))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }))
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: vi.fn() }))
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  isApplicationSubmissionStopped: vi.fn(), startApplicationSubmissionStopProbe: vi.fn(),
}))
vi.mock("./apply-browser-session.js", () => ({ runApplyBrowserSession: mocks.browser }))
vi.mock("./apply-job-finalization.js", () => ({
  APPLY_TIMEOUT_MS: 300_000, createApplyJobFinalization: vi.fn(), finalizeApplyJob: vi.fn(),
  handleApplyJobFailure: mocks.ordinaryFailure, persistStoppedSubmission: vi.fn(),
}))
vi.mock("./apply-job-outcomes.js", () => ({ handOffUnavailableUnattendedTask: vi.fn() }))
vi.mock("./application-submission-route-gate.js", () => ({ loadApprovedTurnScope: vi.fn() }))
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn(async () => ({ allowed: true, flow: "greenhouse" })) }))
vi.mock("./apply-job-runner.js", async original => {
  const actual = await original<typeof import("./apply-job-runner.js")>()
  return { ...actual, createApplyJobProcessor: mocks.processor.mockImplementation(actual.createApplyJobProcessor) }
})
vi.mock("./application-completed-fill-admission.js", async original => {
  const actual = await original<typeof import("./application-completed-fill-admission.js")>()
  return { ...actual, createCompletedFillAdmission: mocks.admit.mockImplementation(actual.createCompletedFillAdmission) }
})

const owner = "full-loop-user-synthetic-staged"
const database = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const ordinaryDatabase = "postgresql://applymate_full_loop_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const privateDatabase = "postgresql://applymate_full_loop_completed_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const redis = "redis://127.0.0.1:6379/15"
const env = {
  CI: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
  AGENT_RUNTIME_PG_TEST_URL: database, DATABASE_URL: ordinaryDatabase,
  COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL: ordinaryDatabase, RLS_RUNTIME_MODE: "on", RLS_CANDIDATE_ROLE: "applymate_candidate",
  COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL: privateDatabase, ENABLE_COMPLETED_FILL_PRIVATE_WORKER: "1",
  AGENT_TURN_REDIS_TEST_DISPOSABLE: "true", RUN_AGENT_TURN_REDIS_INTEGRATION: "1",
  AGENT_TURN_REDIS_TEST_URL: redis, REDIS_URL: redis,
  APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true", CLOAK_PROXY_URL: "http://127.0.0.1:9443",
  CLOAKBROWSER_AUTO_UPDATE: "false",
  AGENT_TEST_TLS_CERT_PATH: "/fixture/cert", AGENT_TEST_TLS_KEY_PATH: "/fixture/key", AGENT_TEST_TLS_CA_PATH: "/fixture/ca",
  APPLICATION_TASK_FULL_LOOP_USER_ID: owner,
}

function makeTarget() {
  const identity = {
    userId: owner, jobId: "job", applicationTaskId: "application", sessionId: "session", fillTurnId: "fill",
    receiptId: "application-fill:application:fill", constraintHash: "a".repeat(64),
  }
  const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
  return {
    ...identity, workerTaskId: `apply-submit-${digest}`,
    submitPayload: { ...identity, operation: "submit", applyUrl: REVIEWED_COMPLETED_FILL_URL, personaId: "server-side", resumePath: "" },
  } satisfies SubmitOutboxIntent
}

type LiveState = "waiting" | "paused" | "active" | "delayed" | "prioritized" | "waiting-children"
const waitingOnly: Record<LiveState, number> = { waiting: 1, paused: 0, active: 0, delayed: 0, prioritized: 0, "waiting-children": 0 }

function fixture() {
  const target = makeTarget()
  const onReady = vi.fn(async (_scope: unknown) => undefined)
  const bindVerifiedAttempt = vi.fn(async () => ({ target, onReady }))
  const connection = { options: { host: "127.0.0.1", port: 6379, db: "15" } }
  const job = { id: target.workerTaskId, data: { ...target.submitPayload }, name: "apply", getState: vi.fn(async () => "waiting") }
  const getLock = vi.fn<() => Promise<string | null>>().mockResolvedValue(null)
  const completedFillQueue = {
    name: "apply-completed-fill-v1", opts: { connection, prefix: "bull", skipVersionCheck: true },
    isPaused: vi.fn(async () => false), getJob: vi.fn<() => Promise<typeof job | undefined>>().mockResolvedValue(job),
    getJobCounts: vi.fn(async () => ({ ...waitingOnly })), toKey: vi.fn((key: string) => "bull:apply-completed-fill-v1:" + key),
    client: Promise.resolve({ get: getLock }), getWorkersCount: vi.fn(async () => 1), pause: vi.fn(), resume: vi.fn(),
  }
  const applyQueue = {
    name: "apply-tasks", opts: { connection, prefix: "bull", skipVersionCheck: true },
    isPaused: vi.fn(async () => true), getJob: vi.fn<() => Promise<typeof job | undefined>>().mockResolvedValue(undefined),
    getJobCounts: vi.fn(async () => ({ ...waitingOnly })), toKey: vi.fn((key: string) => "bull:apply-tasks:" + key),
    client: Promise.resolve({ get: getLock }), pause: vi.fn(), resume: vi.fn(), on: vi.fn(),
  }
  const ordinaryWorker = {
    name: "apply-tasks", opts: { connection, prefix: "bull", skipVersionCheck: true, autorun: true, concurrency: 7, drainDelay: 10, stalledInterval: 30_000 },
    isRunning: vi.fn(() => false), closed: false, closing: undefined as Promise<void> | undefined,
    run: vi.fn(), close: vi.fn(), pause: vi.fn(), resume: vi.fn(), on: vi.fn(),
  }
  const queue = { QUEUE_NAME: "apply-tasks", connection, applyQueue, applyWorker: ordinaryWorker, completedFillQueue }
  const build = () => createGuardedCompletedFillFixtureWorker({ queue, pool: mocks.pool, bindVerifiedAttempt })
  return { target, onReady, bindVerifiedAttempt, connection, job, getLock, completedFillQueue, applyQueue, ordinaryWorker, queue, build }
}

const prefix = "application_task_full_loop_completed_fill_worker_"
const serviceError = prefix + "service_guard_failed"
const queueError = prefix + "queue_guard_failed"
const bindingError = prefix + "attempt_binding_failed"
const setupError = prefix + "worker_setup_failed"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.platform = "linux"
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  mocks.worker.mockReset().mockImplementation(function MockWorker() { return mocks.dedicatedWorker })
  mocks.inspect.mockReset().mockResolvedValue({ kind: "ready" })
  mocks.client.query.mockReset().mockImplementation(async (sql: string) => ({
    command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [],
  }))
})
afterEach(() => vi.unstubAllEnvs())

describe("guarded completed Fill fixture Worker", () => {
  it("constructs a stopped canonical Worker for the only exact waiting private job", async () => {
    const test = fixture()
    await expect(test.build()).resolves.toBe(mocks.dedicatedWorker)
    expect(test.bindVerifiedAttempt).toHaveBeenCalledOnce()
    expect(test.completedFillQueue.getJob).toHaveBeenCalledExactlyOnceWith(test.target.workerTaskId)
    expect(test.completedFillQueue.getJobCounts).toHaveBeenCalledExactlyOnceWith("waiting", "paused", "active", "delayed", "prioritized", "waiting-children")
    expect(test.getLock).toHaveBeenCalledExactlyOnceWith(`bull:apply-completed-fill-v1:${test.target.workerTaskId}:lock`)
    const selected = mocks.admit.mock.calls[0]?.[0]
    expect(selected).toEqual({ target: test.target, pool: mocks.pool, onReady: test.onReady })
    expect(selected.target).not.toBe(test.target)
    expect(Object.isFrozen(selected.target)).toBe(true)
    expect(Object.isFrozen(selected.target.submitPayload)).toBe(true)
    expect(createApplyJobProcessor).toHaveBeenCalledExactlyOnceWith({
      completedFillAdmission: mocks.admit.mock.results[0]?.value, isQueuePaused: expect.any(Function),
    })
    expect(mocks.worker).toHaveBeenCalledExactlyOnceWith("apply-completed-fill-v1", mocks.processor.mock.results[0]?.value, {
      ...test.ordinaryWorker.opts, connection: test.connection, autorun: false, concurrency: 1,
    })
    expect(mocks.worker.mock.calls[0]?.[2].connection).toBe(test.connection)
    expect(test.ordinaryWorker.opts).toMatchObject({ autorun: true, concurrency: 7 })
    for (const action of [test.applyQueue.pause, test.applyQueue.resume, test.applyQueue.on, test.completedFillQueue.pause,
      test.completedFillQueue.resume, test.ordinaryWorker.run, test.ordinaryWorker.close,
      test.ordinaryWorker.pause, test.ordinaryWorker.resume, test.ordinaryWorker.on, mocks.dedicatedWorker.run, mocks.dedicatedWorker.resume,
      mocks.dedicatedWorker.close, mocks.dedicatedWorker.on, test.onReady, mocks.getPool, mocks.browser,
      mocks.ordinaryFailure]) expect(action).not.toHaveBeenCalled()
  })

  it("uses the actual private processor for one exact delivery and denies foreign work", async () => {
    const test = fixture()
    await test.build()
    const processor = mocks.worker.mock.calls.at(-1)?.[1] as (job: Job<ApplyTaskPayload>, token?: string) => Promise<void>
    test.completedFillQueue.isPaused.mockResolvedValue(true)
    const delivery = test.job as unknown as Job<ApplyTaskPayload>
    const denied = { name: "UnrecoverableError", message: "completed_fill_admission_unavailable" }
    await expect(processor({ ...delivery, id: "another-delivery" } as Job<ApplyTaskPayload>, "fixture-lock")).rejects.toMatchObject(denied)
    await expect(processor({ ...delivery, data: { ...delivery.data, jobId: "another-job" } } as Job<ApplyTaskPayload>, "fixture-lock")).rejects.toMatchObject(denied)
    expect(mocks.getPool).not.toHaveBeenCalled()
    await expect(processor(delivery, "fixture-lock")).rejects.toMatchObject(denied)
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.onReady).not.toHaveBeenCalled()

    // The future fixture owner controls the run phase. This only changes the mocked state.
    test.completedFillQueue.isPaused.mockResolvedValue(false)
    test.target.submitPayload.resumePath = "/different-resume"
    await expect(processor(delivery, "fixture-lock")).resolves.toBeUndefined()
    expect(test.onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      userId: owner, fillTurnId: test.target.fillTurnId, workerTaskId: test.target.workerTaskId,
      approvalId: test.target.receiptId, executionId: expect.any(String),
    }))
    await expect(processor(delivery, "fixture-lock")).rejects.toMatchObject(denied)
    expect(test.onReady).toHaveBeenCalledOnce()
    expect(mocks.inspect).toHaveBeenCalledOnce()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.ordinaryFailure).not.toHaveBeenCalled()
    expect(test.applyQueue.resume).not.toHaveBeenCalled()
    expect(test.completedFillQueue.resume).not.toHaveBeenCalled()
    expect(mocks.dedicatedWorker.run).not.toHaveBeenCalled()
  })

  it.each([
    ["CI", undefined], ["AGENT_RUNTIME_PG_TEST_DISPOSABLE", "false"], ["DATABASE_URL", "postgresql://unexpected.invalid/db"],
    ["ENABLE_COMPLETED_FILL_PRIVATE_WORKER", undefined], ["COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL", ordinaryDatabase],
    ["RLS_RUNTIME_MODE", "off"], ["RLS_CANDIDATE_ROLE", "other_role"],
    ["AGENT_RUNTIME_PG_TEST_URL", undefined], ["AGENT_TURN_REDIS_TEST_DISPOSABLE", undefined], ["REDIS_URL", "redis://127.0.0.1:6379/0"],
    ["AGENT_TURN_REDIS_TEST_URL", "redis://some-host.invalid:6379/15"], ["RUN_AGENT_TURN_REDIS_INTEGRATION", undefined],
    ["APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "false"], ["CLOAK_PROXY_URL", "http://127.0.0.1:9444"],
    ["CLOAKBROWSER_AUTO_UPDATE", "true"], ["AGENT_TEST_TLS_CA_PATH", undefined], ["APPLICATION_TASK_FULL_LOOP_USER_ID", "ordinary-user"],
  ] as const)("denies invalid disposable or containment guard %s before touching the queue", async (name, value) => {
    vi.stubEnv(name, value)
    const test = fixture()
    await expect(test.build()).rejects.toThrow(serviceError)
    expect(test.bindVerifiedAttempt).not.toHaveBeenCalled()
    expect(test.applyQueue.isPaused).not.toHaveBeenCalled()
    expect(mocks.worker).not.toHaveBeenCalled()
  })

  it("rejects a non-Linux process and a caller-supplied payload without the internal binder", async () => {
    const test = fixture()
    mocks.platform = "win32"
    await expect(test.build()).rejects.toThrow(serviceError)
    mocks.platform = "linux"
    await expect(createGuardedCompletedFillFixtureWorker({ queue: test.queue, target: test.target, onReady: test.onReady }))
      .rejects.toThrow(bindingError)
    expect(test.applyQueue.isPaused).not.toHaveBeenCalled()
    expect(mocks.worker).not.toHaveBeenCalled()
  })

  it.each(["wrong database", "other queue", "separate connection", "running worker", "worker still closing",
    "resumed queue", "late resume", "late running worker"] as const)("refuses %s before construction", async fault => {
      const test = fixture()
      if (fault === "wrong database") test.connection.options.db = "0"
      if (fault === "other queue") test.applyQueue.name = "other-queue"
      if (fault === "separate connection") test.ordinaryWorker.opts.connection = { ...test.connection }
      if (fault === "running worker") test.ordinaryWorker.isRunning.mockReturnValue(true)
      if (fault === "worker still closing") test.ordinaryWorker.closing = Promise.resolve()
    if (fault === "resumed queue") test.applyQueue.isPaused.mockResolvedValue(false)
      if (fault === "late resume") test.applyQueue.isPaused.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      if (fault === "late running worker") test.applyQueue.isPaused
        .mockResolvedValueOnce(true).mockImplementationOnce(async () => { test.ordinaryWorker.isRunning.mockReturnValue(true); return true })
      await expect(test.build()).rejects.toThrow(queueError)
      expect(mocks.worker).not.toHaveBeenCalled()
      expect(test.ordinaryWorker.run).not.toHaveBeenCalled()
      expect(test.ordinaryWorker.close).not.toHaveBeenCalled()
      expect(test.applyQueue.resume).not.toHaveBeenCalled()
  })

  it.each(["foreign owner", "wrong receipt", "wrong worker id", "wrong endpoint", "non-approved file", "extra payload key",
    "missing handler"] as const)("refuses a binding with %s", async fault => {
      const test = fixture()
      if (fault === "foreign owner") test.target.userId = "full-loop-user-other"
      if (fault === "wrong receipt") test.target.receiptId = "other-receipt"
      if (fault === "wrong worker id") test.target.workerTaskId = "foreign-delivery"
      if (fault === "wrong endpoint") test.target.submitPayload.applyUrl = "https://boards.greenhouse.io/foreign/job"
      if (fault === "non-approved file") test.target.submitPayload.resumePath = "/foreign.pdf"
      if (fault === "extra payload key") Object.assign(test.target.submitPayload, { completedFillAdmission: true })
      if (fault === "missing handler") test.bindVerifiedAttempt.mockResolvedValueOnce({ target: test.target, onReady: undefined as never })
      await expect(test.build()).rejects.toThrow(bindingError)
      expect(test.completedFillQueue.getJob).not.toHaveBeenCalled()
      expect(mocks.worker).not.toHaveBeenCalled()
  })

  it.each(["absent", "different id", "wrong name", "changed envelope", "extra field", "active", "paused state", "orphaned lock", "private paused", "foreign pending",
    "foreign active", "foreign delayed", "foreign prioritized", "foreign dependent"] as const)("refuses queue evidence with %s", async fault => {
      const test = fixture()
      if (fault === "absent") test.completedFillQueue.getJob.mockResolvedValueOnce(undefined)
      if (fault === "different id") test.job.id = "different-delivery"
      if (fault === "wrong name") test.job.name = "other-job"
      if (fault === "changed envelope") test.job.data.personaId = "other-persona"
      if (fault === "extra field") Object.assign(test.job.data, { completedFillAdmission: true })
      if (fault === "active") test.job.getState.mockResolvedValue("active")
      if (fault === "paused state") test.job.getState.mockResolvedValue("paused")
      if (fault === "private paused") test.completedFillQueue.isPaused.mockResolvedValue(true)
      if (fault === "orphaned lock") test.getLock.mockResolvedValue("foreign-lock")
      if (fault === "foreign pending") test.completedFillQueue.getJobCounts.mockResolvedValueOnce({ ...waitingOnly, waiting: 2 })
      if (fault === "foreign active") test.completedFillQueue.getJobCounts.mockResolvedValueOnce({ ...waitingOnly, active: 1 })
      if (fault === "foreign delayed") test.completedFillQueue.getJobCounts.mockResolvedValueOnce({ ...waitingOnly, delayed: 1 })
      if (fault === "foreign prioritized") test.completedFillQueue.getJobCounts.mockResolvedValueOnce({ ...waitingOnly, prioritized: 1 })
      if (fault === "foreign dependent") test.completedFillQueue.getJobCounts.mockResolvedValueOnce({ ...waitingOnly, "waiting-children": 1 })
      await expect(test.build()).rejects.toThrow(queueError)
      expect(mocks.worker).not.toHaveBeenCalled()
      expect(test.onReady).not.toHaveBeenCalled()
  })

  it("rechecks the protected environment after the asynchronous binder", async () => {
    const test = fixture()
    test.bindVerifiedAttempt.mockImplementationOnce(async () => {
      vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "false")
      return { target: test.target, onReady: test.onReady }
    })
    await expect(test.build()).rejects.toThrow(serviceError)
    expect(test.completedFillQueue.getJob).not.toHaveBeenCalled()
    expect(mocks.worker).not.toHaveBeenCalled()
  })

  it.each([["binder", bindingError], ["read", queueError], ["constructor", setupError]] as const)(
    "reports only the safe phase for a %s error", async (fault, error) => {
      const test = fixture()
      const internal = new Error("private fixture data")
      if (fault === "binder") test.bindVerifiedAttempt.mockRejectedValueOnce(internal)
      if (fault === "read") test.completedFillQueue.getJob.mockRejectedValueOnce(internal)
      if (fault === "constructor") mocks.worker.mockImplementationOnce(function RejectedWorker() { throw internal })
      const reported: unknown = await test.build().catch((caught: unknown) => caught)
      expect(reported).toMatchObject({ name: "Error", message: error })
      expect(reported).not.toHaveProperty("cause")
    },
  )
})
