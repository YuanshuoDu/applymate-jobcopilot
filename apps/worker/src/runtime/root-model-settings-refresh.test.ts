import { describe, expect, it, vi } from "vitest"
import { Type } from "@sinclair/typebox"
import type { HarnessModelRequest, ModelAdapter, ModelStreamEvent } from "@jobcopilot/agent-model"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { AiConfig, WorkerAgentAiRoute } from "@jobcopilot/shared/llm"

import { createWorkerUsageAuthorizer, UsageBridgeError, type WorkerUsageAuthorizationInput } from "../queue/ai-usage-bridge.js"
import { createCanonicalAgentModelRouting } from "./canonical-agent-model-routing.js"
import { markHarnessRoutedAdapter, runHarnessPreProviderHooks } from "./canonical-turn-runtime-model.js"
import { priorConversation } from "./canonical-steering-markers.js"
import { createCanonicalTurnContextBuilder } from "./canonical-turn-context-builder.js"
import type { InputClaimStore } from "./context/input-claim-store.js"
import { StepContextBuilder } from "./context/step-context-builder.js"
import { createHarnessModelRuntime } from "./harness-model.js"
import type { HarnessRequestAdmissionDiagnostic } from "./harness-model-admission.js"
import { canRefreshRootSettings, createCanonicalRootModel } from "./root-model-settings-refresh.js"
import { SessionPauseRequestedError } from "./session-gate.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import { estimateModelRequestAdmission } from "./turns/model-request-admission.js"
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

function minimaxCompletion(): Response {
  return new Response([
    'data: {"choices":[{"delta":{"content":"Results retained."},"finish_reason":"stop"}]}',
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}',
    "data: [DONE]", "",
  ].join("\n\n"), { headers: { "content-type": "text/event-stream" } })
}

async function runRefreshedWindow(historyTextLength: number, limited: boolean) {
  const scope = { userId: "fixture-user" }
  const sessionId = "fixture-session", turnId = "fixture-turn", rootTaskId = "fixture-root"
  const now = new Date("2026-12-03T08:00:00Z")
  const lease = { ...scope, sessionId, turnId, ownerId: "fixture-worker", leaseVersion: 3,
    leaseStartedAt: now, leaseExpiresAt: new Date("2026-12-03T08:01:00Z") }
  const identity = { kind: "turn" as const, ...lease, taskId: rootTaskId, rootTaskId }
  const goal = "Continue the verified role search"
  const turnInput = { goal, content: [{ type: "text", text: goal }], clientMessageId: "fixture-objective-start", intent: exactIntent,
    verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
      requirements: [{ id: "candidate-total", check: { kind: "candidate_count_gte", minimum: 2 } }] } }
  const resume = { nextOrdinal: 1, stepCount: 1, toolCallCount: 1, inputThroughSequence: 900n, consumedInputIds: ["fixture-root-input"],
    usage: { inputTokens: 20, outputTokens: 64, estimatedCostUsd: 0 } }
  const budget = { maxSteps: 4, ...(limited ? { maxOutputTokens: 768 } : {}) }
  const remaining = limited ? 768 - resume.usage.outputTokens : null
  const checkpoint = { inputThroughSequence: resume.inputThroughSequence, consumedInputIds: resume.consumedInputIds }
  const inputStore: InputClaimStore = { scope, withTransaction: async work => work({
    getCheckpoint: async () => checkpoint,
    claimInputs: async () => ({ inputs: [], newlyClaimedInputIds: [] }),
    persistCheckpoint: async () => undefined,
  }) }
  const builder = createCanonicalTurnContextBuilder({
    pool: { connect: () => { throw new Error("unexpected_database_call") } }, store: inputStore,
    baseBuilder: new StepContextBuilder(inputStore), scope, lease, rootTaskId, rootAttemptCount: 1,
    turnInput, rootTaskObjective: { goal, successCriteria: [goal] }, planningEnabled: true, selectedJobMode: false, objectiveTaskGraphMode: true,
    rootTaskHistoryDirectReader: { load: async () => [] },
    currentRootBudgetReader: async () => ({ kind: "turn_budget_current", status: "available", advisoryOnly: true,
      pointInTime: true, notPermission: true, notReservation: true, notCompletionEvidence: true,
      budgets: {
        steps: { limit: budget.maxSteps, used: resume.stepCount, remaining: budget.maxSteps - resume.stepCount },
        inputTokens: { limit: null, used: resume.usage.inputTokens, remaining: null },
        outputTokens: { limit: budget.maxOutputTokens ?? null, used: resume.usage.outputTokens, remaining },
        toolCalls: { limit: null, used: resume.toolCallCount, remaining: null },
        costUsd: { limit: null, used: resume.usage.estimatedCostUsd, remaining: null },
      } }),
  })
  const snapshot = {
    system: [{ id: "canonical-runtime", content: "Use scoped evidence for the original Objective." }],
    profile: [], businessRefs: [], goal: { id: "goal-original", content: goal },
    steerHistory: priorConversation(Array.from({ length: 256 }, (_, index) => ({
      id: "prior-" + index, targetTurnId: "older-turn-" + index, historyRole: "user", delivery: "follow_up", status: "consumed",
      consumedByStepId: "old-step-" + index, consumedAt: now, cancelledAt: null, acceptedSequence: String(index + 1),
      content: [{ type: "text", text: "Older accepted scope and analysis " + index + " " + "a".repeat(historyTextLength - (index === 0 ? 132 : 0))
        + (index === 0 ? (limited ? " (confirmed by owner)" : " (confirmed by you)") : "") }],
    })), turnId, null),
    toolObservations: [{ id: "tool-result:known-read", content: { toolCallId: "known-read", toolName: "agent.list", input: {},
      status: "completed", output: { status: "completed", tag: "verified-known-tool-result" }, errorCode: null } }],
  }
  const oldRoute: WorkerAgentAiRoute = { source: "agent", config: {
    provider: "anthropic", model: "claude-sonnet-5", apiKey: "fixture-only", credentialSource: "user",
  }, settingsVersion: "739" }
  const newRoute: WorkerAgentAiRoute = { source: "agent", config: {
    provider: "minimax", model: "MiniMax-M3", apiKey: "fixture-only", credentialSource: "platform",
  }, settingsVersion: "740" }
  const requests: Array<{ request: HarnessModelRequest; profile: ModelAdapter["profile"] }> = []
  const diagnostics: HarnessRequestAdmissionDiagnostic[] = []
  const operations: Array<{ operation: string; input: Record<string, unknown> }> = []
  const providerBodies: Record<string, unknown>[] = []
  const timeline: string[] = []
  const updates: Array<Parameters<TurnExecutionStore["updateStep"]>[0]> = []
  let admittedCap: number | undefined
  const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://fixture.invalid/usage", secret: "fixture", fetch: async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as typeof operations[number]
    operations.push(body)
    if (body.operation === "authorize" && body.input.modelSettingsVersion === oldRoute.settingsVersion) {
      timeline.push("denied:409")
      return Response.json({ error: code, code }, { status: 409 })
    }
    timeline.push(body.operation)
    if (body.operation === "authorize") {
      expect(body.input.startProtocolVersion).toBe(2)
      const requested = Number(body.input.requestedOutputTokens)
      admittedCap = Math.min(requested, remaining ?? requested)
      return Response.json({ status: "authorized", operationId: "fixture-confirmed-cap", modelSettingsVersion: body.input.modelSettingsVersion,
        outputReservationRequired: true, maxOutputTokens: admittedCap, startProtocolVersion: 2 })
    }
    if (body.operation === "start") return Response.json({ status: "started", outputReservationRequired: true, maxOutputTokens: admittedCap, startProtocolVersion: 2 })
    if (body.operation === "settle") return Response.json({ status: "settled" })
    throw new Error("unexpected_usage_operation")
  } })
  const routing = createCanonicalAgentModelRouting({
    loadAgentRoute: vi.fn(async () => newRoute).mockResolvedValueOnce(oldRoute),
    loadAutoApplyRoute: async () => { throw new Error("unexpected_fallback") },
    createRuntime: options => {
      const runtime = createHarnessModelRuntime({ ...options, onRequestAdmission: value => { diagnostics.push(value) },
        fetch: async (url, init) => {
          expect(url).toContain("minimax")
          timeline.push("provider")
          providerBodies.push(JSON.parse(init.body))
          return minimaxCompletion()
        },
      })
      const stream = runtime.adapter.stream.bind(runtime.adapter)
      runtime.adapter.stream = request => {
        requests.push({ request, profile: runtime.adapter.profile })
        return stream(request)
      }
      return runtime
    },
  })
  const state: CanonicalTurnState = { scope, source: "user", goal, turnInput, intent: exactIntent, snapshot,
    modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: { limits: budget }, resume }
  const model = await createCanonicalRootModel({ lease, state, rootTaskId, factory: routing.createRootRuntime, authorize, ordinaryObjective: true })
  const executeTool = vi.fn<TurnExecutionOptions["executeTool"]>(async () => { throw new Error("prior_tool_replayed") })
  const result = await runTurnExecutionLoop({
    identity, scope, goal, snapshot, model, tools: [{ name: "agent.list", version: "1",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
    contextBuilder: { build: input => builder.build({ ...input, sessionId, turnId, lease: { ownerId: lease.ownerId, leaseVersion: lease.leaseVersion, now } }) },
    budget, resume, signal: new AbortController().signal, idFactory: value => value, now: () => now,
    validateToolArguments: () => true, executeTool,
    store: {
      startStep: async ({ stepId, ordinal }) => ({ id: stepId, ordinal }),
      updateStep: async update => { updates.push(update) },
      appendEvent: async event => ({ id: event.id }),
      appendEvents: async events => events.map(event => ({ id: event.id })),
      createItem: async ({ itemId }) => ({ id: itemId, revision: 0 }),
      updateItem: async ({ itemId, expectedRevision }) => ({ id: itemId, revision: expectedRevision + 1 }),
      recordFinalResponse: async ({ terminal }) => terminal ? { status: "completed", finalItemId: terminal.finalItemId, events: [] } : undefined,
    },
  })
  return { result, requests, operations, providerBodies, diagnostics, timeline, updates, executeTool, newRoute, history: snapshot.steerHistory }
}

describe("first refreshed Root request context window", () => {
  it.each([{ limited: false, grant: 1407 }, { limited: true, grant: 704 }])
    ("retains all verified context and sends the $grant grant for the fitted 1,407 ceiling", async ({ limited, grant }) => {
    // Trim 132 synthetic ASCII padding bytes from one entry to calibrate the unchanged request.
    const run = await runRefreshedWindow(5741, limited)
    expect(run.result).toMatchObject({ status: "completed", stepCount: 3, toolCallCount: 1 })
    expect(run.history).toHaveLength(256)
    expect(run.executeTool).not.toHaveBeenCalled()
    expect(run.requests.map(({ profile }) => profile.provider)).toEqual(["anthropic", "minimax"])
    const { request, profile } = run.requests[1]!
    expect(request.maxOutputTokens).toBeUndefined()
    expect(request.continuation).toBeUndefined()
    expect(estimateModelRequestAdmission(request, profile)).toMatchObject({
      status: "known", estimatedInputTokens: 510_593, outputReserveTokens: 4096, contextWindowTokens: 512_000, withinWindow: false,
    })
    expect(run.diagnostics[1]).toMatchObject({
      status: "known", estimatedInputTokens: 510_593, outputReserveTokens: 1407, contextWindowTokens: 512_000, withinWindow: true,
    })
    const [denied, authorized, started, settled] = run.operations
    expect(run.timeline).toEqual(["denied:409", "authorize", "start", "provider", "settle"])
    expect(denied?.input).toMatchObject({ modelSettingsVersion: "739", provider: "anthropic", startProtocolVersion: 1 })
    expect(run.updates.find(update => update.stepId === denied?.input.stepId)).toMatchObject({ status: "failed", errorCode: code, outputTokens: 0 })
    expect(authorized?.input).toMatchObject({ modelSettingsVersion: "740", provider: "minimax", requestedOutputTokens: 1407, startProtocolVersion: 2 })
    expect(started?.input).toMatchObject({ stepId: authorized?.input.stepId, provider: "minimax", startProtocolVersion: 2,
      requestedOutputTokens: 1407, operationId: "fixture-confirmed-cap" })
    expect(settled?.input).toMatchObject({ operationId: "fixture-confirmed-cap", provider: "minimax", status: "success",
      inputTokens: 12, outputTokens: 8 })
    expect(run.providerBodies).toHaveLength(1)
    expect(run.providerBodies[0]).toMatchObject({ max_completion_tokens: grant, model: "MiniMax-M3" })
    expect(JSON.stringify(run.providerBodies[0]?.messages)).toContain("verified-known-tool-result")
    expect(JSON.stringify(run.providerBodies[0]?.messages)).toContain("canonical_objective_verification_requirements")
    expect(JSON.stringify(run.providerBodies[0]?.messages)).toContain("candidate-total")

    // Serialize the original full request independently with the final cap and compare the entire provider body.
    const expectedBodies: Record<string, unknown>[] = []
    const control = createHarnessModelRuntime({ primary: run.newRoute.config, allowEnvironmentFallbacks: false, fetch: async (_url, init) => {
      expectedBodies.push(JSON.parse(init.body))
      return minimaxCompletion()
    } })
    const direct = control.registry.resolve({ provider: "minimax", model: profile.model })
    for await (const _event of direct.stream({ ...request, maxOutputTokens: grant })) { /* Drain the synthetic response. */ }
    expect(run.providerBodies).toEqual(expectedBodies)
  })

  it("rejects known input-only overflow on the refreshed Root before any new authorization or provider attempt", async () => {
    const run = await runRefreshedWindow(5760, false)
    expect(run.result).toMatchObject({ status: "failed", errorCode: "context_estimate_exceeded", stepCount: 3, toolCallCount: 1 })
    expect(run.diagnostics[1]).toMatchObject({ status: "known", withinWindow: false, outputReserveTokens: 4096 })
    expect(run.diagnostics[1]!.estimatedInputTokens).toBeGreaterThan(512_000)
    expect(run.timeline).toEqual(["denied:409"])
    expect(run.providerBodies).toEqual([])
    expect(run.executeTool).not.toHaveBeenCalled()
  })
})
