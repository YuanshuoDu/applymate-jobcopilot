import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { readSelectedJobBatchToolReceipt } from "./selected-job-batch-reviewed-tool-receipt.js"
import { createPrivateArtifactSafeStore } from "./subagents/child-private-artifact.js"
import { PRIVATE_MODEL_TEXT_PLACEHOLDER, redactPrivateModelText } from "./subagents/child-private-model-text.js"
import { executeToolWithItems, TurnExecutionEventWriter } from "./turns/turn-execution-events.js"
import type { TurnExecutionIdentity, TurnExecutionOptions, TurnExecutionStore } from "./turns/turn-execution-types.js"

const scope = { sessionId: "session-1", sourceTurnId: "turn-1" }
const ref = { artifactId: "artifact-1", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
type Role = "writer" | "passed" | "needs_revision"
type StoredItem = { id: string; sessionId: string; turnId: string; taskId: string; stepId: string | null; type: string; status: string; revision: number; content: unknown }
type StoredEvent = { id: string; sequence: string; sessionId: string; turnId: string; taskId: string; actor: string; itemId: string | null; type: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown }
type Records = { items: StoredItem[]; events: StoredEvent[] }

function inputFor(role: Role, artifactRef = ref): Record<string, unknown> {
  return role === "writer" ? { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}`, content: "private writer content", constraints: {} }
    : { artifactRef: { ...artifactRef }, decision: role, findings: [{
      id: "private-finding", code: "private-source", severity: "warning", message: "private reviewer prose",
      artifactHash: artifactRef.contentHash,
      evidence: [{ artifactHash: artifactRef.contentHash, path: "body", summary: "private source excerpt" }],
    }] }
}

async function produceDurableReceipt(role: Role, options: { taskId?: string; toolCallId?: string; artifactRef?: typeof ref; input?: Record<string, unknown>; attemptCount?: number } = {}) {
  const taskId = options.taskId ?? `subagent-${"a".repeat(36)}`
  const toolCallId = options.toolCallId ?? `${role === "writer" ? "draft" : "review"}-${taskId}`
  const attemptCount = options.attemptCount ?? 1
  const artifactRef = options.artifactRef ?? ref, records: Records = { items: [], events: [] }
  const identity: TurnExecutionIdentity = { kind: "task", userId: "user-1", sessionId: scope.sessionId, turnId: scope.sourceTurnId,
    taskId, rootTaskId: "root-1", ownerId: "worker-1", leaseExpiresAt: new Date("2026-12-01T00:00:00.000Z"), attemptCount }
  const privateCallIds = new Set<string>()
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
  const safeStore = createPrivateArtifactSafeStore(store, privateCallIds, { redactModelText: true })
  const toolName = role === "writer" ? "cover_letter.draft" : "artifact.review"
  const toolInput = options.input ?? inputFor(role, artifactRef)
  const executionOptions: TurnExecutionOptions = {
    identity, scope: { userId: identity.userId }, goal: "Prepare one reviewed draft.",
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
    contextBuilder: { build: async () => { throw new Error("context_not_used") } }, store: safeStore, model: {} as TurnExecutionOptions["model"], tools: [],
    actorRole: "subagent", idFactory: prefix => `${prefix}:attempt:${attemptCount}`,
    executeTool: async ({ call }) => {
      privateCallIds.add(call.id)
      return { id: call.id, toolName: call.toolName, toolVersion: "1", status: "completed", output: { artifactRef: { ...artifactRef } }, errorCode: null }
    },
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
    if (sql.includes('"idempotencyKey"=ANY($4::text[])')) {
      const keys = params[3] as string[]
      return { rows: records.events.filter(event => event.sessionId === sessionId && event.turnId === turnId && event.taskId === taskId
        && keys.includes(event.idempotencyKey)) }
    }
    const toolCallId = params[3] as string, itemIds = params[4] as string[]
    const lifecycleTypes = new Set(["tool_call.started", "tool_call.completed", "tool_call.failed", "item.started", "item.completed", "item.delta", "item.failed"])
    const rows = records.events.filter(event => {
      if (event.sessionId !== sessionId || event.turnId !== turnId || event.taskId !== taskId || !lifecycleTypes.has(event.type)) return false
      const payload = event.payload as Record<string, unknown>, content = payload.content as Record<string, unknown> | undefined
      return event.type.startsWith("tool_call.")
        ? event.correlationId === toolCallId || itemIds.includes(event.itemId ?? "") || payload.toolCallId === toolCallId
        : itemIds.includes(event.itemId ?? "") || itemIds.includes(String(payload.itemId ?? ""))
          || payload.toolCallId === toolCallId || content?.toolCallId === toolCallId
    })
    return { rows: rows.slice(0, 7).map(event => ({ id: event.id })) }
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
    const callRow = state.records.items.find(item => item.type === "tool_call")!
    const resultRow = state.records.items.find(item => item.type === "tool_result")!
    const call = callRow.content as Record<string, unknown>
    const input = call.input as Record<string, unknown>
    for (const [row, completed] of [
      [callRow, event(state.records, "item.completed", callRow.id)],
      [resultRow, event(state.records, "item.completed", resultRow.id)],
    ] as const) {
      const projected = (completed.payload as Record<string, unknown>).content
      expect(projected).toEqual(redactPrivateModelText(row.content, "content"))
      expect(JSON.stringify(projected).includes("private writer content")).toBe(false)
      expect(JSON.stringify(projected).includes("private reviewer prose")).toBe(false)
      expect(JSON.stringify(projected).includes("private source excerpt")).toBe(false)
    }
    if (role === "writer") {
      expect(Object.hasOwn(input ?? {}, "content")).toBe(false)
      expect(Object.hasOwn(input ?? {}, "constraints")).toBe(false)
      expect(((event(state.records, "item.completed", callRow.id).payload as Record<string, unknown>).content as Record<string, unknown>).toolCallId === PRIVATE_MODEL_TEXT_PLACEHOLDER).toBe(true)
    } else {
      expect(input.decision === role).toBe(true)
      expect(JSON.stringify(input).includes("private reviewer prose")).toBe(false)
      expect(JSON.stringify(input).includes("private source excerpt")).toBe(false)
      expect(input.findings).toEqual([{
        id: PRIVATE_MODEL_TEXT_PLACEHOLDER, code: PRIVATE_MODEL_TEXT_PLACEHOLDER, severity: "warning",
        message: PRIVATE_MODEL_TEXT_PLACEHOLDER, artifactHash: ref.contentHash,
        evidence: [{ artifactHash: ref.contentHash, path: "body", summary: PRIVATE_MODEL_TEXT_PLACEHOLDER }],
      }])
    }
    expect(Math.max(...state.records.events.map(event => event.idempotencyKey.length))).toBeGreaterThan(256)
    expect(state.records.events.every(event => event.id === `${event.idempotencyKey}:attempt:1`)).toBe(true)
    const accepted = await readSelectedJobBatchToolReceipt(client, scope, state.taskId, state.toolCallId, role, ref)
    expect(query).toHaveBeenCalledTimes(3)
    expect(accepted).toBe(true)
    expect(query.mock.calls[0]?.[0]).toContain('"sessionId"=$1')
    expect(query.mock.calls[0]?.[0]).toContain('"turnId"=$2')
    expect(query.mock.calls[0]?.[0]).toContain('"taskId"=$3')
    expect(query.mock.calls[1]?.[0]).toContain('"idempotencyKey"=ANY($4::text[])')
    expect(query.mock.calls[2]?.[0]).toContain('"payload"->>\'toolCallId\'=$4')
    expect(query.mock.calls[2]?.[0]).toContain('"payload"->>\'itemId\'=ANY($5::text[])')
    expect(query.mock.calls[2]?.[0]).toContain('"payload"->\'content\'->>\'toolCallId\'=$4')
    expect(query.mock.calls[2]?.[0]).toContain("'tool_call.started', 'tool_call.completed', 'tool_call.failed'")
    expect(query.mock.calls[2]?.[0]).toContain("LIMIT 7")
    expect(query.mock.calls[2]?.[0]).toMatch(/SELECT "id" FROM "agent_events"/)
  })

  it("rejects distinct-key terminal disagreements and extra lifecycle rows with unique event identities", async () => {
    const terminalConflict = await produceDurableReceipt("passed")
    const completed = event(terminalConflict.records, "tool_call.completed")
    terminalConflict.records.events.push({ ...completed, id: "distinct-terminal-event", sequence: "7", type: "tool_call.failed",
      itemId: null, correlationId: "unrelated-call",
      idempotencyKey: `${completed.idempotencyKey}:contradictory-terminal`,
      payload: { ...(completed.payload as Record<string, unknown>), status: "failed", errorCode: "unexpected" } })
    await expect(readSelectedJobBatchToolReceipt(clientFor(terminalConflict.records).client, scope, terminalConflict.taskId,
      terminalConflict.toolCallId, "passed", ref)).resolves.toBe(false)

    const itemConflict = await produceDurableReceipt("passed")
    const resultItem = itemConflict.records.items.find(item => item.type === "tool_result")!
    const completedResult = event(itemConflict.records, "item.completed", resultItem.id)
    itemConflict.records.events.push({ ...completedResult, id: "distinct-result-lifecycle-event", sequence: "7", type: "item.failed",
      itemId: null, correlationId: "unrelated-item", causationId: completedResult.id,
      idempotencyKey: `${completedResult.idempotencyKey}:extra-lifecycle`,
      payload: { itemId: resultItem.id, errorCode: "unexpected" } })
    await expect(readSelectedJobBatchToolReceipt(clientFor(itemConflict.records).client, scope, itemConflict.taskId,
      itemConflict.toolCallId, "passed", ref)).resolves.toBe(false)

    const nestedItemConflict = await produceDurableReceipt("passed")
    const completedResultItem = nestedItemConflict.records.items.find(item => item.type === "tool_result")!
    const completedItemEvent = event(nestedItemConflict.records, "item.completed", completedResultItem.id)
    nestedItemConflict.records.events.push({ ...completedItemEvent, id: "distinct-nested-result-event", sequence: "7", type: "item.delta",
      itemId: null, correlationId: "unrelated-item", idempotencyKey: `${completedItemEvent.idempotencyKey}:nested-call-link`,
      payload: { itemId: "unrelated-item", status: "streaming", content: { toolCallId: nestedItemConflict.toolCallId, output: {} } } })
    await expect(readSelectedJobBatchToolReceipt(clientFor(nestedItemConflict.records).client, scope, nestedItemConflict.taskId,
      nestedItemConflict.toolCallId, "passed", ref)).resolves.toBe(false)
  })

  it.each(["tool_call", "tool_result"] as const)("rejects a completed %s event that bypasses the private event projection", async type => {
    const state = await produceDurableReceipt("writer")
    const item = state.records.items.find(candidate => candidate.type === type)!
    const completion = event(state.records, "item.completed", item.id)
    const payload = completion.payload as Record<string, unknown>
    payload.content = structuredClone(item.content)
    await expect(readSelectedJobBatchToolReceipt(clientFor(state.records).client, scope, state.taskId,
      state.toolCallId, "writer", ref)).resolves.toBe(false)
  })

  it("accepts the selected receipt when the same task has an unrelated call lifecycle", async () => {
    const selected = await produceDurableReceipt("passed")
    const unrelated = await produceDurableReceipt("passed", { toolCallId: "unrelated-call" })
    selected.records.items.push(...unrelated.records.items)
    const sequenceOffset = selected.records.events.length
    const priorEventId = selected.records.events[sequenceOffset - 1]!.id
    for (const [index, row] of unrelated.records.events.entries()) {
      selected.records.events.push({ ...row, sequence: String(sequenceOffset + index + 1),
        ...(index === 0 ? { causationId: priorEventId } : {}) })
    }
    expect(new Set(selected.records.items.map(item => item.id)).size).toBe(4)
    expect(new Set(selected.records.events.map(row => row.id)).size).toBe(12)
    expect(new Set(selected.records.events.map(row => row.sequence)).size).toBe(12)
    expect(new Set(selected.records.events.map(row => row.idempotencyKey)).size).toBe(12)
    await expect(readSelectedJobBatchToolReceipt(clientFor(selected.records).client, scope, selected.taskId,
      selected.toolCallId, "passed", ref)).resolves.toBe(true)
  })

  it("accepts the exact completed receipt for a later authorized task attempt", async () => {
    const state = await produceDurableReceipt("passed", { attemptCount: 2 })
    expect(state.records.items.every(item => item.id.endsWith(":attempt:2"))).toBe(true)
    expect(state.records.events.every(event => event.id === `${event.idempotencyKey}:attempt:2`)).toBe(true)
    await expect(readSelectedJobBatchToolReceipt(clientFor(state.records).client, scope, state.taskId,
      state.toolCallId, "passed", ref)).resolves.toBe(true)
  })

  it("accepts actual initial and correction Writer/Reviewer records", async () => {
    const initialRef = { ...ref, version: 1 }
    const correctionRef = { ...ref, version: 2 }
    const initialWriterTask = `subagent-${"1".repeat(36)}`, initialReviewerTask = `subagent-${"2".repeat(36)}`
    const correctionWriterTask = `subagent-${"3".repeat(36)}`, correctionReviewerTask = `subagent-${"4".repeat(36)}`
    const records = [
      await produceDurableReceipt("writer", { taskId: initialWriterTask, toolCallId: `draft-${initialWriterTask}`, artifactRef: initialRef,
        input: { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}` } }),
      await produceDurableReceipt("needs_revision", { taskId: initialReviewerTask, toolCallId: `review-${initialReviewerTask}`, artifactRef: initialRef }),
      await produceDurableReceipt("writer", { taskId: correctionWriterTask, toolCallId: `correct-draft-${correctionWriterTask}`, artifactRef: correctionRef,
        input: { baseArtifactId: "base-artifact", baseHash: `sha256:${"c".repeat(64)}`, expectedPreviousHash: initialRef.contentHash, expectedPreviousVersion: 1 } }),
      await produceDurableReceipt("passed", { taskId: correctionReviewerTask, toolCallId: `review-${correctionReviewerTask}`, artifactRef: correctionRef }),
    ]
    for (const receipt of records) {
      await expect(readSelectedJobBatchToolReceipt(clientFor(receipt.records).client, scope, receipt.taskId, receipt.toolCallId,
        receipt === records[0] || receipt === records[2] ? "writer" : receipt === records[1] ? "needs_revision" : "passed", receipt.artifactRef)).resolves.toBe(true)
    }
    expect(Math.max(...records[2]!.records.events.map(event => event.idempotencyKey.length))).toBe(278)
    expect(records[2]!.records.events.every(event => event.id === `${event.idempotencyKey}:attempt:1`)).toBe(true)
  })

  it.each([
    ["missing call", (r: Records) => { r.items = r.items.filter(item => item.type !== "tool_call") }],
    ["missing result", (r: Records) => { r.items = r.items.filter(item => item.type !== "tool_result") }],
    ["additional call item under a distinct id", (r: Records) => { r.items.push({ ...r.items.find(item => item.type === "tool_call")!, id: "extra-call-item" }) }],
    ["extra item with the same tool call payload", (r: Records) => { r.items.push({ ...r.items.find(item => item.type === "tool_result")!, id: "extra-result-item" }) }],
    ["nonterminal result", (r: Records) => { r.items.find(item => item.type === "tool_result")!.status = "started" }],
    ["unexpected result revision", (r: Records) => { r.items.find(item => item.type === "tool_result")!.revision = 2 }],
    ["result item belongs to a different attempt", (r: Records) => {
      const result = r.items.find(item => item.type === "tool_result")!
      result.id = result.id.replace(/:attempt:\d+$/, ":attempt:2")
    }],
    ["missing terminal event", (r: Records) => { r.events = r.events.filter(candidate => candidate.type !== "tool_call.completed") }],
    ["duplicate result lifecycle under a storable distinct key", (r: Records) => {
      const completed = event(r, "item.completed", r.items.find(item => item.type === "tool_result")?.id)
      r.events.push({ ...completed, id: "extra-result-lifecycle", sequence: "7", idempotencyKey: `${completed.idempotencyKey}:distinct-extra` })
    }],
    ["foreign session", (r: Records) => { event(r, "tool_call.completed").sessionId = "other" }],
    ["foreign turn", (r: Records) => { event(r, "tool_call.completed").turnId = "other" }],
    ["foreign task", (r: Records) => { event(r, "tool_call.completed").taskId = "other" }],
    ["wrong actor", (r: Records) => { event(r, "tool_call.completed").actor = "user" }],
    ["wrong terminal key", (r: Records) => { event(r, "tool_call.completed").idempotencyKey = "wrong" }],
    ["event id does not carry the matching attempt suffix", (r: Records) => {
      const completed = event(r, "tool_call.completed")
      completed.id = `${completed.idempotencyKey}:attempt:2`
    }],
    ["event id is linked to a different lifecycle key", (r: Records) => {
      const completed = event(r, "tool_call.completed"), prior = event(r, "item.completed", r.items.find(item => item.type === "tool_call")?.id)
      completed.id = `${prior.idempotencyKey}:attempt:1`
    }],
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
    const extra = await produceDurableReceipt("passed")
    const callRow = extra.records.items.find(item => item.type === "tool_call")!
    const callInput = (callRow.content as Record<string, unknown>).input as Record<string, unknown>
    callInput.extra = true
    const callCompletion = event(extra.records, "item.completed", callRow.id)
    const eventInput = ((callCompletion.payload as Record<string, unknown>).content as Record<string, unknown>).input as Record<string, unknown>
    eventInput.extra = true
    await expect(readSelectedJobBatchToolReceipt(clientFor(extra.records).client, scope, extra.taskId, extra.toolCallId, "passed", ref)).resolves.toBe(false)
  })
})
