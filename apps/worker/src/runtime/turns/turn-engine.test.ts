import { describe, expect, it, vi } from "vitest"
import type { ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"

import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import { TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID, TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION } from "../context/task-graph-objective-progress.js"
import { RootAbortController } from "../interrupt/registry.js"
import { TurnLeaseError } from "./lease.js"
import { createToolRouterExecutor, TurnEngine } from "./turn-engine.js"
import { toRepositoryJson, type TurnEngineEvent, type TurnEngineOptions, type TurnEngineStore } from "./turn-engine-types.js"
import { steeringMarkerIdempotencyKey, type SteeringMarkerPayload } from "../context/steering-marker.js"

const lease = {
  turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1", userId: "user-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-09-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-09-01T00:10:00.000Z"),
}
const now = new Date("2026-09-01T00:01:00.000Z")

function profile() {
  return {
    provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false,
    supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: true,
    supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
    maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
  }
}

function fakeStore() {
  const events: Array<{ id: string; type: string; causationId: string | null; itemId: string | null; payload: unknown }> = []
  const batches: string[][] = []
  const items: Array<{ id: string; type: string; phase: string | null; status: string; revision: number }> = []
  const steps: Array<{ id: string; status: string; errorCode: string | null }> = []
  const value: TurnEngineStore = {
    startStep: async ({ stepId, ordinal }) => { steps.push({ id: stepId, status: "streaming", errorCode: null }); return { id: stepId, ordinal } },
    updateStep: async ({ stepId, status, errorCode }) => { const step = steps.find((entry) => entry.id === stepId)!; step.status = status; step.errorCode = errorCode },
    createItem: async ({ itemId, type, phase, status }) => { items.push({ id: itemId, type, phase, status, revision: 0 }); return { id: itemId, revision: 0 } },
    updateItem: async ({ itemId, expectedRevision, status }) => { const item = items.find((entry) => entry.id === itemId)!; expect(item.revision).toBe(expectedRevision); item.revision += 1; item.status = status; return { id: itemId, revision: item.revision } },
    appendEvent: async ({ id, type, causationId, itemId, payload }) => { events.push({ id, type, causationId, itemId, payload }); return { id } },
    appendEvents: async inputs => { batches.push(inputs.map(input => input.id)); for (const input of inputs) events.push({ id: input.id, type: input.type, causationId: input.causationId, itemId: input.itemId, payload: input.payload }); return inputs.map(input => ({ id: input.id })) },
    recordFinalResponse: vi.fn(async input => {
      if (!input.terminal) return
      items.push({ id: input.terminal.finalItemId, type: "agent_message", phase: "final_answer", status: "completed", revision: 1 })
      const cause = events.at(-1)?.id ?? null
      const finalEvents: TurnEngineEvent[] = [
        { id: "final-started", type: "item.started", itemId: input.terminal.finalItemId, correlationId: "step", causationId: cause, payload: {} },
        { id: "final-completed", type: "item.completed", itemId: input.terminal.finalItemId, correlationId: input.terminal.finalItemId, causationId: "final-started", payload: {} },
        { id: "turn-completed", type: "turn.completed", itemId: input.terminal.finalItemId, correlationId: "step", causationId: "final-completed", payload: {} },
      ]
      events.push(...finalEvents.map(event => ({ id: event.id, type: event.type, causationId: event.causationId, itemId: event.itemId, payload: event.payload })))
      return { status: "completed" as const, finalItemId: input.terminal.finalItemId, events: finalEvents }
    }),
  }
  return { value, events, batches, items, steps }
}

function contextBuilder(seen: StepContextSnapshot[]) {
  return {
    build: async (request: Parameters<NonNullable<TurnEngineOptions["contextBuilder"]["build"]>>[0]): Promise<StepContext> => {
      seen.push(request.snapshot)
      const blocks: StepContext["blocks"] = [
        { id: "system", layer: "system", role: "instruction", trust: "system", source: "harness", content: { rule: "safe" } },
        { id: "goal", layer: "goal", role: "data", trust: "external_untrusted", source: "turn_goal", content: "Find jobs" },
        ...request.snapshot.toolObservations.map((observation) => ({ id: observation.id, layer: "tool_observation" as const, role: "data" as const, trust: "external_untrusted" as const, source: "tool_or_subagent", content: toRepositoryJson(observation.content) })),
      ]
      return { schemaVersion: "agent-harness.v2", sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, inputThroughSequence: 1n, consumedInputIds: seen.length === 1 ? ["steer-1"] : ["steer-1"], blocks, canonicalJson: JSON.stringify(blocks) }
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasOnlyStringArgument(input: unknown, key: string): boolean {
  return isRecord(input) && Object.keys(input).length === 1 && Object.hasOwn(input, key) && typeof input[key] === "string" && input[key].length > 0
}

function validateFixtureToolArguments(toolName: string, input: unknown): boolean | string {
  if (toolName === "jobs.search" && hasOnlyStringArgument(input, "location")) return true
  if (toolName === "jobs.get" && hasOnlyStringArgument(input, "jobId")) return true
  return "Tool arguments failed fixture schema validation"
}

function baseOptions(overrides: Partial<TurnEngineOptions> = {}) {
  const fake = fakeStore()
  const snapshots: StepContextSnapshot[] = []
  let modelCall = 0
  const requests: Array<{ messages: readonly { role: string; content: readonly unknown[] }[] }> = []
  const model: ModelAdapter = {
    id: "fixture-model",
    profile: profile(),
    async *stream(request) {
      modelCall += 1
      requests.push(request as unknown as { messages: readonly { role: string; content: readonly unknown[] }[] })
      const scripted: ModelStreamEvent[] = modelCall === 1
        ? [{ type: "reasoning_summary_delta", text: "Search" }, { type: "text_delta", text: "Searching jobs" }, { type: "tool_call_completed", callId: "call-1", name: "jobs.search", arguments: { location: "Dublin" } }, { type: "completed", finishReason: "tool_calls" }]
        : modelCall === 2
          ? [{ type: "text_delta", text: "Inspecting a result" }, { type: "tool_call_completed", callId: "call-2", name: "jobs.get", arguments: { jobId: "job-1" } }, { type: "completed", finishReason: "tool_calls" }]
          : [{ type: "text_delta", text: "The role is a strong match." }, { type: "completed", finishReason: "stop" }]
      for (const event of scripted) yield event
    },
  }
  const options: TurnEngineOptions = {
    lease, rootTaskId: "root-1", scope: { userId: "user-1" }, goal: "Find jobs", snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: contextBuilder(snapshots), store: fake.value, model, tools: [{ name: "jobs.search", version: "1" }, { name: "jobs.get", version: "1" }],
    executeTool: async ({ call }) => ({ id: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status: "completed" as const, output: call.toolName === "jobs.search" ? { jobs: [{ id: "job-1" }] } : { job: { id: "job-1", role: "Engineer" } }, errorCode: null }),
    validateToolArguments: validateFixtureToolArguments,
    now: () => now, maxSteps: 5,
    idFactory: (() => { let id = 0; return (prefix: string) => `${prefix}:${++id}` })(),
    ...overrides,
  }
  return { options, fake, snapshots, requests }
}

describe("TurnEngine", () => {
  it("forwards the runtime-owned task identity into context building", async () => {
    const fixture = baseOptions()
    const seen: string[] = []
    const options: TurnEngineOptions = {
      ...fixture.options,
      contextBuilder: {
        build: async (request: Parameters<TurnEngineOptions["contextBuilder"]["build"]>[0]) => {
        seen.push(request.taskId ?? "")
        return contextBuilder([]).build(request)
      },
      },
    }
    await expect(new TurnEngine(options).run()).resolves.toMatchObject({ status: "completed" })
    expect(seen[0]).toBe("root-1")
  })

  it("forwards the objective revision callback through the bound context builder", async () => {
    const fixture = baseOptions()
    const objectiveProgressGoalRevision = vi.fn(() => "a".repeat(64))
    const options: TurnEngineOptions = {
      ...fixture.options,
      contextBuilder: { ...fixture.options.contextBuilder, objectiveProgressGoalRevision },
    }

    await expect(new TurnEngine(options).run()).resolves.toMatchObject({ status: "completed" })

    expect(objectiveProgressGoalRevision).toHaveBeenCalled()
    expect(fixture.fake.events.find(event => event.type === "cognitive.agenda")?.payload).toMatchObject({
      schemaVersion: "agent-harness.cognitive-agenda-receipt.v2", goalRevision: "a".repeat(64),
    })
  })

  it("does not expose or grant an external-write tool capability from a reported-passed delta", async () => {
    const fixture = baseOptions(), digest = "b".repeat(64), baseBuilder = fixture.options.contextBuilder
    const model = fixture.options.model
    const requestedToolNames: string[][] = []
    const executeTool = vi.fn(fixture.options.executeTool)
    let buildCount = 0
    const contextBuilder: TurnEngineOptions["contextBuilder"] & { objectiveProgressGoalRevision: () => string } = {
      ...baseBuilder, objectiveProgressGoalRevision: () => digest,
      build: async (request: Parameters<NonNullable<TurnEngineOptions["contextBuilder"]["build"]>>[0]) => {
        const context = await baseBuilder.build(request), revision = ++buildCount
        const progress: { schemaVersion: typeof TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION; advisory: true; revision: number;
          requirements: Array<{ id: string; kind: "candidate_count_gte"; minimum: number; status: "active" | "reported_passed" }> } = {
          schemaVersion: TASK_GRAPH_OBJECTIVE_PROGRESS_SCHEMA_VERSION, advisory: true, revision,
          requirements: [{ id: "candidate-count", kind: "candidate_count_gte", minimum: 1, status: revision === 1 ? "active" : "reported_passed" }],
        }
        const observation: StepContext["blocks"][number] = { id: `observation:${TASK_GRAPH_OBJECTIVE_PROGRESS_OBSERVATION_ID}`,
          layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent", content: progress }
        return { ...context, taskGraphRevision: revision, blocks: [...context.blocks, observation] }
      },
    }
    const options: TurnEngineOptions = {
      ...fixture.options, contextBuilder, executeTool,
      model: { ...model, async *stream(request) {
        requestedToolNames.push(request.tools.flatMap(tool => isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []))
        yield* model.stream(request)
      } },
    }

    await expect(new TurnEngine(options).run()).resolves.toMatchObject({ status: "completed" })

    const frameText = fixture.requests[1]?.messages
      .flatMap(message => message.content.flatMap(part => isRecord(part) && typeof part.text === "string" ? [part.text] : []))
      .find(text => text.startsWith("[harness request context trust=UNTRUSTED_DATA source=cognitive_action_agenda]")) ?? ""
    const parsedProjection: unknown = JSON.parse(frameText.slice(frameText.indexOf("\n") + 1))
    const projection = isRecord(parsedProjection) ? parsedProjection : undefined
    const parsedProgressDelta = projection?.progressDelta
    const progressDelta = isRecord(parsedProgressDelta) ? parsedProgressDelta : undefined
    expect(progressDelta).toMatchObject({ availability: "available", requirements: [{ afterStatus: "reported_passed" }] })
    expect(requestedToolNames.flat()).not.toContain("applications.submit")
    expect(executeTool.mock.calls.map(([input]) => input.call.toolName)).toEqual(["jobs.search", "jobs.get"])
    expect(fixture.fake.events.some(event => /approval|authorization/i.test(event.type))).toBe(false)
  })

  it("keeps claim identity at ordinal zero and forwards a separate root context identity on every Step", async () => {
    const fixture = baseOptions({ rootInputId: "root-input" })
    const seen: Array<Parameters<TurnEngineOptions["contextBuilder"]["build"]>[0]> = []
    const options: TurnEngineOptions = {
      ...fixture.options,
      contextBuilder: { build: async request => { seen.push(request); return contextBuilder([]).build(request) } },
    }
    await new TurnEngine(options).run()
    expect(seen.map(request => request.rootInputId)).toEqual(["root-input", undefined, undefined])
    expect(seen.map(request => request.rootContextInputId)).toEqual(["root-input", "root-input", "root-input"])
  })

  it("forwards the active steering marker through the bound context builder", async () => {
    const fixture = baseOptions()
    const marker: SteeringMarkerPayload = {
      schemaVersion: "agent-harness.steering-marker.v1", kind: "observed", status: "observed", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
      stepId: "old-step", inputId: "steer-1", idempotencyKey: steeringMarkerIdempotencyKey("session-1", "turn-1", "steer-1"), obligationId: "steering:steer-1", goalRevision: 1, planRevision: null, acceptedSequence: "2",
    }
    const seen: Array<Parameters<TurnEngineOptions["contextBuilder"]["build"]>[0]> = []
    const options: TurnEngineOptions = {
      ...fixture.options, steeringMarkerState: { active: [marker] },
      contextBuilder: { build: async request => { seen.push(request); return contextBuilder([]).build(request) } },
    }
    await new TurnEngine(options).run()
    expect(seen[0]).toMatchObject({ taskId: "root-1", steeringMarkerState: { active: [marker] } })
  })

  it("runs a durable 3-step loop, feeds tool results into context, and emits one final", async () => {
    const fixture = baseOptions()
    const result = await new TurnEngine(fixture.options).run()
    expect(result).toMatchObject({ status: "completed", stepCount: 3, toolCallCount: 2 })
    expect(fixture.fake.steps.map((step) => step.status)).toEqual(["completed", "completed", "completed"])
    expect(fixture.fake.events.filter((event) => event.type === "turn.completed")).toHaveLength(1)
    expect(fixture.fake.items.filter((item) => item.type === "agent_message" && item.phase === "final_answer")).toHaveLength(1)
    expect(fixture.fake.items.filter((item) => item.type === "reasoning_summary")).toHaveLength(0)
    expect(fixture.requests[1].messages.flatMap((message) => message.content).some((part) => JSON.stringify(part).includes("jobs.search"))).toBe(true)
    expect(fixture.requests[2].messages.flatMap((message) => message.content).some((part) => JSON.stringify(part).includes("jobs.get"))).toBe(true)
    expect(fixture.fake.events.slice(1).every((event, index) => event.causationId === fixture.fake.events[index].id)).toBe(true)
  })

  it("continues when the client subscriber disconnects", async () => {
    const fixture = baseOptions({ subscribe: async () => { throw new Error("SSE disconnected") } })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "completed" })
    expect(fixture.fake.events.some((event) => event.type === "turn.completed")).toBe(true)
  })

  it("stops with a typed lease error before starting another tool", async () => {
    const controller = new AbortController()
    const fixture = baseOptions({ signal: controller.signal, executeTool: async ({ call }) => { controller.abort(); return { id: call.id, toolName: call.toolName, toolVersion: "1", status: "completed" as const, output: {}, errorCode: null } } })
    await expect(new TurnEngine(fixture.options).run()).rejects.toBeInstanceOf(TurnLeaseError)
    expect(fixture.fake.events.some((event) => event.type === "turn.completed")).toBe(false)
  })

  it("returns interrupted for a root Stop and does not start another step", async () => {
    const root = new RootAbortController({ userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId })
    const fixture = baseOptions({
      signal: root.signal,
      budget: { maxToolCalls: 1 },
      executeTool: async ({ call }) => {
        root.stop("user_stop")
        return { id: call.id, toolName: call.toolName, toolVersion: "1", status: "completed" as const, output: {}, errorCode: null }
      },
    })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "interrupted", stepCount: 1, toolCallCount: 1, errorCode: "interrupt_requested" })
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.fake.steps[0].status).toBe("interrupted")
    expect(fixture.fake.items.filter((item) => item.type === "tool_call")).toMatchObject([{ status: "completed" }])
    expect(fixture.fake.items.filter((item) => item.type === "tool_result")).toMatchObject([{ status: "completed" }])
    expect(fixture.fake.events.filter((event) => event.type === "tool_call.started")).toHaveLength(1)
    expect(fixture.fake.events.filter((event) => event.type === "tool_call.completed")).toHaveLength(1)
    expect(fixture.fake.events.filter((event) => event.type === "turn.completed")).toHaveLength(0)
    expect(fixture.fake.events.filter((event) => event.type === "turn.interrupted")).toHaveLength(1)
  })

  it("fails closed when a stop response has no verifiable final", async () => {
    const fixture = baseOptions({ maxSteps: 1, model: { id: "empty", profile: profile(), async *stream() { yield { type: "completed", finishReason: "stop" } } } })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "failed", errorCode: "final_unverified" })
    expect(fixture.fake.events.filter((event) => event.type === "turn.completed")).toHaveLength(0)
  })

  it("binds ToolRouter execution to the runtime-owned tenant and actor", async () => {
    const execute = vi.fn(async (context, call) => ({ ...call, status: "completed" as const, output: { ok: true }, errorCode: null, actorRole: context.actorRole }))
    const router = { execute }
    const executor = createToolRouterExecutor(router)
    await expect(executor({ scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-1", signal: new AbortController().signal, capabilities: ["read"], call: { id: "call-1", toolName: "jobs.get", toolVersion: "1", input: { jobId: "job-1" } } })).resolves.toMatchObject({ status: "completed", actorRole: "orchestrator" })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ scope: { userId: "user-1" }, actorRole: "orchestrator", capabilities: ["read"] }), expect.objectContaining({ id: "call-1" }))
  })

  it("replays a previously completed tool call without executing it again", async () => {
    const executeTool = vi.fn(async ({ call }: Parameters<TurnEngineOptions["executeTool"]>[0]) => ({
      id: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status: "completed" as const, output: { replaySafe: true }, errorCode: null,
    }))
    const fixture = baseOptions({
      snapshot: {
        system: [], profile: [], steerHistory: [], businessRefs: [],
        toolObservations: [{ id: "tool-result:call-1", content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Dublin" }, status: "completed", output: { jobs: [{ id: "job-1" }] }, errorCode: null } }],
      },
      budget: { maxToolCalls: 2 },
      executeTool,
    })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "completed", toolCallCount: 1 })
    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(executeTool).toHaveBeenCalledWith(expect.objectContaining({ call: expect.objectContaining({ id: "call-2" }) }))
    expect(fixture.requests).toHaveLength(3)
    expect(fixture.fake.items.filter((item) => item.type === "tool_call")).toMatchObject([{ id: expect.stringContaining("call-2"), status: "completed" }])
    expect(fixture.fake.items.filter((item) => item.type === "tool_result")).toHaveLength(1)
    expect(fixture.fake.events.filter((event) => event.type === "tool_call.started")).toHaveLength(1)
    expect(fixture.fake.events.filter((event) => event.type === "tool_call.completed")).toHaveLength(1)
  })

  it("preflights nested discovery memory before replaying a recovered tool call", async () => {
    const timeline: string[] = []
    const preflight = vi.fn(async (_stepIds: readonly string[]) => { timeline.push("preflight") })
    const executeTool = vi.fn(async ({ call }: Parameters<TurnEngineOptions["executeTool"]>[0]) => {
      if (call.id === "persisted-call") timeline.push("replay")
      return { id: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status: "completed" as const, output: { replaySafe: true }, errorCode: null }
    })
    const fixture = baseOptions({
      toolCallRecovery: [{ action: "replay", stepId: "persisted-step", toolVersion: "1", call: {
        id: "persisted-call", name: "jobs.search", arguments: { location: "Dublin" },
      }, callItem: { id: "persisted-call-item", revision: 0 } }],
      executeTool,
    })
    fixture.fake.items.push({ id: "persisted-call-item", type: "tool_call", phase: null, status: "streaming", revision: 0 })
    const options: TurnEngineOptions = {
      ...fixture.options,
      contextBuilder: { ...fixture.options.contextBuilder, preflightDiscoveryPersonaMemory: preflight },
    }

    expect(options.preflightDiscoveryPersonaMemory).toBeUndefined()
    await expect(new TurnEngine(options).run()).resolves.toMatchObject({ status: "completed" })

    expect(preflight).toHaveBeenCalledWith(["persisted-step"])
    expect(timeline.slice(0, 2)).toEqual(["preflight", "replay"])
  })

  it("prefers the explicit preflight callback over the nested callback for recovered replay", async () => {
    const timeline: string[] = []
    const nestedPreflight = vi.fn(async () => { timeline.push("nested") })
    const explicitPreflight = vi.fn(async () => { timeline.push("explicit") })
    const executeTool = vi.fn(async ({ call }: Parameters<TurnEngineOptions["executeTool"]>[0]) => {
      timeline.push("replay")
      return { id: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status: "completed" as const, output: { replaySafe: true }, errorCode: null }
    })
    const fixture = baseOptions({
      toolCallRecovery: [{ action: "replay", stepId: "persisted-step", toolVersion: "1", call: {
        id: "persisted-call", name: "jobs.search", arguments: { location: "Dublin" },
      }, callItem: { id: "persisted-call-item", revision: 0 } }],
      executeTool,
    })
    fixture.fake.items.push({ id: "persisted-call-item", type: "tool_call", phase: null, status: "streaming", revision: 0 })
    const options: TurnEngineOptions = {
      ...fixture.options,
      preflightDiscoveryPersonaMemory: explicitPreflight,
      contextBuilder: { ...fixture.options.contextBuilder, preflightDiscoveryPersonaMemory: nestedPreflight },
    }

    await expect(new TurnEngine(options).run()).resolves.toMatchObject({ status: "completed" })

    expect(explicitPreflight).toHaveBeenCalledWith(["persisted-step"])
    expect(nestedPreflight).not.toHaveBeenCalled()
    expect(timeline.slice(0, 2)).toEqual(["explicit", "replay"])
  })

  it("charges replayed model calls against the tool budget without persisting duplicate calls", async () => {
    const executeTool = vi.fn()
    const fixture = baseOptions({
      snapshot: {
        system: [], profile: [], steerHistory: [], businessRefs: [],
        toolObservations: [{ id: "tool-result:call-1", content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Dublin" }, status: "completed", output: { jobs: [{ id: "job-1" }] }, errorCode: null } }],
      },
      budget: { maxToolCalls: 1 },
      executeTool,
    })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "failed", stepCount: 2, toolCallCount: 0, errorCode: "budget_exhausted" })
    expect(fixture.requests).toHaveLength(2)
    expect(executeTool).not.toHaveBeenCalled()
    expect(fixture.fake.items.filter((item) => item.type === "tool_call")).toHaveLength(0)
    expect(fixture.fake.events.some((event) => event.type === "turn.budget_exhausted")).toBe(true)
  })

  it("fails closed when a replayed call id has different arguments", async () => {
    const executeTool = vi.fn()
    const fixture = baseOptions({
      snapshot: {
        system: [], profile: [], steerHistory: [], businessRefs: [],
        toolObservations: [{ id: "tool-result:call-1", content: { toolCallId: "call-1", toolName: "jobs.search", input: { location: "Berlin" }, status: "completed", output: { jobs: [] }, errorCode: null } }],
      },
      executeTool,
    })
    await expect(new TurnEngine(fixture.options).run()).resolves.toMatchObject({ status: "failed", errorCode: "invalid_output" })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it("stops at a reserved step budget and emits a typed budget event", async () => {
    const fixture = baseOptions({ budget: { maxSteps: 1 } })
    const result = await new TurnEngine(fixture.options).run()
    expect(result).toMatchObject({ status: "failed", errorCode: "budget_exhausted", finalItemId: expect.any(String) })
    expect(fixture.fake.events.some((event) => event.type === "turn.budget_exhausted")).toBe(true)
    expect(fixture.fake.items.filter((item) => item.type === "agent_message" && item.phase === "final_answer")).toHaveLength(1)
  })

  it("does not invoke the model when a resumed finite model budget has no allowance", async () => {
    const fixture = baseOptions({
      budget: { maxInputTokens: 10 },
      resume: { nextOrdinal: 1, stepCount: 1, toolCallCount: 0, inputThroughSequence: 1n, consumedInputIds: [], usage: { inputTokens: 10, outputTokens: 0, estimatedCostUsd: 0 } },
      model: { id: "must-not-run", profile: profile(), async *stream() { throw new Error("provider invoked") } },
    })
    const result = await new TurnEngine(fixture.options).run()
    expect(result).toMatchObject({ status: "failed", errorCode: "budget_exhausted" })
    expect(fixture.requests).toHaveLength(0)
  })

  it("stops repeated no-op tool results with a reason-coded event", async () => {
    let modelCall = 0
    const fixture = baseOptions({
      model: { id: "loop", profile: profile(), async *stream() {
        modelCall += 1
        yield { type: "tool_call_completed", callId: `loop-${modelCall}`, name: "jobs.search", arguments: { location: "Dublin" } }
        yield { type: "completed", finishReason: "tool_calls" }
      } },
      maxSteps: 10,
      executeTool: async ({ call }) => ({ id: call.id, toolName: call.toolName, toolVersion: call.toolVersion, status: "completed" as const, output: { same: true }, errorCode: null }),
    })
    const result = await new TurnEngine(fixture.options).run()
    expect(result).toMatchObject({ status: "failed", errorCode: "no_progress" })
    expect(fixture.fake.events.some((event) => event.type === "turn.no_progress")).toBe(true)
  })
})
