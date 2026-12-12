import { describe, expect, it } from "vitest"
import { buildCanonicalTurnResumeState } from "./canonical-turn-wait-resume-accounting.js"
import { PLAN_SCHEMA_REPAIR_ERROR_CODE } from "./turns/turn-execution-plan-repair.js"
import type { RecoveredArchivedWaitControl } from "./turns/turn-execution-wait.js"
import type { TaskGraphDenialProgress } from "./turns/turn-execution-types.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const recovered = {
  waitId: "wait-1", status: "waiting", stepId: "step-1", stepStatus: "streaming", finishReason: "tool_calls", errorCode: null,
  inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003, toolCallCount: 3, persistedToolCallCount: 1,
  usageDelta: { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }, stepCompletionRecorded: false, canonicalOutcomeResolved: false,
} satisfies RecoveredArchivedWaitControl
const call = { id: "call-item", type: "tool_call", status: "completed", stepId: "step-1", taskId: scope.rootTaskId,
  content: { toolCallId: "wait-call", toolName: "agent.wait", input: { taskIds: ["child-1"], mode: "all" }, status: "completed" } }
const result = { id: "result-item", type: "tool_result", status: "completed", stepId: "step-1", taskId: scope.rootTaskId,
  content: { toolCallId: "wait-call", output: { $ref: "tool-result-1", sizeBytes: 9_000, sha256: "a".repeat(64) } } }
const archivedStep = { id: "step-1", taskId: scope.rootTaskId, ordinal: 4, status: "waiting_for_tool", inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }
const archivedEvents: Array<Record<string, unknown>> = [
  { id: "start", type: "model.started", actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, correlationId: "step-1", idempotencyKey: "turn:turn-1:event:model-started:step-1", sequence: "1",
    payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test" } },
  { id: "done", type: "model.completed", actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, correlationId: "step-1", causationId: "start",
    idempotencyKey: "turn:turn-1:event:model-completed:step-1", sequence: "2",
    payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test", toolCallCount: 3 } },
  { id: "usage", type: "model.usage", actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, correlationId: "step-1", causationId: "done",
    idempotencyKey: "turn:turn-1:event:model-usage:step-1", sequence: "3",
    payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test", usage: { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 } } },
  { id: "call-finished", type: "tool_call.completed", actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: "call-item", correlationId: "wait-call", idempotencyKey: "turn:turn-1:event:tool-finished:wait-call", sequence: "4",
    payload: { taskId: scope.rootTaskId, toolCallId: "wait-call", toolName: "agent.wait", status: "completed" } },
  { id: "step-completed", type: "step.completed", actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, correlationId: "step-1", idempotencyKey: "turn:turn-1:event:step-completed:step-1", sequence: "5",
    payload: { stepId: "step-1", status: "waiting_for_dependency", toolCallCount: 3, taskId: scope.rootTaskId } },
]
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function twoCallArchivedState() {
  const createdAt = new Date("2026-10-11T12:00:00.000Z")
  const priorId = "prior-call"
  const waitCall = { ...call, id: "a-wait-call-item", createdAt }
  const waitResult = { ...result, id: "b-wait-result-item", createdAt }
  const priorCall = { ...call, id: "y-prior-call-item", createdAt,
    content: { toolCallId: priorId, toolName: "agent.plan", input: {}, status: "completed" } }
  const priorResult = { ...result, id: "z-prior-result-item", createdAt,
    content: { toolCallId: priorId, output: { planned: true } } }
  const waitFinished = archivedEvents.find(event => event.type === "tool_call.completed")!
  const priorFinished = { ...waitFinished, id: "prior-finished", itemId: priorCall.id, correlationId: priorId,
    idempotencyKey: `turn:${scope.turnId}:event:tool-finished:${priorId}`, sequence: "4",
    payload: { taskId: scope.rootTaskId, toolCallId: priorId, toolName: "agent.plan", status: "completed" } }
  const finishedWait = { ...waitFinished, itemId: waitCall.id, sequence: "5" }
  const stepCompleted = { ...archivedEvents.find(event => event.type === "step.completed")!, sequence: "6" }
  const events = [...archivedEvents.filter(event => event.type !== "tool_call.completed" && event.type !== "step.completed"),
    priorFinished, finishedWait, stepCompleted]
  // Equal item timestamps and lexical IDs put the wait before its earlier executed call.
  return { items: [waitCall, waitResult, priorCall, priorResult], events }
}

function nativeGateEvents(modelToolCallCount: number | null = 0): Array<Record<string, unknown>> {
  const modelEvents = archivedEvents.filter(event => event.type === "model.started" || event.type === "model.completed" || event.type === "model.usage")
    .map(event => {
      if (event.type !== "model.completed") return event
      const persistedPayload = record(event.payload)
      if (!persistedPayload) throw new Error("invalid test model receipt")
      const payload = { ...persistedPayload }
      if (modelToolCallCount === null) delete payload.toolCallCount
      else payload.toolCallCount = modelToolCallCount
      return { ...event, payload }
    })
  const completion = archivedEvents.find(event => event.type === "step.completed")!
  return [...modelEvents, { ...completion, sequence: "4", payload: { stepId: "step-1", status: "waiting_for_dependency", taskId: scope.rootTaskId } }]
}

function combinedNativeAndArchivedEvents(): Array<Record<string, unknown>> {
  const nativeIds: Record<string, string> = { start: "native-start", done: "native-done", usage: "native-usage", "step-completed": "native-step-completed" }
  const native = nativeGateEvents(0).map((event, index) => {
    const eventId = String(event.id)
    const id = nativeIds[eventId]!
    const type = String(event.type)
    const payload = record(event.payload) ?? {}
    return { ...event, id, sequence: String(index + 1), correlationId: "native-step",
      idempotencyKey: type === "model.started" ? `turn:${scope.turnId}:event:model-started:native-step`
        : type === "model.completed" ? `turn:${scope.turnId}:event:model-completed:native-step`
          : type === "model.usage" ? `turn:${scope.turnId}:event:model-usage:native-step`
            : `turn:${scope.turnId}:event:step-completed:native-step`,
      ...(type === "model.completed" ? { causationId: "native-start" } : {}),
      ...(type === "model.usage" ? { causationId: "native-done" } : {}),
      payload: type === "step.completed" ? { ...payload, stepId: "native-step" } : payload }
  })
  const archived = archivedEvents.map(event => ({ ...event, sequence: String(Number(event.sequence) + 4) }))
  return [...native, ...archived]
}

function build(input: {
  steps?: readonly Record<string, unknown>[]; items?: readonly Record<string, unknown>[]; events?: readonly Record<string, unknown>[]
  persistedToolCallCount?: number; recoveredWaitControl?: RecoveredArchivedWaitControl; taskGraphDenialProgress?: TaskGraphDenialProgress
}) {
  return buildCanonicalTurnResumeState({ last: { ordinal: 4, inputThroughSequence: "8", consumedInputIds: ["input-1"] }, maxOrdinal: 4,
    steps: input.steps ?? [{ ...archivedStep }], items: input.items ?? [call, result], events: input.events ?? archivedEvents,
    persistedToolCallCount: input.persistedToolCallCount ?? 1, scope, recoveredWaitControl: input.recoveredWaitControl,
    taskGraphDenialProgress: input.taskGraphDenialProgress })
}

function planRepairResume(steps: readonly Record<string, unknown>[] = [planRepairStep],
  events: readonly Record<string, unknown>[] = planRepairEvents()) {
  const last = steps[steps.length - 1]
  const maxOrdinal = steps.length ? Math.max(...steps.map(step => Number(step.ordinal))) : null
  return buildCanonicalTurnResumeState({ last: last ? { ...last, inputThroughSequence: "0", consumedInputIds: [] } : undefined,
    maxOrdinal, steps, persistedToolCallCount: 0, items: [], events, scope })
}
const planRepairStep = { id: "rejected-plan-step", taskId: scope.rootTaskId, ordinal: 4, status: "completed",
  finishReason: "tool_calls", errorCode: PLAN_SCHEMA_REPAIR_ERROR_CODE, inputTokens: 2, outputTokens: 1, estimatedCostUsd: 0.001 }
function planRepairEvents(): Array<Record<string, unknown>> {
  const identity = { actor: "orchestrator", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, correlationId: planRepairStep.id }
  const started = { ...identity, id: "plan-started", type: "model.started", causationId: null,
    idempotencyKey: `turn:${scope.turnId}:event:model-started:${planRepairStep.id}`, sequence: "20",
    payload: { taskId: scope.rootTaskId, provider: "requested", model: "requested-model" } }
  const completed = { ...identity, id: "plan-completed", type: "model.completed", causationId: started.id,
    idempotencyKey: `turn:${scope.turnId}:event:model-completed:${planRepairStep.id}`, sequence: "21",
    payload: { taskId: scope.rootTaskId, provider: "requested", model: "requested-model", toolCallCount: 0 } }
  const usage = { ...identity, id: "plan-usage", type: "model.usage", causationId: completed.id,
    idempotencyKey: `turn:${scope.turnId}:event:model-usage:${planRepairStep.id}`, sequence: "22",
    payload: { taskId: scope.rootTaskId, provider: "routed", model: "routed-model",
      usage: { inputTokens: 2, outputTokens: 1, estimatedCostUsd: 0.001 } } }
  const closed = { ...identity, id: "plan-step-completed", type: "step.completed", causationId: usage.id,
    idempotencyKey: `turn:${scope.turnId}:event:step-completed:${planRepairStep.id}`, sequence: "23",
    payload: { stepId: planRepairStep.id, status: "completed", errorCode: PLAN_SCHEMA_REPAIR_ERROR_CODE, taskId: scope.rootTaskId } }
  return [started, completed, usage, closed]
}

describe("canonical resume accounting for archived waits", () => {
  it("does not aggregate unknown provider usage as the Step's default zero", () => {
    expect(() => build({ steps: [{ ...archivedStep, errorCode: "provider_result_unknown", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }] }))
      .toThrow("provider_usage_unknown")
    expect(() => build({ steps: [{ ...archivedStep, errorCode: "provider_result_unknown", inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }] }))
      .toThrow("provider_usage_unknown")
    expect(() => buildCanonicalTurnResumeState({ maxOrdinal: null, steps: [{ errorCode: "provider_result_unknown" }],
      persistedToolCallCount: 0, items: [], events: [], scope })).toThrow("provider_usage_unknown")
    expect(build({ steps: [{ ...archivedStep, errorCode: "another_failure" }] })?.usage)
      .toEqual({ inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 })
  })
  it("restores a one-use plan repair until a later Root Step admits a model", () => {
    expect(planRepairResume()?.planSchemaRepair).toEqual({
      sourceStepId: planRepairStep.id, sourceStepOrdinal: planRepairStep.ordinal, retryPending: true,
    })
    const allocated = { id: "repair-attempt", taskId: scope.rootTaskId, ordinal: 5, status: "streaming",
      finishReason: null, errorCode: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    expect(planRepairResume([planRepairStep, allocated])?.planSchemaRepair).toEqual({
      sourceStepId: planRepairStep.id, sourceStepOrdinal: planRepairStep.ordinal, retryPending: true,
    })
    const admission = { id: "repair-attempt-started", type: "model.started", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null,
      correlationId: allocated.id, causationId: null, idempotencyKey: `turn:${scope.turnId}:event:model-started:${allocated.id}`,
      sequence: "24", payload: { taskId: scope.rootTaskId, provider: "requested", model: "requested-model" } }
    expect(planRepairResume([planRepairStep, allocated], [...planRepairEvents(), admission])?.planSchemaRepair).toEqual({
      sourceStepId: planRepairStep.id, sourceStepOrdinal: planRepairStep.ordinal, retryPending: false,
    })
  })

  it("carries restored private denial progress without changing ordinary counters", () => {
    const progress: TaskGraphDenialProgress = { taskId: scope.rootTaskId, graphRevision: 4, verificationDigest: "a".repeat(64),
      inputThroughSequence: 8n, consumedInputIds: ["input-1"], count: 2 }
    const baseline = build({})
    const resumed = build({ taskGraphDenialProgress: progress })
    expect(resumed?.taskGraphDenialProgress).toEqual(progress)
    expect(resumed).toMatchObject({ stepCount: baseline?.stepCount, toolCallCount: baseline?.toolCallCount, usage: baseline?.usage })
  })

  it("drops malformed or foreign-root denial progress before building resume state", () => {
    const progress: TaskGraphDenialProgress = { taskId: "foreign-root", graphRevision: 4, verificationDigest: "a".repeat(64),
      inputThroughSequence: 8n, consumedInputIds: ["input-1"], count: 2 }
    expect(build({ taskGraphDenialProgress: progress })?.taskGraphDenialProgress).toBeUndefined()
    expect(build({ taskGraphDenialProgress: { ...progress, taskId: scope.rootTaskId, consumedInputIds: ["", ""] } })
      ?.taskGraphDenialProgress).toBeUndefined()
  })

  it("leaves exact no-tool native gate waits on persisted usage with current and legacy model receipts", () => {
    const nativeGateStep = { ...archivedStep }
    const expectedUsage = { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }
    const current = build({ steps: [nativeGateStep], items: [], events: nativeGateEvents(0), persistedToolCallCount: 2 })
    expect(current?.toolCallCount).toBe(2)
    expect(current?.usage).toEqual(expectedUsage)

    const afterNewerStep = build({ steps: [nativeGateStep,
      { id: "step-2", ordinal: 5, status: "running", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }],
    items: [], events: nativeGateEvents(0), persistedToolCallCount: 2 })
    expect(afterNewerStep?.toolCallCount).toBe(2)
    expect(afterNewerStep?.usage).toEqual(expectedUsage)

    const legacy = build({ steps: [nativeGateStep], items: [], events: nativeGateEvents(null), persistedToolCallCount: 2 })
    expect(legacy?.toolCallCount).toBe(2)
    expect(legacy?.usage).toEqual(expectedUsage)
  })

  it("combines a native gate wait with a separate archived tool-wait suffix", () => {
    const resumed = build({ steps: [{ ...archivedStep, id: "native-step", ordinal: 3 }, { ...archivedStep }],
      items: [call, result], events: combinedNativeAndArchivedEvents(), persistedToolCallCount: 1 })
    expect(resumed?.toolCallCount).toBe(3)
    expect(resumed?.usage).toEqual({ inputTokens: 34, outputTokens: 10, estimatedCostUsd: 0.006 })
  })

  it.each([
    ["a nonzero modern model batch", () => ({ items: [], events: nativeGateEvents(1) })],
    ["an unexpected tool call", () => ({ items: [call], events: nativeGateEvents(0) })],
    ["an unexpected tool result", () => ({ items: [result], events: nativeGateEvents(0) })],
    ["an orphan archived tool result", () => ({ items: [call, result,
      { ...result, id: "orphan-result", content: { toolCallId: "orphan-call", output: { ok: true } } }], events: archivedEvents })],
    ["a duplicate native step completion", () => {
      const events = nativeGateEvents(0)
      const completion = events.find(event => event.type === "step.completed")!
      return { items: [], events: [...events, { ...completion, id: "duplicate-step-completed", sequence: "5" }] }
    }],
    ["an extra completion field", () => ({ items: [], events: nativeGateEvents(0).map(event => {
      const payload = record(event.payload)
      return event.type === "step.completed" && payload ? { ...event, payload: { ...payload, toolCallCount: 0 } } : event
    }) })],
    ["a foreign completion root", () => ({ items: [], events: nativeGateEvents(0).map(event => {
      const payload = record(event.payload)
      return event.type === "step.completed" && payload ? { ...event, payload: { ...payload, taskId: "foreign-root" } } : event
    }) })],
  ])("rejects %s instead of treating it as a no-tool gate wait", (_name, fixture) => {
    const value = fixture()
    expect(() => build({ steps: [{ ...archivedStep }], ...value, persistedToolCallCount: 2 }))
      .toThrow("archived_wait_accounting_invalid")
  })

  it("adds the full-minus-prefix suffix and usage once during the first pre-close recovery", () => {
    const streaming = { ...archivedStep, status: "streaming", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const resumed = build({ steps: [streaming], events: archivedEvents.slice(0, 4), recoveredWaitControl: recovered })
    expect(resumed).toEqual({ nextOrdinal: 5, stepCount: 1, toolCallCount: 3, inputThroughSequence: 8n, consumedInputIds: ["input-1"],
      usage: { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 } })
  })

  it("retains an already-closed wait batch after a later Step becomes current", () => {
    const resumed = build({ steps: [archivedStep, { id: "step-2", ordinal: 5, status: "running", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }] })
    expect(resumed?.toolCallCount).toBe(3)
    expect(resumed?.usage).toEqual({ inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 })
  })

  it("orders a tied-item closed prefix by exact finish receipts before retaining the full count", () => {
    const value = twoCallArchivedState()
    expect(value.items.filter(item => item.type === "tool_call").map(item => item.content.toolCallId)).toEqual(["wait-call", "prior-call"])
    const resumed = build({ items: value.items, events: value.events, persistedToolCallCount: 2 })
    expect(resumed?.toolCallCount).toBe(3)
    expect(resumed?.usage).toEqual({ inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 })
  })

  it.each([
    ["a persisted call after the wait", (events: Array<Record<string, unknown>>) => events.map(event =>
      event.id === "prior-finished" ? { ...event, sequence: "6" } : event.id === "step-completed" ? { ...event, sequence: "7" } : event)],
    ["a duplicate receipt sequence", (events: Array<Record<string, unknown>>) => events.map(event =>
      event.id === "prior-finished" ? { ...event, sequence: "5" } : event)],
    ["an invalid receipt sequence", (events: Array<Record<string, unknown>>) => events.map(event =>
      event.id === "prior-finished" ? { ...event, sequence: "invalid" } : event)],
  ])("rejects %s in historical accounting", (_name, reviseEvents) => {
    const value = twoCallArchivedState()
    expect(() => build({ items: value.items, events: reviseEvents(value.events), persistedToolCallCount: 2 }))
      .toThrow("archived_wait_accounting_invalid")
  })

  it("retains a legacy nullable-task wait only when root-owned receipts prove its closure", () => {
    const legacyStep = { ...archivedStep, taskId: null }
    const legacyItems = [call, result].map(item => ({ ...item, taskId: null }))
    const alreadyClosed = { ...recovered, stepStatus: "waiting_for_tool" as const, stepCompletionRecorded: true,
      usageDelta: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
    const resumed = build({ steps: [legacyStep, { id: "step-2", ordinal: 5, status: "running", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }],
      items: legacyItems, recoveredWaitControl: alreadyClosed })
    expect(resumed?.toolCallCount).toBe(3)
    expect(resumed?.usage).toEqual({ inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 })
    const foreign = build({ steps: [{ ...legacyStep, taskId: "foreign-root" }], items: legacyItems, recoveredWaitControl: undefined })
    expect(foreign?.toolCallCount).toBe(1)
  })

  it("does not add a suffix twice when the recovered control already has its authoritative completion", () => {
    const alreadyCompleted = { ...recovered, stepStatus: "waiting_for_tool" as const, stepCompletionRecorded: true,
      usageDelta: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }
    const resumed = build({ recoveredWaitControl: alreadyCompleted })
    expect(resumed?.toolCallCount).toBe(3)
    expect(resumed?.usage).toEqual({ inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 })
  })

  it("restores one exact root-scoped final evidence recovery marker and rejects malformed markers", () => {
    const usage = { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.01 }
    const closedRootSteps = [{ id: "step-1", taskId: scope.rootTaskId, ordinal: 4, status: "completed", errorCode: null, ...usage }]
    const started = { id: "recovery-start", type: "model.started", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null, correlationId: "step-1",
      idempotencyKey: `turn:${scope.turnId}:event:model-started:step-1`, sequence: "1",
      payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test" } }
    const completed = { id: "recovery-model", type: "model.completed", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null, correlationId: "step-1",
      causationId: started.id, idempotencyKey: `turn:${scope.turnId}:event:model-completed:step-1`, sequence: "2",
      payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test", toolCallCount: 0 } }
    const usageEvent = { id: "recovery-usage", type: "model.usage", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null, correlationId: "step-1",
      causationId: completed.id, idempotencyKey: `turn:${scope.turnId}:event:model-usage:step-1`, sequence: "3",
      payload: { taskId: scope.rootTaskId, provider: "fixture", model: "test", usage } }
    const marker = {
      id: "evidence-recovery", type: "final.rejected", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null, causationId: usageEvent.id,
      correlationId: "step-1", sequence: "4",
      idempotencyKey: `turn:${scope.turnId}:event:final-rejected:step-1:evidence-recovery-once`,
      payload: { code: "evidence_missing", blocker: "No verifiable evidence is attached to the candidate final",
        feedback: "Attach verified business or tool evidence before claiming completion", taskId: scope.rootTaskId },
    }
    const stepCompleted = { id: "recovery-step-close", type: "step.completed", actor: "orchestrator", userId: scope.userId,
      sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, itemId: null, correlationId: "step-1",
      causationId: marker.id, idempotencyKey: `turn:${scope.turnId}:event:step-completed:step-1`, sequence: "5",
      payload: { stepId: "step-1", status: "completed", taskId: scope.rootTaskId } }
    const beforeMarkerEvents = [started, completed, usageEvent]
    const recoveryEvents = [...beforeMarkerEvents, marker, stepCompleted]
    const value = build({ steps: closedRootSteps, items: [], events: recoveryEvents })
    expect(value?.finalEvidenceRecoveryUsed).toBe(true)
    expect(build({ steps: closedRootSteps, items: [], events: [...beforeMarkerEvents, stepCompleted] })?.finalEvidenceRecoveryUsed).toBeUndefined()
    expect(build({ steps: closedRootSteps, items: [], events: [...beforeMarkerEvents, { ...marker,
      idempotencyKey: "turn:foreign-turn:event:final-rejected:step-1:evidence-recovery-once" }, stepCompleted] })?.finalEvidenceRecoveryUsed).toBeUndefined()
    expect(build({ steps: closedRootSteps, items: [], events: [...beforeMarkerEvents,
      { ...marker, idempotencyKey: `turn:${scope.turnId}:event:final-rejected:step-1:ordinary` }, stepCompleted] })?.finalEvidenceRecoveryUsed).toBeUndefined()

    const malformed = [
      { ...marker, actor: "user" },
      { ...marker, sessionId: "other-session" },
      { ...marker, idempotencyKey: `turn:${scope.turnId}:event:final-rejected:other-step:evidence-recovery-once` },
      { ...marker, sequence: "0" },
      { ...marker, payload: { ...marker.payload, privateFeedback: "do not trust" } },
      { ...marker, payload: { ...marker.payload, taskId: "foreign-root" } },
    ]
    for (const changed of malformed) {
      expect(() => build({ steps: closedRootSteps, items: [], events: [...beforeMarkerEvents, changed, stepCompleted] })).toThrow("final_evidence_recovery_marker_invalid")
    }
    expect(() => build({ steps: [...closedRootSteps, ...closedRootSteps], items: [], events: recoveryEvents }))
      .toThrow("final_evidence_recovery_marker_invalid")
    expect(() => build({ steps: closedRootSteps, items: [], events: [...recoveryEvents, { ...marker, id: "duplicate-evidence-recovery", sequence: "6" }] }))
      .toThrow("final_evidence_recovery_marker_invalid")

    expect(() => build({ steps: [{ ...closedRootSteps[0]!, status: "streaming", inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }],
      items: [], events: [...beforeMarkerEvents, marker] }))
      .toThrow("final_evidence_recovery_marker_invalid")
    expect(() => build({ steps: closedRootSteps, items: [], events: recoveryEvents.filter(event => event.type !== "model.usage") }))
      .toThrow("final_evidence_recovery_marker_invalid")
    expect(() => build({ steps: [{ ...closedRootSteps[0]!, inputTokens: 3 }], items: [], events: recoveryEvents }))
      .toThrow("final_evidence_recovery_marker_invalid")
    expect(() => build({ steps: closedRootSteps, items: [], events: recoveryEvents.map(event => event.type === "step.completed"
      ? { ...event, causationId: "unrelated-event" } : event) }))
      .toThrow("final_evidence_recovery_marker_invalid")
  })

  it("rejects mismatched historical model and Step completion counts", () => {
    const mismatched = archivedEvents.map(event => event.type === "step.completed"
      ? { ...event, payload: { stepId: "step-1", status: "waiting_for_dependency", toolCallCount: 4, taskId: scope.rootTaskId } }
      : event)
    expect(() => build({ events: mismatched })).toThrow("archived_wait_accounting_invalid")
  })

  it("keeps ordinary legacy resume counts based on persisted calls", () => {
    const resumed = build({ steps: [{ id: "legacy", ordinal: 1, status: "completed", inputTokens: "4", outputTokens: "2", estimatedCostUsd: "0.5" }],
      items: [], events: [], persistedToolCallCount: 6, recoveredWaitControl: undefined })
    expect(resumed).toEqual({ nextOrdinal: 5, stepCount: 1, toolCallCount: 6, inputThroughSequence: 8n, consumedInputIds: ["input-1"],
      usage: { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.5 } })
  })
})
