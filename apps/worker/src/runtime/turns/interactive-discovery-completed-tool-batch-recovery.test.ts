import { beforeEach, describe, expect, it, vi } from "vitest"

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

function event(type: string, id: string, sequence: number, patch: Record<string, unknown> = {}) {
  return { id, type, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    actor: "orchestrator", itemId: null, correlationId: stepId, causationId: null, sequence: String(sequence),
    idempotencyKey: `turn:${scope.turnId}:event:${type.replaceAll(".", "-")}:${stepId}`, eventItemType: null, eventItemStepId: null,
    eventItemTaskId: null, payload: null, ...patch }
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
  const call = { id: callItemId, stepId, taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 2,
    content: { toolCallId: callId, toolName: "jobs.search", toolVersion: "1", status: "completed", errorCode: null, input: { query: "Dublin" } } }
  const result = { id: resultItemId, stepId, taskId: scope.rootTaskId, type: "tool_result", status: "completed", phase: null, revision: 2,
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
  const callDone = itemEvent("item.completed", "call-done", 8, callItemId, "tool_call", `tool-call-completed:${callId}:${callItemId}:2`, { causationId: toolStart.id })
  const toolDone = event("tool_call.completed", "tool-done", 9, { correlationId: callId, itemId: callItemId, causationId: callDone.id,
    idempotencyKey: `turn:${scope.turnId}:event:tool-finished:${callId}`, eventItemType: "tool_call", eventItemStepId: stepId,
    eventItemTaskId: scope.rootTaskId, payload: { toolCallId: callId, toolName: "jobs.search", status: "completed", errorCode: null, taskId: scope.rootTaskId } })
  const resultStart = itemEvent("item.started", "result-start", 10, resultItemId, "tool_result", `item-started:${resultItemId}`, { causationId: toolDone.id })
  const resultDone = itemEvent("item.completed", "result-done", 11, resultItemId, "tool_result", `tool-result-completed:${callId}:${resultItemId}:2`, { causationId: resultStart.id })
  const events = [stepStart, agendaEvent, start, completed, modelUsage, callStart, toolStart, callDone, toolDone, resultStart, resultDone]
  const client = { release: vi.fn(), query: vi.fn(async (sql: string) => {
    if (sql.includes("\"sub_agent_tasks\" AS task")) return { rows: [{ id: scope.rootTaskId, attemptCount: 1, status: "running", interruptRequestedAt: null, recoverableLease: true }] }
    if (sql.includes("FROM \"agent_steps\"")) return { rows: [lockedStep] }
    if (sql.includes("FROM \"agent_items\" AS item")) return { rows: items.map(row => ({ id: row.id, stepId: row.stepId, taskId: row.taskId,
      type: row.type, status: row.status, phase: row.phase, revision: row.revision })) }
    if (sql.includes("FROM \"agent_events\" AS event")) return { rows: events }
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

describe("completed interactive discovery tool-batch recovery", () => {
  beforeEach(() => vi.clearAllMocks())

  it("closes only the exact persisted tool batch and reuses its known usage", async () => {
    const f = fixture()
    const stages: string[] = []
    const recovered = await recoverInteractiveDiscoveryCompletedToolBatch({ client: f.client as never, pool: {} as never, lease: f.lease,
      turn: f.turn, rootTaskId: scope.rootTaskId, step: f.step, steps: [f.step], items: f.items, events: f.events,
      agenda: f.agenda as never, now: new Date("2026-12-05T00:00:00Z"), reportStage: stage => stages.push(stage) })
    expect(recovered).toEqual({ toolCallCount: 1, usage })
    expect(stages).toEqual(["tool_batch_recovered"])
    expect(f.client.query).toHaveBeenCalledWith(expect.stringContaining("SET \"status\"='completed'"), [
      usage.inputTokens, usage.outputTokens, usage.estimatedCostUsd, expect.any(Date), stepId, scope.sessionId, scope.turnId, scope.rootTaskId,
    ])
    expect(mocks.append).toHaveBeenCalledWith({}, [expect.objectContaining({ type: "step.completed", causationId: "result-done",
      payload: { stepId, status: "completed", toolCallCount: 1, taskId: scope.rootTaskId } })], f.client)
    expect(mocks.binding).toHaveBeenCalledWith(f.client, { ...scope, stepId }, stepId, "agenda-event")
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

  it("reports proof rejection separately from context-binding mismatch", async () => {
    const proofRejected = fixture(), proofStages: string[] = []
    Object.assign(proofRejected.events[4]!, { causationId: "detached-completion" })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: proofRejected.client as never, pool: {} as never, lease: proofRejected.lease,
      turn: proofRejected.turn, rootTaskId: scope.rootTaskId, step: proofRejected.step, steps: [proofRejected.step], items: proofRejected.items,
      events: proofRejected.events, agenda: proofRejected.agenda as never, now: new Date(), reportStage: stage => proofStages.push(stage) })).resolves.toBeNull()
    expect(proofStages).toEqual(["tool_batch_model_usage_rejected", "tool_batch_proof_rejected"])

    const bindingRejected = fixture(), bindingStages: string[] = []
    mocks.binding.mockResolvedValueOnce("")
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: bindingRejected.client as never, pool: {} as never, lease: bindingRejected.lease,
      turn: bindingRejected.turn, rootTaskId: scope.rootTaskId, step: bindingRejected.step, steps: [bindingRejected.step], items: bindingRejected.items,
      events: bindingRejected.events, agenda: bindingRejected.agenda as never, now: new Date(), reportStage: stage => bindingStages.push(stage) })).resolves.toBeNull()
    expect(bindingStages).toEqual(["context_binding_mismatch"])
    expect(bindingRejected.client.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE \"agent_steps\""))).toBe(false)
  })

  it("separates loaded-item projection and reasoning/commentary lifecycle proof failures", async () => {
    const projectionRejected = fixture(), projectionStages: string[] = []
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: projectionRejected.client as never, pool: {} as never, lease: projectionRejected.lease,
      turn: projectionRejected.turn, rootTaskId: scope.rootTaskId, step: projectionRejected.step, steps: [projectionRejected.step],
      items: projectionRejected.items.filter(item => item.type !== "tool_call"), events: projectionRejected.events,
      agenda: projectionRejected.agenda as never, now: new Date(), reportStage: stage => projectionStages.push(stage) })).resolves.toBeNull()
    expect(projectionStages).toEqual(["tool_batch_loaded_item_projection_rejected", "tool_batch_proof_rejected"])

    const lifecycleRejected = fixture(), lifecycleStages: string[] = []
    addWriterOutputBridge(lifecycleRejected)
    Object.assign(lifecycleRejected.events.find(row => row.id === "commentary-delta")!, { causationId: "detached-output" })
    await expect(recoverInteractiveDiscoveryCompletedToolBatch({ client: lifecycleRejected.client as never, pool: {} as never, lease: lifecycleRejected.lease,
      turn: lifecycleRejected.turn, rootTaskId: scope.rootTaskId, step: lifecycleRejected.step, steps: [lifecycleRejected.step],
      items: lifecycleRejected.items, events: lifecycleRejected.events, agenda: lifecycleRejected.agenda as never,
      now: new Date(), reportStage: stage => lifecycleStages.push(stage) })).resolves.toBeNull()
    expect(lifecycleStages).toEqual(["tool_batch_reasoning_commentary_lifecycle_rejected", "tool_batch_proof_rejected"])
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
    ["special wait tool", (f: ReturnType<typeof fixture>) => { Object.assign(f.call, { content: { ...f.call.content, toolName: "agent.wait" } }); Object.assign(f.events[8]!, { payload: { toolCallId: callId, toolName: "agent.wait", status: "completed", errorCode: null, taskId: scope.rootTaskId } }) }],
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
