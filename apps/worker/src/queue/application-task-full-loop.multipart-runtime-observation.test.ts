import { describe, expect, it, vi } from "vitest"
import { APPROVED_FILL_RESUME_MODEL_GUIDANCE } from "../runtime/application-fill-resume-admission.js"

const scope = { userId: "fixture-user", sessionId: "fixture-session", fillTurnId: "fixture-turn",
  applicationTaskId: "fixture-application", rootTaskId: "fixture-root", approvalId: "fixture-approval" }
const lease = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId, ownerId: "fixture-owner", leaseVersion: 7 }
const sourceState = async (...args: unknown[]): Promise<unknown> => args
type Loader = (pool: unknown, scopedLease: typeof lease, ...args: unknown[]) => Promise<unknown>
type ModelEvent = { readonly type: string; readonly name?: string; readonly [key: string]: unknown }
type ModelRuntime = { readonly adapter: { stream(request: { tools?: readonly unknown[] }): AsyncIterable<ModelEvent> } }
type ModelFactory = (input: { userId: string; state: unknown }) => ModelRuntime | Promise<ModelRuntime>
type FixtureModelSupport = {
  fixtureModel(input?: { beforeFinalResponse?: (request: unknown) => void | Promise<void> }): {
    adapter: { stream(request: unknown): AsyncIterable<ModelEvent> }
  }
}
type RuntimeOptions = { stateLoader: Loader; applicationFillPreparationLoader: Loader; modelRuntimeFactory?: ModelFactory }
type FixtureRuntime = { execute(input: { lease: typeof lease }): Promise<unknown> }
type FixtureContract = {
  createMultipartRuntimeObservation(input: { expectedUserId: string; emit(line: string): void }): {
    arm(scope: unknown): boolean
    armFromCommands(commands: string[]): boolean
    wrapRuntimeFactory(
      createRuntime: (pool: unknown, options: RuntimeOptions) => Promise<FixtureRuntime>,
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
  it.each([
    ["AbortError", "runtime_abort_error"], ["TimeoutError", "runtime_timeout_error"],
    ["TypeError", "runtime_type_error"], ["RangeError", "runtime_range_error"],
    ["ReferenceError", "runtime_reference_error"], ["SyntaxError", "runtime_syntax_error"],
    ["ConnectionError", "runtime_connection_error"], ["MaxRetriesPerRequestError", "runtime_redis_retry_error"],
    ["ReplyError", "runtime_redis_reply_error"], ["Error", "runtime_error"],
  ] as const)("projects only the closed runtime error name %s", async (name, category) => {
    const emit = vi.fn(), failure = Object.assign(new Error("private error body and identity"), { name })
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(`"category":"${category}"`))
    expect(JSON.stringify(emit.mock.calls)).not.toContain(failure.message)
  })

  it("keeps unknown error class names private", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("private body"), { name: "PrivateSensitiveError" })
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('"category":"unknown"'))
    expect(JSON.stringify(emit.mock.calls)).not.toContain("PrivateSensitiveError")
  })

  it("projects the closed provider-unavailable code without its message", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("private provider detail"), { code: "provider_unavailable" })
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('"category":"provider_unavailable"'))
    expect(JSON.stringify(emit.mock.calls)).not.toContain(failure.message)
  })

  it("projects the closed session-pause code without its message", async () => {
    const emit = vi.fn(), failure = Object.assign(new Error("private pause detail"), { code: "session_pause_requested" })
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('"category":"session_pause_requested"'))
    expect(JSON.stringify(emit.mock.calls)).not.toContain(failure.message)
  })

  it.each([
    "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output", "budget_exhausted",
    "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed", "discovery_memory_overflow",
  ])("projects only the closed canonical error code %s", async code => {
    const emit = vi.fn(), failure = Object.assign(new Error("private error body and identity"), { code })
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining(`"category":"${code}"`))
    expect(JSON.stringify(emit.mock.calls)).not.toContain(failure.message)
  })

  it.each([
    "final_unverified", "step_limit", "model_incomplete", "persistence_conflict", "invalid_output", "budget_exhausted",
    "no_progress", "evidence_missing", "evidence_conflict", "business_precondition_failed", "discovery_memory_overflow",
  ])("does not infer canonical code %s from a message alone", async message => {
    const emit = vi.fn(), failure = new Error(message)
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => { throw failure } }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('"category":"unknown"'))
  })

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
    const emit = vi.fn(), result = { status: "failed", errorCode: "persistence_conflict", privateDetail: "do not project" }
    const observe = await createObservation(emit)
    const runtime = await observe.wrapRuntimeFactory(async () => ({ execute: async () => result }), sourceState, sourceState)("pool", {})
    expect(observe.arm(scope)).toBe(true)
    await expect(runtime.execute({ lease })).resolves.toBe(result)
    expect(emit).toHaveBeenCalledWith(expect.stringContaining('{"phase":"canonical_execute","outcome":"returned_failure","category":"persistence_conflict"}'))
    expect(JSON.stringify(emit.mock.calls)).not.toContain("do not project")

    const unrecognizedEmit = vi.fn()
    const unrecognizedObserver = await createObservation(unrecognizedEmit)
    const unrecognizedResult = { status: "failed", errorCode: "private_provider_detail", privateDetail: "secret" }
    const unrecognizedRuntime = await unrecognizedObserver.wrapRuntimeFactory(
      async () => ({ execute: async () => unrecognizedResult }), sourceState, sourceState)("pool", {})
    expect(unrecognizedObserver.arm(scope)).toBe(true)
    await expect(unrecognizedRuntime.execute({ lease })).resolves.toBe(unrecognizedResult)
    expect(unrecognizedEmit).toHaveBeenCalledWith(expect.stringContaining('"category":"unknown"'))
    expect(JSON.stringify(unrecognizedEmit.mock.calls)).not.toContain("private_provider_detail")
    expect(JSON.stringify(unrecognizedEmit.mock.calls)).not.toContain("secret")
    const unknownEmit = vi.fn(), unknown = Object.assign(new Error("private message, stack, and identity"), { name: "PrivateSensitiveError" })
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

  it.each([
    ["agent.plan", false, "plan_unadvertised"], ["agent.plan", true, "plan_advertised"],
    ["agent.wait", false, "wait_unadvertised"], ["agent.wait", true, "wait_advertised"],
  ] as const)("records the exact resumed %s advertisement state without changing the stream", async (name, advertised, category) => {
    const emit = vi.fn(), observe = await createObservation(emit), failure = new Error("private model stream failure")
    expect(observe.arm(scope)).toBe(true)
    const call: ModelEvent = { type: "tool_call_completed", callId: "private-call", name, arguments: { secret: "private-arguments" } }
    const seen: ModelEvent[] = []
    const originalFactory = vi.fn<ModelFactory>(() => ({ adapter: { async *stream() { yield call; throw failure } } }))
    const exactState = { scope: { userId: scope.userId }, rootTaskId: scope.rootTaskId }
    const createRuntime = async (_pool: unknown, options: RuntimeOptions): Promise<FixtureRuntime> => ({
      execute: async ({ lease: scopedLease }) => {
        const state = await options.stateLoader("pool", scopedLease)
        await options.applicationFillPreparationLoader("pool", scopedLease)
        const model = await options.modelRuntimeFactory?.({ userId: scope.userId, state })
        if (!model) throw new Error("model_factory_missing")
        const tools = advertised ? [{ name }] : [{ name: "agent.list" }]
        for await (const event of model.adapter.stream({ tools })) seen.push(event)
      },
    })
    const runtime = await observe.wrapRuntimeFactory(createRuntime, async () => exactState,
      async () => ({ resumeOnly: true }))(
      "pool", { modelRuntimeFactory: originalFactory },
    )

    await expect(runtime.execute({ lease })).rejects.toBe(failure)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(call)
    expect(originalFactory).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith(`REVIEWED_MULTIPART_RUNTIME_OBSERVATION ${JSON.stringify({
      phase: "model_step", outcome: "tool_call", category,
    })}`)
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private-call")
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private-arguments")
  })

  it("does not observe an unbound Root or a non-resume Fill preparation", async () => {
    for (const [rootTaskId, preparation] of [["other-root", { resumeOnly: true }],
      [scope.rootTaskId, { available: true }]] as const) {
      const emit = vi.fn(), observe = await createObservation(emit)
      expect(observe.arm(scope)).toBe(true)
      const runtime = await observe.wrapRuntimeFactory(async (_pool, options) => ({
        execute: async ({ lease: scopedLease }) => {
          const state = await options.stateLoader("pool", scopedLease)
          await options.applicationFillPreparationLoader("pool", scopedLease)
          const model = await options.modelRuntimeFactory?.({ userId: scope.userId, state })
          if (!model) throw new Error("model_factory_missing")
          for await (const _event of model.adapter.stream({ tools: [] })) { /* Drain without observing a foreign target. */ }
        },
      }), async () => ({ scope: { userId: scope.userId }, rootTaskId }), async () => preparation)(
        "pool", { modelRuntimeFactory: () => ({ adapter: { async *stream() {
          yield { type: "tool_call_completed", name: "agent.wait" }
        } } }) },
      )
      await runtime.execute({ lease })
      expect(emit).not.toHaveBeenCalled()
    }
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
