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
type FixtureContract = {
  createMultipartRuntimeObservation(input: { expectedUserId: string; emit(line: string): void }): {
    arm(scope: unknown): boolean
    armFromCommands(commands: string[]): boolean
    wrapRuntimeFactory(
      createRuntime: (pool: unknown, options: { stateLoader: Loader; applicationFillPreparationLoader: Loader }) => Promise<FixtureRuntime>,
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
