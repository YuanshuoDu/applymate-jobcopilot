import { describe, expect, it, vi } from "vitest"
import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"
import { estimateSharedAiCost } from "@jobcopilot/shared"
import { createHarnessModelRuntime, type HarnessFetch } from "../harness-model.js"
import { bindModelUsageSettingsVersion } from "../model-usage-settings-version.js"

import { createUsageAwareModelAdapter as createUsageAwareModelAdapterImpl } from "./usage-aware-model.js"
import { ContextEstimateExceededError } from "./model-request-admission.js"
import { createWorkerUsageAuthorizer, type WorkerUsageAuthorization, type WorkerUsageSettlementInput } from "../../queue/ai-usage-bridge.js"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TreeBudgetReservation, TreeBudgetReservationStore } from "../subagents/tree-budget-types.js"

const profile = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false,
  supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: true, supportsResponseContinuation: false,
  supportsProviderConversation: false, supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
}
const owner: ExecutionOwnerFence = {
  kind: "task", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "child-1", rootTaskId: "root-1", ownerId: "worker-1",
  attemptCount: 2, leaseExpiresAt: new Date("2026-09-09T12:00:00.000Z"),
}
const request: HarnessModelRequest = {
  schemaVersion: "agent-harness.v2", provider: profile.provider, model: profile.model, messages: [], tools: [],
  capabilities: { nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: false }, signal: new AbortController().signal,
  metadata: { sessionId: owner.sessionId, turnId: owner.turnId, stepId: "step-1", taskId: owner.taskId, userId: owner.userId },
}

function reservation(status: TreeBudgetReservation["status"] = "reserved"): TreeBudgetReservation {
  const now = new Date("2026-09-09T00:00:00.000Z")
  return { id: "reservation-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  taskId: owner.taskId, stepId: "step-1", attempt: 2, units: 1, status, idempotencyKey: "key-1", createdAt: now, updatedAt: now, settledAt: null }
}

function store(behavior: (status: "consumed" | "released") => Promise<void> = async () => undefined): { store: TreeBudgetReservationStore; statuses: string[] } {
  const statuses: string[] = []
  return {
    statuses,
    store: {
      reserve: vi.fn(async () => reservation()),
      settle: vi.fn(async input => { statuses.push(input.status); await behavior(input.status) ; return reservation(input.status) }),
    },
  }
}

function createUsageAwareModelAdapter(adapterValue: ModelAdapter, options: Parameters<typeof createUsageAwareModelAdapterImpl>[1]): ModelAdapter {
  return createUsageAwareModelAdapterImpl(adapterValue, {
    ...options,
    authorize: async input => {
      const authorization = await options.authorize(input)
      return {
        outputReservationRequired: false, maxOutputTokens: null, ...authorization,
        settleUnknown: authorization.settleUnknown ?? (async value => {
          // Test spies represent a broker that accepts nullable usage reports.
          await (authorization.settle as unknown as (value: WorkerUsageSettlementInput) => Promise<void> | void)(value)
        }),
      }
    },
  })
}

function adapter(events: readonly ModelStreamEvent[] = [{ type: "usage", inputTokens: 2, outputTokens: 3 }, { type: "completed", finishReason: "stop" }]): ModelAdapter {
  return { id: "fixture", profile, async *stream(_input) { yield* events } }
}

function rejectingAdapter(error: unknown): ModelAdapter {
  return { id: "fixture-rejecting", profile, async *stream() { throw error } }
}

function setRouteContextWindow(runtime: ReturnType<typeof createHarnessModelRuntime>, provider: string, maxContextTokens: number): void {
  const route = runtime.registry.list().find(item => item.profile.provider === provider)
  if (!route) throw new Error(`fixture route missing: ${provider}`)
  runtime.registry.unregister(route.id)
  runtime.registry.register({ ...route, profile: { ...route.profile, maxContextTokens, defaultMaxOutputTokens: 64 } })
}

function oversizedRequest(): HarnessModelRequest {
  return { ...request, maxOutputTokens: 64, messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(9000) }] }] }
}

function failedMinimaxStreamResponse(): Response {
  const data = JSON.stringify({
    choices: [{ delta: {
      content: "Primary partial text",
      tool_calls: [{ index: 0, id: "primary-call", type: "function", function: { name: "jobs.search", arguments: '{"query":"hidden"}' } }],
    } }],
    usage: { prompt_tokens: 29, completion_tokens: 31 },
  })
  let emitted = false
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!emitted) {
        emitted = true
        controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`))
      } else controller.error(new Error("provider stream interrupted"))
    },
  }), { headers: { "Content-Type": "text/event-stream" } })
}

function expectedCost(provider: string, model: string, inputTokens: number, outputTokens: number): number {
  return estimateSharedAiCost({ provider, model, credentialSource: "user", inputTokens, outputTokens, latencyMs: 0, status: "success" })
}

function harnessRuntime(fetcher: HarnessFetch, contexts: readonly [number, number?], onRequestAdmission?: () => void) {
  const runtime = createHarnessModelRuntime({
    primary: { provider: "minimax", model: "MiniMax-M3", apiKey: "minimax-key" },
    ...(contexts[1] === undefined ? {} : { fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5", apiKey: "anthropic-key" }] }),
    allowEnvironmentFallbacks: false, fetch: fetcher, onRequestAdmission,
  })
  setRouteContextWindow(runtime, "minimax", contexts[0])
  if (contexts[1] !== undefined) setRouteContextWindow(runtime, "anthropic", contexts[1])
  return runtime
}

function spreadPrivateOutputAdapter(adapter: ModelAdapter): ModelAdapter {
  return { ...adapter, async *stream(input) { yield* adapter.stream({ ...input }) } }
}

describe("usage-aware model owner seam", () => {
  it("sends a child owner envelope and consumes one shared tree step", async () => {
    const fixture = store()
    const authorize = vi.fn(async () => ({ start: async () => null, settle: vi.fn(async () => undefined) }))
    const events: ModelStreamEvent[] = []
    const selected = bindModelUsageSettingsVersion(adapter(), {
      settingsVersion: "739",
    })
    for await (const event of createUsageAwareModelAdapter(selected, { owner, authorize, treeBudget: fixture.store }).stream(request)) events.push(event)
    expect(events).toHaveLength(2)
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({
      executionOwner: { kind: "task", taskId: "child-1", rootTaskId: "root-1", ownerId: "worker-1", attemptCount: 2 },
      attemptId: "route-1", modelSettingsVersion: "739",
    }))
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("preserves a version conflict through the Child provider wrapper without invoking the provider", async () => {
    const fixture = store()
    const providerFetch = vi.fn<HarnessFetch>()
    const selected = bindModelUsageSettingsVersion(harnessRuntime(providerFetch, [100_000]).adapter, { settingsVersion: "739" })
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: "model_settings_version_conflict" }, { status: 409 }))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "fixture", fetch })
    const model = createUsageAwareModelAdapter(selected, { owner, authorize, treeBudget: fixture.store })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })())
      .rejects.toMatchObject({ code: "model_settings_version_conflict" })
    expect(providerFetch).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fixture.statuses).toEqual(["released"])
  })

  it("releases a tree reservation when account admission is denied", async () => {
    const fixture = store()
    const model = createUsageAwareModelAdapter(adapter(), { owner, treeBudget: fixture.store, authorize: vi.fn(async () => { throw new Error("usage_denied") }) })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })()).rejects.toThrow("usage_denied")
    expect(fixture.statuses).toEqual(["released"])
  })

  it("keeps the reservation active when tree settlement itself fails", async () => {
    const fixture = store(async status => { if (status === "consumed") throw new Error("tree_store_unavailable") })
    const model = createUsageAwareModelAdapter(adapter(), { owner, treeBudget: fixture.store, authorize: vi.fn(async () => ({ start: async () => null, settle: vi.fn(async () => undefined) })) })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })()).rejects.toThrow("tree_store_unavailable")
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("keeps the reservation active when account settlement is unknown", async () => {
    const fixture = store()
    const model = createUsageAwareModelAdapter(adapter(), {
      owner, treeBudget: fixture.store,
      authorize: vi.fn(async () => ({ start: async () => null, settle: vi.fn(async () => { throw new Error("account_settlement_unknown") }) })),
    })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })()).rejects.toThrow("account_settlement_unknown")
    expect(fixture.statuses).toEqual([])
  })

  it("settles missing provider usage as unknown rather than zero", async () => {
    const settlement = vi.fn(async () => undefined)
    const model = createUsageAwareModelAdapter(adapter([{ type: "completed", finishReason: "stop" }]), {
      owner, authorize: vi.fn(async () => ({ start: async () => null, settle: settlement })),
    })
    for await (const _event of model.stream(request)) undefined
    expect(settlement).toHaveBeenCalledWith({ status: "success", inputTokens: null, outputTokens: null, estimatedCostUsd: null })
  })

  it("keeps unknown pricing unknown when a capped request reports non-empty usage", async () => {
    const order: string[] = [], settlement = vi.fn(async () => undefined)
    const model = createUsageAwareModelAdapter(adapter([
      { type: "usage", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0 },
      { type: "completed", finishReason: "stop" },
    ]), {
      owner, authorize: vi.fn(async () => ({ outputReservationRequired: true, maxOutputTokens: 23, start: async () => { order.push("start"); return 23 }, settle: settlement })),
    })
    for await (const _event of model.stream({ ...request, maxOutputTokens: 64 })) order.push("provider-event")
    expect(order[0]).toBe("start")
    expect(settlement).toHaveBeenCalledWith({ status: "success", inputTokens: 4, outputTokens: 2, estimatedCostUsd: null })
  })

  it("keeps unknown prices null without an output cap and preserves a catalogued free model at zero", async () => {
    const unknownSettlement = vi.fn(async () => undefined)
    const unknownModel = { ...adapter([{ type: "usage", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0 }]), profile: { ...profile, provider: "custom", model: "unknown-model" } }
    const unknownWrapped = createUsageAwareModelAdapter(unknownModel, {
      owner, authorize: vi.fn(async () => ({ start: async () => null, settle: unknownSettlement })),
    })
    for await (const _event of unknownWrapped.stream(request)) undefined
    expect(unknownSettlement).toHaveBeenCalledWith({ status: "success", inputTokens: 4, outputTokens: 2, estimatedCostUsd: null })

    const freeSettlement = vi.fn(async () => undefined)
    const freeModel = { ...adapter([{ type: "usage", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0 }]), profile: { ...profile, provider: "qwen", model: "qwen3.7-flash" } }
    const freeWrapped = createUsageAwareModelAdapter(freeModel, {
      owner, authorize: vi.fn(async () => ({ start: async () => null, settle: freeSettlement })),
    })
    for await (const _event of freeWrapped.stream(request)) undefined
    expect(freeSettlement).toHaveBeenCalledWith({ status: "success", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0 })
  })

  it("sends the server-admitted output ceiling in the MiniMax provider request", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response("unavailable", { status: 503 }))
    const fetcher = fetchMock as unknown as HarnessFetch
    const authorize = vi.fn(async () => ({ outputReservationRequired: true, maxOutputTokens: 23, start: async () => 23, settle: vi.fn() }))
    const runtime = harnessRuntime(fetcher, [5000])
    const model = createUsageAwareModelAdapter(runtime.adapter, { owner, authorize })

    await expect((async () => { for await (const _event of model.stream({ ...request, maxOutputTokens: 64 })) return undefined })())
      .rejects.toMatchObject({ code: "provider_error" })
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ requestedOutputTokens: 64 }))
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { max_completion_tokens?: number }
    expect(body.max_completion_tokens).toBe(23)
  })

  it("rejects missing or inconsistent strict output starts before the provider", async () => {
    const invalidAuthorizations: WorkerUsageAuthorization[] = [
      { outputReservationRequired: true, maxOutputTokens: 23, settle: vi.fn() },
      { outputReservationRequired: true, maxOutputTokens: 23, start: async () => null, settle: vi.fn() },
      { outputReservationRequired: true, maxOutputTokens: 23, start: async () => 24, settle: vi.fn() },
    ]
    for (const authorization of invalidAuthorizations) {
      const fetchMock = vi.fn(async () => new Response("unexpected provider call", { status: 503 }))
      const authorize = vi.fn(async () => authorization)
      const model = createUsageAwareModelAdapter(harnessRuntime(fetchMock as unknown as HarnessFetch, [5000]).adapter, { owner, authorize })

      await expect((async () => { for await (const _event of model.stream({ ...request, maxOutputTokens: 64 })) return undefined })())
        .rejects.toThrow()
      expect(fetchMock).not.toHaveBeenCalled()
    }
  })

  it("rejects a raw authorization with unknown output mode before any provider request", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response("unexpected", { status: 503 }))
    const authorize = vi.fn(async () => ({ start: async () => 23, settle: vi.fn() }))
    const model = createUsageAwareModelAdapterImpl(harnessRuntime(fetchMock as unknown as HarnessFetch, [5000]).adapter, { owner, authorize })

    await expect((async () => { for await (const _event of model.stream({ ...request, maxOutputTokens: 64 })) return undefined })())
      .rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("allows a missing start only with explicit non-strict admission", async () => {
    const provider = vi.fn()
    const noStart: WorkerUsageAuthorization = { outputReservationRequired: false, maxOutputTokens: null, settle: vi.fn() }
    const model = createUsageAwareModelAdapter({
      ...adapter([{ type: "completed", finishReason: "stop" }]),
      async *stream() { provider(); yield { type: "completed", finishReason: "stop" } },
    }, { owner, authorize: vi.fn(async () => noStart) })

    for await (const _event of model.stream(request)) undefined
    expect(provider).toHaveBeenCalledOnce()
  })

  it("releases a child reservation after a known zero-usage local context rejection", async () => {
    const fixture = store(), settlements: unknown[] = []
    const settle = vi.fn(async (value: WorkerUsageSettlementInput) => { settlements.push(value) })
    const model = createUsageAwareModelAdapter(rejectingAdapter(new ContextEstimateExceededError({
      provider: profile.provider, model: profile.model, guaranteedNoProviderAttempt: true,
    })), { owner, treeBudget: fixture.store, authorize: vi.fn(async () => ({ start: async () => null, settle })) })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })())
      .rejects.toMatchObject({ code: "context_estimate_exceeded", guaranteedNoProviderAttempt: true })
    expect(settlements).toEqual([{ status: "error", inputTokens: null, outputTokens: null, estimatedCostUsd: null,
      errorCode: "context_estimate_exceeded" }])
    expect(fixture.statuses).toEqual(["released"])
  })

  it("consumes the reservation when a local rejection follows an earlier route attempt", async () => {
    const fixture = store()
    const model = createUsageAwareModelAdapter(rejectingAdapter(new ContextEstimateExceededError({
      provider: profile.provider, model: profile.model, guaranteedNoProviderAttempt: false,
    })), { owner, treeBudget: fixture.store, authorize: vi.fn(async () => ({ start: async () => null, settle: vi.fn(async () => undefined) })) })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })())
      .rejects.toMatchObject({ code: "context_estimate_exceeded", guaranteedNoProviderAttempt: false })
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("keeps a local rejection reservation active when zero-usage settlement is unknown", async () => {
    const fixture = store()
    const model = createUsageAwareModelAdapter(rejectingAdapter(new ContextEstimateExceededError({
      provider: profile.provider, model: profile.model, guaranteedNoProviderAttempt: true,
    })), { owner, treeBudget: fixture.store,
      authorize: vi.fn(async () => ({ start: async () => null, settle: vi.fn(async () => { throw new Error("account settlement unknown") }) })) })
    await expect((async () => { for await (const _event of model.stream(request)) return undefined })())
      .rejects.toMatchObject({ code: "context_estimate_exceeded", guaranteedNoProviderAttempt: true })
    expect(fixture.statuses).toEqual([])
  })

  it("releases the child reservation without authorizing or settling when every Harness route fails preflight through a spread wrapper", async () => {
    const fixture = store(), settlement = vi.fn(), authorize = vi.fn(async () => ({ start: async () => null, settle: settlement }))
    const fetcher = vi.fn(async () => { throw new Error("preflight reached fetch") })
    const runtime = harnessRuntime(fetcher, [500, 500])
    const model = createUsageAwareModelAdapter(spreadPrivateOutputAdapter(runtime.adapter), { owner, authorize, treeBudget: fixture.store })

    await expect((async () => { for await (const _event of model.stream(oversizedRequest())) return undefined })())
      .rejects.toMatchObject({ code: "context_estimate_exceeded", guaranteedNoProviderAttempt: true })
    expect(authorize).not.toHaveBeenCalled()
    expect(settlement).not.toHaveBeenCalled()
    expect(fixture.statuses).toEqual(["released"])
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("authorizes the fitting fallback after its preflight and settles only that route through a spread wrapper", async () => {
    const order: string[] = [], fixture = store()
    const fetchMock = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      order.push("fetch")
      expect(url).toContain("anthropic")
      return new Response([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n"), { headers: { "Content-Type": "text/event-stream" } })
    })
    const fetcher = fetchMock as unknown as HarnessFetch
    const runtime = harnessRuntime(fetcher, [500, 5000], () => { order.push("preflight") })
    const settlement = vi.fn(async () => undefined)
    const authorize = vi.fn(async input => { order.push(`authorize:${input.provider}`); return { outputReservationRequired: true, maxOutputTokens: 23, start: async () => 23, settle: settlement, release: vi.fn() } })
    const model = createUsageAwareModelAdapter(spreadPrivateOutputAdapter(runtime.adapter), { owner, authorize, treeBudget: fixture.store })

    const events: ModelStreamEvent[] = []
    for await (const event of model.stream(oversizedRequest())) events.push(event)
    expect(events.some(event => event.type === "text_delta" && event.text === "ok")).toBe(true)
    expect(order).toEqual(["preflight", "preflight", "authorize:anthropic", "fetch"])
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(settlement).toHaveBeenCalledOnce()
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { max_tokens?: number }
    expect(body.max_tokens).toBe(23)
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("authorizes and settles each provider fallback independently, without refund after provider start", async () => {
    const fixture = store(), settled = new Map<string, ReturnType<typeof vi.fn>>(), released = new Map<string, ReturnType<typeof vi.fn>>()
    const fetcher = vi.fn(async () => new Response("provider unavailable", { status: 503 }))
    const runtime = harnessRuntime(fetcher, [5000, 5000])
    const authorize = vi.fn(async input => {
      const settle = vi.fn(async () => undefined), release = vi.fn(async () => undefined)
      settled.set(input.provider, settle); released.set(input.provider, release)
      return { start: async () => null, settle, release }
    })
    const model = createUsageAwareModelAdapter(runtime.adapter, { owner, authorize, treeBudget: fixture.store })

    await expect((async () => { for await (const _event of model.stream(request)) return undefined })()).rejects.toMatchObject({ code: "provider_error" })
    expect(authorize.mock.calls.map(([input]) => `${input.provider}/${input.model}`)).toEqual([
      "minimax/MiniMax-M3", "anthropic/claude-sonnet-5",
    ])
    expect(settled.get("minimax")).toHaveBeenCalledWith({ status: "error", inputTokens: null, outputTokens: null, estimatedCostUsd: null, errorCode: "provider_rerouted" })
    expect(settled.get("anthropic")).toHaveBeenCalledWith({ status: "error", inputTokens: null, outputTokens: null, estimatedCostUsd: null, errorCode: "provider_error" })
    expect([...released.values()].every(release => !release.mock.calls.length)).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("settles failed-route usage before fallback and attributes success only to the fallback", async () => {
    const order: string[] = [], fixture = store()
    const settled = new Map<string, ReturnType<typeof vi.fn>>(), released = new Map<string, ReturnType<typeof vi.fn>>()
    const fetcher: HarnessFetch = vi.fn(async url => {
      const provider = url.includes("anthropic") ? "anthropic" : "minimax"
      order.push(`fetch:${provider}`)
      if (provider === "minimax") return failedMinimaxStreamResponse()
      return new Response([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Fitting fallback"}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n"), { headers: { "Content-Type": "text/event-stream" } })
    })
    const modelRuntime = harnessRuntime(fetcher, [5000, 5000])
    const authorize = vi.fn(async input => {
      order.push(`authorize:${input.provider}`)
      const settle = vi.fn(async () => { order.push(`settle:${input.provider}`) })
      const release = vi.fn()
      settled.set(input.provider, settle); released.set(input.provider, release)
      return { start: async () => null, settle, release }
    })
    const model = createUsageAwareModelAdapter(spreadPrivateOutputAdapter(modelRuntime.adapter), { owner, authorize, treeBudget: fixture.store })
    const events: ModelStreamEvent[] = []
    for await (const event of model.stream(request)) events.push(event)

    const minimaxCost = expectedCost("minimax", "MiniMax-M3", 29, 31)
    const anthropicCost = expectedCost("anthropic", "claude-sonnet-5", 3, 4)
    expect(events).toContainEqual({ type: "text_delta", text: "Fitting fallback" })
    expect(events).not.toContainEqual(expect.objectContaining({ type: "text_delta", text: "Primary partial text" }))
    expect(events.some(event => event.type.startsWith("tool_") && "callId" in event && event.callId === "primary-call")).toBe(false)
    expect(order).toEqual([
      "authorize:minimax", "fetch:minimax", "settle:minimax",
      "authorize:anthropic", "fetch:anthropic", "settle:anthropic",
    ])
    expect(settled.get("minimax")).toHaveBeenCalledOnce()
    expect(settled.get("minimax")).toHaveBeenCalledWith({
      status: "error", inputTokens: 29, outputTokens: 31, estimatedCostUsd: minimaxCost, errorCode: "provider_rerouted",
    })
    expect(settled.get("anthropic")).toHaveBeenCalledOnce()
    expect(settled.get("anthropic")).toHaveBeenCalledWith({
      status: "success", inputTokens: 3, outputTokens: 4, estimatedCostUsd: anthropicCost,
    })
    expect(minimaxCost).not.toBe(anthropicCost)
    expect([...released.values()].every(release => !release.mock.calls.length)).toBe(true)
    expect(fixture.statuses).toEqual(["consumed"])
  })

  it("releases account and child credit once when async authorization resolves after cancellation", async () => {
    const controller = new AbortController(), fixture = store()
    let beginAuthorization!: () => void, finishAuthorization!: (value: { start: () => Promise<null>; settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }) => void
    const authorizationStarted = new Promise<void>(resolve => { beginAuthorization = resolve })
    const authorization = new Promise<{ start: () => Promise<null>; settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }>(resolve => { finishAuthorization = resolve })
    const settle = vi.fn(), release = vi.fn(async () => undefined), fetcher = vi.fn(async () => { throw new Error("cancelled request reached provider") })
    const runtime = harnessRuntime(fetcher, [5000])
    const model = createUsageAwareModelAdapter(runtime.adapter, {
      owner, treeBudget: fixture.store, authorize: vi.fn(() => { beginAuthorization(); return authorization }),
    })
    const pending = (async () => { for await (const _event of model.stream({ ...request, signal: controller.signal })) return undefined })()
    await authorizationStarted
    controller.abort(new Error("cancelled during authorization"))
    finishAuthorization({ start: async () => null, settle, release })

    await expect(pending).rejects.toThrow("cancelled during authorization")
    expect(fetcher).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
    expect(fixture.statuses).toEqual(["released"])
  })

  it("does not admit or fetch when cancellation precedes route authorization", async () => {
    const controller = new AbortController(), fixture = store()
    controller.abort(new Error("already cancelled"))
    const fetcher = vi.fn(async () => { throw new Error("cancelled request reached provider") })
    const authorize = vi.fn(async () => ({ start: async () => null, settle: vi.fn(), release: vi.fn() }))
    const model = createUsageAwareModelAdapter(harnessRuntime(fetcher, [5000]).adapter, { owner, treeBudget: fixture.store, authorize })

    await expect((async () => { for await (const _event of model.stream({ ...request, signal: controller.signal })) return undefined })())
      .rejects.toThrow("already cancelled")
    expect(authorize).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(fixture.statuses).toEqual(["released"])
  })

  it("does not fetch or try a fallback when deferred authorization is denied", async () => {
    const diagnostics: string[] = [], fetcher = vi.fn(async () => { throw new Error("authorization reached fetch") })
    const runtime = harnessRuntime(fetcher, [5000, 5000], () => { diagnostics.push("preflight") })
    const authorize = vi.fn(async () => { throw new Error("usage_denied") })
    const model = createUsageAwareModelAdapter(runtime.adapter, { owner, authorize })

    await expect((async () => { for await (const _event of model.stream(request)) return undefined })()).rejects.toMatchObject({ message: "usage_denied" })
    expect(authorize).toHaveBeenCalledOnce()
    expect(diagnostics).toEqual(["preflight"])
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("keeps eager authorization for ordinary non-Harness adapters", async () => {
    const order: string[] = []
    const ordinary = adapter([{ type: "completed", finishReason: "stop" }])
    const wrapped = createUsageAwareModelAdapter({
      ...ordinary, async *stream() { order.push("provider"); yield { type: "completed", finishReason: "stop" } },
    }, { owner, authorize: vi.fn(async () => { order.push("authorize"); return { start: async () => null, settle: vi.fn(async () => undefined) } }) })

    for await (const _event of wrapped.stream(request)) undefined
    expect(order).toEqual(["authorize", "provider"])
  })
})
