import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { readSelectedJobBatchToolReceipt } from "./selected-job-batch-reviewed-tool-receipt.js"
import { executeToolWithItems, TurnExecutionEventWriter } from "./turns/turn-execution-events.js"
import type { TurnExecutionIdentity, TurnExecutionOptions, TurnExecutionStore } from "./turns/turn-execution-types.js"

const scope = { sessionId: "session-1", sourceTurnId: "turn-1" }
const ref = { artifactId: "artifact-1", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
type Role = "writer" | "passed" | "needs_revision"
type StoredItem = { id: string; sessionId: string; turnId: string; taskId: string; stepId: string | null; type: string; status: string; revision: number; content: unknown }
type StoredEvent = { id: string; sequence: string; sessionId: string; turnId: string; taskId: string; actor: string; itemId: string | null; type: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown }
type Records = { items: StoredItem[]; events: StoredEvent[] }

function inputFor(role: Role, artifactRef = ref): Record<string, unknown> {
  return role === "writer" ? { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}` }
    : { artifactRef: { ...artifactRef }, decision: role, findings: [] }
}

async function produceDurableReceipt(role: Role, options: { taskId?: string; toolCallId?: string; artifactRef?: typeof ref; input?: Record<string, unknown> } = {}) {
  const taskId = options.taskId ?? "task-1", toolCallId = options.toolCallId ?? `call-${role}`
  const artifactRef = options.artifactRef ?? ref, records: Records = { items: [], events: [] }
  const identity: TurnExecutionIdentity = { kind: "task", userId: "user-1", sessionId: scope.sessionId, turnId: scope.sourceTurnId,
    taskId, rootTaskId: "root-1", ownerId: "worker-1", leaseExpiresAt: new Date("2026-12-01T00:00:00.000Z"), attemptCount: 1 }
  const store: TurnExecutionStore = {
    startStep: async ({ ordinal }) => ({ id: "step-1", ordinal }), updateStep: async () => undefined,
    createItem: async ({ identity: owner, itemId, stepId, type, content }) => {
      records.items.push({ id: itemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, stepId, type, status: "started", revision: 0, content })
      return { id: itemId, revision: 0 }
    },
    updateItem: async ({ identity: owner, itemId, expectedRevision, status, content }) => {
      const item = records.items.find(candidate => candidate.id === itemId && candidate.taskId === owner.taskId)
      if (!item || item.revision !== expectedRevision) throw new Error("fixture_item_revision_mismatch")
      item.status = status; item.revision += 1; item.content = content
      return { id: itemId, revision: item.revision }
    },
    appendEvent: async event => {
      const { identity: owner, id, itemId, type, correlationId, causationId, idempotencyKey, payload } = event
      records.events.push({ id, sequence: String(records.events.length + 1), sessionId: owner.sessionId, turnId: owner.turnId,
        taskId: owner.taskId, actor: owner.kind === "task" ? "subagent" : "orchestrator", itemId, type, correlationId,
        causationId, idempotencyKey, payload })
      return { id }
    },
  }
  const toolName = role === "writer" ? "cover_letter.draft" : "artifact.review"
  const toolInput = options.input ?? inputFor(role, artifactRef)
  const executionOptions: TurnExecutionOptions = {
    identity, scope: { userId: identity.userId }, goal: "Prepare one reviewed draft.",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => { throw new Error("context_not_used") } }, store, model: {} as TurnExecutionOptions["model"], tools: [],
    actorRole: "subagent", idFactory: prefix => prefix,
    executeTool: async ({ call }) => ({ id: call.id, toolName: call.toolName, toolVersion: "1", status: "completed", output: { artifactRef: { ...artifactRef } }, errorCode: null }),
  }
  await executeToolWithItems(executionOptions, new TurnExecutionEventWriter(executionOptions), { id: "step-1", ordinal: 0 },
    { id: toolCallId, name: toolName, arguments: toolInput }, () => new Date("2026-12-01T00:00:00.000Z"))
  return { taskId, toolCallId, artifactRef, records }
}

function clientFor(records: Records) {
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    const [sessionId, turnId, taskId] = params
    if (sql.includes('FROM "agent_items"')) {
      const callId = params[3]
      return { rows: records.items.filter(item => item.sessionId === sessionId && item.turnId === turnId && item.taskId === taskId
        && (item.content as Record<string, unknown>).toolCallId === callId) }
    }
    const keys = params[3] as string[]
    return { rows: records.events.filter(event => event.sessionId === sessionId && event.turnId === turnId && event.taskId === taskId
      && keys.includes(event.idempotencyKey)) }
  })
  return { query, client: { query } as unknown as Pick<PoolClient, "query"> }
}

function event(records: Records, type: string, itemId?: string | null): StoredEvent {
  const found = records.events.find(candidate => candidate.type === type && (itemId === undefined || candidate.itemId === itemId))
  if (!found) throw new Error(`fixture_event_missing:${type}`)
  return found
}

describe("selected Job batch reviewed tool receipt", () => {
  it.each(["writer", "passed", "needs_revision"] as const)("accepts an actual completed %s Writer/Reviewer record", async role => {
    const state = await produceDurableReceipt(role), { client, query } = clientFor(state.records)
    await expect(readSelectedJobBatchToolReceipt(client, scope, state.taskId, state.toolCallId, role, ref)).resolves.toBe(true)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[0]?.[0]).toContain('"sessionId"=$1')
    expect(query.mock.calls[0]?.[0]).toContain('"turnId"=$2')
    expect(query.mock.calls[0]?.[0]).toContain('"taskId"=$3')
    expect(query.mock.calls[1]?.[0]).toContain('"idempotencyKey"=ANY($4::text[])')
  })

  it("accepts actual initial and correction Writer/Reviewer records", async () => {
    const initialRef = { ...ref, version: 1 }
    const correctionRef = { ...ref, version: 2 }
    const records = [
      await produceDurableReceipt("writer", { taskId: "writer-initial", toolCallId: "write-initial", artifactRef: initialRef,
        input: { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}` } }),
      await produceDurableReceipt("needs_revision", { taskId: "reviewer-initial", toolCallId: "review-initial", artifactRef: initialRef }),
      await produceDurableReceipt("writer", { taskId: "writer-correction", toolCallId: "write-correction", artifactRef: correctionRef,
        input: { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}`, expectedPreviousHash: initialRef.contentHash, expectedPreviousVersion: 1 } }),
      await produceDurableReceipt("passed", { taskId: "reviewer-correction", toolCallId: "review-correction", artifactRef: correctionRef }),
    ]
    for (const receipt of records) {
      await expect(readSelectedJobBatchToolReceipt(clientFor(receipt.records).client, scope, receipt.taskId, receipt.toolCallId,
        receipt === records[0] || receipt === records[2] ? "writer" : receipt === records[1] ? "needs_revision" : "passed", receipt.artifactRef)).resolves.toBe(true)
    }
  })

  it.each([
    ["missing call", (r: Records) => { r.items = r.items.filter(item => item.type !== "tool_call") }],
    ["missing result", (r: Records) => { r.items = r.items.filter(item => item.type !== "tool_result") }],
    ["duplicate call", (r: Records) => { r.items.push({ ...r.items.find(item => item.type === "tool_call")! }) }],
    ["nonterminal result", (r: Records) => { r.items.find(item => item.type === "tool_result")!.status = "started" }],
    ["unexpected result revision", (r: Records) => { r.items.find(item => item.type === "tool_result")!.revision = 2 }],
    ["missing terminal event", (r: Records) => { r.events = r.events.filter(candidate => candidate.type !== "tool_call.completed") }],
    ["duplicate result lifecycle", (r: Records) => { r.events.push({ ...event(r, "item.completed", r.items.find(item => item.type === "tool_result")?.id) }) }],
    ["foreign session", (r: Records) => { event(r, "tool_call.completed").sessionId = "other" }],
    ["foreign turn", (r: Records) => { event(r, "tool_call.completed").turnId = "other" }],
    ["foreign task", (r: Records) => { event(r, "tool_call.completed").taskId = "other" }],
    ["wrong actor", (r: Records) => { event(r, "tool_call.completed").actor = "user" }],
    ["wrong terminal key", (r: Records) => { event(r, "tool_call.completed").idempotencyKey = "wrong" }],
    ["wrong terminal cause", (r: Records) => { event(r, "tool_call.completed").causationId = "other" }],
    ["wrong result start cause", (r: Records) => { event(r, "item.started", r.items.find(item => item.type === "tool_result")?.id).causationId = "other" }],
    ["wrong result completion cause", (r: Records) => { event(r, "item.completed", r.items.find(item => item.type === "tool_result")?.id).causationId = "other" }],
    ["result event precedes its cause", (r: Records) => { event(r, "item.completed", r.items.find(item => item.type === "tool_result")?.id).sequence = "1" }],
    ["wrong result artifact", (r: Records) => { const result = r.items.find(item => item.type === "tool_result")!; ((result.content as { output: { artifactRef: { artifactId: string } } }).output.artifactRef.artifactId) = "other" }],
  ])("rejects %s even when the call and scoped artifact match", async (_label, mutate) => {
    const state = await produceDurableReceipt("passed")
    mutate(state.records)
    await expect(readSelectedJobBatchToolReceipt(clientFor(state.records).client, scope, state.taskId, state.toolCallId, "passed", ref)).resolves.toBe(false)
  })

  it("rejects a Reviewer decision or input reference that differs from the requested proof", async () => {
    for (const mutate of [
      (r: Records) => { const call = r.items.find(item => item.type === "tool_call")!; ((call.content as { input: { decision: string } }).input.decision) = "needs_revision" },
      (r: Records) => { const call = r.items.find(item => item.type === "tool_call")!; ((call.content as { input: { artifactRef: { version: number } } }).input.artifactRef.version) = 1 },
    ]) {
      const state = await produceDurableReceipt("passed")
      mutate(state.records)
      await expect(readSelectedJobBatchToolReceipt(clientFor(state.records).client, scope, state.taskId, state.toolCallId, "passed", ref)).resolves.toBe(false)
    }
  })

  it("rejects an unbound Writer base or a tool call with extra input", async () => {
    const state = await produceDurableReceipt("writer", { input: { baseArtifactId: "base", baseHash: "bad" } })
    await expect(readSelectedJobBatchToolReceipt(clientFor(state.records).client, scope, state.taskId, state.toolCallId, "writer", ref)).resolves.toBe(false)
    const extra = await produceDurableReceipt("passed", { input: { artifactRef: { ...ref }, decision: "passed", findings: [], extra: true } })
    await expect(readSelectedJobBatchToolReceipt(clientFor(extra.records).client, scope, extra.taskId, extra.toolCallId, "passed", ref)).resolves.toBe(false)
  })
})
