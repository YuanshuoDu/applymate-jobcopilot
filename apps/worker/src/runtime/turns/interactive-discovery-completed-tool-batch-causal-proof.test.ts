import { describe, expect, it, vi } from "vitest"
import { interactiveDiscoveryStepEventsMatchChain, interactiveDiscoveryLoadedItemProjectionRejection, proveInteractiveDiscoveryListActivity, proveInteractiveDiscoveryOutputLifecycle,
  readInteractiveDiscoveryStepCausalEvents, readInteractiveDiscoveryStepItems } from "./interactive-discovery-completed-tool-batch-causal-proof.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const usage = { id: "usage-1" }
type OutputItem = { id: string; stepId: string; taskId: string; type: "reasoning_summary" | "agent_message"; status: string; phase: string; revision: number }
const reason: OutputItem = { id: "reason-1", stepId: "step-1", taskId: scope.rootTaskId, type: "reasoning_summary", status: "completed", phase: "commentary", revision: 2 }
const commentary: OutputItem = { id: "commentary-1", stepId: "step-1", taskId: scope.rootTaskId, type: "agent_message", status: "completed", phase: "commentary", revision: 2 }
const activityKey = `coordination-activity:${scope.sessionId}:call-list:list_subagents`
function activityFixture() {
  const proofItem = { id: "activity-1", stepId: "step-1", taskId: scope.rootTaskId, type: "subagent_activity", status: "completed",
    phase: "commentary", revision: 0, activityOperation: "list_subagents", activityContentClosed: true, activityCount: 2, activityCompleted: true }
  const loadedItem = { ...proofItem, content: { operation: "list_subagents", data: { count: 2 } } }
  const event = { id: "activity-event", type: "item.completed", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, actor: "tool", sequence: "8", correlationId: scope.turnId, causationId: null, itemId: proofItem.id,
    idempotencyKey: activityKey, eventItemType: "subagent_activity", eventItemStepId: proofItem.stepId, eventItemTaskId: proofItem.taskId,
    activityPayloadType: "subagent_activity", activityPayloadOperation: "list_subagents", activityPayloadStatus: "completed", activityPayloadClosed: true }
  return { proofItem, loadedItem, event, toolStartEvent: { type: "tool_call.started", sequence: "7" },
    toolDoneEvent: { type: "tool_call.completed", sequence: "9" } }
}

function itemEvent(type: string, id: string, seq: number, item: OutputItem, key: string, cause: string) {
  return { id, type, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    actor: "orchestrator", sequence: String(seq), correlationId: type === "item.started" ? item.stepId : item.id,
    causationId: cause, itemId: item.id, idempotencyKey: `turn:${scope.turnId}:event:${key}`,
    eventItemType: item.type, eventItemStepId: item.stepId, eventItemTaskId: item.taskId, payload: null }
}
function outputFixture() {
  const reasonStart = itemEvent("item.started", "reason-start", 6, reason, `item-started:${reason.id}`, usage.id)
  const reasonDelta = itemEvent("item.delta", "reason-delta", 7, reason, `reasoning-delta:${reason.id}:1`, reasonStart.id)
  const reasonDone = itemEvent("item.completed", "reason-done", 8, reason, `reasoning-completed:${reason.id}:2`, reasonDelta.id)
  const commentaryStart = itemEvent("item.started", "commentary-start", 9, commentary, `item-started:${commentary.id}`, reasonDone.id)
  const commentaryDelta = itemEvent("item.delta", "commentary-delta", 10, commentary, `commentary-delta:${commentary.id}:1`, commentaryStart.id)
  const commentaryDone = itemEvent("item.completed", "commentary-done", 11, commentary, `commentary-completed:${commentary.id}:2`, commentaryDelta.id)
  return { items: [reason, commentary], events: [reasonStart, reasonDelta, reasonDone, commentaryStart, commentaryDelta, commentaryDone] }
}

describe("interactive discovery completed-batch causal proof", () => {
  it("accepts only the real reasoning then commentary item lifecycle", () => {
    const fixture = outputFixture()
    const proof = proveInteractiveDiscoveryOutputLifecycle({ ...fixture, scope, stepId: "step-1", usageEvent: usage, usageSequence: 5n })
    expect(proof).toMatchObject({ cause: { id: "commentary-done" }, sequence: 11n })
    expect(proof?.events.map(event => event.id)).toEqual(["reason-start", "reason-delta", "reason-done", "commentary-start", "commentary-delta", "commentary-done"])
  })

  it.each([
    ["missing lifecycle event", (fixture: ReturnType<typeof outputFixture>) => { fixture.events.splice(1, 1) }],
    ["detached start", (fixture: ReturnType<typeof outputFixture>) => { fixture.events[0]!.causationId = "other-event" }],
    ["foreign item lineage", (fixture: ReturnType<typeof outputFixture>) => { fixture.events[2]!.eventItemTaskId = "foreign-root" }],
    ["wrong item revision", (fixture: ReturnType<typeof outputFixture>) => { fixture.items[0]!.revision = 3 }],
    ["duplicate commentary item", (fixture: ReturnType<typeof outputFixture>) => { fixture.items.push({ ...commentary, id: "commentary-2" }) }],
  ])("rejects %s", (_label, mutate) => {
    const fixture = outputFixture()
    mutate(fixture)
    expect(proveInteractiveDiscoveryOutputLifecycle({ ...fixture, scope, stepId: "step-1", usageEvent: usage, usageSequence: 5n })).toBeNull()
  })

  it("rejects missing, extra, reordered, and foreign-linked events in the complete Step chain", () => {
    const expected = outputFixture().events
    expect(interactiveDiscoveryStepEventsMatchChain(expected, expected)).toBe(true)
    expect(interactiveDiscoveryStepEventsMatchChain(expected.slice(1), expected)).toBe(false)
    expect(interactiveDiscoveryStepEventsMatchChain([...expected, { ...expected[0], id: "extra" }], expected)).toBe(false)
    expect(interactiveDiscoveryStepEventsMatchChain(expected.map((event, index) => index === 2 ? { ...event, userId: "foreign-user" } : event), expected)).toBe(false)
  })

  it("compares distinct SQL projections without weakening activity proof", () => {
    const ordinary = outputFixture().events[0]!
    const projectedOrdinary = { ...ordinary, activityPayloadType: null, activityPayloadOperation: null,
      activityPayloadStatus: null, activityPayloadClosed: false }
    expect(interactiveDiscoveryStepEventsMatchChain([projectedOrdinary], [ordinary])).toBe(true)
    const activity = activityFixture().event
    expect(interactiveDiscoveryStepEventsMatchChain([activity], [activity])).toBe(true)
    expect(interactiveDiscoveryStepEventsMatchChain([{ ...activity, activityPayloadOperation: "spawn_subagent" }], [activity])).toBe(false)
    expect(interactiveDiscoveryStepEventsMatchChain([{ ...activity, activityPayloadClosed: false }], [activity])).toBe(false)
  })

  it("loads bounded exact-Step item identity with a closed activity-only projection", async () => {
    const client = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) }
    const result = await readInteractiveDiscoveryStepItems(client as never, scope, "step-1")
    const [sql, values] = client.query.mock.calls[0]!
    expect(result).toEqual([])
    expect(sql).toContain("LIMIT 259")
    expect(sql).toContain('proof_step."taskId"=$4 AND proof_step."attempt"=1')
    expect(sql).toContain('item."content"->>\'operation\'')
    expect(sql).toContain('AS "activityCount"')
    expect(sql.slice(0, sql.indexOf("FROM"))).not.toContain('item."content",')
    expect(values).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "step-1"])
  })

  it("fails closed when the exact-Step item proof exceeds its bound", async () => {
    const client = { query: vi.fn(async () => ({ rows: Array.from({ length: 259 }, (_, index) => ({ id: `item-${index}` })) })) }
    await expect(readInteractiveDiscoveryStepItems(client as never, scope, "step-1")).resolves.toBeNull()
  })

  it("reports only a fixed category when the causal item query fails and rethrows unchanged", async () => {
    const error = Object.assign(new Error("private query and row detail"), { name: "PostgresError", code: "42804" })
    const query = vi.fn(async () => { throw error })
    const report = vi.fn()
    await expect(readInteractiveDiscoveryStepItems({ query } as never, scope, "step-1", report)).rejects.toBe(error)
    expect(report.mock.calls).toEqual([[
      "causal_items_query_started",
    ], ["causal_items_query_failed_database_type_mismatch"]])
    expect(JSON.stringify(report.mock.calls)).not.toContain("private")
    expect(JSON.stringify(report.mock.calls)).not.toContain("42804")
  })

  it("guards activity JSONB subtraction and integer casts with nested CASE branches", async () => {
    const itemQuery = vi.fn(async (_sql: string) => ({ rows: [] }))
    await readInteractiveDiscoveryStepItems({ query: itemQuery } as never, scope, "step-1")
    const itemSql = String(itemQuery.mock.calls[0]?.[0]).replace(/\s+/g, " ")
    expect(itemSql).toContain("CASE WHEN item.\"type\"='subagent_activity' AND jsonb_typeof(item.\"content\")='object' THEN CASE WHEN item.\"content\" - ARRAY['operation','data'] = '{}'::jsonb AND jsonb_typeof(item.\"content\"->'data')='object' THEN CASE WHEN (item.\"content\"->'data') - ARRAY['count'] = '{}'::jsonb AND jsonb_typeof(item.\"content\"->'data'->'count')='number'")
    expect(itemSql).toContain("CASE WHEN (item.\"content\"->'data'->>'count') ~ '^(0|[1-9][0-9]?)$' THEN CASE WHEN (item.\"content\"->'data'->>'count')::int BETWEEN 0 AND 50")
    expect(itemSql).not.toContain("AND item.\"content\"->'data' - ARRAY")
    expect(itemSql).not.toContain("AND (item.\"content\"->'data'->>'count')::int")

    const eventQuery = vi.fn(async (_sql: string) => ({ rows: [] }))
    await readInteractiveDiscoveryStepCausalEvents({ query: eventQuery } as never, scope, "step-1")
    const eventSql = String(eventQuery.mock.calls[0]?.[0]).replace(/\s+/g, " ")
    expect(eventSql).toContain('NULL::jsonb AS "payload"')
    expect(eventSql).toContain('AS "toolCompletionPayload"')
    expect(eventSql).toContain('THEN jsonb_build_object(\'toolCallId\', event."payload"->\'toolCallId\'')
    expect(eventSql).toContain('event."payload" - ARRAY[\'toolCallId\',\'toolName\',\'status\',\'errorCode\',\'taskId\'] = \'{}\'::jsonb')
    for (const key of ["toolCallId", "toolName", "status", "errorCode", "taskId"]) {
      expect(eventSql).toContain(`event."payload" ? '${key}'`)
    }
    expect(eventSql).toContain("CASE WHEN event_item.\"type\"='subagent_activity' AND jsonb_typeof(event.\"payload\")='object' THEN event.\"payload\" - ARRAY['type','operation','status']")
    expect(eventSql).not.toContain('event."payload" AS "payload"')
    expect(eventSql).not.toContain("AND event.\"payload\" - ARRAY")
  })

  it("accepts exact loaded tool rows while keeping their bodies out of the proof comparison", () => {
    const call = { id: "call-item", stepId: "step-1", taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 1 }
    const result = { ...call, id: "result-item", type: "tool_result" }
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, reason], [{ ...call, content: { private: true } }, { ...result, content: { private: true } }], scope.rootTaskId, "step-1")).toBeNull()
  })

  it("accepts only a closed root list activity projection matching the loaded item", () => {
    const activity = activityFixture()
    const call = { id: "call-item", stepId: "step-1", taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 1 }
    const result = { ...call, id: "result-item", type: "tool_result" }
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, activity.proofItem],
      [{ ...call }, { ...result }, activity.loadedItem], scope.rootTaskId, "step-1")).toBeNull()
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, activity.proofItem],
      [{ ...call }, { ...result }], scope.rootTaskId, "step-1")).toBeNull()
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, { ...activity.proofItem, taskId: "foreign-root" }],
      [{ ...call }, { ...result }, activity.loadedItem], scope.rootTaskId, "step-1")).toBe("tool_batch_loaded_proof_task_mismatch")
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, { ...activity.proofItem, activityOperation: "spawn_subagent" }],
      [{ ...call }, { ...result }, activity.loadedItem], scope.rootTaskId, "step-1")).toBe("tool_batch_activity_operation_rejected")
    expect(interactiveDiscoveryLoadedItemProjectionRejection([call, result, activity.proofItem],
      [{ ...call }, { ...result }, { ...activity.loadedItem, content: { operation: "list_subagents", data: { count: 2, taskId: "foreign" } } }],
      scope.rootTaskId, "step-1")).toBe("tool_batch_activity_payload_rejected")
  })

  it("binds list activity to one exact call key, owner item, and call span", () => {
    const fixture = activityFixture()
    const input = { ...fixture, stepItems: [fixture.proofItem], loadedItems: [fixture.loadedItem], events: [fixture.event], scope,
      stepId: "step-1", callId: "call-list" }
    expect(proveInteractiveDiscoveryListActivity(input)).toMatchObject({ itemId: "activity-1", event: fixture.event })
    expect(proveInteractiveDiscoveryListActivity({ ...input, loadedItems: [] })).toMatchObject({ itemId: "activity-1", event: fixture.event })
    expect(proveInteractiveDiscoveryListActivity({ ...input, loadedItems: [], stepItems: [{ ...fixture.proofItem, activityCount: 51 }] }))
      .toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [] })).toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, idempotencyKey: "wrong-call-key" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, userId: "foreign-user" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, sessionId: "foreign-session" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, turnId: "foreign-turn" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, correlationId: "foreign-turn" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, causationId: "unexpected-parent" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, itemId: "foreign-item" }] }))
      .toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, actor: "orchestrator" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, eventItemTaskId: "foreign-root" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, eventItemStepId: "other-step" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, activityPayloadOperation: "spawn_subagent" }] }))
      .toBe("tool_batch_activity_event_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, sequence: "6" }] }))
      .toBe("tool_batch_activity_call_link_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, sequence: "7" }] }))
      .toBe("tool_batch_activity_call_link_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [{ ...fixture.event, sequence: "9" }] }))
      .toBe("tool_batch_activity_call_link_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, stepItems: [] })).toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, stepItems: [{ ...fixture.proofItem, stepId: "other-step" }] }))
      .toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, stepItems: [{ ...fixture.proofItem, taskId: "foreign-root" }] }))
      .toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, loadedItems: [{ ...fixture.loadedItem, taskId: "foreign-root" }] }))
      .toBe("tool_batch_activity_item_rejected")
    expect(proveInteractiveDiscoveryListActivity({ ...input, events: [fixture.event, { ...fixture.event, id: "duplicate" }] }))
      .toBe("tool_batch_activity_event_rejected")
  })

  it.each([
    ["proof over limit", "tool_batch_loaded_proof_over_limit", (items: Record<string, unknown>[]) => Array.from({ length: 259 }, (_, index) => ({ ...items[0], id: `item-${index}` })), null],
    ["invalid proof ID", "tool_batch_loaded_proof_id_invalid", (items: Record<string, unknown>[]) => [{ ...items[0], id: "bad\nid" }, ...items.slice(1)], null],
    ["duplicate proof ID", "tool_batch_loaded_proof_id_duplicate", (items: Record<string, unknown>[]) => [items[0], { ...items[1], id: items[0]!.id }], null],
    ["proof Step mismatch", "tool_batch_loaded_proof_step_mismatch", (items: Record<string, unknown>[]) => [{ ...items[0], stepId: "other-step" }, ...items.slice(1)], null],
    ["proof task mismatch", "tool_batch_loaded_proof_task_mismatch", (items: Record<string, unknown>[]) => [{ ...items[0], taskId: "foreign-root" }, ...items.slice(1)], null],
    ["unsupported proof type", "tool_batch_loaded_proof_type_unsupported", (items: Record<string, unknown>[]) => [{ ...items[0], type: "question" }, ...items.slice(1)], null],
    ["missing loaded row", "tool_batch_loaded_row_missing", null, (items: Record<string, unknown>[]) => [items[1]]],
    ["duplicate loaded row", "tool_batch_loaded_row_duplicate", null, (items: Record<string, unknown>[]) => [...items, items[0]]],
    ["loaded Step mismatch", "tool_batch_loaded_row_step_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], stepId: "other-step" }, items[1]]],
    ["loaded task mismatch", "tool_batch_loaded_row_task_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], taskId: "foreign-root" }, items[1]]],
    ["loaded type mismatch", "tool_batch_loaded_row_type_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], type: "tool_result" }, items[1]]],
    ["loaded status mismatch", "tool_batch_loaded_row_status_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], status: "streaming" }, items[1]]],
    ["loaded phase mismatch", "tool_batch_loaded_row_phase_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], phase: "commentary" }, items[1]]],
    ["loaded revision mismatch", "tool_batch_loaded_row_revision_mismatch", null, (items: Record<string, unknown>[]) => [{ ...items[0], revision: 3 }, items[1]]],
    ["extra loaded Step item", "tool_batch_loaded_item_count_mismatch", null, (items: Record<string, unknown>[]) => [...items, { ...items[0], id: "extra" }]],
  ] as const)("reports a fixed category for %s", (_label, expected, mutateProof, mutateLoaded) => {
    const call = { id: "call-item", stepId: "step-1", taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 1 }
    const result = { ...call, id: "result-item", type: "tool_result" }
    const proof: Record<string, unknown>[] = [call, result, reason]
    const loaded: Record<string, unknown>[] = [call, result]
    const proofItems = mutateProof ? mutateProof(proof) : proof
    const loadedItems = mutateLoaded ? mutateLoaded(loaded) : loaded
    expect(interactiveDiscoveryLoadedItemProjectionRejection(proofItems, loadedItems, scope.rootTaskId, "step-1")).toBe(expected)
  })

  it("reads bounded Step event metadata with only an activity payload projection", async () => {
    const client = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) }
    const result = await readInteractiveDiscoveryStepCausalEvents(client as never, scope, "step-1")
    const [sql, values] = client.query.mock.calls[0]!
    expect(result).toEqual([])
    expect(sql).toContain("LIMIT 1025")
    expect(sql).toContain('event."payload"->>\'operation\'')
    expect(sql).toContain('AS "activityPayloadClosed"')
    expect(sql.slice(0, sql.indexOf("FROM"))).not.toContain('event."payload",')
    expect(values).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "step-1"])
  })

  it("fails closed when the bounded Step event read overflows", async () => {
    const rows = Array.from({ length: 1025 }, (_, index) => ({ id: `event-${index}` }))
    const client = { query: vi.fn(async () => ({ rows })) }
    await expect(readInteractiveDiscoveryStepCausalEvents(client as never, scope, "step-1")).resolves.toBeNull()
  })
})
