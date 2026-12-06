import { describe, expect, it } from "vitest"

import {
  MODEL_SCHEMA_VERSION,
  MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
  modelUsageObservationFromStreamEvent,
  normalizeModelUsage,
  projectModelUsageObservation,
  type HarnessModelRequest,
  type ModelStreamEvent,
} from "./contracts.js"

describe("agent model contracts", () => {
  it("requires the full Session to Task attribution metadata", () => {
    const request: HarnessModelRequest = {
      schemaVersion: MODEL_SCHEMA_VERSION,
      provider: "openai-compatible",
      model: "test-model",
      messages: [{ role: "user", content: [{ type: "text", text: "Find EU jobs" }] }],
      tools: [],
      capabilities: { nativeTools: false, structuredOutput: true, streaming: true, continuationCursor: false },
      signal: new AbortController().signal,
      metadata: { sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: "task_root" },
    }
    expect(request.metadata).toEqual({ sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: "task_root" })
  })

  it("normalizes streaming text, tools, usage, continuation, and completion events", () => {
    const events: ModelStreamEvent[] = [
      { type: "text_delta", text: "Found " },
      { type: "tool_call_started", callId: "call_1", name: "jobs.search" },
      { type: "tool_arguments_delta", callId: "call_1", delta: "{\"location\":\"Berlin\"}" },
      { type: "tool_call_completed", callId: "call_1", name: "jobs.search", arguments: { location: "Berlin" } },
      { type: "usage", inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0.001 },
      { type: "continuation", continuation: { cursor: "provider_cursor" } },
      { type: "completed", finishReason: "tool_calls" },
    ]
    expect(events.map((event) => event.type)).toEqual([
      "text_delta", "tool_call_started", "tool_arguments_delta", "tool_call_completed",
      "usage", "continuation", "completed",
    ])
  })

  it("keeps known tokens and unknown cost without creating a legacy zero", () => {
    const observed = modelUsageObservationFromStreamEvent({ type: "usage", inputTokens: 10, outputTokens: 5 })
    const normalized = normalizeModelUsage(null, observed)
    expect(normalized.usage).toBeNull()
    expect(normalized.usageObservation).toEqual({
      schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
      inputTokens: { kind: "known", value: 10 },
      outputTokens: { kind: "known", value: 5 },
      cost: { kind: "unknown", reason: "provider_omitted" },
    })
  })

  it("preserves real zero cost and normalizes legacy complete tuples", () => {
    const zero = projectModelUsageObservation(modelUsageObservationFromStreamEvent({
      type: "usage", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0,
    }))
    expect(zero.usage).toEqual({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 })
    expect(zero.usageObservation.cost).toEqual({ kind: "known", value: 0, source: "adapter_estimate" })
    expect(normalizeModelUsage(zero.usage, zero.usageObservation)).toEqual(zero)

    const legacy = normalizeModelUsage({ inputTokens: 2, outputTokens: 3, estimatedCostUsd: 0.02 })
    expect(legacy.usage).toEqual({ inputTokens: 2, outputTokens: 3, estimatedCostUsd: 0.02 })
    expect(legacy.usageObservation.cost).toEqual({ kind: "known", value: 0.02, source: "adapter_estimate" })
  })

  it("keeps absent legacy usage unavailable and rejects incompatible dual values", () => {
    expect(normalizeModelUsage(null).usageObservation).toMatchObject({
      inputTokens: { kind: "unknown", reason: "usage_not_reported" },
      outputTokens: { kind: "unknown", reason: "usage_not_reported" },
      cost: { kind: "unknown", reason: "usage_not_reported" },
    })
    const partial = modelUsageObservationFromStreamEvent({ type: "usage", inputTokens: 4, outputTokens: 2 })
    expect(() => normalizeModelUsage({ inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0 }, partial))
      .toThrow("Model usage observation is invalid or inconsistent")
    const complete = modelUsageObservationFromStreamEvent({ type: "usage", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.1 })
    expect(() => normalizeModelUsage({ inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.2 }, complete))
      .toThrow("Model usage observation is invalid or inconsistent")
    expect(() => normalizeModelUsage(null, complete)).toThrow("Model usage observation is invalid or inconsistent")
    expect(() => normalizeModelUsage(null, {
      ...partial, schemaVersion: "future-model-usage-version",
    })).toThrow("Model usage observation is invalid or inconsistent")
    expect(() => normalizeModelUsage(null, modelUsageObservationFromStreamEvent({
      type: "usage", inputTokens: -1, outputTokens: 2,
    }))).toThrow("Model usage observation is invalid or inconsistent")
  })

  it("accepts and validates the separate observation stream event", () => {
    const event: ModelStreamEvent = {
      type: "usage_observation",
      usageObservation: {
        schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
        inputTokens: { kind: "known", value: 7 },
        outputTokens: { kind: "unknown", reason: "provider_omitted" },
        cost: { kind: "unknown", reason: "provider_omitted" },
      },
    }
    expect(modelUsageObservationFromStreamEvent(event).outputTokens).toEqual({ kind: "unknown", reason: "provider_omitted" })
    expect(() => modelUsageObservationFromStreamEvent({
      type: "usage_observation", usageObservation: { ...event.usageObservation, extra: true } as never,
    })).toThrow("Model usage observation is invalid or inconsistent")
  })
})
