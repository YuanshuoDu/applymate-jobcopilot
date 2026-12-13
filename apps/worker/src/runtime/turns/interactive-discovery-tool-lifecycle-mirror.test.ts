import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { interactiveDiscoveryToolLifecycleMirrorsMatch } from "./interactive-discovery-tool-lifecycle-mirror.js"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const callId = "call-1", toolName = "jobs.search", expectedOutput = { jobs: [{ title: "Engineer" }] }

type Row = Record<string, unknown>

function mirror(phase: "started" | "completed", sequenceNumber: number, patch: Row = {}): Row {
  const sourcePayload = phase === "started"
    ? { toolCallId: callId, toolName, toolVersion: "1", status: "started", input: { query: "Dublin" } }
    : { toolCallId: callId, toolName, toolVersion: "1", status: "completed", output: expectedOutput, errorCode: null }
  const digest = createHash("sha256").update(JSON.stringify(sourcePayload)).digest("hex").slice(0, 24)
  return {
    id: "tool-lifecycle:turn:" + scope.rootTaskId + ":" + callId + ":" + phase + ":" + digest,
    type: phase === "started" ? "tool_call.started" : "tool_call.completed",
    ...scope, taskId: scope.rootTaskId, actor: "orchestrator", itemId: null, correlationId: callId, causationId: null,
    sequence: String(sequenceNumber),
    idempotencyKey: "turn:" + scope.rootTaskId + ":tool-lifecycle:" + callId + ":" + phase + ":" + digest,
    payload: phase === "started" ? null : sourcePayload,
    ...patch,
  }
}

function fixture(): { events: Row[]; loadedItems: Row[]; callItemId: string; canonicalStartedEvent: Row; canonicalCompletedEvent: Row; callItemCompletedEvent: Row } {
  const loadedItems: Row[] = [{ id: "call-item-1", type: "tool_call", content: { toolCallId: callId } }]
  const canonicalStartedEvent: Row = { id: "canonical-start", type: "tool_call.started", itemId: "call-item-1",
    idempotencyKey: "turn:turn-1:event:tool-started:call-1", sequence: "7" }
  const canonicalCompletedEvent: Row = { id: "canonical-completed", type: "tool_call.completed", itemId: "call-item-1",
    idempotencyKey: "turn:turn-1:event:tool-finished:call-1", sequence: "11" }
  const callItemCompletedEvent: Row = { id: "call-item-completed", type: "item.completed", itemId: "call-item-1", sequence: "10" }
  const events: Row[] = [canonicalStartedEvent, mirror("started", 8), mirror("completed", 9), callItemCompletedEvent, canonicalCompletedEvent]
  return { events, loadedItems, callItemId: "call-item-1", canonicalStartedEvent, canonicalCompletedEvent, callItemCompletedEvent }
}

function matches(f: ReturnType<typeof fixture>) {
  return interactiveDiscoveryToolLifecycleMirrorsMatch({
    ...f, scope, callId, toolName, expectedOutput,
  })
}

describe("interactive-discovery durable tool lifecycle mirrors", () => {
  it("accepts one exact lifecycle pair around the canonical call and completed item", () => {
    expect(matches(fixture())).toBe(true)
  })

  it.each([
    ["missing mirror start", (f: ReturnType<typeof fixture>) => { f.events.splice(1, 1) }],
    ["missing mirror completion", (f: ReturnType<typeof fixture>) => { f.events.splice(2, 1) }],
    ["duplicate mirror start", (f: ReturnType<typeof fixture>) => { f.events.push({ ...f.events[1], id: "duplicate-start" }) }],
    ["duplicate mirror completion", (f: ReturnType<typeof fixture>) => { f.events.push({ ...f.events[2], id: "duplicate-completion" }) }],
    ["foreign user", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { userId: "foreign-user" }) }],
    ["foreign session", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { sessionId: "foreign-session" }) }],
    ["foreign turn", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { turnId: "foreign-turn" }) }],
    ["foreign root", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { taskId: "foreign-root" }) }],
    ["foreign actor", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { actor: "user" }) }],
    ["foreign call correlation", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { correlationId: "other-call" }) }],
    ["mirror invents an item link", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { itemId: "call-item-1" }) }],
    ["mirror invents a causation link", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { causationId: "canonical-start" }) }],
    ["mirror key does not match its event id", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { idempotencyKey: "turn:root-1:tool-lifecycle:call-1:started:000000000000000000000000" }) }],
    ["wrong completion output", (f: ReturnType<typeof fixture>) => {
      Object.assign(f.events[2]!, { payload: { ...(f.events[2]!.payload as Record<string, unknown>), output: { jobs: [] } } })
    }],
    ["completion precedes start", (f: ReturnType<typeof fixture>) => {
      Object.assign(f.events[1]!, { sequence: "9" }); Object.assign(f.events[2]!, { sequence: "8" })
    }],
    ["completion follows canonical item completion", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[2]!, { sequence: "12" }) }],
    ["mirror start precedes canonical call start", (f: ReturnType<typeof fixture>) => { Object.assign(f.events[1]!, { sequence: "6" }) }],
    ["lifecycle failure is not a completed pair", (f: ReturnType<typeof fixture>) => { f.events.push({ ...f.events[2], type: "tool_call.failed", sequence: "10" }) }],
    ["call identity is duplicated in loaded turn items", (f: ReturnType<typeof fixture>) => {
      f.loadedItems.push({ id: "other-call-item", type: "tool_call", content: { toolCallId: callId } })
    }],
  ])("rejects incomplete or unbound lifecycle mirrors: %s", (_label, mutate) => {
    const f = fixture()
    mutate(f)
    expect(matches(f)).toBe(false)
  })
})
