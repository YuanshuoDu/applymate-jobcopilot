import type pg from "pg"
import { describe, expect, it } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { assertRootBudgetWaitCompletionChain } from "./root-budget-wait-completion-chain.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 1, leaseExpiresAt: new Date("2026-12-07T10:00:00Z") }
const stepId = "candidate-step"
const usage = event("usage", "model.usage", "5", "model-completed", stepId, null, { provider: "fixture", model: "m", usage: null, taskId: owner.rootTaskId }, "model-usage")
const close = (causeId: string, seq = "6", toolCallCount?: number) => event("step-close", "step.completed", seq, causeId, stepId, null,
  { stepId, status: "completed", ...(toolCallCount === undefined ? {} : { toolCallCount }), taskId: owner.rootTaskId }, "step-completed")

function event(id: string, type: string, sequence: string, causationId: string | null, correlationId: string, itemId: string | null,
  payload: Record<string, unknown>, key: string, taskId = owner.rootTaskId) {
  return { id, userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId, itemId, sequence, type,
    actor: "orchestrator", correlationId, causationId, idempotencyKey: `turn:${owner.turnId}:event:${key}`, payload }
}
function client(events: readonly Record<string, unknown>[], corruptOutboxId?: string): pg.PoolClient {
  return { async query(sql: string, values: readonly unknown[] = []) {
    if (!sql.includes('FROM "agent_outbox"')) throw new Error(`unexpected SQL: ${sql}`)
    const key = String(values[0]), row = events.find(candidate => `agent-event:${candidate.id}` === key)
    if (!row) return { rows: [], rowCount: 0 }
    const payload = { eventId: row.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
      itemId: row.itemId, sequence: row.sequence, type: row.type, actor: row.actor, correlationId: row.correlationId,
      causationId: row.causationId, idempotencyKey: row.idempotencyKey, payload: row.payload }
    return { rows: [{ id: `agent-outbox-${row.id}`, topic: "agent.events", aggregateId: owner.sessionId,
      idempotencyKey: key, payload: row.id === corruptOutboxId ? { ...payload, taskId: "other-root" } : payload }], rowCount: 1 }
  } } as unknown as pg.PoolClient
}

describe("Root budget wait completion event chain", () => {
  it("accepts a no-tool final close directly caused by the model usage receipt", async () => {
    await expect(assertRootBudgetWaitCompletionChain(client([]), owner, { stepId, items: [], events: [], usageEvent: usage,
      closeEvent: close(usage.id), modelToolCallCount: 0 })).resolves.toBeUndefined()
  })

  it("accepts a null-usage model result because null is a canonical successful usage value", async () => {
    await expect(assertRootBudgetWaitCompletionChain(client([]), owner, { stepId, items: [], events: [], usageEvent: usage,
      closeEvent: close(usage.id), modelToolCallCount: 0 })).resolves.toBeUndefined()
  })

  it("accepts the exact item and tool receipts emitted by an ordinary tool execution", async () => {
    const callId = "call-1", callItemId = "call-item-1", resultItemId = "result-item-1"
    const callContent = { toolCallId: callId, toolName: "jobs.search", toolVersion: "1", status: "completed", errorCode: null, input: { location: "Dublin" } }
    const resultContent = { toolCallId: callId, output: { count: 1 }, errorCode: null }
    const items = [
      { id: callItemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId, type: "tool_call", status: "completed", phase: null, revision: 1, content: callContent },
      { id: resultItemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId, type: "tool_result", status: "completed", phase: null, revision: 1, content: resultContent },
    ]
    const events = [
      event("call-item-start", "item.started", "6", usage.id, stepId, callItemId, { itemId: callItemId, type: "tool_call", phase: null }, `item-started:${callItemId}`),
      event("call-start", "tool_call.started", "7", "call-item-start", callId, callItemId, { toolCallId: callId, toolName: "jobs.search", taskId: owner.rootTaskId }, `tool-started:${callId}`),
      event("call-item-done", "item.completed", "8", "call-start", callItemId, callItemId, { itemId: callItemId, status: "completed", content: callContent }, `tool-call-completed:${callId}:${callItemId}:1`),
      event("call-done", "tool_call.completed", "9", "call-item-done", callId, callItemId,
        { toolCallId: callId, toolName: "jobs.search", status: "completed", errorCode: null, taskId: owner.rootTaskId }, `tool-finished:${callId}`),
      event("result-item-start", "item.started", "10", "call-done", stepId, resultItemId, { itemId: resultItemId, type: "tool_result", phase: null }, `item-started:${resultItemId}`),
      event("result-item-done", "item.completed", "11", "result-item-start", resultItemId, resultItemId,
        { itemId: resultItemId, status: "completed", content: resultContent }, `tool-result-completed:${callId}:${resultItemId}:1`),
    ]
    await expect(assertRootBudgetWaitCompletionChain(client(events), owner, { stepId, items, events, usageEvent: usage,
      closeEvent: close("result-item-done", "12", 1), modelToolCallCount: 1 })).resolves.toBeUndefined()
  })

  it("accepts the exact reasoning-summary and final-rejection replan chain", async () => {
    const itemId = "reasoning-item", content = { body: "private summary" }
    const item = { id: itemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId, type: "reasoning_summary",
      status: "completed", phase: "commentary", revision: 2, content }
    const events = [
      event("reasoning-start", "item.started", "6", usage.id, stepId, itemId, { itemId, type: "reasoning_summary", phase: "commentary" }, `item-started:${itemId}`),
      event("reasoning-delta", "item.delta", "7", "reasoning-start", itemId, itemId,
        { itemId, status: "streaming", content }, `reasoning-delta:${itemId}:1`),
      event("reasoning-done", "item.completed", "8", "reasoning-delta", itemId, itemId,
        { itemId, status: "completed", content }, `reasoning-completed:${itemId}:2`),
      event("rejected", "final.rejected", "9", "reasoning-done", stepId, null,
        { code: "evidence_missing", blocker: "evidence missing", feedback: "provide evidence", taskId: owner.rootTaskId }, `final-rejected:${stepId}:evidence-recovery-once`),
    ]
    await expect(assertRootBudgetWaitCompletionChain(client(events), owner, { stepId, items: [item], events, usageEvent: usage,
      closeEvent: close("rejected", "10"), modelToolCallCount: 0 })).resolves.toBeUndefined()
  })

  it("rejects a broken tool causal edge and a missing matching outbox", async () => {
    const callId = "call-1", callItemId = "call-item-1", resultItemId = "result-item-1"
    const callContent = { toolCallId: callId, toolName: "jobs.search", toolVersion: "1", status: "completed", errorCode: null, input: {} }
    const resultContent = { toolCallId: callId, output: {}, errorCode: null }
    const items = [
      { id: callItemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId, type: "tool_call", status: "completed", phase: null, revision: 1, content: callContent },
      { id: resultItemId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId, type: "tool_result", status: "completed", phase: null, revision: 1, content: resultContent },
    ]
    const events = [
      event("call-item-start", "item.started", "6", usage.id, stepId, callItemId, { itemId: callItemId, type: "tool_call", phase: null }, `item-started:${callItemId}`),
      event("call-start", "tool_call.started", "7", "usage", callId, callItemId, { toolCallId: callId, toolName: "jobs.search", taskId: owner.rootTaskId }, `tool-started:${callId}`),
    ]
    const invalidClose = close("call-start", "8", 1)
    await expect(assertRootBudgetWaitCompletionChain(client(events), owner, { stepId, items, events, usageEvent: usage,
      closeEvent: invalidClose, modelToolCallCount: 1 })).rejects.toThrow("root_budget_wait_candidate_completion_invalid")
    const validEvents = events.map((row, index) => index === 1 ? { ...row, causationId: "call-item-start" } : row)
    await expect(assertRootBudgetWaitCompletionChain(client(validEvents, "call-start"), owner, { stepId, items, events: validEvents, usageEvent: usage,
      closeEvent: invalidClose, modelToolCallCount: 1 })).rejects.toThrow("root_budget_wait_candidate_event_outbox_invalid")
  })

  it("rejects arbitrary same-Step events between usage and close", async () => {
    const forged = event("forged", "turn.resumed", "6", usage.id, stepId, null, { turnId: owner.turnId }, "turn-resumed")
    await expect(assertRootBudgetWaitCompletionChain(client([forged]), owner, { stepId, items: [], events: [forged], usageEvent: usage,
      closeEvent: close(forged.id, "7"), modelToolCallCount: 0 })).rejects.toThrow("root_budget_wait_candidate_completion_invalid")
  })
})
