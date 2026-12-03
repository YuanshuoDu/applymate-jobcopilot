import { describe, expect, it, vi } from "vitest"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { ContextEstimateExceededError, estimateModelRequestAdmission } from "./turns/model-request-admission.js"
import {
  armRefreshedRootOutputFit, bindRefreshedRootOutputFit, preflightHarnessModelRequest, takeRefreshedRootOutputFit,
} from "./harness-model-admission.js"

const profile: ModelAdapter["profile"] = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false,
  supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: 64, maxOutputTokens: 32, defaultMaxOutputTokens: 16, costClass: "unknown",
}

function request(text: string): HarnessModelRequest {
  return {
    schemaVersion: "agent-harness.v2", provider: profile.provider, model: profile.model,
    messages: [{ role: "user", content: [{ type: "text", text }] }], tools: [],
    capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false },
    signal: new AbortController().signal,
    metadata: { sessionId: "session-1", turnId: "turn-1", stepId: "step-1", taskId: "task-1" },
  }
}

describe("Harness request admission boundary", () => {
  it("keeps every input and schema when only the default reserve exceeds a known window", () => {
    const complete: HarnessModelRequest = {
      ...request("full current goal and success criteria"),
      tools: [{ name: "agent.list", inputSchema: { type: "object" } }],
      outputSchema: { type: "object", properties: { verified: { type: "boolean" } } },
      toolChoice: "auto",
    }
    const original = { ...complete }
    const baseline = estimateModelRequestAdmission(original, profile)
    if (baseline.status !== "known") throw new Error("fixture estimate must be known")
    const exactWindow = { ...profile, maxContextTokens: baseline.estimatedInputTokens + 1 }
    const onRequestAdmission = vi.fn()
    const fitted = preflightHarnessModelRequest(complete, exactWindow, {
      guaranteedNoProviderAttempt: true, fitDefaultOutput: true, onRequestAdmission,
    })

    expect(complete).toEqual({ ...original, maxOutputTokens: 1 })
    expect(fitted).toMatchObject({ status: "known", estimatedInputTokens: baseline.estimatedInputTokens, outputReserveTokens: 1, withinWindow: true })
    expect(onRequestAdmission).toHaveBeenCalledOnce()
    expect(onRequestAdmission).toHaveBeenCalledWith(expect.objectContaining({ outputReserveTokens: 1, withinWindow: true }))
  })

  it("keeps existing overflow, explicit-cap, unmeasurable input, and malformed-profile handling", () => {
    const fit = { guaranteedNoProviderAttempt: true, fitDefaultOutput: true }
    const complete = request("x".repeat(240))
    const estimated = estimateModelRequestAdmission(complete, profile)
    if (estimated.status !== "known") throw new Error("fixture estimate must be known")
    const noHeadroom = { ...profile, maxContextTokens: estimated.estimatedInputTokens }
    expect(() => preflightHarnessModelRequest(complete, noHeadroom, fit)).toThrow(ContextEstimateExceededError)
    expect(complete.maxOutputTokens).toBeUndefined()
    const barelyFits = { ...noHeadroom, maxContextTokens: noHeadroom.maxContextTokens + 1 }
    const explicit = { ...complete, maxOutputTokens: 16 }
    expect(() => preflightHarnessModelRequest(explicit, barelyFits, fit)).toThrow(ContextEstimateExceededError)
    expect(explicit.maxOutputTokens).toBe(16)
    const withCursor = { ...complete, continuation: { cursor: "unmeasurable" } }
    expect(preflightHarnessModelRequest(withCursor, barelyFits, fit)).toMatchObject({ status: "unknown", reason: "continuation_state_unmeasurable" })
    expect(withCursor).not.toHaveProperty("maxOutputTokens")
    expect(() => preflightHarnessModelRequest(complete, { ...barelyFits, defaultMaxOutputTokens: 33 }, fit))
      .toThrow(expect.objectContaining({ code: "configuration_error" }))
  })

  it("moves a private refresh proof only to the scoped first request object", () => {
    const first = request("first")
    first.metadata.userId = "owner-1"
    const scope = { ...first.metadata, userId: "owner-1", rejectedStepId: "old-step" }
    const wrap = (): ModelAdapter => ({ id: "fixture", profile, async *stream() {} })
    const selected = wrap()
    armRefreshedRootOutputFit(selected, scope)
    bindRefreshedRootOutputFit(wrap(), first)
    expect(takeRefreshedRootOutputFit(first)).toBe(false)
    bindRefreshedRootOutputFit(selected, first)
    expect(takeRefreshedRootOutputFit({ ...first })).toBe(false)
    expect(takeRefreshedRootOutputFit(first)).toBe(true)
    expect(takeRefreshedRootOutputFit(first)).toBe(false)
    const later = { ...first, metadata: { ...first.metadata, stepId: "step-2" } }
    bindRefreshedRootOutputFit(selected, later)
    expect(takeRefreshedRootOutputFit(later)).toBe(false)

    for (const metadata of [
      { ...first.metadata, stepId: "old-step" },
      { ...first.metadata, userId: "other-owner" },
      { ...first.metadata, taskId: "child-task" },
    ]) {
      const wrong = { ...first, metadata }, model = wrap()
      armRefreshedRootOutputFit(model, scope)
      bindRefreshedRootOutputFit(model, wrong)
      expect(takeRefreshedRootOutputFit(wrong)).toBe(false)
      bindRefreshedRootOutputFit(model, first)
      expect(takeRefreshedRootOutputFit(first)).toBe(false)
    }
  })

  it("rejects a known oversized candidate and emits only numeric route diagnostics", () => {
    const diagnostic = vi.fn(), secret = "private job history " + "x".repeat(1_000)
    let caught: unknown
    try { preflightHarnessModelRequest(request(secret), profile, { guaranteedNoProviderAttempt: true, onRequestAdmission: diagnostic }) }
    catch (error: unknown) { caught = error }

    expect(caught).toBeInstanceOf(ContextEstimateExceededError)
    expect(caught).toMatchObject({ code: "context_estimate_exceeded", provider: profile.provider, model: profile.model,
      guaranteedNoProviderAttempt: true, retryable: false, recoverable: false })
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      provider: profile.provider, model: profile.model, status: "known", method: "serialized_utf8_bytes_div3_ceil_plus_framing",
      estimatedInputTokens: expect.any(Number), outputReserveTokens: 16, contextWindowTokens: 64, withinWindow: false,
    }))
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(secret)
  })

  it("keeps unknown context eligible and treats diagnostic failure as best-effort", () => {
    const unknownProfile = { ...profile, maxContextTokens: null, defaultMaxOutputTokens: null }
    const diagnostic = vi.fn(() => { throw new Error("diagnostic unavailable") })
    expect(() => preflightHarnessModelRequest(request("private context"), unknownProfile, {
      guaranteedNoProviderAttempt: true, onRequestAdmission: diagnostic,
    })).not.toThrow()
    expect(diagnostic).toHaveBeenCalledWith({ provider: profile.provider, model: profile.model,
      status: "unknown", method: "unknown", estimateVersion: 1 })
  })

  it("absorbs asynchronous diagnostic rejection without delaying admission", async () => {
    const diagnostic = vi.fn(async () => { throw new Error("diagnostic unavailable") })
    const result = preflightHarnessModelRequest(request("small"), profile, {
      guaranteedNoProviderAttempt: true,
      onRequestAdmission: diagnostic,
    })

    expect(result).toMatchObject({ status: "known", withinWindow: true })
    expect(diagnostic).toHaveBeenCalledTimes(1)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  })

  it("returns before a pending diagnostic settles", async () => {
    let resolveDiagnostic!: () => void
    const pendingDiagnostic = new Promise<void>(resolve => { resolveDiagnostic = resolve })
    const diagnostic = vi.fn(() => pendingDiagnostic)

    try {
      const result = preflightHarnessModelRequest(request("small"), profile, {
        guaranteedNoProviderAttempt: true,
        onRequestAdmission: diagnostic,
      })
      expect(result).not.toBeInstanceOf(Promise)
      expect(result).toMatchObject({ status: "known", withinWindow: true })
      expect(diagnostic).toHaveBeenCalledTimes(1)
    } finally {
      resolveDiagnostic()
    }
    await pendingDiagnostic
  })
})
