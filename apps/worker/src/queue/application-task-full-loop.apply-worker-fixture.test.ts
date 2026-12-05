import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createActiveReviewedFillCaptureSelector } from "../db/active-reviewed-fill-submit-generation.js"

const { reconcileTerminalSubmitJob } = vi.hoisted(() => ({ reconcileTerminalSubmitJob: vi.fn() }))
vi.mock("./apply-job-runner.js", () => ({ createApplyJobProcessor: () => async () => undefined }))
vi.mock("../db/apply-results.ts", () => ({ getPool: () => ({}) }))
vi.mock("./application-submit-outbox-terminal-recovery.js", () => ({ reconcileTerminalSubmitJob }))
import {
  createApplicationTaskFullLoopApplyWorkerControl,
  REVIEWED_FILL_CAPTURE_TARGET_COMMAND,
  REVIEWED_FILL_CAPTURE_WORKER_READY,
} from "./application-task-full-loop.apply-worker-fixture.mjs"
import { workerPollingOptions } from "./worker-polling-options.js"

const target = Object.freeze({
  userId: "full-loop-user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1",
  applicationTaskId: "application-1", jobId: "job-1", approvalId: "approval-1",
  constraintHash: "a".repeat(64), workerTaskId: "worker-task-1",
})

class FakeWorker extends EventEmitter {
  constructor(name: string, processor: unknown, options: Record<string, unknown>, private readonly order: string[], runStarts = true) {
    super()
    this.runStarts = runStarts
    this.name = name
    this.processor = processor
    this.options = options
    order.push("worker_constructed")
  }
  name: string
  processor: unknown
  options: Record<string, unknown>
  private readonly runStarts: boolean
  running = false
  run = vi.fn(async () => { this.order.push("worker_run"); if (this.runStarts) this.running = true })
  isRunning = vi.fn(() => this.running)
  waitUntilReady = vi.fn(async () => { this.order.push("worker_ready") })
  close = vi.fn(async () => { this.order.push("worker_closed") })
}

function fixture(options: {
  paused?: boolean
  activeCount?: number
  reviewedSource?: boolean
  runStarts?: boolean
  oldClose?: () => Promise<void>
  ready?: () => Promise<void>
  processorFactory?: (input: { reviewedFillCaptureTarget: unknown }) => unknown
} = {}) {
  const output: string[] = []
  const order: string[] = []
  const replacements: FakeWorker[] = []
  const oldWorker = Object.assign(new EventEmitter(), {
    run: vi.fn(async () => { order.push("old_run") }),
    close: vi.fn(async () => { order.push("old_close"); await options.oldClose?.() }),
  })
  class ReplacementWorker extends FakeWorker {
    constructor(name: string, processor: unknown, workerOptions: Record<string, unknown>) {
      super(name, processor, workerOptions, order, options.runStarts ?? true)
      replacements.push(this)
    }
    override waitUntilReady = vi.fn(async () => {
      order.push("replacement_ready_start")
      await options.ready?.()
      order.push("replacement_ready")
    })
  }
  const applyQueue = {
    isPaused: vi.fn(async () => options.paused ?? true),
    getActiveCount: vi.fn(async () => options.activeCount ?? 0),
  }
  const processorFactory = vi.fn(options.processorFactory ?? (input => {
    createActiveReviewedFillCaptureSelector(input.reviewedFillCaptureTarget)
    return vi.fn()
  }))
  const say = vi.fn((line: string) => { output.push(line); order.push(line) })
  const queueModule = { applyWorker: oldWorker, applyQueue, QUEUE_NAME: "apply-tasks", connection: { fixture: true } }
  const control = createApplicationTaskFullLoopApplyWorkerControl({
    queueModule, ownerId: target.userId, reviewedSource: options.reviewedSource ?? true, say,
    WorkerClass: ReplacementWorker, processorFactory,
  })
  return { control, applyQueue, oldWorker, output, order, replacements, processorFactory, say, queueModule }
}

const command = (value: unknown = target) => `${REVIEWED_FILL_CAPTURE_TARGET_COMMAND}${JSON.stringify(value)}`

describe("protected full-loop Apply Worker target handoff", () => {
  beforeEach(() => reconcileTerminalSubmitJob.mockReset().mockResolvedValue(undefined))

  it("joins the idle paused consumer before starting a same-queue target Worker", async () => {
    const f = fixture()
    f.control.start()
    await f.control.handleLine(command())

    expect(f.applyQueue.isPaused).toHaveBeenCalledOnce()
    expect(f.applyQueue.getActiveCount).toHaveBeenCalledOnce()
    expect(f.oldWorker.close).toHaveBeenCalledOnce()
    expect(f.order.indexOf("old_close")).toBeLessThan(f.order.indexOf("worker_constructed"))
    expect(f.processorFactory).toHaveBeenCalledWith({
      isQueuePaused: expect.any(Function), reviewedFillCaptureTarget: target,
    })
    const replacement = f.replacements[0]
    expect(replacement?.name).toBe(f.queueModule.QUEUE_NAME)
    expect(replacement?.options).toMatchObject({
      connection: f.queueModule.connection, autorun: false, skipVersionCheck: true,
      ...workerPollingOptions(), concurrency: Number(process.env.CLOAK_MAX_WORKERS ?? "1"),
    })
    expect(replacement?.run).toHaveBeenCalledOnce()
    expect(replacement?.isRunning()).toBe(true)
    expect(f.order.indexOf("worker_run")).toBeLessThan(f.order.indexOf(REVIEWED_FILL_CAPTURE_WORKER_READY))
    expect(f.output.at(-1)).toBe(REVIEWED_FILL_CAPTURE_WORKER_READY)
    expect(f.output.join("\n")).not.toContain(target.applicationTaskId)
    await f.control.handleLine(command())
    expect(f.output.at(-1)).toBe("REVIEWED_FILL_CAPTURE_REJECTED already_configured")
    expect(f.replacements).toHaveLength(1)
  })

  it.each([
    { name: "ordinary Worker mode", options: { reviewedSource: false }, expected: "mode_not_allowed" },
    { name: "unpaused queue", options: { paused: false }, expected: "queue_not_paused" },
    { name: "active Apply task", options: { activeCount: 1 }, expected: "worker_not_idle" },
  ])("refuses a switch when the $name", async ({ options, expected }) => {
    const f = fixture(options)
    await f.control.handleLine(command())
    expect(f.output).toContain(`REVIEWED_FILL_CAPTURE_REJECTED ${expected}`)
    expect(f.oldWorker.close).not.toHaveBeenCalled()
    expect(f.replacements).toHaveLength(0)
  })

  it.each([
    { name: "wrong synthetic owner", value: { ...target, userId: "full-loop-user-2" }, expected: "owner_mismatch" },
    { name: "extra target field", value: { ...target, extra: "must not be accepted" }, expected: "target_invalid" },
  ])("rejects the $name before joining the current worker", async ({ value, expected }) => {
    const f = fixture()
    await f.control.handleLine(command(value))
    expect(f.output).toContain(`REVIEWED_FILL_CAPTURE_REJECTED ${expected}`)
    expect(f.applyQueue.isPaused).not.toHaveBeenCalled()
    expect(f.oldWorker.close).not.toHaveBeenCalled()
    expect(f.replacements).toHaveLength(0)
    expect(f.output.join("\n")).not.toContain(JSON.stringify(value))
  })

  it("consumes the one target message even when its command framing is malformed", async () => {
    const f = fixture()
    await f.control.handleLine("REVIEWED_FILL_CAPTURE_TARGET")
    await f.control.handleLine(command())
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_REJECTED message_invalid")
    expect(f.output.at(-1)).toBe("REVIEWED_FILL_CAPTURE_REJECTED already_configured")
    expect(f.replacements).toHaveLength(0)
  })

  it("rejects whitespace before the private command instead of normalizing it", async () => {
    const f = fixture()
    await f.control.handleLine(` ${command()}`)
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_REJECTED message_invalid")
    expect(f.replacements).toHaveLength(0)
  })

  it("bounds an overlong stdin line and emits only one fixed rejection", async () => {
    const f = fixture()
    const input = new PassThrough()
    const shutdown = f.control.waitForShutdown(input)
    input.write("x".repeat(4097))
    input.write("y".repeat(4097))
    input.write("\nshutdown\n")
    await shutdown
    expect(f.output.filter(line => line === "REVIEWED_FILL_CAPTURE_REJECTED message_invalid")).toHaveLength(1)
    expect(f.output.join("\n")).not.toContain("x".repeat(12))
  })

  it("requires the old Worker join and new Worker readiness before READY or shutdown", async () => {
    let releaseOld!: () => void
    let releaseNew!: () => void
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve })
    const readyGate = new Promise<void>(resolve => { releaseNew = resolve })
    const f = fixture({ oldClose: () => oldGate, ready: () => readyGate })
    const input = new PassThrough()
    const shutdown = f.control.waitForShutdown(input)
    input.write(`${command()}\nshutdown\n`)
    await vi.waitFor(() => expect(f.oldWorker.close).toHaveBeenCalledOnce())
    expect(f.output).not.toContain(REVIEWED_FILL_CAPTURE_WORKER_READY)
    expect(f.output).not.toContain("WORKER_SHUTDOWN_ENTER stdinSignal")
    releaseOld()
    await vi.waitFor(() => expect(f.replacements).toHaveLength(1))
    expect(f.output).not.toContain(REVIEWED_FILL_CAPTURE_WORKER_READY)
    releaseNew()
    await shutdown
    expect(f.order.indexOf(REVIEWED_FILL_CAPTURE_WORKER_READY)).toBeLessThan(f.order.indexOf("WORKER_SHUTDOWN_ENTER stdinSignal"))
    expect(f.output.at(-1)).toBe("WORKER_SHUTDOWN_COMPLETE stdinSignal")
  })

  it("fails closed if the old Worker cannot join", async () => {
    const f = fixture({ oldClose: async () => { throw new Error("private detail") } })
    await f.control.handleLine(command())
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_REJECTED worker_join_failed")
    expect(f.replacements).toHaveLength(0)
    expect(f.output.join("\n")).not.toContain("private detail")
  })

  it("does not announce readiness if the replacement cannot connect", async () => {
    const f = fixture({ ready: async () => { throw new Error("private connection detail") } })
    await f.control.handleLine(command())
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_REJECTED worker_start_failed")
    expect(f.output).not.toContain(REVIEWED_FILL_CAPTURE_WORKER_READY)
    expect(f.replacements[0]?.close).toHaveBeenCalledOnce()
    expect(f.output.join("\n")).not.toContain("private connection detail")
  })

  it("keeps old logs unchanged but masks replacement job and error details", async () => {
    const f = fixture()
    f.oldWorker.emit("active", { id: "old-job-id", attemptsMade: 1, attemptsStarted: 2, stalledCounter: 0 })
    f.oldWorker.emit("stalled", "old-job-id", "active")
    f.oldWorker.emit("failed", { id: "old-job-id" }, new Error("old error remains unchanged"))
    expect(f.output).toContain("APPLY_JOB_ACTIVE old-job-id attemptsMade=1 attemptsStarted=2 stalledCounter=0")
    expect(f.output).toContain("APPLY_JOB_STALLED old-job-id previousState=active")
    expect(f.output).toContain("APPLY_JOB_FAILED old-job-id old error remains unchanged")

    f.output.length = 0
    await f.control.handleLine(command())
    const replacement = f.replacements[0]
    replacement?.emit("active", { id: "replacement-private-id" })
    replacement?.emit("stalled", "replacement-private-id", "active")
    replacement?.emit("failed", { id: "replacement-private-id", attemptsMade: 1, opts: { attempts: 1 } }, new Error("replacement-private-error"))
    await vi.waitFor(() => expect(reconcileTerminalSubmitJob).toHaveBeenCalled())
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_APPLY_JOB_ACTIVE")
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_APPLY_JOB_STALLED")
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_APPLY_JOB_FAILED")
    expect(f.output.join("\n")).not.toContain("replacement-private-id")
    expect(f.output.join("\n")).not.toContain("replacement-private-error")
  })

  it("masks terminal reconciliation failures from the replacement Worker", async () => {
    const f = fixture()
    await f.control.handleLine(command())
    reconcileTerminalSubmitJob.mockRejectedValueOnce(new Error("terminal-private-error"))
    f.replacements[0]?.emit("completed", { id: "terminal-private-id" })
    await vi.waitFor(() => expect(f.output).toContain("REVIEWED_FILL_CAPTURE_TERMINAL_RECONCILIATION_FAILED"))
    expect(f.output.join("\n")).not.toContain("terminal-private-id")
    expect(f.output.join("\n")).not.toContain("terminal-private-error")
  })

  it("rejects READY when run does not enter BullMQ running state", async () => {
    const f = fixture({ runStarts: false })
    await f.control.handleLine(command())
    expect(f.output).toContain("REVIEWED_FILL_CAPTURE_REJECTED worker_start_failed")
    expect(f.output).not.toContain(REVIEWED_FILL_CAPTURE_WORKER_READY)
    expect(f.replacements[0]?.close).toHaveBeenCalledOnce()
  })
})
