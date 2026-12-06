import { describe, expect, it, vi } from "vitest"
import { interactiveDiscoveryStepEventsMatchChain, interactiveDiscoveryStepItemsMatchLoadedTools, proveInteractiveDiscoveryOutputLifecycle,
  readInteractiveDiscoveryStepCausalEvents, readInteractiveDiscoveryStepItems } from "./interactive-discovery-completed-tool-batch-causal-proof.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const usage = { id: "usage-1" }
type OutputItem = { id: string; stepId: string; taskId: string; type: "reasoning_summary" | "agent_message"; status: string; phase: string; revision: number }
const reason: OutputItem = { id: "reason-1", stepId: "step-1", taskId: scope.rootTaskId, type: "reasoning_summary", status: "completed", phase: "commentary", revision: 3 }
const commentary: OutputItem = { id: "commentary-1", stepId: "step-1", taskId: scope.rootTaskId, type: "agent_message", status: "completed", phase: "commentary", revision: 3 }

function itemEvent(type: string, id: string, seq: number, item: OutputItem, key: string, cause: string) {
  return { id, type, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    actor: "orchestrator", sequence: String(seq), correlationId: type === "item.started" ? item.stepId : item.id,
    causationId: cause, itemId: item.id, idempotencyKey: `turn:${scope.turnId}:event:${key}`,
    eventItemType: item.type, eventItemStepId: item.stepId, eventItemTaskId: item.taskId, payload: null }
}
function outputFixture() {
  const reasonStart = itemEvent("item.started", "reason-start", 6, reason, `item-started:${reason.id}`, usage.id)
  const reasonDelta = itemEvent("item.delta", "reason-delta", 7, reason, `reasoning-delta:${reason.id}:2`, reasonStart.id)
  const reasonDone = itemEvent("item.completed", "reason-done", 8, reason, `reasoning-completed:${reason.id}:3`, reasonDelta.id)
  const commentaryStart = itemEvent("item.started", "commentary-start", 9, commentary, `item-started:${commentary.id}`, reasonDone.id)
  const commentaryDelta = itemEvent("item.delta", "commentary-delta", 10, commentary, `commentary-delta:${commentary.id}:2`, commentaryStart.id)
  const commentaryDone = itemEvent("item.completed", "commentary-done", 11, commentary, `commentary-completed:${commentary.id}:3`, commentaryDelta.id)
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
    ["wrong item revision", (fixture: ReturnType<typeof outputFixture>) => { fixture.items[0]!.revision = 2 }],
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

  it("loads bounded exact-Step item metadata without reading item content", async () => {
    const client = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) }
    const result = await readInteractiveDiscoveryStepItems(client as never, scope, "step-1")
    const [sql, values] = client.query.mock.calls[0]!
    expect(result).toEqual([])
    expect(sql).toContain("LIMIT 259")
    expect(sql).toContain('proof_step."taskId"=$4 AND proof_step."attempt"=1')
    expect(sql.slice(0, sql.indexOf("FROM"))).not.toContain('"content"')
    expect(values).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "step-1"])
  })

  it("fails closed when the exact-Step item proof exceeds its bound", async () => {
    const client = { query: vi.fn(async () => ({ rows: Array.from({ length: 259 }, (_, index) => ({ id: `item-${index}` })) })) }
    await expect(readInteractiveDiscoveryStepItems(client as never, scope, "step-1")).resolves.toBeNull()
  })

  it("binds every durable tool item to the metadata-only Step proof", () => {
    const call = { id: "call-item", stepId: "step-1", taskId: scope.rootTaskId, type: "tool_call", status: "completed", phase: null, revision: 2 }
    const result = { ...call, id: "result-item", type: "tool_result" }
    expect(interactiveDiscoveryStepItemsMatchLoadedTools([call, result, reason], [{ ...call, content: { private: true } }, { ...result, content: { private: true } }], scope.rootTaskId)).toBe(true)
    expect(interactiveDiscoveryStepItemsMatchLoadedTools([call, { ...result, taskId: "foreign-root" }], [call, result], scope.rootTaskId)).toBe(false)
    expect(interactiveDiscoveryStepItemsMatchLoadedTools([call, result], [call], scope.rootTaskId)).toBe(false)
  })

  it("reads bounded Step event metadata without selecting event payloads", async () => {
    const client = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) }
    const result = await readInteractiveDiscoveryStepCausalEvents(client as never, scope, "step-1")
    const [sql, values] = client.query.mock.calls[0]!
    expect(result).toEqual([])
    expect(sql).toContain("LIMIT 1025")
    expect(sql.slice(0, sql.indexOf("WHERE"))).not.toContain('event."payload"')
    expect(values).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, "step-1"])
  })

  it("fails closed when the bounded Step event read overflows", async () => {
    const rows = Array.from({ length: 1025 }, (_, index) => ({ id: `event-${index}` }))
    const client = { query: vi.fn(async () => ({ rows })) }
    await expect(readInteractiveDiscoveryStepCausalEvents(client as never, scope, "step-1")).resolves.toBeNull()
  })
})
