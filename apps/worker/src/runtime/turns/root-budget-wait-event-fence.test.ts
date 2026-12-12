import { describe, expect, it } from "vitest"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import type { StepContext } from "../context/step-context-builder.js"
import { buildCognitiveAgendaReceipt, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { assertRootBudgetWaitCause, readRootBudgetWaitResumeEventId, readRootBudgetWaitStepStartedCause, readRootBudgetWakeCandidateProgress } from "./root-budget-wait-event-fence.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00Z") }
const wait = { id: "wait-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  protocolVersion: 1, status: "ready", errorCode: null, targetTaskIds: ["target-1"], matchedTaskIds: ["target-1"],
  suspendedAt: new Date("2026-12-07T10:01:00Z"), resolvedAt: new Date("2026-12-07T10:02:00Z") }
const resumePayload = { waitId: wait.id, turnId: owner.turnId, status: "ready", errorCode: null, matchedTaskIds: ["target-1"] }
const resume = { id: "resume-event-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: null, itemId: null, sequence: "30",
  type: "turn.resumed", actor: "system", correlationId: owner.turnId, causationId: wait.id,
  idempotencyKey: `root-budget-wait:${wait.id}:resumed`, payload: resumePayload }
const resumeOutbox = { id: `agent-outbox-${resume.id}`, topic: "agent.session.event", aggregateId: owner.sessionId,
  idempotencyKey: `agent-event:${resume.id}`, payload: { eventId: resume.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: null,
    itemId: null, sequence: "30", type: "turn.resumed", actor: "system", correlationId: owner.turnId, causationId: wait.id,
    idempotencyKey: resume.idempotencyKey, payload: resumePayload } }
const dispatch = { topic: "agent.turn.dispatch", aggregateId: owner.sessionId, idempotencyKey: `turn-dispatch:${owner.turnId}`,
  payload: { turnId: owner.turnId, sessionId: owner.sessionId, ownerId: `root-budget-wait:${wait.id}` }, attemptCount: 1 }
const directWaitOwner = { ...owner, ownerId: `root-budget-wait:${wait.id}` }
const rootCause = { id: "root-model-event", sessionId: owner.sessionId, turnId: owner.turnId, userId: owner.userId,
  taskId: owner.rootTaskId, itemId: null, sequence: "12", type: "model.completed", actor: "orchestrator", correlationId: "step-2",
  causationId: "root-model-start", idempotencyKey: `turn:${owner.turnId}:event:model-completed:step-2`, payload: { taskId: owner.rootTaskId, provider: "fixture", model: "fixture-model", toolCallCount: 0 } }

function client(options: { cause?: Record<string, unknown> | null; started?: Record<string, unknown> | null; startedRows?: readonly Record<string, unknown>[]; badDispatch?: boolean;
  dispatchOwner?: string; dispatchRows?: readonly Record<string, unknown>[] } = {}): pg.PoolClient {
  const cause = options.cause === undefined ? rootCause : options.cause
  const started = options.started
  return { async query(sql: string, values: readonly unknown[] = []) {
    if (sql.includes('WHERE event."id" = $1')) return { rows: cause && cause.id === values[0] ? [cause] : cause ? [cause] : [], rowCount: cause ? 1 : 0 }
    if (sql.includes('FROM "agent_root_budget_waits"')) return { rows: [wait], rowCount: 1 }
    if (sql.includes('"type" = \'turn.resumed\'') && sql.includes('"causationId" = $4')) return { rows: [resume], rowCount: 1 }
    if (sql.includes('FROM "agent_outbox"') && values[0] === `agent-event:${resume.id}`) return { rows: [resumeOutbox], rowCount: 1 }
    if (sql.includes('FROM "agent_outbox"')) {
      const current = { ...dispatch, payload: { ...dispatch.payload, ownerId: options.dispatchOwner ?? dispatch.payload.ownerId } }
      const rows = options.dispatchRows ?? [options.badDispatch ? { ...current, payload: { ...current.payload, ownerId: "foreign" } } : current]
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('event."type" = \'step.started\'')) {
      const rows = options.startedRows ?? (started ? [started] : [])
      return { rows, rowCount: rows.length }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  } } as unknown as pg.PoolClient
}

describe("Root budget wait event fence", () => {
  it("accepts a same-owner orchestrator cause without treating later parallel events as a stale global sequence", async () => {
    await expect(assertRootBudgetWaitCause(client(), owner, rootCause.id as string)).resolves.toBeUndefined()
  })

  it("accepts only the exact server resume event with both durable outboxes", async () => {
    await expect(readRootBudgetWaitResumeEventId(client({ cause: resume }), directWaitOwner, wait.id)).resolves.toBe(resume.id)
    await expect(assertRootBudgetWaitCause(client({ cause: resume }), directWaitOwner, resume.id)).resolves.toBeUndefined()
    await expect(readRootBudgetWaitResumeEventId(client({ cause: resume, badDispatch: true }), directWaitOwner, wait.id))
      .rejects.toThrow("root_budget_wait_resume_dispatch_invalid")
  })

  it("binds a recovered scanner generation to the current lease without replacing the historical Wait proof", async () => {
    const recovered = { ...owner, ownerId: "recovery-worker-two" }
    const rows = [{ ...dispatch, payload: { turnId: owner.turnId, sessionId: owner.sessionId, ownerId: recovered.ownerId } }]
    await expect(readRootBudgetWaitResumeEventId(client({ cause: resume, dispatchRows: rows }), recovered, wait.id)).resolves.toBe(resume.id)
    await expect(readRootBudgetWaitResumeEventId(client({ cause: resume, dispatchRows: rows }), directWaitOwner, wait.id))
      .rejects.toThrow("root_budget_wait_resume_dispatch_invalid")
  })

  it.each([
    { dispatchRows: [] },
    { dispatchRows: [dispatch, dispatch] },
    { dispatchRows: [{ ...dispatch, attemptCount: 0 }] },
  ])("rejects missing, duplicate, or unclaimed Root Wait dispatch evidence", async options => {
    await expect(readRootBudgetWaitResumeEventId(client({ cause: resume, ...options }), directWaitOwner, wait.id))
      .rejects.toThrow("root_budget_wait_resume_dispatch_invalid")
  })

  it("rejects a foreign persisted event instead of trusting a supplied ID", async () => {
    const foreign = { ...rootCause, sessionId: "foreign-session", id: "foreign-event" }
    await expect(assertRootBudgetWaitCause(client({ cause: foreign }), owner, foreign.id)).rejects.toThrow("root_budget_wait_event_cause_scope_invalid")
  })

  it("replays a Wait Step start from its exact original cause", async () => {
    const started = { id: "wait-start-event", sessionId: owner.sessionId, turnId: owner.turnId, userId: owner.userId,
      taskId: owner.rootTaskId, itemId: null, sequence: "13", type: "step.started", actor: "orchestrator", correlationId: "wait-step",
      causationId: rootCause.id, idempotencyKey: `turn:${owner.turnId}:event:step-started:wait-step`,
      payload: { stepId: "wait-step", ordinal: 4, taskId: owner.rootTaskId } }
    const db = client({ cause: rootCause, started })
    await expect(readRootBudgetWaitStepStartedCause(db, owner, { stepId: "wait-step", ordinal: 4 }))
      .resolves.toEqual({ eventId: "wait-start-event", causationId: rootCause.id, sequence: "13" })
  })

  it("rejects a wrong-key duplicate Step start instead of filtering it away", async () => {
    const started = { id: "wait-start-event", sessionId: owner.sessionId, turnId: owner.turnId, userId: owner.userId,
      taskId: owner.rootTaskId, itemId: null, sequence: "13", type: "step.started", actor: "orchestrator", correlationId: "wait-step",
      causationId: rootCause.id, idempotencyKey: `turn:${owner.turnId}:event:step-started:wait-step`,
      payload: { stepId: "wait-step", ordinal: 4, taskId: owner.rootTaskId } }
    const db = client({ cause: rootCause, startedRows: [started, { ...started, id: "wrong-key", idempotencyKey: "wrong-key" }] })
    await expect(readRootBudgetWaitStepStartedCause(db, owner, { stepId: "wait-step", ordinal: 4 }))
      .rejects.toThrow("root_budget_wait_step_started_receipt_invalid")
  })

  it("keeps a queued candidate before model.started replayable", async () => {
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "queued", events: [] }), owner,
      { waitId: wait.id, stepStarted: null })).resolves.toBe("not_started")
  })

  it("fails closed after model.started when no exact completed result exists", async () => {
    const records = candidateEvents()
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "streaming", events: [records.agenda, records.modelStarted], records }), owner,
      { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .rejects.toThrow("root_budget_wait_candidate_unknown_result")
  })

  it("rejects a missing agenda after model.started and replays a durable agenda-only cut", async () => {
    const records = candidateEvents()
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "streaming", events: [records.modelStarted], records }), owner,
      { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .rejects.toThrow("root_budget_wait_candidate_agenda_invalid")
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "streaming", events: [records.agenda], records }), owner,
      { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .resolves.toBe("not_started")
  })

  it("rejects a model start that skips the exact agenda event", async () => {
    const records = candidateEvents()
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "streaming",
      events: [records.agenda, { ...records.modelStarted, causationId: records.stepStarted.id }], records }), owner,
    { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .rejects.toThrow("root_budget_wait_candidate_model_start_invalid")
  })

  it("accepts only a complete model and step receipt chain", async () => {
    const records = candidateEvents()
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "completed",
      events: [records.agenda, records.modelStarted, records.modelCompleted, records.modelUsage, records.stepCompleted], records }), owner,
    { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .resolves.toBe("completed")
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "completed",
      events: [records.agenda, records.modelStarted, records.modelCompleted, records.modelUsage, records.stepCompleted], records, corruptOutbox: records.stepCompleted.id as string }), owner,
    { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .rejects.toThrow("root_budget_wait_candidate_event_outbox_invalid")
    await expect(readRootBudgetWakeCandidateProgress(progressClient({ status: "completed", events: [records.agenda, records.modelStarted,
      { ...records.modelCompleted, causationId: records.stepStarted.id }, records.modelUsage, records.stepCompleted], records }), owner,
    { waitId: wait.id, stepStarted: { eventId: records.stepStarted.id as string, causationId: rootCause.id as string, sequence: records.stepStarted.sequence } }))
      .rejects.toThrow("root_budget_wait_candidate_completion_invalid")
  })
})

type CandidateEvent = Record<string, unknown> & { id: string; type: string; sequence: string; idempotencyKey: string }
function candidateEvents() {
  const stepId = rootBudgetWaitCandidateStepId(wait.id)!
  const event = (id: string, type: string, sequence: string, causationId: string, payload: Record<string, unknown>): CandidateEvent => ({
    id, userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
    sequence, type, actor: "orchestrator", correlationId: stepId, causationId,
    idempotencyKey: `turn:${owner.turnId}:event:${type.replaceAll(".", "-")}:${stepId}`, payload,
  })
  const stepStarted: CandidateEvent = { id: "candidate-step-started", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
    taskId: owner.rootTaskId, itemId: null, sequence: "39", type: "step.started", actor: "orchestrator", correlationId: stepId,
    causationId: rootCause.id, idempotencyKey: `turn:${owner.turnId}:event:step-started:${stepId}`,
    payload: { stepId, ordinal: 4, taskId: owner.rootTaskId } }
  const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: owner.sessionId, turnId: owner.turnId, stepId,
    inputThroughSequence: 11n, consumedInputIds: [], canonicalJson: "{}", blocks: [
      { id: "goal", layer: "goal", role: "data", trust: "external_untrusted", source: "test", content: {} as never },
    ] }
  const agendaReceipt = buildCognitiveAgendaReceipt({ sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, stepId,
    agenda: buildCognitiveActionAgenda(context), inputThroughSequence: context.inputThroughSequence, consumedInputIds: context.consumedInputIds })
  if (!agendaReceipt) throw new Error("fixture agenda receipt should be valid")
  const agendaReceiptKey = cognitiveAgendaReceiptIdempotencyKey(stepId)
  if (!agendaReceiptKey) throw new Error("fixture agenda key should be valid")
  const agenda: CandidateEvent = { ...event("candidate-agenda-event", "cognitive.agenda", "40", stepStarted.id, agendaReceipt),
    idempotencyKey: `turn:${owner.turnId}:event:${agendaReceiptKey}` }
  const modelStarted = event("candidate-model-started", "model.started", "41", agenda.id,
    { taskId: owner.rootTaskId, provider: "fixture", model: "fixture-model" })
  const modelCompleted = event("candidate-model-completed", "model.completed", "42", modelStarted.id,
    { taskId: owner.rootTaskId, provider: "fixture", model: "fixture-model", toolCallCount: 0 })
  const modelUsage = event("candidate-model-usage", "model.usage", "43", modelCompleted.id,
    { taskId: owner.rootTaskId, provider: "fixture", model: "fixture-model", usage: null })
  const stepCompleted = event("candidate-step-completed", "step.completed", "44", modelUsage.id,
    { stepId, status: "completed", taskId: owner.rootTaskId })
  return { stepStarted, agenda, modelStarted, modelCompleted, modelUsage, stepCompleted }
}

function progressClient(input: { status: string; events: CandidateEvent[]; records?: ReturnType<typeof candidateEvents>; corruptOutbox?: string }): pg.PoolClient {
  const records = input.records ?? candidateEvents()
  const all: CandidateEvent[] = [records.stepStarted, ...input.events]
  return { async query(sql: string, values: readonly unknown[] = []) {
    if (sql.includes('FROM "agent_steps" AS step')) return { rows: [{ id: rootBudgetWaitCandidateStepId(wait.id), taskId: owner.rootTaskId,
      ordinal: 4, attempt: 1, status: input.status }], rowCount: 1 }
    if (sql.includes('event."type" = \'cognitive.agenda\'')) return { rows: [records.agenda], rowCount: 1 }
    if (sql.includes('FROM "agent_items"')) return { rows: [], rowCount: 0 }
    if (sql.includes('FOR SHARE OF event, session')) return { rows: all, rowCount: all.length }
    if (sql.includes('AND event."correlationId" = $4')) return { rows: input.events, rowCount: input.events.length }
    if (sql.includes('LEFT JOIN "agent_items"')) {
      const cause = all.find(row => row.id === values[0])
      return { rows: cause ? [{ ...cause, eventItemStepId: null }] : [], rowCount: cause ? 1 : 0 }
    }
    if (sql.includes('WHERE event."id" = $1 AND event."sessionId" = $2')) {
      const started = records.stepStarted.id === values[0] ? records.stepStarted : null
      return { rows: started ? [started] : [], rowCount: started ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_outbox"')) {
      const id = String(values[0]).replace(/^agent-event:/, "")
      const row = all.find(event => event.id === id)
      if (!row) return { rows: [], rowCount: 0 }
      const payload = { eventId: row.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
        sequence: row.sequence, type: row.type, actor: row.actor, correlationId: row.correlationId, causationId: row.causationId,
        idempotencyKey: row.idempotencyKey, payload: row.payload }
      return { rows: [{ id: `agent-outbox-${row.id}`, topic: "agent.events", aggregateId: owner.sessionId,
        idempotencyKey: `agent-event:${row.id}`, payload: id === input.corruptOutbox ? { ...payload, turnId: "foreign-turn" } : payload }], rowCount: 1 }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  } } as unknown as pg.PoolClient
}
