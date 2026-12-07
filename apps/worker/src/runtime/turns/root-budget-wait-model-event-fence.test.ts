import type pg from "pg"
import { describe, expect, it } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { assertRootBudgetWakeCandidateModelCompletion } from "./root-budget-wait-model-event-fence.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 1, leaseExpiresAt: new Date("2026-12-07T10:00:00Z") }
const stepId = "candidate-step", agendaId = "agenda-event"
function event(type: string, id: string, seq: string, cause: string | null, payload: Record<string, unknown>, key: string) {
  return { id, userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
    sequence: seq, type, actor: "orchestrator", correlationId: stepId, causationId: cause,
    idempotencyKey: `turn:${owner.turnId}:event:${key}:${stepId}`, payload }
}
function sourceEvents(usageValue: unknown = { inputTokens: 10, outputTokens: 4, estimatedCostUsd: 0.001 }) {
  const agenda = { ...event("cognitive.agenda", agendaId, "2", "step-start", { schemaVersion: "test" }, "agenda-receipt"),
    idempotencyKey: `turn:${owner.turnId}:event:cognitive.agenda:${stepId}` }
  const started = event("model.started", "model-start", "3", agendaId, { taskId: owner.rootTaskId, provider: "fixture", model: "test" }, "model-started")
  const completed = event("model.completed", "model-done", "4", started.id,
    { taskId: owner.rootTaskId, provider: "fixture", model: "test", toolCallCount: 0 }, "model-completed")
  const usage = event("model.usage", "model-usage", "5", completed.id,
    { taskId: owner.rootTaskId, provider: "fixture", model: "test", usage: usageValue }, "model-usage")
  const close = event("step.completed", "step-close", "6", usage.id, { stepId, status: "completed", taskId: owner.rootTaskId }, "step-completed")
  return { agenda, started, completed, usage, close, events: [agenda, started, completed, usage, close] }
}
function db(rows: ReturnType<typeof sourceEvents>, options: { missingOutbox?: string; malformedOutbox?: string } = {}): pg.PoolClient {
  return { async query(sql: string, values: readonly unknown[] = []) {
    if (sql.includes('FROM "agent_items"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_events" AS event')) return { rows: rows.events, rowCount: rows.events.length }
    if (sql.includes('FROM "agent_outbox"')) {
      const eventId = String(values[0]).replace(/^agent-event:/, ""), row = rows.events.find(item => item.id === eventId)
      if (!row || row.id === options.missingOutbox) return { rows: [], rowCount: 0 }
      const payload = { eventId: row.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
        sequence: row.sequence, type: row.type, actor: row.actor, correlationId: row.correlationId, causationId: row.causationId,
        idempotencyKey: row.idempotencyKey, payload: row.payload }
      return { rows: [{ id: `agent-outbox-${row.id}`, topic: "agent.events", aggregateId: owner.sessionId,
        idempotencyKey: `agent-event:${row.id}`, payload: row.id === options.malformedOutbox ? { ...payload, taskId: "foreign-root" } : payload }], rowCount: 1 }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  } } as unknown as pg.PoolClient
}

describe("Root budget wait candidate model event fence", () => {
  it("accepts the exact successful no-tool lifecycle with ordinary usage", async () => {
    const records = sourceEvents()
    await expect(assertRootBudgetWakeCandidateModelCompletion(db(records), owner, { stepId, agendaEventId: agendaId })).resolves.toBeUndefined()
  })

  it("accepts null usage because the successful model writer persists null explicitly", async () => {
    const records = sourceEvents(null)
    await expect(assertRootBudgetWakeCandidateModelCompletion(db(records), owner, { stepId, agendaEventId: agendaId })).resolves.toBeUndefined()
  })

  it.each([
    ["missing usage", (records: ReturnType<typeof sourceEvents>) => records.events.filter(row => row.type !== "model.usage")],
    ["bad usage cause", (records: ReturnType<typeof sourceEvents>) => records.events.map(row => row.type === "model.usage" ? { ...row, causationId: records.started.id } : row)],
    ["malformed usage payload", (records: ReturnType<typeof sourceEvents>) => records.events.map(row => row.type === "model.usage"
      ? { ...row, payload: { ...row.payload, usage: { inputTokens: -1, outputTokens: 2, estimatedCostUsd: 0 } } } : row)],
    ["malformed usage key", (records: ReturnType<typeof sourceEvents>) => records.events.map(row => row.type === "model.usage" ? { ...row, idempotencyKey: "forged" } : row)],
  ])("rejects %s", async (_label, mutate) => {
    const records = sourceEvents(), events = mutate(records)
    await expect(assertRootBudgetWakeCandidateModelCompletion(db({ ...records, events } as ReturnType<typeof sourceEvents>), owner, { stepId, agendaEventId: agendaId }))
      .rejects.toThrow("root_budget_wait_candidate_completion_invalid")
  })

  it("rejects a completion close that skips persisted usage and a missing usage outbox", async () => {
    const records = sourceEvents()
    const missingUsageOutbox = db(records, { missingOutbox: records.usage.id })
    const skippedUsage = { ...records, events: records.events.map(row => row.type === "step.completed" ? { ...row, causationId: records.completed.id } : row) }
    await expect(assertRootBudgetWakeCandidateModelCompletion(db(skippedUsage), owner, { stepId, agendaEventId: agendaId }))
      .rejects.toThrow("root_budget_wait_candidate_completion_invalid")
    await expect(assertRootBudgetWakeCandidateModelCompletion(missingUsageOutbox, owner, { stepId, agendaEventId: agendaId }))
      .rejects.toThrow("root_budget_wait_candidate_event_outbox_invalid")
  })

  it("rejects a malformed outbox even when the event row is valid", async () => {
    const records = sourceEvents()
    await expect(assertRootBudgetWakeCandidateModelCompletion(db(records, { malformedOutbox: records.usage.id }), owner, { stepId, agendaEventId: agendaId }))
      .rejects.toThrow("root_budget_wait_candidate_event_outbox_invalid")
  })
})
