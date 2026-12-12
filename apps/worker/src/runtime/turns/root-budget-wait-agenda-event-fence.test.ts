import { describe, expect, it } from "vitest"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import type { StepContext } from "../context/step-context-builder.js"
import { cognitiveAgendaReceiptIdempotencyKey, buildCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { readRootBudgetWakeAgendaEvent } from "./root-budget-wait-agenda-event-fence.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1",
  rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
const waitId = "wait-1", stepId = rootBudgetWaitCandidateStepId(waitId)!
const stepStartedEventId = "candidate-step-started", stepStartedSequence = "12"
const receiptKey = cognitiveAgendaReceiptIdempotencyKey(stepId)!
const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: owner.sessionId, turnId: owner.turnId, stepId,
  inputThroughSequence: 11n, consumedInputIds: [], canonicalJson: "{}", blocks: [
    { id: "goal", layer: "goal", role: "data", trust: "external_untrusted", source: "test", content: { objective: "private" } as never },
  ] }
const agendaReceipt = buildCognitiveAgendaReceipt({ sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  stepId, agenda: buildCognitiveActionAgenda(context), inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds })
if (!agendaReceipt) throw new Error("fixture agenda receipt should be valid")
const event = { id: "candidate-agenda-event", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  itemId: null, sequence: "13", type: "cognitive.agenda", actor: "orchestrator", correlationId: stepId,
  causationId: stepStartedEventId, idempotencyKey: `turn:${owner.turnId}:event:${receiptKey}`, payload: agendaReceipt }
const outbox = { id: `agent-outbox-${event.id}`, topic: "agent.events", aggregateId: owner.sessionId,
  idempotencyKey: `agent-event:${event.id}`, payload: { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId,
    taskId: owner.rootTaskId, itemId: null, sequence: event.sequence, type: event.type, actor: event.actor, correlationId: event.correlationId,
    causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: agendaReceipt } }

function client(options: { events?: readonly Record<string, unknown>[]; outbox?: readonly Record<string, unknown>[] } = {}): pg.PoolClient {
  return { async query(sql: string) {
    if (sql.includes('FROM "agent_events" AS event')) return { rows: [...(options.events ?? [event])], rowCount: (options.events ?? [event]).length }
    if (sql.includes('FROM "agent_outbox"')) return { rows: [...(options.outbox ?? [outbox])], rowCount: (options.outbox ?? [outbox]).length }
    throw new Error(`unexpected SQL: ${sql}`)
  } } as unknown as pg.PoolClient
}

const input = { stepId, stepStartedEventId, stepStartedSequence }

describe("Root budget wake candidate agenda event fence", () => {
  it("accepts the exact Step-started to agenda receipt and durable outbox", async () => {
    await expect(readRootBudgetWakeAgendaEvent(client(), owner, input)).resolves.toEqual({ eventId: event.id, sequence: event.sequence })
  })

  it("rejects missing or duplicate agenda events", async () => {
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [] }), owner, input)).rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [event, event] }), owner, input)).rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
  })

  it("rejects foreign, wrong-Step, or miscaused agenda evidence", async () => {
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [{ ...event, sessionId: "foreign-session" }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [{ ...event, correlationId: "foreign-step" }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [{ ...event, causationId: "foreign-start" }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
  })

  it("rejects an invalid agenda payload and missing or altered event outbox", async () => {
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [{ ...event, payload: { ...agendaReceipt, stepId: "foreign-step" } }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
    await expect(readRootBudgetWakeAgendaEvent(client({ outbox: [] }), owner, input)).rejects.toThrow("root_budget_wait_candidate_agenda_outbox_invalid")
    await expect(readRootBudgetWakeAgendaEvent(client({ outbox: [{ ...outbox, aggregateId: "foreign-session" }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_outbox_invalid")
  })

  it("requires the agenda sequence to follow the exact persisted Step start", async () => {
    await expect(readRootBudgetWakeAgendaEvent(client({ events: [{ ...event, sequence: stepStartedSequence }] }), owner, input))
      .rejects.toThrow("root_budget_wait_candidate_agenda_receipt_invalid")
  })
})
