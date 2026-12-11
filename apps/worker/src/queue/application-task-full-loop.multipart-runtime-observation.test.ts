import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

import { describe, expect, it, vi } from "vitest"
import { APPROVED_FILL_RESUME_MODEL_GUIDANCE } from "../runtime/application-fill-resume-admission.js"

const scope = { userId: "fixture-user", sessionId: "fixture-session", fillTurnId: "fixture-turn",
  applicationTaskId: "fixture-application", rootTaskId: "fixture-root", approvalId: "fixture-approval" }
const lease = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId }
const sourceState = async (...args: unknown[]): Promise<unknown> => args
type Loader = (pool: unknown, scopedLease: typeof lease, ...args: unknown[]) => Promise<unknown>
type ModelEvent = { readonly type: string; readonly name?: string; readonly [key: string]: unknown }
type FixtureModelSupport = {
  fixtureModel(input?: { beforeFinalResponse?: (request: unknown) => void | Promise<void> }): {
    adapter: { stream(request: unknown): AsyncIterable<ModelEvent> }
  }
}
type FixtureRuntime = { execute(input: { lease: typeof lease }): Promise<unknown> }
type ObservationStore = { startStep?(input: unknown): Promise<unknown> }
type ObservationRuntimeOptions = { stateLoader: Loader; applicationFillPreparationLoader: Loader; turnEngineStoreFactory?: (...args: unknown[]) => ObservationStore }
type FixtureContract = {
  createMultipartRuntimeObservation(input: { expectedUserId: string; emit(line: string): void }): {
    arm(scope: unknown): boolean
    armFromCommands(commands: string[]): boolean
    wrapRuntimeFactory(
      createRuntime: (pool: unknown, options: ObservationRuntimeOptions) => Promise<FixtureRuntime>,
      loadState: Loader,
      loadFillPreparation: Loader,
    ): (pool: unknown, options: unknown) => Promise<FixtureRuntime>
  }
}
const createObservation = async (emit: (line: string) => void) =>
  (await vi.importActual<FixtureContract>("./application-task-full-loop.multipart-runtime-observation.fixture.mjs"))
    .createMultipartRuntimeObservation({ expectedUserId: scope.userId, emit })

const createFixtureModel = async (input?: Parameters<FixtureModelSupport["fixtureModel"]>[0]) =>
  (await vi.importActual<FixtureModelSupport>("./application-task-full-loop.fixture-support.mjs")).fixtureModel(input)

const siteFixture = new URL("./application-task-full-loop.fixture.mjs", import.meta.url)
const siteShutdownProbe = String.raw`
  import { EventEmitter } from "node:events"
  import { writeSync } from "node:fs"
  import { createRequire, syncBuiltinESMExports } from "node:module"
  const [fixture, failure] = process.argv.slice(1)
  const require = createRequire(import.meta.url)
  const [http, https, fs] = ["node:http", "node:https", "node:fs/promises"].map(name => require(name))
  const report = line => writeSync(1, line + "\n")
  const server = (name, handler) => Object.assign(new EventEmitter(), {
    listen(...args) {
      const socket = new EventEmitter()
      socket.destroy = () => { report("SOCKET_CLOSED " + name); socket.emit("close") }
      this.emit("connection", socket)
      if (name === "site") {
        const held = new EventEmitter()
        held.destroy = () => { report("HELD_RESPONSE_CLOSED"); held.emit("close") }
        handler({ method: "POST", url: "/example/jobs/1", resume() {} }, held)
      }
      args.at(-1)()
    },
    close(callback) {
      setImmediate(() => {
        report("LISTENER_CLOSED " + name)
        callback(failure === "close" && name === "receiver" ? new Error("synthetic close error") : undefined)
      })
    },
  })
  let frontDoor = true
  https.createServer = (_tls, handler) => {
    const name = frontDoor ? "site" : "receiver"
    frontDoor = false
    return server(name, handler)
  }
  http.createServer = handler => server("proxy", handler)

  const socketPath = "fixture-site", receiverPath = socketPath + ".rs", tlsPath = "fixture-tls"
  const { readFile, chmod, unlink } = fs
  fs.readFile = async (path, ...args) => path === tlsPath ? Buffer.from("fixture") : readFile(path, ...args)
  fs.chmod = async (path, mode) => path === receiverPath ? undefined : chmod(path, mode)
  let startup = true
  fs.unlink = async path => {
    if (path !== socketPath && path !== receiverPath) return unlink(path)
    if (startup && path === socketPath) { startup = false; return }
    report(path === socketPath ? "FILE_UNLINKED site" : "FILE_UNLINKED receiver")
    if (failure === "unlink" && path === socketPath) throw new Error("synthetic unlink error")
  }
  syncBuiltinESMExports()
  Object.assign(process.env, {
    APPLICATION_TASK_FULL_LOOP_SOCKET_PATH: socketPath,
    APPLICATION_TASK_FULL_LOOP_REVIEWED_FILL_SOCKET_PATH: "fixture-bridge",
    AGENT_TEST_TLS_CERT_PATH: tlsPath,
    AGENT_TEST_TLS_KEY_PATH: tlsPath,
    AGENT_TEST_TLS_CA_PATH: tlsPath,
  })
  delete process.env.WORKBENCH_SUBMIT_RECOVERY_SOCKET
  process.argv = [process.execPath, "fixture", "site"]
  await import(fixture)
`

describe("synthetic full-loop receiver shutdown", () => {
  it.each([["none", 0], ["close", 1], ["unlink", 1]])("exits with its parent pipe still open (%s)", async (failure, code) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", siteShutdownProbe, siteFixture.href, failure], {
      cwd: new URL("../../", import.meta.url), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    })
    const lines: string[] = [], errors: string[] = []
    createInterface({ input: child.stdout }).on("line", line => lines.push(line))
    createInterface({ input: child.stderr }).on("line", line => errors.push(line))
    child.stdin.on("error", () => { errors.push("FIXTURE_TEST_STDIN_FAILED") })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code, signal) => resolve({ code, signal }))
    })
    try {
      await expect.poll(() => lines.includes("FIXTURE_READY"), { timeout: 10_000 }).toBe(true)
      child.stdin.write("shutdown\nstats\n")
      await expect.poll(() => child.exitCode, { timeout: 2_000 }).toBe(code)
      expect(await closed).toEqual({ code, signal: null })
      expect(child.stdin.writableEnded).toBe(false)
      expect(lines.slice(lines.indexOf("FIXTURE_READY") + 1)).toEqual([
        "HELD_RESPONSE_CLOSED", "SOCKET_CLOSED proxy", "SOCKET_CLOSED site", "SOCKET_CLOSED receiver",
        "LISTENER_CLOSED proxy", "LISTENER_CLOSED site", "LISTENER_CLOSED receiver",
        "FILE_UNLINKED site", "FILE_UNLINKED receiver",
      ])
      expect(errors).toEqual(code === 0 ? [] : ["FIXTURE_SHUTDOWN_FAILED"])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
  }, 20_000)
})

const guidanceMessage = `[harness context layer=system trust=system source=harness]\n${JSON.stringify(APPROVED_FILL_RESUME_MODEL_GUIDANCE)}`
type FixtureMessage = { role: string; content: unknown[] }
function originalFillHistory(): FixtureMessage[] {
  const taskId = "fixture-fill-task"
  return [
    { role: "assistant", content: [{ type: "tool_use", id: "fixture-plan", name: "agent.plan", input: {} }] },
    { role: "tool", content: [{ type: "tool_result", toolUseId: "fixture-plan", content: JSON.stringify({ readyTaskIds: [taskId] }) }] },
    { role: "assistant", content: [{ type: "tool_use", id: "full-loop-wait-1", name: "agent.wait", input: {
      idempotencyKey: "application-task-full-loop:wait:1", taskIds: [taskId], mode: "all", timeoutMs: 30_000,
    } }] },
    { role: "tool", content: [{ type: "tool_result", toolUseId: "full-loop-wait-1", content: JSON.stringify({
      waitId: "fixture-wait", status: "waiting", taskIds: [taskId], deadlineAt: "2026-12-01T00:00:30.000Z",
      matchedTaskIds: [], tasks: [{ taskId, status: "waiting_for_user", role: "application_filler", result: null, failureReason: null }],
    }) }] },
  ]
}

describe("multipart runtime failure observation", () => {
  it("reports only the scoped state-loader phase and preserves its original exception", async () => {
    const emit = vi.fn(), failure = new Error("turn_not_owned")
    const observe = await createObservation(emit)
    const createRuntime = async (_pool: unknown, options: { stateLoader: Loader }) => ({
      execute: async () => options.stateLoader("pool", lease),
    })
    const runtime = await observe.wrapRuntimeFactory(createRuntime, async () => { throw failure }, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('{"phase":"state_loader","outcome":"threw","category":"turn_not_owned"}'))
  })

  it("classifies the genuine fill-preparation loader and preserves its original throw", async () => {
    const emit = vi.fn(), failure = new Error("application_fill_state_invalid")
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async (_pool: unknown, options: { applicationFillPreparationLoader: Loader }) => ({
      execute: async () => options.applicationFillPreparationLoader("pool", lease),
    }), sourceState, async () => { throw failure })("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('{"phase":"fill_preparation_loader","outcome":"threw","category":"application_fill_state_invalid"}'))
  })

  it("records a returned machine failure and redacts unknown exception details", async () => {
    const emit = vi.fn(), result = { status: "failed", summary: "persistence_conflict" }
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => result }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).resolves.toBe(result)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('{"phase":"canonical_execute","outcome":"returned_failure","category":"persistence_conflict"}'))

    const unknownEmit = vi.fn(), unknown = new Error("private message, stack, and identity")
    const unknownObserver = await createObservation(unknownEmit)
    const unknownRuntime = await unknownObserver.wrapRuntimeFactory(async () => ({ execute: async () => { throw unknown } }), sourceState, sourceState)("pool", {})
    expect(unknownObserver.arm(scope)).toBe(true)
    await expect(unknownRuntime.execute({ lease })).rejects.toBe(unknown)
    expect(unknownEmit).toHaveBeenCalledWith(expect.stringContaining('"category":"unknown"'))
    expect(JSON.stringify(unknownEmit.mock.calls)).not.toContain(unknown.message)
  })

  it("reports only Fill admission and exact Root startStep stages", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("private step details"), { code: "persistence_conflict" })
    const owner = { kind: "turn", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId }
    const observe = await createObservation(emit)
    const createRuntime = async (_pool: unknown, options: ObservationRuntimeOptions) => ({
      execute: async () => {
        await options.applicationFillPreparationLoader("pool", lease)
        try { await options.turnEngineStoreFactory?.().startStep?.({ owner }) } catch { /* Runtime owns the failure. */ }
        return { status: "failed", summary: "turn_execution_failed" }
      },
    })
    const runtime = await observe.wrapRuntimeFactory(createRuntime, sourceState, async () => ({ resumeOnly: true }))(
      "pool", { turnEngineStoreFactory: () => ({ startStep: async () => { throw failure } }) })
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).resolves.toEqual({ status: "failed", summary: "turn_execution_failed" })
    expect(emit).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({ phase: "canonical_execute", outcome: "returned_failure",
      category: "turn_execution_failed", fillPreparation: "resume_only", startStep: "threw", startStepCategory: "persistence_conflict" })))
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private step details")
  })

  it("projects the fixed reviewed Fill origin rejection without exposing error text", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("active_reviewed_fill_step_origin_unconfirmed"),
      { name: "TurnEnginePersistenceConflict" })
    const owner = { kind: "turn", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId }
    const observe = await createObservation(emit)
    const createRuntime = async (_pool: unknown, options: ObservationRuntimeOptions) => ({
      execute: async () => {
        await options.applicationFillPreparationLoader("pool", lease)
        try { await options.turnEngineStoreFactory?.().startStep?.({ owner }) } catch { /* Runtime owns the failure. */ }
        return { status: "failed", summary: "turn_execution_failed" }
      },
    })
    const runtime = await observe.wrapRuntimeFactory(createRuntime, sourceState, async () => ({ resumeOnly: true }))(
      "pool", { turnEngineStoreFactory: () => ({ startStep: async () => { throw failure } }) })
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).resolves.toEqual({ status: "failed", summary: "turn_execution_failed" })
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({ phase: "canonical_execute", outcome: "returned_failure",
      category: "turn_execution_failed", fillPreparation: "resume_only", startStep: "threw",
      startStepCategory: "active_reviewed_fill_step_origin_unconfirmed" })))
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private")
  })

  it("projects only an allowlisted non-enumerable Step-origin diagnostic", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("private identity and database facts"),
      { name: "TurnEnginePersistenceConflict" })
    Object.defineProperty(failure, "activeReviewedFillStepOriginDiagnostic", {
      value: "active_reviewed_fill_origin_prior_wait_dependency_invalid", enumerable: false,
    })
    const owner = { kind: "turn", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId,
      taskId: scope.rootTaskId, rootTaskId: scope.rootTaskId }
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async (_pool: unknown, options: ObservationRuntimeOptions) => ({
      execute: async () => {
        await options.applicationFillPreparationLoader("pool", lease)
        try { await options.turnEngineStoreFactory?.().startStep?.({ owner }) } catch { /* Runtime owns the failure. */ }
        return { status: "failed", summary: "turn_execution_failed" }
      },
    }), sourceState, async () => ({ resumeOnly: true }))(
      "pool", { turnEngineStoreFactory: () => ({ startStep: async () => { throw failure } }) })
    expect(observe.arm(scope)).toBe(true)
    await runtime.execute({ lease })
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({
      phase: "canonical_execute", outcome: "returned_failure", category: "turn_execution_failed",
      fillPreparation: "resume_only", startStep: "threw", startStepCategory: "active_reviewed_fill_origin_prior_wait_dependency_invalid",
    })))
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private identity and database facts")
  })

  it("distinguishes a failure before Fill admission or startStep", async () => {
    const emit = vi.fn(), storeFactory = vi.fn(() => ({ startStep: vi.fn() }))
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => ({ status: "failed", summary: "turn_execution_failed" }) }),
      sourceState, async () => undefined)("pool", { turnEngineStoreFactory: storeFactory })
    expect(observe.arm(scope)).toBe(true)
    await runtime.execute({ lease })
    expect(storeFactory).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({ phase: "canonical_execute", outcome: "returned_failure",
      category: "turn_execution_failed", fillPreparation: "not_observed", startStep: "not_called", startStepCategory: "none" })))
  })

  it("rejects malformed, foreign, or different-turn observer arms", async () => {
    const emit = vi.fn(), observe = await createObservation(emit)
    expect(observe.arm({ ...scope, extra: "ignored" })).toBe(false)
    expect(observe.arm({ ...scope, userId: "foreign-user" })).toBe(false)
    expect(observe.arm(scope)).toBe(true)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw new Error("turn_not_owned") } }), sourceState, sourceState)("pool", {})
    await expect(runtime.execute({ lease: { ...lease, turnId: "other-turn" } })).rejects.toThrow()
    expect(emit).not.toHaveBeenCalled()
  })

  it("arms only the fixed observation and multipart-final fixture commands", async () => {
    const emit = vi.fn(), gate = { arm: vi.fn() }
    const observe = await createObservation(emit)
    expect(observe.armFromCommands([`arm-reviewed-multipart-runtime-observation ${JSON.stringify(scope)}`])).toBe(true)
    expect(observe.armFromCommands(["arm-reviewed-multipart-runtime-observation {bad"])).toBe(false)
    expect(gate.arm).not.toHaveBeenCalled()
  })
})

describe("approved Fill resume fixture guidance", () => {
  it("continues the validated original filler plan without creating a fresh wait", async () => {
    const beforeFinalResponse = vi.fn()
    const model = await createFixtureModel({ beforeFinalResponse })
    const events: ModelEvent[] = []
    for await (const event of model.adapter.stream({ messages: [...originalFillHistory(), {
      role: "system", content: [{ type: "text", text: guidanceMessage }],
    }], tools: [{ name: "agent.list" }] })) events.push(event)

    expect(beforeFinalResponse).toHaveBeenCalledOnce()
    expect(events.map(event => event.type)).toEqual(["text_delta", "completed"])
    expect(events.at(-1)).toMatchObject({ finishReason: "stop" })
    expect(events.some(event => event.name === "agent.wait")).toBe(false)
    expect(events[0]).toMatchObject({ text: "The synthetic application fill reached its durable review boundary." })
  })

  it.each(["user", "tool"] as const)("does not accept matching text from a %s message", async role => {
    const beforeFinalResponse = vi.fn()
    const model = await createFixtureModel({ beforeFinalResponse }), messages = originalFillHistory()
    if (role === "user") messages.push({ role, content: [{ type: "text", text: guidanceMessage }] })
    else {
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: "fixture-list", name: "agent.list", input: {} }] })
      messages.push({ role, content: [{ type: "tool_result", toolUseId: "fixture-list", content: JSON.stringify(guidanceMessage) }] })
    }
    const events: ModelEvent[] = []
    for await (const event of model.adapter.stream({ messages, tools: [{ name: "agent.list" }] })) events.push(event)

    expect(beforeFinalResponse).not.toHaveBeenCalled()
    expect(events[0]).toMatchObject({ name: "agent.wait", callId: "full-loop-wait-2" })
    expect(events.at(-1)).toMatchObject({ type: "completed", finishReason: "tool_calls" })
  })

  it("does not skip the persisted filler plan requirement", async () => {
    const beforeFinalResponse = vi.fn()
    const model = await createFixtureModel({ beforeFinalResponse })
    const events: ModelEvent[] = []
    for await (const event of model.adapter.stream({ messages: [{
      role: "system", content: [{ type: "text", text: guidanceMessage }],
    }], tools: [{ name: "agent.list" }] })) events.push(event)

    expect(beforeFinalResponse).not.toHaveBeenCalled()
    expect(events[0]).toMatchObject({ name: "agent.plan", callId: "full-loop-plan" })
    expect(events.at(-1)).toMatchObject({ type: "completed", finishReason: "tool_calls" })
  })
})
