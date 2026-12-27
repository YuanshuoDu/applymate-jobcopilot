import { describe, expect, it, vi } from "vitest"
import { Type } from "@sinclair/typebox"
import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { AiConfig, WorkerAgentAiRoute } from "@jobcopilot/shared/llm"

import { createWorkerUsageAuthorizer, UsageBridgeError, type WorkerUsageAuthorizationInput } from "../queue/ai-usage-bridge.js"
import { createCanonicalAgentModelRouting } from "./canonical-agent-model-routing.js"
import { markHarnessRoutedAdapter, runHarnessPreProviderHooks } from "./canonical-turn-runtime-model.js"
import { canRefreshRootSettings, createCanonicalRootModel } from "./root-model-settings-refresh.js"
import { SessionPauseRequestedError } from "./session-gate.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import { runTurnExecutionLoop } from "./turns/turn-execution-loop.js"
import { PLAN_SCHEMA_REPAIR_ERROR_CODE, PLAN_SCHEMA_REPAIR_INSTRUCTION } from "./turns/turn-execution-plan-repair.js"
import { TurnLeaseError } from "./turns/lease.js"
import type { ProviderResultUnknownCommit } from "./turns/turn-provider-result-unknown-terminal.js"
import { toRepositoryJson } from "./turns/turn-engine-types.js"
import type { TurnExecutionOptions, TurnExecutionStore } from "./turns/turn-execution-types.js"

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 2,
  leaseStartedAt: new Date("2026-12-03T08:00:00Z"), leaseExpiresAt: new Date("2026-12-03T08:01:00Z") }
const rootTaskId = "root-1"
const identity = { kind: "turn" as const, ...lease, rootTaskId, taskId: rootTaskId }
const profile = {
  nativeTools: true, structuredOutput: true, streaming: true, continuationCursor: true,
  supportsParallelTools: false, supportsStreamingToolArgs: true, supportsReasoningSummary: false,
  supportsResponseContinuation: true, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: null, costClass: "low" as const,
}
const selected: AiConfig = { provider: "openai", model: "fixture-old-model", credentialSource: "user", apiKey: "fixture-old-key" }
const changed: AiConfig = { provider: "openai", model: "fixture-current-model", credentialSource: "platform", apiKey: "fixture-new-key" }
const initialRoute = { source: "agent", config: selected, settingsVersion: "739" } satisfies WorkerAgentAiRoute
const currentRoute = { source: "agent", config: changed, settingsVersion: "740" } satisfies WorkerAgentAiRoute
const code = "model_settings_version_conflict"
const exactIntent = { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }

type Scenario = {
  readonly maxSteps?: number
  readonly nextRoute?: WorkerAgentAiRoute
  readonly state?: Partial<CanonicalTurnState>
  readonly secondConflict?: boolean
  readonly schemaRepair?: boolean
  readonly pendingLocationRenewal?: boolean
  readonly rejectClosure?: "row" | "event" | "model-failed"
  readonly abortOnDenial?: boolean
  readonly pauseOnNewStep?: boolean
  readonly otherDenial?: "copied" | "old_web" | "earlier_route"
  readonly contextBinding?: boolean
}

const unknownCommit = {
  status: "provider_result_unknown", errorCode: "provider_result_unknown", receiptEventId: "unknown-receipt",
  contextDigest: "a".repeat(64),
  events: [
    { id: "unknown-step", type: "step.completed", itemId: null, correlationId: "step:1", causationId: "model-started",
      payload: { stepId: "step:1", status: "failed", errorCode: "provider_result_unknown", taskId: rootTaskId } },
    { id: "unknown-turn", type: "turn.failed", itemId: null, correlationId: lease.turnId, causationId: "unknown-step",
      payload: { turnId: lease.turnId, taskId: rootTaskId, errorCode: "provider_result_unknown", finalItemId: null } },
  ],
} satisfies ProviderResultUnknownCommit

async function fixture(scenario: Scenario = {}) {
  const updates: Array<Parameters<TurnExecutionStore["updateStep"]>[0]> = []
  const starts: Array<Parameters<TurnExecutionStore["startStep"]>[0]> = []
  const events: Array<Parameters<TurnExecutionStore["appendEvent"]>[0]> = []
  const providerCalls: Array<{ request: HarnessModelRequest; credential: string | undefined }> = []
  const messages: string[] = []
  const operations: Array<{ operation: string; input: Record<string, unknown> }> = []
  const timeline: string[] = []
  const recordProviderResultUnknown = vi.fn(async (_input: Parameters<NonNullable<TurnExecutionStore["recordProviderResultUnknown"]>>[0]) => unknownCommit)
  const controller = new AbortController()
  let authorizations = 0
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as typeof operations[number]
    operations.push(body)
    if (body.operation === "authorize") {
      authorizations += 1
      if (authorizations === 2 || (authorizations === 3 && scenario.secondConflict)) {
        if (scenario.abortOnDenial) controller.abort(new TurnLeaseError("lease_lost", "fixture lease lost"))
        if (scenario.otherDenial === "old_web") {
          return Response.json({ operationId: "fixture-unconfirmed", outputReservationRequired: false, startProtocolVersion: 1, maxOutputTokens: null })
        }
        return Response.json({ error: code, code }, { status: 409 })
      }
      return Response.json({ operationId: `fixture-${authorizations}`, modelSettingsVersion: body.input.modelSettingsVersion,
        outputReservationRequired: false, startProtocolVersion: 1, maxOutputTokens: null })
    }
    if (body.operation === "start") return Response.json({ status: "started", startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null })
    return Response.json({ status: body.operation === "release" ? "released" : "settled" })
  })
  const realAuthorize = createWorkerUsageAuthorizer({ endpointUrl: "https://fixture.invalid/usage", secret: "fixture-bridge", fetch })
  const authorize = vi.fn(async (input: WorkerUsageAuthorizationInput) => {
    if (scenario.otherDenial === "copied" && starts.length === 2) throw new UsageBridgeError(code)
    return realAuthorize(input)
  })
  const loadAgentRoute = vi.fn(async (): Promise<WorkerAgentAiRoute> => {
    timeline.push("refresh")
    return scenario.nextRoute ?? currentRoute
  }).mockResolvedValueOnce(initialRoute)
  const routing = createCanonicalAgentModelRouting({
    loadAgentRoute,
    loadAutoApplyRoute: async () => { throw new Error("unexpected_legacy_resolver") },
    createRuntime: ({ primary }) => {
      if (!primary) throw new Error("fixture_model_required")
      const route = { ...profile, provider: primary.provider, model: primary.model }
      const adapter = markHarnessRoutedAdapter({
        id: "fixture-model", profile: route,
        async *stream(request: HarnessModelRequest): AsyncGenerator<ModelStreamEvent> {
          const observe = await runHarnessPreProviderHooks(request, route, () => undefined)
          providerCalls.push({ request, credential: primary.credentialSource })
          const usage = { inputTokens: 3, outputTokens: 2, estimatedCostUsd: 0 }
          observe(usage)
          if (scenario.otherDenial === "earlier_route") {
            await runHarnessPreProviderHooks(request, { ...route, model: "fixture-second-route" }, () => undefined)
          }
          yield { type: "usage", ...usage }
          if (scenario.schemaRepair) {
            yield { type: "tool_call_completed", callId: `invalid-plan-${providerCalls.length}`, name: "agent.plan", arguments: { bad: true } }
            yield { type: "completed", finishReason: "tool_calls" }
          } else if (providerCalls.length === 1) {
            yield { type: "continuation", continuation: { cursor: "fixture-old-cursor" } }
            yield { type: "tool_call_completed", callId: "first-read", name: "agent.list", arguments: {} }
            yield { type: "completed", finishReason: "tool_calls" }
          } else {
            yield { type: "text_delta", text: "Completed using the existing evidence." }
            yield { type: "completed", finishReason: "stop" }
          }
        },
      }) satisfies ModelAdapter
      return { adapter, registry: {} as never, candidates: [] }
    },
  })
  const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
  const state: CanonicalTurnState = { scope: { userId: lease.userId }, source: "user", goal: "Keep the original plan",
    turnInput: { goal: "Keep the original plan", intent: exactIntent }, intent: exactIntent,
    snapshot, modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {}, ...scenario.state }
  const model = await createCanonicalRootModel({ lease, state, rootTaskId, factory: routing.createRootRuntime, authorize, ordinaryObjective: true,
    pendingLocationRenewal: scenario.pendingLocationRenewal })
  const executeTool = vi.fn<TurnExecutionOptions["executeTool"]>(async ({ call }) => ({
    id: call.id, toolName: call.toolName, toolVersion: "1", status: "completed", output: { result: "verified-before-refresh" }, errorCode: null,
  }))
  const options: TurnExecutionOptions = {
    identity, scope: state.scope, goal: state.goal, snapshot, idFactory: key => key, signal: controller.signal,
    ...(scenario.contextBinding ? { ordinaryObjectiveContextBinding: true } : {}),
    budget: { maxSteps: scenario.maxSteps ?? 3, maxInputTokens: 30, maxOutputTokens: 30, maxCostUsd: 1 },
    model, tools: scenario.schemaRepair ? [{ name: "agent.plan", version: "1", inputSchema: Type.Object({ valid: Type.Boolean() }, { additionalProperties: false }) }]
      : [{ name: "agent.list", version: "1" }], executeTool,
    validateToolArguments: name => name === "agent.plan" ? "fixture_invalid_plan" : true,
    store: {
      startStep: async input => {
        if (starts.length === 2 && scenario.pauseOnNewStep) throw new SessionPauseRequestedError()
        starts.push(input); return { id: input.stepId, ordinal: input.ordinal }
      },
      updateStep: async input => {
        if (input.errorCode === code && scenario.rejectClosure === "row") throw new Error("fixture_step_commit_unconfirmed")
        if (input.errorCode === code) timeline.push("close:row")
        updates.push(input)
      },
      appendEvent: async input => {
        if (input.type === "model.failed" && scenario.rejectClosure === "model-failed") throw new Error("fixture_model_failure_commit_unconfirmed")
        if (input.type === "step.completed" && (input.payload as { errorCode?: string })?.errorCode === code) {
          if (scenario.rejectClosure === "event") throw new Error("fixture_step_event_commit_unconfirmed")
          timeline.push("close:event")
        }
        events.push(input); return { id: input.id }
      },
      appendEvents: async inputs => { events.push(...inputs); return inputs.map(input => ({ id: input.id })) },
      recordProviderResultUnknown,
      createItem: async ({ itemId }) => ({ id: itemId, revision: 0 }),
      updateItem: async ({ itemId, expectedRevision }) => ({ id: itemId, revision: expectedRevision + 1 }),
      recordFinalResponse: async ({ terminal }) => terminal ? { status: "completed", finalItemId: terminal.finalItemId, events: [] } : undefined,
    },
    contextBuilder: { build: async ({ stepId, snapshot }) => {
      messages.push(JSON.stringify(snapshot.toolObservations))
      return { schemaVersion: "agent-harness.v2", sessionId: lease.sessionId, turnId: lease.turnId, stepId,
        inputThroughSequence: starts.length > 1 ? 7n : 0n, consumedInputIds: starts.length > 1 ? ["steer-7"] : [], canonicalJson: "{}",
        blocks: [
          ...snapshot.system.map(item => ({ id: item.id, layer: "system" as const, role: "instruction" as const, trust: "system" as const, source: "harness" as const, content: toRepositoryJson(item.content) })),
          ...snapshot.toolObservations.map(item => ({ id: item.id, layer: "tool_observation" as const, role: "data" as const, trust: "external_untrusted" as const, source: "tool_or_subagent" as const, content: toRepositoryJson(item.content) })),
        ] }
    } },
  }
  return { options, loadAgentRoute, executeTool, operations, providerCalls, starts, updates, events, timeline, messages, recordProviderResultUnknown }
}

describe("same-lease settings refresh", () => {
  it("keeps an exact renewal-step ordinal pinned when model settings change during a pending location renewal", async () => {
    const run = await fixture({ pendingLocationRenewal: true })
    expect(canRefreshRootSettings(run.options.model)).toBe(false)
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", errorCode: code, stepCount: 2 })
    expect(run.providerCalls).toHaveLength(1)
    expect(run.loadAgentRoute).toHaveBeenCalledTimes(1)
  })

  it("continues the same Root after settled work, with new settings, a fresh context and the same hard budget", async () => {
    const run = await fixture()
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "completed", stepCount: 3, toolCallCount: 1 })
    expect(run.executeTool).toHaveBeenCalledOnce()
    expect(run.loadAgentRoute.mock.calls).toEqual([[lease.userId], [lease.userId]])
    expect(run.providerCalls.map(({ request, credential }) => [request.model, credential])).toEqual([[selected.model, "user"], [changed.model, "platform"]])
    expect(run.providerCalls[1]?.request.continuation).toBeUndefined()
    expect(run.messages[2]).toContain("verified-before-refresh")
    expect(JSON.stringify(run.providerCalls[1]?.request.messages)).toContain("verified-before-refresh")
    expect(run.starts.every(step => step.identity === identity && step.attempt === 1)).toBe(true)
    expect(run.starts[2]?.inputThroughSequence).toBe(7n)
    expect(run.starts.map(step => (step.modelProfileSnapshot as { model: string }).model)).toEqual([selected.model, selected.model, changed.model])
    const deniedStep = run.starts[1]!.stepId
    expect(run.updates.find(update => update.stepId === deniedStep)).toMatchObject({
      status: "failed", errorCode: code, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0,
    })
    expect(run.events.filter(event => event.correlationId === deniedStep && event.type.startsWith("model.")).map(event => event.type)).toEqual(["model.started", "model.failed"])
    expect(run.timeline).toEqual(["close:row", "close:event", "refresh"])
    expect(run.operations.filter(op => op.input.stepId === deniedStep).map(op => op.operation)).toEqual(["authorize"])
    expect(run.events.filter(event => event.type === "turn.started")).toHaveLength(1)
    expect(JSON.stringify(run.events.map(event => event.payload))).not.toMatch(/fixture-(old|new)-key|modelSettingsVersion/)
  })

  it("carries an undelivered schema repair to the refreshed route without reopening the repair budget", async () => {
    const run = await fixture({ schemaRepair: true, maxSteps: 4 })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", errorCode: "invalid_output", stepCount: 3 })
    expect(run.providerCalls).toHaveLength(2)
    expect(JSON.stringify(run.providerCalls[1]?.request.messages)).toContain(PLAN_SCHEMA_REPAIR_INSTRUCTION)
    expect(run.updates.filter(update => update.errorCode === PLAN_SCHEMA_REPAIR_ERROR_CODE && update.status === "completed")).toHaveLength(1)
    expect(run.executeTool).not.toHaveBeenCalled()
  })

  it("keeps a bound exact pre-provider 409 on refresh and preserves its pending repair prompt", async () => {
    const run = await fixture({ contextBinding: true, schemaRepair: true, maxSteps: 4 })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", errorCode: "invalid_output", stepCount: 3 })
    expect(run.recordProviderResultUnknown).not.toHaveBeenCalled()
    expect(run.loadAgentRoute).toHaveBeenCalledTimes(2)
    expect(run.providerCalls).toHaveLength(2)
    expect(JSON.stringify(run.providerCalls[1]?.request.messages)).toContain(PLAN_SCHEMA_REPAIR_INSTRUCTION)
    const deniedStep = run.starts[1]?.stepId
    expect(run.events.filter(event => event.correlationId === deniedStep && event.type.startsWith("model.")).map(event => event.type))
      .toEqual(["model.started", "model.failed"])
    expect(run.operations.filter(operation => operation.input.stepId === deniedStep).map(operation => operation.operation))
      .toEqual(["authorize"])
  })

  it("still commits generic matching-code invocation failures as unknown results", async () => {
    const run = await fixture({ contextBinding: true, otherDenial: "copied" })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", errorCode: "provider_result_unknown" })
    expect(run.recordProviderResultUnknown).toHaveBeenCalledOnce()
    expect(run.loadAgentRoute).toHaveBeenCalledOnce()
    expect(run.providerCalls).toHaveLength(1)
  })

  it("lets a second exact 409 terminalize and consumes the original hard budget", async () => {
    const run = await fixture({ secondConflict: true, maxSteps: 4 })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", errorCode: code, stepCount: 3 })
    expect(run.loadAgentRoute).toHaveBeenCalledTimes(2)
    expect(run.providerCalls).toHaveLength(1)
    expect(run.executeTool).toHaveBeenCalledOnce()
    expect(run.starts).toHaveLength(3)
    const exhausted = await fixture({ maxSteps: 2 })
    await expect(runTurnExecutionLoop(exhausted.options)).resolves.toMatchObject({ status: "failed", errorCode: "budget_exhausted", stepCount: 2 })
    expect(exhausted.starts).toHaveLength(2)
    expect(exhausted.providerCalls).toHaveLength(1)
  })

  it.each(["row", "event", "model-failed"] as const)("requires confirmed persistence at %s before refreshing", async rejectClosure => {
    const run = await fixture({ rejectClosure })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed", stepCount: 2 })
    expect(run.loadAgentRoute).toHaveBeenCalledOnce()
    expect(run.providerCalls).toHaveLength(1)
    expect(run.starts).toHaveLength(2)
  })

  it.each(["copied", "old_web", "earlier_route"] as const)("passes %s through ordinary failure handling", async otherDenial => {
    const run = await fixture({ otherDenial })
    await expect(runTurnExecutionLoop(run.options)).resolves.toMatchObject({ status: "failed" })
    expect(run.loadAgentRoute).toHaveBeenCalledOnce()
    expect(run.providerCalls).toHaveLength(1)
  })

  it("does not recover after lease loss or start a provider when a pause fences the successor", async () => {
    const lost = await fixture({ abortOnDenial: true })
    await expect(runTurnExecutionLoop(lost.options)).rejects.toMatchObject({ code })
    expect(lost.loadAgentRoute).toHaveBeenCalledOnce()
    expect(lost.providerCalls).toHaveLength(1)
    const paused = await fixture({ pauseOnNewStep: true })
    await expect(runTurnExecutionLoop(paused.options)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(paused.providerCalls).toHaveLength(1)
    expect(paused.starts).toHaveLength(2)
  })

  it("loads new credentials for the pinned model and refuses an incompatible provider or discarded pin", async () => {
    const state = { modelProfileSnapshot: { provider: selected.provider, model: selected.model } }
    const pinned = await fixture({ state })
    await expect(runTurnExecutionLoop(pinned.options)).resolves.toMatchObject({ status: "completed", stepCount: 3 })
    expect(pinned.providerCalls.map(({ request, credential }) => [request.model, credential])).toEqual([[selected.model, "user"], [selected.model, "platform"]])

    const mismatches: WorkerAgentAiRoute[] = [
      { ...currentRoute, config: { ...changed, provider: "anthropic" } },
      { ...currentRoute, source: "legacy" },
    ]
    for (const nextRoute of mismatches) {
      const blocked = await fixture({ state, nextRoute })
      await expect(runTurnExecutionLoop(blocked.options)).resolves.toMatchObject({ status: "failed", errorCode: code, stepCount: 2 })
      expect(blocked.providerCalls).toHaveLength(1)
      expect(blocked.starts).toHaveLength(2)
    }
  })

  it.each([
    { source: "automation" as const, automationRunMode: "scheduled" as const },
    { turnInput: { goal: "ordinary non-Objective" } },
    { turnInput: { intent: exactIntent, selectedJobPreparation: { jobId: "job" } } },
  ])("leaves non-ordinary or mixed Turns unselected", async state => {
    const run = await fixture({ state })
    expect(canRefreshRootSettings(run.options.model)).toBe(false)
  })
})
