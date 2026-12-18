import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error The Worker does not emit declarations for fixture-only ESM modules.
import { createCompletedFillStopFixtureControl, readCompletedFillWorkerFixtureEnvironment } from "./application-task-full-loop.completed-fill-control.fixture.mjs"

type Order = "stop-first" | "grant-first"
type WakeupCommand = "start-reviewed-wakeups" | "stop-reviewed-wakeups"
type StopCoordinates = Readonly<{ userId: string; sessionId: string; jobId: string; applicationTaskId: string;
  fillTurnId: string; approvalId: string; rootTaskId: string; sourceTurnId?: string }>
type CloseResult = "closed" | "uncertain"
type Environment = Readonly<{ userId: string; socketPath: string; ca: Buffer }>
type TestPool = Readonly<{ connect(): Promise<unknown> }>
type Queue = { completedFillQueue: { isPaused(): Promise<boolean> }; applyQueue: { isPaused(): Promise<boolean> };
  applyWorker: { opts: { autorun: boolean }; isRunning(): boolean } }
type WorkerFixtureControl = Readonly<{ waitForParent(input: TestParent, onWakeup: (command: WakeupCommand) => void): Promise<void>;
  close(): Promise<CloseResult> }>
type ControllerInput = Readonly<{ queue: Queue; pool: TestPool; order: Order; coordinates: StopCoordinates; socketPath: string; ca: Buffer;
  report(marker: string): void; observeMilestone(milestone: string): void }>
type Controller = Readonly<{ start(): Promise<void>; release(marker: string): boolean;
  waitForSettlement(): Promise<Readonly<{ state: string; written?: boolean }>>; close(): Promise<CloseResult> }>
const createControl = createCompletedFillStopFixtureControl as (input: { queue: Queue; pool: TestPool; environment: Environment;
  report(marker: string): void }) => Promise<WorkerFixtureControl>
const readEnvironment = readCompletedFillWorkerFixtureEnvironment as () => Promise<Environment>

const mocks = vi.hoisted(() => ({
  platform: "linux", readFile: vi.fn<(path: string) => Promise<Buffer>>(), createController: vi.fn<(input: ControllerInput) => Controller>(),
}))
vi.mock("node:process", async original => {
  const actual = await original<typeof import("node:process")>()
  return { ...actual, default: { env: process.env, get platform() { return mocks.platform } } }
})
vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile }))
vi.mock("./application-task-full-loop.completed-fill-controller.fixture.mjs", () => ({
  createGuardedCompletedFillFixtureController: mocks.createController, COMPLETED_FILL_GRANT_FIRST_ARMED: "COMPLETED_FILL_GRANT_FIRST_ARMED",
}))

const owner = "full-loop-user-control-fixture", applicationTaskId = "fixture-application", fillTurnId = "fixture-original-fill"
const coordinates: StopCoordinates = Object.freeze({ userId: owner, applicationTaskId, fillTurnId, jobId: "fixture-job",
  sessionId: "fixture-session", approvalId: `application-fill:${applicationTaskId}:${fillTurnId}`, rootTaskId: "fixture-root", sourceTurnId: "fixture-source" })
const socket = "/fixture/site.sock", caPath = "/fixture/tls-ca.pem", ca = Buffer.from("synthetic-test-ca")
const database = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const ordinaryDatabase = "postgresql://applymate_full_loop_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const privateDatabase = "postgresql://applymate_full_loop_completed_worker:fixture-only@127.0.0.1:5432/applymate_agent_brain_ci"
const redis = "redis://127.0.0.1:6379/15"
const env = {
  CI: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
  AGENT_RUNTIME_PG_TEST_URL: database, DATABASE_URL: ordinaryDatabase,
  COMPLETED_FILL_ORDINARY_WORKER_DATABASE_URL: ordinaryDatabase, COMPLETED_FILL_PRIVATE_WORKER_DATABASE_URL: privateDatabase,
  ENABLE_COMPLETED_FILL_PRIVATE_WORKER: "1", RLS_RUNTIME_MODE: "on", RLS_CANDIDATE_ROLE: "applymate_candidate",
  AGENT_TURN_REDIS_TEST_DISPOSABLE: "true",
  RUN_AGENT_TURN_REDIS_INTEGRATION: "1", AGENT_TURN_REDIS_TEST_URL: redis, REDIS_URL: redis,
  APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true", CLOAK_PROXY_URL: "http://127.0.0.1:9443",
  CLOAKBROWSER_AUTO_UPDATE: "false", APPLICATION_TASK_FULL_LOOP_USER_ID: owner, APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: socket,
  APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: "/fixture/bridge.sock", PGAPPNAME: "test-completed-fill-worker",
  AGENT_TEST_TLS_CERT_PATH: "/fixture/cert", AGENT_TEST_TLS_KEY_PATH: "/fixture/tls-key", AGENT_TEST_TLS_CA_PATH: caPath,
}
const armedStop = "COMPLETED_FILL_STOP_FIRST_ARMED", armedGrant = "COMPLETED_FILL_GRANT_FIRST_ARMED"
const heldAck = "COMPLETED_FILL_GRANT_FIRST_ACK_HELD", readyMarker = "COMPLETED_FILL_CONTROLLER_READY"
const abortMarker = "COMPLETED_FILL_CONTROLLER_ABORTED"
const settledMarker = (state: string) => "COMPLETED_FILL_STOP_SETTLED " + state
const arm = (order: Order, scope: StopCoordinates = coordinates) => "arm-completed-fill-stop " + JSON.stringify({ order, coordinates: scope })
const release = (marker: string) => "release-completed-fill-stop " + marker

class TestParent extends EventEmitter {
  readonly pause = vi.fn()
  readableEnded = false
  destroyed = false
  readonly destroy = vi.fn(() => {
    this.destroyed = true
    this.emit("close")
  })
  send(...lines: string[]) { this.emit("data", lines.join("\n") + "\n") }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function guardedQueue() {
  return { completedFillQueue: { isPaused: vi.fn(async () => false) }, applyQueue: { isPaused: vi.fn(async () => true) },
    applyWorker: { opts: { autorun: false }, isRunning: vi.fn(() => false), run: vi.fn() } }
}

function fixturePool(): TestPool { return { connect: vi.fn(async () => ({})) } }

const ownedControls: WorkerFixtureControl[] = []

async function fixture() {
  const queue = guardedQueue(), pool = fixturePool(), parent = new TestParent(), wakeups = vi.fn<(command: WakeupCommand) => void>()
  const ready = deferred<void>(), aborted = deferred<void>(), terminal = deferred<string>()
  const settlement = deferred<{ state: string; written?: boolean }>()
  const controller = { start: vi.fn(async (): Promise<void> => undefined), release: vi.fn((_marker: string) => true),
    waitForSettlement: vi.fn(() => settlement.promise),
    close: vi.fn(async (): Promise<CloseResult> => { settlement.resolve({ state: "unavailable" }); return "closed" }) }
  mocks.createController.mockReturnValue(controller)
  const report = vi.fn((marker: string) => {
    if (marker === readyMarker) ready.resolve(undefined)
    if (marker === abortMarker) aborted.resolve(undefined)
    if (marker.startsWith("COMPLETED_FILL_STOP_SETTLED ")) terminal.resolve(marker)
  })
  const control = await createControl({ queue, pool, environment: await readEnvironment(), report })
  ownedControls.push(control)
  const parentTerminated = control.waitForParent(parent, wakeups)
  const fromController = (marker: string) => mocks.createController.mock.calls[0]![0].report(marker)
  const observeMilestone = (milestone: string) => mocks.createController.mock.calls[0]![0].observeMilestone(milestone)
  return { queue, pool, control, parent, wakeups, parentTerminated, controller, settlement, report, ready, aborted, terminal, fromController, observeMilestone }
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  mocks.platform = "linux"
  mocks.readFile.mockReset().mockResolvedValue(ca)
  mocks.createController.mockReset()
})
afterEach(async () => {
  await Promise.all(ownedControls.splice(0).map(control => control.close()))
  vi.unstubAllEnvs()
})

describe("protected completed Fill Worker mode", () => {
  it("forwards only allowlisted route-boundary markers from the Worker controller", async () => {
    const test = await fixture()
    test.parent.send(arm("stop-first"))
    await test.ready.promise
    test.fromController("COMPLETED_FILL_ROUTE_BOUNDARY route_arm_accepted")
    test.fromController("COMPLETED_FILL_ROUTE_BOUNDARY untrusted route details")
    expect(test.report.mock.calls).toEqual([
      [readyMarker], ["COMPLETED_FILL_ROUTE_BOUNDARY route_arm_accepted"],
    ])
  })

  it("uses the protected parent CA and the existing synthetic receiver suffix", async () => {
    await expect(readEnvironment()).resolves.toEqual({ userId: owner, socketPath: `${socket}.rs`, ca })
    expect(mocks.readFile).toHaveBeenCalledExactlyOnceWith(caPath)
  })

  it.each([["CI", "false"], ["DATABASE_URL", "postgresql://localhost/wrong"], ["REDIS_URL", "redis://127.0.0.1:6379/14"],
    ["AGENT_RUNTIME_PG_TEST_REQUIRED", "false"], ["RUN_AGENT_TURN_REDIS_INTEGRATION", "0"],
    ["APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "false"], ["CLOAKBROWSER_AUTO_UPDATE", "true"],
    ["AGENT_TEST_TLS_KEY_PATH", ""], ["PGAPPNAME", ""], ["PGAPPNAME", "a".repeat(64)],
    ["APPLICATION_TASK_FULL_LOOP_SOCKET_PATH", "relative.sock"], ["APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH", `${socket}.rs`],
    ["APPLICATION_TASK_FULL_LOOP_USER_ID", "foreign-user"]] as const)("requires the protected %s setting", async (name, value) => {
    vi.stubEnv(name, value)
    await expect(readEnvironment()).rejects.toThrow(abortMarker)
    expect(mocks.readFile).not.toHaveBeenCalled()
  })

  it("contains unreadable CA failures and refuses platforms outside the protected fixture", async () => {
    mocks.platform = "win32"
    await expect(readEnvironment()).rejects.toThrow(abortMarker)
    mocks.platform = "linux"
    mocks.readFile.mockRejectedValueOnce(new Error("private file details"))
    await expect(readEnvironment()).rejects.toThrow(abortMarker)
    expect(mocks.readFile).toHaveBeenCalledOnce()
  })

  it.each(["active on entry", "unpaused", "active after pause check", "autorun enabled"] as const)("refuses an unsafe initial queue with %s", async fault => {
    const queue = guardedQueue(), report = vi.fn<(marker: string) => void>()
    if (fault === "active on entry") queue.applyWorker.isRunning.mockReturnValue(true)
    if (fault === "unpaused") queue.applyQueue.isPaused.mockResolvedValue(false)
    if (fault === "active after pause check") queue.applyWorker.isRunning.mockReturnValueOnce(false).mockReturnValueOnce(true)
    if (fault === "autorun enabled") queue.applyWorker.opts.autorun = true
    await expect(createControl({ queue, pool: fixturePool(), environment: await readEnvironment(), report })).rejects.toThrow(abortMarker)
    expect(mocks.createController).not.toHaveBeenCalled()
    expect(queue.applyWorker.run).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })
})

describe("bounded one-shot controller commands on the parent pipe", () => {
  it.each(["stop-first", "grant-first"] as const)("reports and releases the exact %s phase order once", async order => {
    const test = await fixture(), { parent, controller } = test
    parent.send("start-reviewed-wakeups", "start-reviewed-multipart-apply", release(armedStop), release(armedGrant))
    const command = arm(order)
    parent.emit("data", command.slice(0, 17))
    expect(mocks.createController).not.toHaveBeenCalled()
    parent.emit("data", command.slice(17) + "\r\n")
    await test.ready.promise
    expect(mocks.createController).toHaveBeenCalledExactlyOnceWith({ order, coordinates, queue: test.queue, pool: test.pool, ca,
      socketPath: `${socket}.rs`, report: expect.any(Function), observeMilestone: expect.any(Function) })
    expect(Object.isFrozen(mocks.createController.mock.calls[0]![0].coordinates)).toBe(true)
    expect(controller.start).toHaveBeenCalledOnce()
    expect(controller.release).not.toHaveBeenCalled()
    expect(test.queue.applyWorker.run).not.toHaveBeenCalled()
    expect(test.report.mock.calls).toEqual([[readyMarker]])
    expect(test.wakeups.mock.calls).toEqual([["start-reviewed-wakeups"]])

    parent.send(arm(order), release(heldAck), release(armedStop), "stop-reviewed-wakeups")
    test.fromController("private-path-or-identity")
    test.fromController(heldAck)
    expect(test.report.mock.calls).toEqual([[readyMarker]])
    const phases = order === "stop-first" ? [armedStop] : [armedGrant, heldAck]
    for (const phase of phases) {
      test.fromController(phase)
      test.fromController(phase)
      expect(test.report).toHaveBeenLastCalledWith(phase)
      parent.send(release(`${phase} suffix`), release(phase), release(phase))
    }
    expect(controller.release.mock.calls).toEqual(phases.map(phase => [phase]))
    expect(test.wakeups).toHaveBeenLastCalledWith("stop-reviewed-wakeups")
    const state = order === "stop-first" ? "stopped" : "submitted"
    test.settlement.resolve({ state, written: true })
    await expect(test.terminal.promise).resolves.toBe(settledMarker(state))
    parent.send(arm(order), release(phases.at(-1)!))
    expect(controller.release).toHaveBeenCalledTimes(phases.length)
    expect(mocks.createController).toHaveBeenCalledOnce()
    parent.send("shutdown", "start-reviewed-wakeups")
    await test.parentTerminated
    expect(test.wakeups).toHaveBeenCalledTimes(2)
    expect(parent.listenerCount("data")).toBe(0)
    await expect(test.control.close()).resolves.toBe("closed")
    expect(controller.close).toHaveBeenCalledOnce()
    expect(test.report.mock.calls).toEqual([[readyMarker], ...phases.map(phase => [phase]), [settledMarker(state)]])
  })

  it("forwards a bounded closed milestone trace without granting release authority", async () => {
    const test = await fixture()
    test.parent.send(arm("stop-first"))
    await test.ready.promise
    const stages = ["claim_confirmed", "binding_and_queue_checked", "materials_loaded", "policy_allowed",
      "context_ready", "browser_entered", "transport_ready", "reservation_confirmed", "arm_committed"]
    const marker = (stage: string) => `COMPLETED_FILL_WORKER_MILESTONE ${stage}`
    test.fromController(marker("claim_confirmed"))
    test.observeMilestone("private data")
    for (const stage of [...stages, "claim_confirmed", "materials_loaded"]) test.observeMilestone(stage)
    test.parent.send(release(armedStop))
    expect(test.controller.release).not.toHaveBeenCalled()
    test.settlement.resolve({ state: "submission_uncertain", written: true })
    await test.terminal.promise
    test.observeMilestone("arm_committed")
    expect(test.report.mock.calls.flat()).toEqual([readyMarker, ...stages.map(marker),
      marker("claim_confirmed"), settledMarker("submission_uncertain")])
  })

  it("relays at most two allowlisted request and attachment observations without granting release", async () => {
    const test = await fixture()
    test.parent.send(arm("stop-first"))
    await test.ready.promise

    test.observeMilestone("private data")
    test.fromController("COMPLETED_FILL_REQUEST_OBSERVATION arm_attempted")
    test.fromController("REVIEWED_MULTIPART_CAPTURE private data")
    for (const stage of ["request_seen_without_arm", "arm_attempted", "no_matching_request"]) test.observeMilestone(stage)
    for (const status of ["attachment_unavailable", "length_mismatch", "bound"]) {
      test.fromController(`REVIEWED_MULTIPART_CAPTURE ${status}`)
    }
    test.parent.send(release(armedStop))
    expect(test.controller.release).not.toHaveBeenCalled()
    test.settlement.resolve({ state: "submission_uncertain", written: true })
    await test.terminal.promise
    test.observeMilestone("no_matching_request")
    test.fromController("REVIEWED_MULTIPART_CAPTURE attachment_mismatch")
    expect(test.report.mock.calls.flat()).toEqual([readyMarker,
      "COMPLETED_FILL_REQUEST_OBSERVATION request_seen_without_arm", "COMPLETED_FILL_REQUEST_OBSERVATION arm_attempted",
      "REVIEWED_MULTIPART_CAPTURE attachment_unavailable", "REVIEWED_MULTIPART_CAPTURE length_mismatch",
      settledMarker("submission_uncertain")])
    await expect(test.control.close()).resolves.toBe("closed")
  })

  it("discards malformed, foreign, duplicated, extended and oversized commands before selecting the intent", async () => {
    const test = await fixture(), { parent } = test
    const send = (value: unknown) => parent.send("arm-completed-fill-stop " + JSON.stringify(value))
    send({ order: ["grant-first"], coordinates })
    send({ order: "stop-first", coordinates, auth: "foreign" })
    send({ order: "stop-first", coordinates: { ...coordinates, userId: "full-loop-user-other" } })
    send({ order: "stop-first", coordinates: { ...coordinates, approvalId: "wrong-approval" } })
    send({ order: "stop-first", coordinates: { ...coordinates, sourceTurnId: fillTurnId } })
    send({ order: "stop-first", coordinates: { ...coordinates, route: "/synthetic-extra" } })
    parent.send("arm-completed-fill-stop not-json", arm("stop-first").replace('"order":', '"order":"stop-first","order":'))
    parent.emit("data", "x".repeat(4096))
    parent.emit("data", arm("stop-first") + "\n")
    parent.send(arm("grant-first"))
    await test.ready.promise
    expect(mocks.createController).toHaveBeenCalledOnce()
    expect(mocks.createController.mock.calls[0]![0].order).toBe("grant-first")
  })

  it("reports a fixed startup abort and closes the failed controller once", async () => {
    const test = await fixture()
    test.controller.start.mockRejectedValueOnce(new Error("private startup failure"))
    test.parent.send(arm("stop-first"))
    await test.aborted.promise
    test.parent.send(arm("grant-first"), release(armedStop), "shutdown")
    await test.parentTerminated
    await expect(test.control.close()).resolves.toBe("closed")
    expect(test.controller.release).not.toHaveBeenCalled()
    expect(test.controller.waitForSettlement).not.toHaveBeenCalled()
    expect(test.controller.close).toHaveBeenCalledOnce()
    expect(test.report.mock.calls).toEqual([[abortMarker]])
  })

  it.each(["parent EOF", "shutdown command"] as const)("joins controller cleanup after %s", async termination => {
    const test = await fixture(), { parent, control } = test
    const closeEntered = deferred<void>(), drained = deferred<void>()
    const total = vi.fn()
    test.controller.close.mockImplementationOnce(async () => {
      closeEntered.resolve(undefined)
      await drained.promise
      test.settlement.resolve({ state: "submission_uncertain" })
      return "closed"
    })
    parent.send(arm("grant-first"))
    await test.ready.promise
    test.fromController(armedGrant)
    if (termination === "parent EOF") parent.emit("end")
    else parent.send("shutdown")
    await test.parentTerminated
    expect(parent.destroy).toHaveBeenCalledTimes(termination === "shutdown command" ? 1 : 0)
    const closing = control.close()
    void closing.then(total)
    try {
      await closeEntered.promise
      expect(total).not.toHaveBeenCalled()
      expect(parent.listenerCount("data")).toBe(0)
      expect(parent.listenerCount("end")).toBe(0)
      expect(control.close()).toBe(closing)
      parent.send(release(armedGrant))
      expect(test.controller.release).not.toHaveBeenCalled()
    } finally { drained.resolve(undefined) }
    await expect(closing).resolves.toBe("closed")
    expect(test.controller.close).toHaveBeenCalledOnce()
    expect(test.report.mock.calls).toEqual([[readyMarker], [armedGrant], [abortMarker]])
  })

  it("waits for the owned input close and ignores commands following explicit shutdown", async () => {
    const { parent, parentTerminated, control, wakeups } = await fixture()
    parent.destroy.mockImplementationOnce(() => { parent.destroyed = true })
    parent.send("shutdown", "start-reviewed-wakeups", "shutdown")
    await parentTerminated

    const joined = vi.fn()
    const closing = control.close()
    void closing.then(joined)
    expect(parent.destroy).toHaveBeenCalledOnce()
    expect(parent.listenerCount("data")).toBe(0)
    expect(wakeups).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(joined).not.toHaveBeenCalled()
    parent.emit("close")
    await expect(closing).resolves.toBe("closed")
    expect(parent.listenerCount("close")).toBe(0)
    expect(parent.listenerCount("error")).toBe(0)
  })

  it.each(["destroy throws", "stream error", "close unconfirmed"] as const)(
    "reports one fixed close failure while joining the controller when %s", async failure => {
      vi.useFakeTimers()
      try {
        const { parent, parentTerminated, control, ready, controller, report } = await fixture()
        parent.destroy.mockImplementationOnce(() => {
          if (failure === "destroy throws") throw new Error("private input failure")
          parent.destroyed = true
          if (failure === "stream error") {
            parent.emit("error", new Error("private input failure"))
            parent.emit("close")
          }
        })
        parent.send(arm("stop-first"))
        await ready.promise
        parent.send("shutdown")
        await parentTerminated

        const closing = control.close()
        if (failure === "close unconfirmed") await vi.advanceTimersByTimeAsync(1_000)
        await expect(closing).resolves.toBe("uncertain")
        expect(controller.close).toHaveBeenCalledOnce()
        expect(report.mock.calls).toEqual([[readyMarker], [abortMarker]])
        if (failure === "close unconfirmed") parent.emit("close")
        expect(parent.listenerCount("error")).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each(["EOF", "input error", "explicit control close"] as const)("leaves stdin ownership unchanged on %s", async termination => {
    const { parent, parentTerminated, control } = await fixture()
    if (termination === "EOF") parent.emit("end")
    else if (termination === "input error") parent.emit("error", new Error("fixture input ended"))
    else void control.close()
    await parentTerminated
    await expect(control.close()).resolves.toBe("closed")
    expect(parent.destroy).not.toHaveBeenCalled()
    expect(parent.listenerCount("data")).toBe(0)
  })

  it("contains an invalid settlement and uncertain close using only fixed output", async () => {
    const test = await fixture()
    test.controller.close.mockResolvedValueOnce("uncertain")
    test.parent.send(arm("stop-first"))
    await test.ready.promise
    test.settlement.resolve({ state: "untrusted outcome details" })
    await test.aborted.promise
    await expect(test.control.close()).resolves.toBe("uncertain")
    expect(test.report.mock.calls).toEqual([[readyMarker], [abortMarker]])
  })
})

async function waitForPipeProbe<T>(result: Promise<T>, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(description)), 2_500) }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

it("joins a real Worker child while its parent's stdin pipe stays open", async () => {
  const moduleUrl = new URL("./application-task-full-loop.completed-fill-control.fixture.mjs", import.meta.url).href
  const probe = [
    "import { createCompletedFillStopFixtureControl } from " + JSON.stringify(moduleUrl),
    "const applyWorker = { opts: { autorun: false }, isRunning: () => false, close: () => new Promise(resolve => setImmediate(resolve)) }",
    "const queue = { applyWorker, applyQueue: { isPaused: async () => true }, completedFillQueue: { isPaused: async () => false } }",
    "const pool = { connect: async () => { throw new Error('fixture pool must not be used') } }",
    "const control = await createCompletedFillStopFixtureControl({ queue, pool, environment: {}, report: () => {} })",
    'process.stdin.setEncoding("utf8")',
    "const stopped = control.waitForParent(process.stdin, () => {})",
    'process.stdout.write("PIPE_READY\\n")',
    "await stopped",
    "const result = await control.close()",
    "await applyWorker.close()",
    'const clean = result === "closed" && process.stdin.destroyed',
    'process.stdout.write(clean ? "WORKER_JOINED\\n" : "WORKER_CLOSE_UNCONFIRMED\\n")',
    "if (!clean) process.exitCode = 1",
  ].join("\n")
  const child = spawn(process.execPath, ["--input-type=module", "-e", probe], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  })
  let output = "", stderr = ""
  const ready = deferred<void>()
  child.stdout.setEncoding("utf8").on("data", chunk => {
    output += String(chunk)
    if (output.includes("PIPE_READY\n")) ready.resolve(undefined)
  })
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += String(chunk) })
  child.stdin.on("error", () => undefined)
  child.once("error", () => ready.resolve(undefined))
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  try {
    await waitForPipeProbe(Promise.race([ready.promise, closed]), "The Worker pipe probe did not become ready")
    expect(output).toBe("PIPE_READY\n")
    child.stdin.write("shutdown\n")
    expect(child.stdin.writableEnded).toBe(false)
    await expect(waitForPipeProbe(closed, "The Worker stayed alive after shutdown")).resolves.toEqual({ code: 0, signal: null })
    expect(output).toBe("PIPE_READY\nWORKER_JOINED\n")
    expect(stderr).toBe("")
    expect(child.stdin.writableEnded).toBe(false)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await closed
    }
  }
}, 7_000)
