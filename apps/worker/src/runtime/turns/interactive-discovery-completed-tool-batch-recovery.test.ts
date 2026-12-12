import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { readInteractiveDiscoveryStepCausalEvents, readInteractiveDiscoveryStepCausalProof, readInteractiveDiscoveryStepItems,
  type InteractiveDiscoveryRecoveryStage } from "./interactive-discovery-completed-tool-batch-causal-proof.js"

const mocks = vi.hoisted(() => ({
  append: vi.fn(async () => [{ id: "closed-event" }]),
  binding: vi.fn(async () => "a".repeat(64)),
  session: vi.fn(async () => true),
  turn: vi.fn(async () => true),
  admission: vi.fn(async () => undefined),
  agendaKey: vi.fn((stepId: string) => `cognitive-agenda:${stepId}`),
}))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: mocks.append }))
vi.mock("./turn-agenda-context-binding.js", () => ({ readAgendaContextBindingDigest: mocks.binding }))
vi.mock("./turn-engine-owner-sql.js", () => ({
  lockTurnEngineOpenSession: mocks.session, lockTurnEngineOwnedTurn: mocks.turn,
}))
vi.mock("../session-gate.js", () => ({ assertSessionWorkAdmission: mocks.admission }))
vi.mock("./cognitive-agenda-receipt.js", () => ({
  COGNITIVE_AGENDA_EVENT_TYPE: "cognitive.agenda", cognitiveAgendaReceiptIdempotencyKey: mocks.agendaKey,
  parseCognitiveAgendaReceipt: (payload: unknown) => payload,
}))

import { recoverInteractiveDiscoveryCompletedToolBatch } from "./interactive-discovery-completed-tool-batch-recovery.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const lease = { ...scope, ownerId: "worker-1", leaseVersion: 4, leaseStartedAt: new Date("2026-12-05T00:00:00Z"), leaseExpiresAt: new Date("2030-01-01T00:00:00Z") }
const stepId = "step-1", callId = "call-1", callItemId = "call-item-1", resultItemId = "result-item-1"
const agenda = { schemaVersion: "agenda-test", ...scope, stepId, resumeFence: { inputThroughSequence: "4", consumedInputIds: ["input-1"] } }
const usage = { inputTokens: 17, outputTokens: 5, estimatedCostUsd: 0.003 }
type EventRow = {
  id: string; type: string; userId: string; sessionId: string; turnId: string; taskId: string; actor: string
  itemId: string | null; correlationId: string; causationId: string | null; sequence: string; idempotencyKey: string
  eventItemType: string | null; eventItemStepId: string | null; eventItemTaskId: string | null; payload: unknown
  [key: string]: unknown
}

function toolLifecycleMirror(callId: string, toolName: string, phase: "started" | "completed", sequence: number, output: unknown): EventRow {
  const input = toolName === "agent.list" ? {} : { query: "Dublin" }
  const sourcePayload = phase === "started"
    ? { toolCallId: callId, toolName, toolVersion: "1", status: "started", input }
    : { toolCallId: callId, toolName, toolVersion: "1", status: "completed", output, errorCode: null }
  const digest = createHash("sha256").update(JSON.stringify(sourcePayload)).digest("hex").slice(0, 24)
  return { id: `tool-lifecycle:turn:${scope.rootTaskId}:${callId}:${phase}:${digest}`,
    type: phase === "started" ? "tool_call.started" : "tool_call.completed", ...scope, taskId: scope.rootTaskId,
    actor: "orchestrator", itemId: null,
    correlationId: callId, causationId: null, sequence: String(sequence),
    idempotencyKey: `turn:${scope.rootTaskId}:tool-lifecycle:${callId}:${phase}:${digest}`,
    eventItemType: null, eventItemStepId: null, eventItemTaskId: null, payload: phase === "started" ? null : sourcePayload }
}

function refreshToolLifecycleMirror(f: ReturnType<typeof fixture>, callId: string, toolName: string, phase: "started" | "completed", output: unknown) {
  const type = phase === "started" ? "tool_call.started" : "tool_call.completed"
  const current = f.events.find(row => row.type === type && row.correlationId === callId && row.itemId === null)
  if (!current) throw new Error("fixture_tool_lifecycle_mirror_missing")
  Object.assign(current, toolLifecycleMirror(callId, toolName, phase, Number(current.sequence), output))
}

function event(type: string, id: string, sequence: number, patch: Record<string, unknown> = {}): EventRow {
  const row: EventRow = { id, type, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    actor: "orchestrator", itemId: null, correlationId: stepId, causationId: null, sequence: String(sequence),
    idempotencyKey: `turn:${scope.turnId}:event:${type.replaceAll(".", "-")}:${stepId}`, eventItemType: null, eventItemStepId: null,
    eventItemTaskId: null, payload: null, ...patch }
  if (type === "tool_call.completed") setToolCompletionPayload(row, row.payload)
  return row
}
function setToolCompletionPayload(row: EventRow, value: unknown): void {
  const keys = ["toolCallId", "toolName", "status", "errorCode", "taskId"]
  const payload = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  Object.assign(row, { payload: value, toolCompletionPayload: payload ? Object.fromEntries(keys.map(key => [key, payload[key]])) : null,
    toolCompletionPayloadClosed: !!payload && Object.keys(payload).length === keys.length && keys.every(key => Object.hasOwn(payload, key)) })
}
function itemEvent(type: string, id: string, sequence: number, itemId: string, itemType: string, key: string, patch: Record<string, unknown> = {}) {
  return event(type, id, sequence, { itemId, correlationId: type === "item.started" ? stepId : itemId,
    idempotencyKey: `turn:${scope.turnId}:event:${key}`, eventItemType: itemType, eventItemStepId: stepId,
    eventItemTaskId: scope.rootTaskId, ...patch })
}
function fixture() {
  const step = { id: stepId, taskId: scope.rootTaskId, ordinal: 0, attempt: 1, status: "streaming", finishReason: null, errorCode: null,
    completedAt: null, inputThroughSequence: "4", consumedInputIds: ["input-1"], providerResponseId: null,
    providerConversationId: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
  const lockedStep = { ...step, modelProfileSnapshot: { provider: "fixture", model: "fixture-model" } }
  const turn = { source: "user", executionMode: "canonical_task_graph", status: "in_progress", input: {
    goal: "Find relevant jobs", clientMessageId: "start-1", intent: { kind: "interactive_discovery_shortlist", version: 1 },
    content: [{ type: "text", text: "Find relevant jobs" }],
  } }
  const call = { id: callItemId, stepId, taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 1,
    content: { toolCallId: callId, toolName: "jobs.search", toolVersion: "1", status: "completed", errorCode: null, input: { query: "Dublin" } } }
  const result = { id: resultItemId, stepId, taskId: scope.rootTaskId, type: "tool_result", status: "completed", phase: null, revision: 1,
    content: { toolCallId: callId, output: { jobs: [{ title: "Engineer" }] }, errorCode: null } }
  const items = [call, result] as Record<string, unknown>[]
  const start = event("model.started", "model-start", 3, { causationId: "agenda-event", payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId } })
  const completed = event("model.completed", "model-done", 4, { causationId: start.id, payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, toolCallCount: 1 } })
  const modelUsage = event("model.usage", "model-usage", 5, { causationId: completed.id, payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, usage } })
  const agendaEvent = event("cognitive.agenda", "agenda-event", 2, { causationId: "step-start", idempotencyKey: `turn:${scope.turnId}:event:cognitive-agenda:${stepId}`, payload: agenda })
  const stepStart = event("step.started", "step-start", 1, { payload: { stepId, ordinal: 0, taskId: scope.rootTaskId }, idempotencyKey: `turn:${scope.turnId}:event:step-started:${stepId}` })
  const callStart = itemEvent("item.started", "call-start", 6, callItemId, "tool_call", `item-started:${callItemId}`, { causationId: modelUsage.id })
  const toolStart = event("tool_call.started", "tool-start", 7, { correlationId: callId, itemId: callItemId,
    causationId: callStart.id, idempotencyKey: `turn:${scope.turnId}:event:tool-started:${callId}`,
    eventItemType: "tool_call", eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId })
  const lifecycleStart = toolLifecycleMirror(callId, "jobs.search", "started", 8, null)
  const lifecycleDone = toolLifecycleMirror(callId, "jobs.search", "completed", 9, (result.content as Record<string, unknown>).output)
  const callDone = itemEvent("item.completed", "call-done", 10, callItemId, "tool_call", `tool-call-completed:${callId}:${callItemId}:1`, { causationId: toolStart.id })
  const toolDone = event("tool_call.completed", "tool-done", 11, { correlationId: callId, itemId: callItemId, causationId: callDone.id,
    idempotencyKey: `turn:${scope.turnId}:event:tool-finished:${callId}`, eventItemType: "tool_call", eventItemStepId: stepId,
    eventItemTaskId: scope.rootTaskId, payload: { toolCallId: callId, toolName: "jobs.search", status: "completed", errorCode: null, taskId: scope.rootTaskId } })
  const resultStart = itemEvent("item.started", "result-start", 12, resultItemId, "tool_result", `item-started:${resultItemId}`, { causationId: toolDone.id })
  const resultDone = itemEvent("item.completed", "result-done", 13, resultItemId, "tool_result", `tool-result-completed:${callId}:${resultItemId}:1`, { causationId: resultStart.id })
  const events: EventRow[] = [stepStart, agendaEvent, start, completed, modelUsage, callStart, toolStart, lifecycleStart, lifecycleDone, callDone, toolDone, resultStart, resultDone]
  const client = { release: vi.fn(), query: vi.fn(async (sql: string) => {
    if (sql.includes("\"sub_agent_tasks\" AS task")) return { rows: [{ id: scope.rootTaskId, attemptCount: 1, status: "running", interruptRequestedAt: null, recoverableLease: true }] }
    if (sql.includes("FROM \"agent_steps\"")) return { rows: [lockedStep] }
    if (sql.includes("FROM \"agent_items\" AS item")) return { rows: items.filter(row => row.stepId === stepId).map(row => {
      const content = row.content && typeof row.content === "object" && !Array.isArray(row.content) ? row.content as Record<string, unknown> : null
      const data = content?.data && typeof content.data === "object" && !Array.isArray(content.data) ? content.data as Record<string, unknown> : null
      const closed = row.type === "subagent_activity" && !!content && Object.keys(content).sort().join(",") === "data,operation"
        && !!data && Object.keys(data).join(",") === "count"
      return { id: row.id, stepId: row.stepId, taskId: row.taskId, type: row.type, status: row.status, phase: row.phase, revision: row.revision,
        activityOperation: row.type === "subagent_activity" ? content?.operation : null, activityContentClosed: closed,
        activityCount: closed ? data?.count : null, activityCompleted: row.type === "subagent_activity" && row.completedAt instanceof Date }
    }) }
    if (sql.includes("FROM \"agent_events\" AS event")) {
      const ordered = [...events].sort((left, right) => Number(left.sequence) - Number(right.sequence))
      return { rows: sql.includes('event_item."stepId"=$5') ? ordered.filter(row => row.correlationId === stepId
        || row.eventItemStepId === stepId || (row.payload && typeof row.payload === "object" && (row.payload as Record<string, unknown>).stepId === stepId)) : ordered }
    }
    if (sql.startsWith("UPDATE \"agent_steps\"")) return { rows: [], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }) }
  return { scope, lease, agenda, usage, step, lockedStep, turn, call, result, items, events, client }
}

function addWriterOutputBridge(f: ReturnType<typeof fixture>) {
  const reason = { id: "reason-1", stepId, taskId: scope.rootTaskId, type: "reasoning_summary", status: "completed", phase: "commentary", revision: 2, content: null }
  const commentary = { id: "commentary-1", stepId, taskId: scope.rootTaskId, type: "agent_message", status: "completed", phase: "commentary", revision: 2, content: null }
  const chain = [
    itemEvent("item.started", "reason-start", 6, reason.id, reason.type, `item-started:${reason.id}`, { causationId: "model-usage" }),
    itemEvent("item.delta", "reason-delta", 7, reason.id, reason.type, `reasoning-delta:${reason.id}:1`, { correlationId: reason.id, causationId: "reason-start" }),
    itemEvent("item.completed", "reason-done", 8, reason.id, reason.type, `reasoning-completed:${reason.id}:2`, { correlationId: reason.id, causationId: "reason-delta" }),
    itemEvent("item.started", "commentary-start", 9, commentary.id, commentary.type, `item-started:${commentary.id}`, { causationId: "reason-done" }),
    itemEvent("item.delta", "commentary-delta", 10, commentary.id, commentary.type, `commentary-delta:${commentary.id}:1`, { correlationId: commentary.id, causationId: "commentary-start" }),
    itemEvent("item.completed", "commentary-done", 11, commentary.id, commentary.type, `commentary-completed:${commentary.id}:2`, { correlationId: commentary.id, causationId: "commentary-delta" }),
  ]
  f.events.push(...chain)
  for (const row of f.events) if (Number(row.sequence) >= 6 && !chain.includes(row)) row.sequence = String(Number(row.sequence) + chain.length)
  Object.assign(f.events.find(row => row.id === "call-start")!, { causationId: "commentary-done" })
  f.items.push(reason, commentary)
}

function addListActivity(f: ReturnType<typeof fixture>, call: Record<string, unknown> = f.call, result: Record<string, unknown> = f.result,
  toolDone: Record<string, unknown> = f.events.find(row => row.id === "tool-done")!, at = 9, itemId = "activity-item", shiftExisting = true) {
  const callContent = call.content as Record<string, unknown>, callId = String(callContent.toolCallId)
  callContent.toolName = "agent.list"
  callContent.input = {}
  ;(result.content as Record<string, unknown>).output = { tasks: [] }
  setToolCompletionPayload(toolDone as EventRow, { ...(toolDone.payload as Record<string, unknown>), toolName: "agent.list" })
  if (f.events.some(row => row.correlationId === callId && row.itemId === null && row.type === "tool_call.started")) {
    refreshToolLifecycleMirror(f, callId, "agent.list", "started", null)
    refreshToolLifecycleMirror(f, callId, "agent.list", "completed", { tasks: [] })
  }
  if (shiftExisting) for (const row of f.events.filter(row => Number(row.sequence) >= at)) row.sequence = String(Number(row.sequence) + 1)
  const activity = { id: itemId, stepId, taskId: scope.rootTaskId, type: "subagent_activity", status: "completed", phase: "commentary",
    revision: 0, completedAt: new Date(), content: { operation: "list_subagents", data: { count: 1 } } }
  f.items.push(activity)
  ;(f.events as Record<string, unknown>[]).push({ id: `${itemId}-event`, type: "item.completed", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, actor: "tool", itemId: activity.id, sequence: String(at), correlationId: scope.turnId, causationId: null,
    idempotencyKey: `coordination-activity:${scope.sessionId}:${callId}:list_subagents`, eventItemType: "subagent_activity",
    eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId, activityPayloadType: "subagent_activity",
    activityPayloadOperation: "list_subagents", activityPayloadStatus: "completed", activityPayloadClosed: true, payload: null })
  return activity
}

function addSecondListCall(f: ReturnType<typeof fixture>) {
  const secondId = "call-2", secondCallItemId = "call-item-2", secondResultItemId = "result-item-2"
  const secondCall = { ...f.call, id: secondCallItemId, content: { ...(f.call.content as Record<string, unknown>), toolCallId: secondId } }
  const secondResult = { ...f.result, id: secondResultItemId,
    content: { ...(f.result.content as Record<string, unknown>), toolCallId: secondId } }
  ;(f.items as Record<string, unknown>[]).push(secondCall, secondResult)
  const modelDone = f.events.find(row => row.id === "model-done")!
  Object.assign(modelDone, { payload: { ...(modelDone.payload as unknown as Record<string, unknown>), toolCallCount: 2 } })
  const callStart = itemEvent("item.started", "call-start-2", 15, secondCallItemId, "tool_call", `item-started:${secondCallItemId}`, { causationId: "result-done" })
  const toolStart = event("tool_call.started", "tool-start-2", 16, { correlationId: secondId, itemId: secondCallItemId,
    causationId: callStart.id, idempotencyKey: `turn:${scope.turnId}:event:tool-started:${secondId}`, eventItemType: "tool_call",
    eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId })
  const lifecycleStart = toolLifecycleMirror(secondId, "agent.list", "started", 17, null)
  const callDone = itemEvent("item.completed", "call-done-2", 20, secondCallItemId, "tool_call",
    `tool-call-completed:${secondId}:${secondCallItemId}:1`, { causationId: toolStart.id })
  const toolDone = event("tool_call.completed", "tool-done-2", 21, { correlationId: secondId, itemId: secondCallItemId,
    causationId: callDone.id, idempotencyKey: `turn:${scope.turnId}:event:tool-finished:${secondId}`, eventItemType: "tool_call",
    eventItemStepId: stepId, eventItemTaskId: scope.rootTaskId,
    payload: { toolCallId: secondId, toolName: "agent.list", status: "completed", errorCode: null, taskId: scope.rootTaskId } })
  const lifecycleDone = toolLifecycleMirror(secondId, "agent.list", "completed", 19, { tasks: [] })
  const resultStart = itemEvent("item.started", "result-start-2", 22, secondResultItemId, "tool_result",
    `item-started:${secondResultItemId}`, { causationId: toolDone.id })
  const resultDone = itemEvent("item.completed", "result-done-2", 23, secondResultItemId, "tool_result",
    `tool-result-completed:${secondId}:${secondResultItemId}:1`, { causationId: resultStart.id })
  addListActivity(f, secondCall, secondResult, toolDone, 18, "activity-item-2", false)
  f.events.push(callStart, toolStart, lifecycleStart, lifecycleDone, callDone, toolDone, resultStart, resultDone)
}

describe("completed interactive discovery tool-batch recovery", () => {
  beforeEach(() => vi.clearAllMocks())

  it.each(["sync throw", "async rejection"] as const)("isolates direct causal reader diagnostics that %s", async failureMode => {
    const proofItems = [{ id: "proof-item", stepId, taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 1 }]
    const proofEvents = [{ id: "proof-event", type: "step.started", sequence: "1" }]
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_items" AS item') ? proofItems : proofEvents }))
    const reporter = vi.fn((_stage: InteractiveDiscoveryRecoveryStage) => {
      if (failureMode === "sync throw") throw new Error("private diagnostic failure")
      return Promise.reject(new Error("private diagnostic failure"))
    })
    const readers: Array<() => Promise<unknown>> = [
      () => readInteractiveDiscoveryStepItems({ query } as never, scope, stepId, reporter),
      () => readInteractiveDiscoveryStepCausalEvents({ query } as never, scope, stepId, reporter),
      () => readInteractiveDiscoveryStepCausalProof({ query } as never, scope, stepId, reporter),
    ]
    const expected = [proofItems, proofEvents, { items: proofItems, events: proofEvents }]
    const queryCounts = [1, 1, 2]
    const expectedStages: InteractiveDiscoveryRecoveryStage[][] = [["causal_items_query_started"], ["causal_events_query_started"],
      ["causal_items_query_started", "causal_events_query_started"]]
    for (let index = 0; index < readers.length; index += 1) {
      query.mockClear(); reporter.mockClear()
      await expect(readers[index]!()).resolves.toEqual(expected[index])
      expect(query).toHaveBeenCalledTimes(queryCounts[index])
      expect(reporter.mock.calls.map(([stage]) => stage)).toEqual(expectedStages[index])
      await new Promise<void>(resolve => setImmediate(resolve))
    }

    const queryFailure = new Error("private query failure")
    const failingQuery = vi.fn(async () => { throw queryFailure })
    const failingReaders: Array<() => Promise<unknown>> = [
      () => readInteractiveDiscoveryStepItems({ query: failingQuery } as never, scope, stepId, reporter),
      () => readInteractiveDiscoveryStepCausalEvents({ query: failingQuery } as never, scope, stepId, reporter),
      () => readInteractiveDiscoveryStepCausalProof({ query: failingQuery } as never, scope, stepId, reporter),
    ]
    const expectedFailureStages: InteractiveDiscoveryRecoveryStage[][] = [
      ["causal_items_query_started", "causal_items_query_failed_other"],
      ["causal_events_query_started"],
      ["causal_items_query_started", "causal_items_query_failed_other"],
    ]
    for (let index = 0; index < failingReaders.length; index += 1) {
      reporter.mockClear(); failingQuery.mockClear()
      await expect(failingReaders[index]!()).rejects.toBe(queryFailure)
      expect(failingQuery).toHaveBeenCalledTimes(1)
      expect(reporter.mock.calls.map(([stage]) => stage)).toEqual(expectedFailureStages[index])
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  })

  it("closes only the exact persisted tool batch and reuses its known usage", async () => {
    const f = fixture()
    const stages: string[] = []
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z"), reportStage: stage => stages.push(stage) })
    expect(recovered).toEqual({ toolCallCount: 1, usage })
    expect(stages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started",
      "context_binding_read_started", "step_update_started", "step_event_append_started", "tool_batch_recovered"])
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("SET \"status\"='completed'"), [
      usage.inputTokens, usage.outputTokens, usage.estimatedCostUsd, expect.any(Date), stepId, scope.sessionId, scope.turnId, scope.rootTaskId,
    ])
    expect(mocks.append).toHaveBeenCalledWith({}, [expect.objectContaining({ type: "step.completed", causationId: "result-done",
      payload: { stepId, status: "completed", toolCallCount: 1, taskId: scope.rootTaskId } })], f.client)
    expect(mocks.binding).toHaveBeenCalledWith(f.client, { ...scope, stepId }, stepId, "agenda-event")
  })

  it.each([
    ["tool call is still at its creation revision", (f: ReturnType<typeof fixture>) => { f.call.revision = 0 }],
    ["tool call is still incomplete at its creation revision", (f: ReturnType<typeof fixture>) => {
      f.call.revision = 0; f.call.status = "started"
    }],
    ["tool call has an extra revision", (f: ReturnType<typeof fixture>) => { f.call.revision = 2 }],
    ["tool result is still at its creation revision", (f: ReturnType<typeof fixture>) => { f.result.revision = 0 }],
    ["tool result is still incomplete at its creation revision", (f: ReturnType<typeof fixture>) => {
      f.result.revision = 0; f.result.status = "started"
    }],
    ["tool result has an extra revision", (f: ReturnType<typeof fixture>) => { f.result.revision = 2 }],
    ["tool call completion key claims another revision", (f: ReturnType<typeof fixture>) => {
      Object.assign(f.events.find(row => row.id === "call-done")!, { idempotencyKey: `turn:${scope.turnId}:event:tool-call-completed:${callId}:${callItemId}:2` })
    }],
    ["tool result completion key claims another revision", (f: ReturnType<typeof fixture>) => {
      Object.assign(f.events.find(row => row.id === "result-done")!, { idempotencyKey: `turn:${scope.turnId}:event:tool-result-completed:${callId}:${resultItemId}:2` })
    }],
  ])("rejects incomplete or forged tool item revision evidence: %s", async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date() })).resolves.toBeNull()
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it.each([
    ["foreign call-item event", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id === "call-start")!, { userId: "foreign-user" }) }, "tool_batch_item_lifecycle_call_rejected"],
    ["missing generic lifecycle start mirror", (f: ReturnType<typeof fixture>) => { f.events.splice(f.events.findIndex(row => row.id.startsWith("tool-lifecycle:turn:root-1:call-1:started:")), 1) }, "tool_batch_lifecycle_mirror_rejected"],
    ["duplicate generic lifecycle completion mirror", (f: ReturnType<typeof fixture>) => { f.events.push({ ...f.events.find(row => row.id.startsWith("tool-lifecycle:turn:root-1:call-1:completed:"))!, sequence: "10" }) }, "tool_batch_lifecycle_mirror_rejected"],
    ["lifecycle mirror has foreign owner scope", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id.startsWith("tool-lifecycle:turn:root-1:call-1:completed:"))!, { taskId: "foreign-root" }) }, "tool_batch_lifecycle_mirror_rejected"],
    ["wrong tool-start key", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id === "tool-start")!, { idempotencyKey: "foreign-key" }) }, "tool_batch_item_lifecycle_tool_start_rejected"],
    ["wrong tool-completion task", (f: ReturnType<typeof fixture>) => { setToolCompletionPayload(f.events.find(row => row.id === "tool-done")!, { toolCallId: callId, toolName: "jobs.search", status: "completed", errorCode: null, taskId: "foreign-root" }) }, "tool_batch_item_lifecycle_tool_completion_rejected"],
    ["tool-completion projection is not closed", (f: ReturnType<typeof fixture>) => { f.events.find(row => row.id === "tool-done")!.toolCompletionPayloadClosed = false }, "tool_batch_item_lifecycle_tool_completion_rejected"],
    ["wrong result-completion revision key", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id === "result-done")!, { idempotencyKey: `turn:${scope.turnId}:event:tool-result-completed:${callId}:${resultItemId}:2` }) }, "tool_batch_item_lifecycle_result_rejected"],
    ["detached causal link", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id === "result-start")!, { causationId: "foreign-event" }) }, "tool_batch_item_lifecycle_causation_rejected"],
    ["non-increasing event sequence", (f: ReturnType<typeof fixture>) => { Object.assign(f.events.find(row => row.id === "tool-start")!, { sequence: "6" }) }, "tool_batch_causal_chain_rejected"],
  ] as const)("rejects mismatched lifecycle proof: %s", async (_label, mutate, expectedStage) => {
    const f = fixture(), stages: string[] = []
    mutate(f)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date(), reportStage: stage => stages.push(stage) })).resolves.toBeNull()
    expect(stages).toContain(expectedStage)
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("rejects a call ID reused by another Step before writing recovery state", async () => {
    const f = fixture()
    f.items.push({ id: "prior-call-item", stepId: "prior-step", taskId: scope.rootTaskId,
      type: "tool_call", status: "completed", phase: null, revision: 1, content: { toolCallId: callId } })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date() })).rejects.toThrow("tool_result_replay_uncertain")
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it.each([
    ["missing tool-call item completion", "call-done", "tool_batch_call_item_completion_inventory_rejected"],
    ["missing tool start", "tool-start", "tool_batch_tool_start_missing_rejected"],
    ["missing tool completion", "tool-done", "tool_batch_tool_completion_inventory_rejected"],
    ["missing tool-result item start", "result-start", "tool_batch_result_item_start_inventory_rejected"],
    ["missing tool-result item completion", "result-done", "tool_batch_result_item_completion_inventory_rejected"],
  ] as const)("classifies missing lifecycle evidence without closing the Step: %s", async (_label, eventId, expectedStage) => {
    const f = fixture(), stages: string[] = []
    f.events.splice(f.events.findIndex(row => row.id === eventId), 1)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date(), reportStage: stage => stages.push(stage) })).resolves.toBeNull()
    expect(stages).toContain(expectedStage)
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("classifies duplicate tool-start evidence as ambiguous without closing the Step", async () => {
    const f = fixture(), stages: string[] = [], start = f.events.find(row => row.id === "tool-start")!
    f.events.push({ ...start, id: "duplicate-tool-start", sequence: "12", idempotencyKey: `turn:${scope.turnId}:event:tool-started:duplicate-tool-start` })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date(), reportStage: stage => stages.push(stage) })).resolves.toBeNull()
    expect(stages).toContain("tool_batch_tool_start_ambiguous_rejected")
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("reports only the current owner-query boundary when its SQL operation fails", async () => {
    const f = fixture(), stages: string[] = [], failure = Object.assign(new Error("private fixture error"), { code: "42703" })
    mocks.session.mockRejectedValueOnce(failure)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date(), reportStage: stage => stages.push(stage) })).rejects.toBe(failure)
    expect(stages).toEqual(["session_lock_started"])
    expect(mocks.append).not.toHaveBeenCalled()

    const causal = fixture(), causalStages: string[] = [], original = causal.client.query.getMockImplementation()!
    causal.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM "agent_items" AS item')) throw failure
      return original(sql)
    })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: causal.client as never, pool: {} as never, lease: causal.lease,
      turn: causal.turn, rootTaskId: scope.rootTaskId, step: causal.step, steps: [causal.step], items: causal.items, events: causal.events,
      agenda: causal.agenda as never, now: new Date(), reportStage: stage => causalStages.push(stage) })).rejects.toBe(failure)
    expect(causalStages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_items_query_failed_database_undefined_column"])
  })

  it("keeps synchronous and asynchronous diagnostic observer failures outside recovery", async () => {
    const syncReporter = vi.fn((_stage: string) => { throw new Error("sync diagnostic failure") })
    const asyncReporter = vi.fn(async (_stage: string) => { throw new Error("async diagnostic failure") })
    for (const reportStage of [syncReporter, asyncReporter]) {
      const f = fixture()
      await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
        turn: { ...f.turn, status: "failed" }, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items,
        events: f.events, agenda: f.agenda as never, now: new Date(), reportStage })).resolves.toBeNull()
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(syncReporter).toHaveBeenCalledWith("candidate_ineligible")
    expect(asyncReporter).toHaveBeenCalledWith("candidate_ineligible")
  })

  it("continues a fully durable batch through real reasoning and commentary item lifecycles", async () => {
    const f = fixture()
    addWriterOutputBridge(f)
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z") })
    expect(recovered).toEqual({ toolCallCount: 1, usage })
    expect(mocks.append).toHaveBeenCalledWith({}, [expect.objectContaining({ type: "step.completed", causationId: "result-done" })], f.client)
  })

  it("continues a real agent.list batch only through its exact durable activity call association", async () => {
    const f = fixture()
    addListActivity(f)
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items.filter(item => item.type !== "subagent_activity"), events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z") })
    expect(recovered).toEqual({ toolCallCount: 1, usage })
    expect(mocks.append).toHaveBeenCalledWith({}, [expect.objectContaining({ type: "step.completed", causationId: "result-done" })], f.client)
  })

  it("keeps repeated agent.list calls isolated by their own call key and span", async () => {
    const f = fixture()
    addListActivity(f, f.call, f.result, f.events.find(row => row.id === "tool-done")!, 9, "activity-item-1", true)
    addSecondListCall(f)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items.filter(item => item.type !== "subagent_activity"), events: f.events,
      agenda: f.agenda as never, now: new Date() })).resolves.toMatchObject({ toolCallCount: 2 })
    expect(mocks.append).toHaveBeenCalledWith({}, [expect.objectContaining({ type: "step.completed", payload: expect.objectContaining({ toolCallCount: 2 }) })], f.client)
  })

  it.each([
    ["second activity reuses the first call key", (f: ReturnType<typeof fixture>) => {
      addListActivity(f, f.call, f.result, f.events.find(row => row.id === "tool-done")!, 9, "activity-item-1", true); addSecondListCall(f)
      Object.assign(f.events.find(row => row.id === "activity-item-2-event")!, { idempotencyKey: `coordination-activity:${scope.sessionId}:${callId}:list_subagents` })
    }],
    ["second activity escapes its call span", (f: ReturnType<typeof fixture>) => {
      addListActivity(f, f.call, f.result, f.events.find(row => row.id === "tool-done")!, 9, "activity-item-1", true); addSecondListCall(f)
      Object.assign(f.events.find(row => row.id === "activity-item-2-event")!, { sequence: "22" })
    }],
  ])("fails closed when repeated agent.list calls lose distinct proof: %s", async (_label, mutate) => {
    const f = fixture(); mutate(f)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date() })).resolves.toBeNull()
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it.each([
    ["missing activity event", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); f.events.splice(f.events.findIndex(row => row.id === "activity-item-event"), 1)
    }],
    ["wrong call key", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.events.find(row => row.id === "activity-item-event")!, { idempotencyKey: "other-call" })
    }],
    ["activity outside call span", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.events.find(row => row.id === "activity-item-event")!, { sequence: "6" })
    }],
    ["foreign activity owner", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.events.find(row => row.id === "activity-item-event")!, { taskId: "foreign-root" })
    }],
    ["activity item from another Step", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.items.find(row => row.id === "activity-item")!, { stepId: "foreign-step" })
    }],
    ["activity item from another task", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.items.find(row => row.id === "activity-item")!, { taskId: "foreign-root" })
    }],
    ["duplicate activity item", (f: ReturnType<typeof fixture>) => {
      const activity = addListActivity(f); f.items.push({ ...activity, id: "duplicate-activity" })
    }],
    ["activity item has an updated revision", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.items.find(row => row.id === "activity-item")!, { revision: 1 })
    }],
    ["activity item has multiple updates", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); Object.assign(f.items.find(row => row.id === "activity-item")!, { revision: 2 })
    }],
    ["other tool activity", (f: ReturnType<typeof fixture>) => {
      addListActivity(f); (f.call.content as Record<string, unknown>).toolName = "jobs.search"
      const toolDone = f.events.find(row => row.id === "tool-done")!
      setToolCompletionPayload(toolDone, { ...(toolDone.payload as unknown as Record<string, unknown>), toolName: "jobs.search" })
    }],
  ])("fails closed for %s", async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items.filter(item => item.type !== "subagent_activity"), events: f.events,
      agenda: f.agenda as never, now: new Date() })).resolves.toBeNull()
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it("reports proof rejection separately from context-binding mismatch", async () => {
    const proofRejected = fixture(), proofStages: string[] = []
    Object.assign(proofRejected.events[4]!, { causationId: "detached-completion" })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: proofRejected.client as never, pool: {} as never, lease: proofRejected.lease,
      turn: proofRejected.turn, rootTaskId: scope.rootTaskId, step: proofRejected.step, steps: [proofRejected.step], items: proofRejected.items,
      events: proofRejected.events, agenda: proofRejected.agenda as never, now: new Date(), reportStage: stage => proofStages.push(stage) })).resolves.toBeNull()
    expect(proofStages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started",
      "tool_batch_model_usage_rejected", "tool_batch_proof_rejected"])

    const bindingRejected = fixture(), bindingStages: string[] = []
    mocks.binding.mockResolvedValueOnce("")
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: bindingRejected.client as never, pool: {} as never, lease: bindingRejected.lease,
      turn: bindingRejected.turn, rootTaskId: scope.rootTaskId, step: bindingRejected.step, steps: [bindingRejected.step], items: bindingRejected.items,
      events: bindingRejected.events, agenda: bindingRejected.agenda as never, now: new Date(), reportStage: stage => bindingStages.push(stage) })).resolves.toBeNull()
    expect(bindingStages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started",
      "context_binding_read_started", "context_binding_mismatch"])
    expect(bindingRejected.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
  })

  it("separates loaded-item projection and reasoning/commentary lifecycle proof failures", async () => {
    const projectionRejected = fixture(), projectionStages: string[] = []
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: projectionRejected.client as never, pool: {} as never, lease: projectionRejected.lease,
      turn: projectionRejected.turn, rootTaskId: scope.rootTaskId, step: projectionRejected.step, steps: [projectionRejected.step],
      items: projectionRejected.items.filter(item => item.type !== "tool_call"), events: projectionRejected.events,
      agenda: projectionRejected.agenda as never, now: new Date(), reportStage: stage => projectionStages.push(stage) })).resolves.toBeNull()
    expect(projectionStages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_events_query_started", "causal_proof_evaluation_started",
      "tool_batch_loaded_row_missing", "tool_batch_proof_rejected"])

    const lifecycleRejected = fixture(), lifecycleStages: string[] = []
    addWriterOutputBridge(lifecycleRejected)
    Object.assign(lifecycleRejected.events.find(row => row.id === "commentary-delta")!, { causationId: "detached-output" })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: lifecycleRejected.client as never, pool: {} as never, lease: lifecycleRejected.lease,
      turn: lifecycleRejected.turn, rootTaskId: scope.rootTaskId, step: lifecycleRejected.step, steps: [lifecycleRejected.step],
      items: lifecycleRejected.items, events: lifecycleRejected.events, agenda: lifecycleRejected.agenda as never,
      now: new Date(), reportStage: stage => lifecycleStages.push(stage) })).resolves.toBeNull()
    expect(lifecycleStages).toEqual(["session_lock_started", "turn_lock_started", "admission_check_started", "root_fence_read_started",
      "step_fence_read_started", "causal_items_query_started", "causal_events_query_started",
      "causal_proof_evaluation_started", "tool_batch_reasoning_commentary_lifecycle_rejected", "tool_batch_proof_rejected"])
  })

  it.each([
    ["detached call start", (f: ReturnType<typeof fixture>) => {
      addWriterOutputBridge(f); Object.assign(f.events.find(row => row.id === "call-start")!, { causationId: "model-usage" })
    }],
    ["foreign bridge item", (f: ReturnType<typeof fixture>) => {
      addWriterOutputBridge(f); Object.assign(f.events.find(row => row.id === "commentary-done")!, { eventItemTaskId: "foreign-root" })
    }],
    ["extra unallowed step event", (f: ReturnType<typeof fixture>) => {
      const extra = event("agent.input.accepted", "extra-step-event", 6)
      f.events.push(extra)
      for (const row of f.events) if (Number(row.sequence) >= 6 && row !== extra) row.sequence = String(Number(row.sequence) + 1)
    }],
  ])("fails closed for %s", async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z") })
    expect(recovered).toBeNull()
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })

  it.each([
    ["completion count without result items", (f: ReturnType<typeof fixture>) => { Object.assign(f.result, { content: { toolCallId: "other-call", output: { jobs: [] }, errorCode: null } }) }],
    ["missing known cost", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[4]!, { payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, usage: { inputTokens: 17, outputTokens: 5 } } }) }],
    ["unknown usage", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[4]!, { payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, usage: null } }) }],
    ["count mismatch", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[3]!, { payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, toolCallCount: 2 } }) }],
    ["model start detached from agenda", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { causationId: "foreign-agenda" }) }],
    ["foreign result owner", (f: ReturnType<typeof fixture>) => { f.events[10] = { ...f.events[10]!, userId: "foreign-user" } }],
    ["ambiguous repeated model completion", (f: ReturnType<typeof fixture>) => { f.events.push({ ...f.events[3]!, id: "second-model-completion", sequence: "12" }) }],
    ["special wait tool", (f: ReturnType<typeof fixture>) => {
      Object.assign(f.call.content, { toolName: "agent.wait" })
      const toolDone = f.events.find(row => row.id === "tool-done")!
      setToolCompletionPayload(toolDone, { toolCallId: callId, toolName: "agent.wait", status: "completed", errorCode: null, taskId: scope.rootTaskId })
      refreshToolLifecycleMirror(f, callId, "agent.wait", "started", null)
      refreshToolLifecycleMirror(f, callId, "agent.wait", "completed", (f.result.content as Record<string, unknown>).output)
    }],
    ["text-only completion", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[3]!, { payload: { provider: "fixture", model: "fixture-model", taskId: scope.rootTaskId, toolCallCount: 0 } }); f.events.splice(5) }],
  ])("fails closed for %s", async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z") })
    expect(recovered).toBeNull()
    expect(f.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
    expect(mocks.append).not.toHaveBeenCalled()
  })
})
