import { beforeEach, describe, expect, it, vi } from "vitest"
import { Type } from "@sinclair/typebox"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import type { BudgetReservation } from "../budget.js"

const effect = vi.hoisted(() => ({ close: vi.fn(), isFence: vi.fn() }))
vi.mock("./turn-orphan-model-effect-close.js", () => ({ closeOrphanModelEffectForStep: effect.close, isOrphanModelEffectFence: effect.isFence }))
import { runTurnExecutionModelStep } from "./turn-execution-model-step.js"
import type { TurnExecutionOptions } from "./turn-execution-types.js"

describe("admitted Root model step projection", () => {
  beforeEach(() => { effect.close.mockReset().mockResolvedValue(undefined); effect.isFence.mockReset().mockReturnValue(false) })
  it("records completed usage once and exposes only a safe plan-rejection result", async () => {
    const secret = "malformed-plan-argument-secret"
    const usage = { inputTokens: 23, outputTokens: 13, estimatedCostUsd: 0.031 }
    const events: Array<{ type: string; payload: unknown }> = []
    const timeline: string[] = []
    const append = vi.fn(async (type: string, _correlationId: string, _itemId: string | null, payload: unknown) => {
      events.push({ type, payload }); timeline.push(type); return `${type}-event`
    })
    const updateStep = vi.fn(async input => { timeline.push(`step:${input.status}`) })
    const settle = vi.fn(() => { timeline.push("budget:settle") })
    const model: ModelAdapter = {
      id: "fixture", profile: { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true,
        streaming: true, continuationCursor: true, supportsParallelTools: true, supportsStreamingToolArgs: true,
        supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
        supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "unknown" },
      async *stream() {
        yield { type: "tool_call_completed", callId: "call-plan", name: "agent.plan", arguments: { secret } }
        yield { type: "usage", ...usage }
        yield { type: "continuation", continuation: { cursor: "drop-this-cursor" } }
        yield { type: "completed", finishReason: "tool_calls" }
      },
    }
    const request: HarnessModelRequest = { schemaVersion: "agent-harness.v2", provider: "fixture", model: "fixture-model",
      messages: [{ role: "user", content: [{ type: "text", text: "read current graph" }] }],
      tools: [{ name: "agent.plan", inputSchema: Type.Object({ valid: Type.Boolean() }, { additionalProperties: false }) }],
      capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: true },
      signal: new AbortController().signal, metadata: { sessionId: "s", turnId: "t", stepId: "step", taskId: "root", userId: "u", featureId: "agent-harness.turn", traceId: "t:step" } }
    const identity = { kind: "turn", taskId: "root", rootTaskId: "root" }
    const options = { identity, store: { updateStep }, model, validateToolArguments: () => "invalid" } as unknown as TurnExecutionOptions
    const writer = { append }
    effect.close.mockImplementationOnce(async () => { timeline.push("authority:closed") })
    const output = await runTurnExecutionModelStep({ options, writer, stepId: "step", request,
      reservation: { settle } as unknown as BudgetReservation, classifyRootPlanSchemaRejection: true,
      now: new Date("2026-11-23T15:00:00Z"), onUsageAccepted: vi.fn(() => { timeline.push("usage:accepted") }) })

    expect(output).toMatchObject({ toolCalls: [], text: "", reasoningSummary: "", continuation: null, usage, planSchemaRejection: "invalid_arguments" })
    expect(settle).toHaveBeenCalledOnce()
    expect(settle).toHaveBeenCalledWith(usage)
    expect(events.map(event => event.type)).toEqual(["model.started", "model.completed", "model.usage"])
    expect(timeline).toEqual(["model.started", "authority:closed", "step:streaming", "model.completed", "budget:settle", "usage:accepted", "model.usage"])
    expect(effect.close).toHaveBeenCalledExactlyOnceWith(writer, "step")
    expect(updateStep).toHaveBeenCalledWith({ identity, stepId: "step", status: "streaming", finishReason: "tool_calls", errorCode: null,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estimatedCostUsd: usage.estimatedCostUsd, now: new Date("2026-11-23T15:00:00Z") })
    expect(events[1]?.payload).toMatchObject({ toolCallCount: 0 })
    expect(events[2]?.payload).toMatchObject({ usage })
    expect(JSON.stringify({ output, events })).not.toContain(secret)
    expect(JSON.stringify({ output, events })).not.toContain("drop-this-cursor")
  })

  it("keeps the accounting checkpoint open when durable usage publication fails", async () => {
    const usage = { inputTokens: 5, outputTokens: 3, estimatedCostUsd: 0.004 }
    const updateStep = vi.fn(async () => undefined)
    const persistedEvents: string[] = []
    const append = vi.fn(async (type: string) => {
      if (type === "model.usage") throw new Error("usage write failed")
      persistedEvents.push(type)
      return `${type}-event`
    })
    const model: ModelAdapter = {
      id: "fixture", profile: { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true,
        streaming: true, continuationCursor: true, supportsParallelTools: true, supportsStreamingToolArgs: true,
        supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
        supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "unknown" },
      async *stream() {
        yield { type: "tool_call_completed", callId: "call-plan", name: "agent.plan", arguments: { malformed: true } }
        yield { type: "usage", ...usage }
        yield { type: "completed", finishReason: "tool_calls" }
      },
    }
    const identity = { kind: "turn", taskId: "root", rootTaskId: "root" }
    const options = { identity, store: { updateStep }, model, validateToolArguments: () => "invalid" } as unknown as TurnExecutionOptions
    await expect(runTurnExecutionModelStep({ options, writer: { append }, stepId: "step", request: {
      schemaVersion: "agent-harness.v2", provider: "fixture", model: "fixture-model", messages: [],
      tools: [{ name: "agent.plan", inputSchema: Type.Object({ valid: Type.Boolean() }, { additionalProperties: false }) }],
      capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: true },
      signal: new AbortController().signal, metadata: { sessionId: "s", turnId: "t", stepId: "step", taskId: "root", userId: "u", featureId: "agent-harness.turn", traceId: "t:step" },
    }, reservation: { settle: vi.fn() } as unknown as BudgetReservation, classifyRootPlanSchemaRejection: true,
    now: new Date("2026-11-23T15:00:00Z"), onUsageAccepted: vi.fn() })).rejects.toThrow("usage write failed")

    expect(updateStep).toHaveBeenCalledTimes(1)
    expect(updateStep).toHaveBeenCalledWith(expect.objectContaining({ status: "streaming", finishReason: "tool_calls", errorCode: null,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estimatedCostUsd: usage.estimatedCostUsd }))
    expect(append.mock.calls.map(([type]) => type)).toEqual(["model.started", "model.completed", "model.usage"])
    expect(persistedEvents).toEqual(["model.started", "model.completed"])
  })

  function modelFixture(kind: "text" | "schema" | "provider-error") {
    const timeline: string[] = [], failure = new Error("provider error")
    const append = vi.fn(async (type: string) => { timeline.push(type); return `${type}-event` })
    const updateStep = vi.fn(async () => { timeline.push("checkpoint") })
    const settle = vi.fn(() => { timeline.push("settle") })
    const model: ModelAdapter = { id: "fixture", profile: { provider: "fixture", model: "fixture-model", nativeTools: true,
      structuredOutput: true, streaming: true, continuationCursor: true, supportsParallelTools: true, supportsStreamingToolArgs: true,
      supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
      supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "unknown" },
      async *stream() {
        timeline.push("provider")
        if (kind === "provider-error") throw failure
        if (kind === "schema") yield { type: "tool_call_completed", callId: "call-plan", name: "agent.plan", arguments: { bad: true } }
        else yield { type: "text_delta", text: "answer" }
        yield { type: "completed", finishReason: kind === "schema" ? "tool_calls" : "stop" }
      } }
    const request: HarnessModelRequest = { schemaVersion: "agent-harness.v2", provider: "fixture", model: "fixture-model", messages: [],
      tools: [{ name: "agent.plan", inputSchema: Type.Object({ valid: Type.Boolean() }, { additionalProperties: false }) }],
      capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: true },
      signal: new AbortController().signal, metadata: { sessionId: "s", turnId: "t", stepId: "step", taskId: "root", userId: "u", featureId: "agent-harness.turn", traceId: "t:step" } }
    const options = { identity: { kind: "turn", taskId: "root", rootTaskId: "root" }, store: { updateStep }, model,
      validateToolArguments: () => "invalid" } as unknown as TurnExecutionOptions
    const writer = { append }
    const invoke = () => runTurnExecutionModelStep({ options, writer, stepId: "step", request,
      reservation: { settle } as unknown as BudgetReservation, classifyRootPlanSchemaRejection: true,
      now: new Date("2026-11-23T15:00:00Z"), onUsageAccepted: vi.fn() })
    return { timeline, failure, append, updateStep, settle, writer, invoke }
  }

  it("closes before exposing ordinary text and publishing completion", async () => {
    const f = modelFixture("text")
    effect.close.mockImplementationOnce(async () => { f.timeline.push("closed") })
    await expect(f.invoke()).resolves.toMatchObject({ text: "answer" })
    expect(f.timeline).toEqual(["model.started", "provider", "closed", "model.completed", "settle", "model.usage"])
    expect(effect.close).toHaveBeenCalledExactlyOnceWith(f.writer, "step")
  })

  it("holds a schema-rejection checkpoint until the close resolves", async () => {
    const f = modelFixture("schema")
    let release!: () => void, entered!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    effect.close.mockImplementationOnce(async () => { entered(); await held; f.timeline.push("closed") })
    const pending = f.invoke()
    try {
      await started
      expect(f.timeline).toEqual(["model.started", "provider"])
      expect(f.updateStep).not.toHaveBeenCalled()
      expect(f.settle).not.toHaveBeenCalled()
      release()
      await expect(pending).resolves.toMatchObject({ planSchemaRejection: "invalid_arguments" })
      expect(f.timeline).toEqual(["model.started", "provider", "closed", "checkpoint", "model.completed", "settle", "model.usage"])
    } finally { release(); await pending.catch(() => undefined) }
  })

  it("does not start a provider or close an authority when model.start is rejected", async () => {
    const f = modelFixture("text"), denied = new Error("start denied")
    f.append.mockRejectedValueOnce(denied)
    await expect(f.invoke()).rejects.toBe(denied)
    expect(f.timeline).toEqual(["settle"])
    expect(effect.close).not.toHaveBeenCalled()
    expect(f.settle).toHaveBeenCalledExactlyOnceWith({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 })
  })

  it("closes before propagating the original provider failure", async () => {
    const f = modelFixture("provider-error")
    effect.close.mockImplementationOnce(async () => { f.timeline.push("closed") })
    await expect(f.invoke()).rejects.toBe(f.failure)
    expect(f.timeline).toEqual(["model.started", "provider", "closed", "model.failed"])
    expect(effect.close).toHaveBeenCalledOnce()
    expect(f.settle).not.toHaveBeenCalled()
  })

  it.each(["schema", "provider-error"] as const)("never publishes %s results when authority closing fails", async kind => {
    const f = modelFixture(kind), denied = new Error("authority unavailable")
    effect.close.mockRejectedValueOnce(denied)
    effect.isFence.mockImplementation(error => error === denied)
    await expect(f.invoke()).rejects.toBe(denied)
    expect(f.timeline).toEqual(["model.started", "provider"])
    expect(effect.close).toHaveBeenCalledOnce()
    expect(f.updateStep).not.toHaveBeenCalled()
    expect(f.settle).not.toHaveBeenCalled()
    expect(f.append.mock.calls.map(([type]) => type)).toEqual(["model.started"])
  })
})
