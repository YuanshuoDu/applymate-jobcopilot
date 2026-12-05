import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME } from "./application-completed-fill-outbox.js"

const mocks = vi.hoisted(() => ({
  queue: undefined as Record<string, unknown> | undefined,
  controller: undefined as Record<string, unknown> | undefined,
  createQueue: vi.fn(), isPrivateQueue: vi.fn(), publish: vi.fn(), createController: vi.fn(),
}))

vi.mock("./apply-queue.js", () => ({
  createCompletedFillDispatchQueue: mocks.createQueue,
  isCompletedFillDispatchQueue: mocks.isPrivateQueue,
}))
vi.mock("./application-completed-fill-publisher.js", () => ({ publishCompletedFillDispatchBatch: mocks.publish }))
vi.mock("./application-task-full-loop.completed-fill-controller.fixture.mjs", () => ({ createCompletedFillController: mocks.createController }))

import { createCompletedFillControl, createNativeCompletedFillTransport } from "./application-task-full-loop.completed-fill-control.fixture.mjs"

function identity() {
  return Object.freeze({ applicationTaskId: "task-1", constraintHash: "a".repeat(64), fillTurnId: "fill-1", jobId: "job-1",
    receiptId: "approval-1", sessionId: "session-1", userId: "full-loop-user-1", workerTaskId: "worker-task-1" })
}

function setup() {
  const queue = { name: COMPLETED_FILL_DISPATCH_QUEUE_NAME, isPaused: vi.fn(async () => true), close: vi.fn(async () => undefined) }
  const ordinaryWorker = { name: "apply-tasks", isRunning: vi.fn(() => false) }
  const controller = { start: vi.fn(() => "started"), waitForPhase: vi.fn(async (phase: string) => phase),
    release: vi.fn(() => true), waitForSettlement: vi.fn(async () => "completed"), shutdown: vi.fn(async () => "closed") }
  mocks.queue = queue; mocks.controller = controller
  mocks.createQueue.mockReturnValue(queue); mocks.isPrivateQueue.mockImplementation(value => value === queue)
  mocks.publish.mockResolvedValue(0); mocks.createController.mockResolvedValue(controller)
  const output: string[] = [], say = (value: string) => output.push(value)
  return { queue, ordinaryWorker, controller, output, say }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("APPLICATION_TASK_FULL_LOOP_USER_ID", "full-loop-user-1")
})

describe("completed Fill isolated process control", () => {
  it("uses only the paused private queue and never starts the ordinary Worker", async () => {
    const f = setup()
    const control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalled())
    expect(mocks.createQueue).toHaveBeenCalledOnce()
    expect(mocks.publish).toHaveBeenCalledWith({ enabled: true, pool: expect.any(Object), queue: f.queue, limit: 1 })
    expect(f.queue.isPaused).toHaveBeenCalledWith()
    expect(f.ordinaryWorker.isRunning).toHaveBeenCalledWith()
    expect(f.ordinaryWorker.isRunning()).toBe(false)
    expect(mocks.createController).not.toHaveBeenCalled()
    expect(f.output).toContain("COMPLETED_FILL_PRIVATE_CONTROL_READY")
    await control.close()
    expect(f.queue.close).toHaveBeenCalledOnce()
  })

  it("reports one real publisher result and does not poll after publication", async () => {
    const f = setup()
    mocks.publish.mockResolvedValue(1)
    const control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
    await vi.waitFor(() => expect(f.output).toContain("COMPLETED_FILL_PRIVATE_DISPATCH_PUBLISHED"))
    expect(mocks.publish).toHaveBeenCalledOnce()
    await control.close()
  })

  it.each([["stop-first", "armed_before_grant"], ["grant-first", "ack_before_release"]] as const)(
    "binds the exact identity, order and single release for %s", async (order, phase) => {
      const f = setup(), target = identity()
      const control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
      await control.accept(`arm-completed-fill-stop ${JSON.stringify({ identity: target, order })}`)
      await vi.waitFor(() => expect(f.output).toContain(`COMPLETED_FILL_CONTROL_ARMED ${phase}`))
      expect(mocks.createController).toHaveBeenCalledWith(expect.objectContaining({ identity: target, order,
        queue: f.queue, ordinaryWorker: f.ordinaryWorker, pool: expect.any(Object), prepareInertTransport: expect.any(Function) }))
      await control.accept(`release-completed-fill-stop ${phase}`)
      await vi.waitFor(() => expect(f.output).toContain("COMPLETED_FILL_CONTROL_TERMINAL completed"))
      expect(f.controller.release).toHaveBeenCalledOnce()
      expect(f.controller.release).toHaveBeenCalledWith(phase)
      await control.accept(`release-completed-fill-stop ${phase}`)
      expect(f.output).toContain("COMPLETED_FILL_CONTROL_UNAVAILABLE")
      await control.close()
    },
  )

  it("fails closed on malformed identity, early release, and duplicate control", async () => {
    const f = setup(), control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
    await control.accept(`arm-completed-fill-stop ${JSON.stringify({ identity: { ...identity(), foreign: "hidden" }, order: "stop-first" })}`)
    expect(f.output).toContain("COMPLETED_FILL_CONTROL_UNAVAILABLE")
    expect(f.output.join(" ")).not.toContain("task-1")
    expect(mocks.createController).not.toHaveBeenCalled()
    await control.close()
  })

  it.each(["constructor", "toString"])("rejects inherited phase name %s", async order => {
    const f = setup(), control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
    await control.accept(`arm-completed-fill-stop ${JSON.stringify({ identity: identity(), order })}`)
    expect(f.output).toContain("COMPLETED_FILL_CONTROL_UNAVAILABLE")
    expect(mocks.createController).not.toHaveBeenCalled()
    await control.close()
  })

  it("joins arm construction before closing a controller created after shutdown starts", async () => {
    const f = setup()
    let finishCreate!: (value: typeof f.controller) => void
    mocks.createController.mockReturnValue(new Promise(resolve => { finishCreate = resolve }))
    const control = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: f.ordinaryWorker, say: f.say })
    const arm = control.accept(`arm-completed-fill-stop ${JSON.stringify({ identity: identity(), order: "stop-first" })}`)
    await vi.waitFor(() => expect(mocks.createController).toHaveBeenCalledOnce())
    let closeFinished = false
    const closing = control.close().then(() => { closeFinished = true })
    await Promise.resolve()
    expect(closeFinished).toBe(false)
    finishCreate(f.controller)
    await expect(arm).resolves.toBe(false)
    await expect(closing).resolves.toBeUndefined()
    expect(f.controller.shutdown).toHaveBeenCalledOnce()
    expect(f.queue.close).toHaveBeenCalledOnce()
  })

  it("rejects release before the phase and a duplicate arm", async () => {
    const early = setup(), earlyControl = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: early.ordinaryWorker, say: early.say })
    await earlyControl.accept("release-completed-fill-stop armed_before_grant")
    expect(early.output).toContain("COMPLETED_FILL_CONTROL_UNAVAILABLE")
    expect(mocks.createController).not.toHaveBeenCalled()
    await earlyControl.close()

    const duplicate = setup(), target = identity()
    const duplicateControl = await createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: duplicate.ordinaryWorker, say: duplicate.say })
    const arm = `arm-completed-fill-stop ${JSON.stringify({ identity: target, order: "stop-first" })}`
    await duplicateControl.accept(arm)
    await vi.waitFor(() => expect(duplicate.output).toContain("COMPLETED_FILL_CONTROL_ARMED armed_before_grant"))
    await duplicateControl.accept(arm)
    expect(duplicate.output).toContain("COMPLETED_FILL_CONTROL_UNAVAILABLE")
    expect(duplicate.controller.start).toHaveBeenCalledOnce()
    await duplicateControl.close()
  })

  it("does not construct control when the queue is runnable or ordinary Worker is active", async () => {
    const unpaused = setup()
    unpaused.queue.isPaused.mockResolvedValue(false)
    await expect(createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: unpaused.ordinaryWorker, say: unpaused.say }))
      .rejects.toThrow("completed_fill_control_guard_failed")
    expect(mocks.publish).not.toHaveBeenCalled()
    const active = setup()
    active.ordinaryWorker.isRunning.mockReturnValue(true)
    await expect(createCompletedFillControl({ pool: { connect: vi.fn() }, ordinaryWorker: active.ordinaryWorker, say: active.say }))
      .rejects.toThrow("completed_fill_control_guard_failed")
    expect(mocks.createController).not.toHaveBeenCalled()
  })
})

function transportFixture(url = "https://boards.greenhouse.io/example-reviewed-submit/jobs/1") {
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame })
  const frame = Object.freeze({ main: true })
  const request = Object.freeze({ url: () => url, method: () => "POST", isNavigationRequest: () => true, frame: () => frame })
  const route = { request: () => request, continue: vi.fn(async () => undefined), abort: vi.fn(async () => undefined) }
  const adapter = createNativeCompletedFillTransport(page, { url: "https://boards.greenhouse.io/example-reviewed-submit/jobs/1", method: "POST" },
    "123e4567-e89b-42d3-a456-426614174000")
  return { page, request, route, adapter }
}

describe("native completed Fill receiver transport", () => {
  it("continues only the exact main-frame POST and observes the exact receiver receipt", async () => {
    const f = transportFixture(), token = "123e4567-e89b-42d3-a456-426614174000"
    const handle = await f.adapter!.prepareHeld(f.request, token, f.route)
    expect(handle).not.toBeNull()
    await expect(handle!.continue(new AbortController().signal)).resolves.toEqual({ status: "started", attemptToken: token })
    expect(f.route.continue).toHaveBeenCalledOnce()
    const response = { request: () => f.request, url: () => f.request.url(), status: () => 200,
      text: async () => "<!doctype html><title>Application received</title>" }
    f.page.emit("response", response)
    await expect(f.adapter!.observeReceipt(new AbortController().signal)).resolves.toEqual({ status: "received", attemptToken: token })
    f.page.emit("requestfinished", f.request)
    await expect(handle!.close()).resolves.toBe("closed")
  })

  it("aborts an uncontinued exact route and rejects a different destination or request", async () => {
    const f = transportFixture(), handle = await f.adapter!.prepareHeld(f.request, "123e4567-e89b-42d3-a456-426614174000", f.route)
    await expect(handle!.close()).resolves.toBe("closed")
    expect(f.route.abort).toHaveBeenCalledOnce()
    expect(f.route.continue).not.toHaveBeenCalled()
    expect(createNativeCompletedFillTransport(f.page, { url: "https://boards.greenhouse.io/elsewhere", method: "POST" }, "123e4567-e89b-42d3-a456-426614174000"))
      .toBeNull()
    const wrong = transportFixture("https://boards.greenhouse.io/example/jobs/1")
    await expect(wrong.adapter!.prepareHeld(wrong.request, "123e4567-e89b-42d3-a456-426614174000", wrong.route)).resolves.toBeNull()
  })

  it("waits for terminal network state and rejects an unverified response body", async () => {
    const f = transportFixture(), handle = await f.adapter!.prepareHeld(f.request, "123e4567-e89b-42d3-a456-426614174000", f.route)
    await handle!.continue(new AbortController().signal)
    const closing = handle!.close()
    await expect(Promise.race([closing.then(() => "done"), Promise.resolve("pending")])).resolves.toBe("pending")
    f.page.emit("response", { request: () => f.request, url: () => f.request.url(), status: () => 200, text: async () => "other" })
    await expect(f.adapter!.observeReceipt(new AbortController().signal)).resolves.toBeUndefined()
    f.page.emit("requestfailed", f.request)
    await expect(closing).resolves.toBe("closed")
  })
})
