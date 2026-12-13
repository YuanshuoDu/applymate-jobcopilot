import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitTargetTaskIds, rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { readRootBudgetWakeAgendaEvent } from "./root-budget-wait-agenda-event-fence.js"
import { assertRootBudgetWakeCandidateModelCompletion } from "./root-budget-wait-model-event-fence.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type RootBudgetWaitStepStartedReceipt = Readonly<{ eventId: string; causationId: string; sequence: string }>
export type RootBudgetWaitResumeReceipt = Readonly<{ eventId: string; sequence: string }>
export type RootBudgetWakeCandidateProgress = "not_started" | "completed"
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const label = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
function fail(code: string): never { throw new Error(`root_budget_wait_${code}`) }
function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const proto = Object.getPrototypeOf(parsed)
  return proto === Object.prototype || proto === null ? parsed as Row : null
}
function seq(value: unknown): string | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  return /^[1-9][0-9]{0,18}$/.test(raw) ? raw : null
}
function exact(value: Row | null, keys: readonly string[]): boolean {
  return !!value && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

/** Checks only persisted same-owner Root events or the exact Root-wait resume receipt. */
export async function assertRootBudgetWaitCause(client: Queryable, owner: TurnExecutionOwnerFence, causeId: string): Promise<void> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !text(causeId)) fail("event_cause_invalid")
  const result = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    WHERE event."id" = $1 AND event."sessionId" = $2 AND event."turnId" = $3 AND session."userId" = $4 FOR SHARE OF event, session`,
  [causeId, owner.sessionId, owner.turnId, owner.userId])
  if (result.rows.length !== 1) fail("event_cause_scope_invalid")
  const event = result.rows[0]!, sequence = seq(event.sequence)
  if (event.id !== causeId || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId || event.userId !== owner.userId || !sequence
    || !text(event.correlationId) || !text(event.type)) fail("event_cause_scope_invalid")
  if (event.taskId === owner.rootTaskId && event.actor === "orchestrator"
    && typeof event.idempotencyKey === "string" && event.idempotencyKey.startsWith(`turn:${owner.turnId}:event:`)) return
  const payload = object(event.payload), waitId = payload?.waitId
  if (event.taskId !== null || event.itemId !== null || event.type !== "turn.resumed" || event.actor !== "system"
    || event.correlationId !== owner.turnId || !text(waitId) || event.causationId !== waitId
    || event.idempotencyKey !== `root-budget-wait:${waitId}:resumed`) fail("event_cause_protocol_invalid")
  const verified = await readRootBudgetWaitResumeEventId(client, owner, waitId)
  if (verified !== causeId) fail("event_cause_protocol_invalid")
}

/** Returns the causation on the exact persisted wait Step start event; it need not remain the chain tip. */
export async function readRootBudgetWaitStepStartedCause(client: Queryable, owner: TurnExecutionOwnerFence,
  input: { stepId: string; ordinal: number; allowMissing?: boolean }): Promise<RootBudgetWaitStepStartedReceipt | null> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !text(input.stepId) || !Number.isSafeInteger(input.ordinal) || input.ordinal < 0) fail("step_started_identity_invalid")
  const key = `turn:${owner.turnId}:event:step-started:${input.stepId}`
  const result = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId"
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND session."userId" = $3 AND event."type" = 'step.started'
      AND (event."correlationId" = $4 OR event."payload"->>'stepId' = $4 OR event."idempotencyKey" = $5)
    FOR SHARE OF event, session`, [owner.sessionId, owner.turnId, owner.userId, input.stepId, key])
  if (result.rows.length === 0 && input.allowMissing) return null
  if (result.rows.length !== 1) fail("step_started_receipt_invalid")
  const event = result.rows[0]!
  if (!event) fail("step_started_receipt_invalid")
  const payload = object(event.payload), causeId = event.causationId
  if (!payload) fail("step_started_receipt_invalid")
  if (!text(event.id) || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId || event.userId !== owner.userId
    || event.taskId !== owner.rootTaskId || event.itemId !== null || event.type !== "step.started" || event.actor !== "orchestrator"
    || event.correlationId !== input.stepId || event.idempotencyKey !== key || !seq(event.sequence)
    || !exact(payload, ["stepId", "ordinal", "taskId"]) || payload.stepId !== input.stepId || payload.ordinal !== input.ordinal
    || payload.taskId !== owner.rootTaskId || !text(causeId)) fail("step_started_receipt_invalid")
  await assertRootBudgetWaitCause(client, owner, causeId)
  return { eventId: String(event.id), causationId: causeId, sequence: String(event.sequence) }
}

/** Validates the exact handoff generation before using its event ID as the candidate Step cause. */
export async function readRootBudgetWaitResumeEventReceipt(client: Queryable, owner: TurnExecutionOwnerFence, waitId: string): Promise<RootBudgetWaitResumeReceipt> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !text(waitId)) fail("resume_event_invalid")
  const waitRows = await client.query<Row>(`SELECT "id", "userId", "sessionId", "turnId", "rootTaskId", "protocolVersion", "status", "errorCode",
      "targetTaskIds", "matchedTaskIds", "suspendedAt", "resolvedAt"
    FROM "agent_root_budget_waits" WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5 FOR SHARE`,
  [waitId, owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId])
  const wait = waitRows.rows[0], targets = parseRootBudgetWaitTargetTaskIds(wait?.targetTaskIds)
  const matched = targets && parseRootBudgetWaitMatchedTaskIds(wait?.matchedTaskIds, targets)
  const status = wait?.status, errorCode = status === "scope_conflict" ? "root_budget_wait_scope_changed" : null
  if (waitRows.rows.length !== 1 || !wait || wait.id !== waitId || wait.userId !== owner.userId || wait.sessionId !== owner.sessionId
    || wait.turnId !== owner.turnId || wait.rootTaskId !== owner.rootTaskId || Number(wait.protocolVersion) !== 1
    || !["ready", "timed_out", "scope_conflict"].includes(String(status)) || !targets || !matched
    || wait.suspendedAt == null || wait.resolvedAt == null || wait.errorCode !== errorCode) fail("resume_event_wait_invalid")
  const key = `root-budget-wait:${waitId}:resumed`
  const eventRows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "itemId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
      AND (("type" = 'turn.resumed' AND "correlationId" = $3 AND "causationId" = $4) OR "idempotencyKey" = $5) FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.turnId, waitId, key])
  const event = eventRows.rows[0], payload = object(event?.payload), sequence = seq(event?.sequence)
  const expected = { waitId, turnId: owner.turnId, status, errorCode, matchedTaskIds: matched }
  if (eventRows.rows.length !== 1 || !event || !text(event.id) || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId
    || event.taskId !== null || event.itemId !== null || event.type !== "turn.resumed" || event.actor !== "system"
    || event.correlationId !== owner.turnId || event.causationId !== waitId || event.idempotencyKey !== key || !sequence
    || !payload || !isDeepStrictEqual(payload, expected)) fail("resume_event_receipt_invalid")
  const eventOutbox = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"
    WHERE "idempotencyKey" = $1 FOR SHARE`, [`agent-event:${event.id}`])
  const expectedOutbox = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: null, itemId: null,
    sequence, type: "turn.resumed", actor: "system", correlationId: owner.turnId, causationId: waitId, idempotencyKey: key, payload: expected }
  if (eventOutbox.rows.length !== 1 || eventOutbox.rows[0]!.id !== `agent-outbox-${event.id}`
    || eventOutbox.rows[0]!.topic !== "agent.session.event" || eventOutbox.rows[0]!.aggregateId !== owner.sessionId
    || eventOutbox.rows[0]!.idempotencyKey !== `agent-event:${event.id}`
    || !isDeepStrictEqual(object(eventOutbox.rows[0]!.payload), expectedOutbox)) fail("resume_event_outbox_invalid")
  const dispatchKey = `turn-dispatch:${owner.turnId}`
  const dispatch = await client.query<Row>(`SELECT "topic", "aggregateId", "idempotencyKey", "payload", "attemptCount" FROM "agent_outbox"
    WHERE "idempotencyKey" = $1 FOR SHARE`, [dispatchKey])
  if (dispatch.rows.length !== 1 || dispatch.rows[0]!.topic !== "agent.turn.dispatch" || dispatch.rows[0]!.aggregateId !== owner.sessionId
    || dispatch.rows[0]!.idempotencyKey !== dispatchKey
    || !isDeepStrictEqual(object(dispatch.rows[0]!.payload), { turnId: owner.turnId, sessionId: owner.sessionId, ownerId: owner.ownerId })
    || !Number.isSafeInteger(Number(dispatch.rows[0]!.attemptCount)) || Number(dispatch.rows[0]!.attemptCount) < 1) fail("resume_dispatch_invalid")
  return { eventId: String(event.id), sequence }
}

export async function readRootBudgetWaitResumeEventId(client: Queryable, owner: TurnExecutionOwnerFence, waitId: string): Promise<string> {
  return (await readRootBudgetWaitResumeEventReceipt(client, owner, waitId)).eventId
}

/** Classifies a bound deterministic candidate without ever authorizing a second provider call after model.started. */
export async function readRootBudgetWakeCandidateProgress(client: Queryable, owner: TurnExecutionOwnerFence,
  input: { waitId: string; stepStarted: RootBudgetWaitStepStartedReceipt | null }): Promise<RootBudgetWakeCandidateProgress> {
  const stepId = rootBudgetWaitCandidateStepId(input.waitId)
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !stepId) fail("candidate_identity_invalid")
  const steps = await client.query<Row>(`SELECT step."id", step."taskId", step."ordinal", step."attempt", step."status"
    FROM "agent_steps" AS step JOIN "agent_sessions" AS session ON session."id" = step."sessionId" AND session."userId" = $5
    WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4 FOR UPDATE OF step` ,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId])
  const step = steps.rows[0], ordinal = Number(step?.ordinal)
  if (steps.rows.length !== 1 || !step || step.id !== stepId || step.taskId !== owner.rootTaskId
    || Number(step.attempt) !== 1 || !Number.isSafeInteger(ordinal) || ordinal < 1) fail("candidate_step_invalid")
  const started = input.stepStarted
  if (started && (!text(started.eventId) || !text(started.causationId))) fail("candidate_step_started_invalid")
  const rows = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $5
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND event."correlationId" = $4
      AND event."type" = ANY($6::text[]) ORDER BY event."sequence"`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, stepId, owner.userId,
    ["cognitive.agenda", "model.started", "model.completed", "model.usage", "model.failed", "step.completed", "step.failed"]])
  const events = rows.rows, agendas = events.filter(event => event.type === "cognitive.agenda"), starts = events.filter(event => event.type === "model.started"), completions = events.filter(event => event.type === "model.completed")
  const failures = events.filter(event => event.type === "model.failed"), closes = events.filter(event => event.type === "step.completed")
  if (starts.length === 0) {
    if (events.some(event => event.type !== "cognitive.agenda") || agendas.length > 1 || step.status !== "queued" && step.status !== "streaming") fail("candidate_events_without_model_start")
    if (agendas.length === 1) {
      if (!started) fail("candidate_step_started_missing")
      await assertCandidateStepStartedEvent(client, owner, stepId, ordinal, started)
      await readRootBudgetWakeAgendaEvent(client, owner, { stepId, stepStartedEventId: started.eventId, stepStartedSequence: started.sequence })
    }
    return "not_started"
  }
  if (!started) fail("candidate_step_started_missing")
  await assertCandidateStepStartedEvent(client, owner, stepId, ordinal, started)
  if (agendas.length !== 1) fail("candidate_agenda_invalid")
  const agenda = await readRootBudgetWakeAgendaEvent(client, owner, { stepId, stepStartedEventId: started.eventId, stepStartedSequence: started.sequence })
  if (step.status !== "streaming" && step.status !== "completed") fail("candidate_unknown_result")
  if (starts.length !== 1 || failures.length > 1 || completions.length > 1 || closes.length > 1) fail("candidate_event_ambiguous")
  const modelStarted = starts[0]
  if (!modelStarted || !eventIdentity(modelStarted, owner, stepId, "model.started")) fail("candidate_model_start_invalid")
  const agendaSequence = seq(agenda.sequence), modelStartSequence = seq(modelStarted.sequence)
  const startPayload = object(modelStarted.payload)
  if (!startPayload || !exact(startPayload, ["taskId", "provider", "model"]) || startPayload.taskId !== owner.rootTaskId
    || !label(startPayload.provider) || !label(startPayload.model) || modelStarted.causationId !== agenda.eventId
    || !agendaSequence || !modelStartSequence || modelStartSequence <= agendaSequence) fail("candidate_model_start_invalid")
  if (failures.length || completions.length !== 1 || closes.length !== 1 || step.status !== "completed") fail("candidate_unknown_result")
  await assertRootBudgetWakeCandidateModelCompletion(client, owner, { stepId, agendaEventId: agenda.eventId })
  return "completed"
}

function eventIdentity(event: Row, owner: TurnExecutionOwnerFence, stepId: string, type: string): boolean {
  return text(event.id) && event.sessionId === owner.sessionId && event.turnId === owner.turnId && event.userId === owner.userId
    && event.taskId === owner.rootTaskId && event.itemId === null && event.type === type && event.actor === "orchestrator"
    && event.correlationId === stepId && event.idempotencyKey === `turn:${owner.turnId}:event:${type.replaceAll(".", "-")}:${stepId}`
    && !!seq(event.sequence)
}

async function assertCandidateStepStartedEvent(client: Queryable, owner: TurnExecutionOwnerFence, stepId: string, ordinal: number,
  started: RootBudgetWaitStepStartedReceipt): Promise<void> {
  const rows = await client.query<Row>(`SELECT event."id", event."sessionId", event."turnId", event."taskId", event."itemId", event."sequence",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
    WHERE event."id" = $1 AND event."sessionId" = $2`, [started.eventId, owner.sessionId, owner.userId])
  const event = rows.rows[0], payload = object(event?.payload), key = `turn:${owner.turnId}:event:step-started:${stepId}`
  if (rows.rows.length !== 1 || !event || !text(event.id) || event.id !== started.eventId || event.sessionId !== owner.sessionId
    || event.turnId !== owner.turnId || event.userId !== owner.userId || event.taskId !== owner.rootTaskId || event.itemId !== null
    || event.type !== "step.started" || event.actor !== "orchestrator" || event.correlationId !== stepId
    || event.causationId !== started.causationId || event.idempotencyKey !== key || !seq(event.sequence) || String(event.sequence) !== started.sequence
    || !payload || !exact(payload, ["stepId", "ordinal", "taskId"]) || payload.stepId !== stepId || payload.ordinal !== ordinal
    || payload.taskId !== owner.rootTaskId) fail("candidate_step_started_invalid")
  await assertRootBudgetWaitEventOutbox(client, owner, event)
}

export async function assertRootBudgetWaitEventOutbox(client: Queryable, owner: TurnExecutionOwnerFence, event: Row): Promise<void> {
  const key = `agent-event:${String(event.id)}`, sequence = seq(event.sequence), payload = object(event.payload)
  if (!sequence || !payload) fail("candidate_event_outbox_invalid")
  const rows = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR SHARE`, [key])
  const itemId = event.itemId === null ? null : event.itemId
  if (itemId !== null && !text(itemId)) fail("candidate_event_outbox_invalid")
  const expected = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId,
    sequence, type: event.type, actor: event.actor, correlationId: event.correlationId, causationId: event.causationId,
    idempotencyKey: event.idempotencyKey, payload }
  if (rows.rows.length !== 1 || rows.rows[0]!.id !== `agent-outbox-${String(event.id)}` || rows.rows[0]!.topic !== "agent.events"
    || rows.rows[0]!.aggregateId !== owner.sessionId || rows.rows[0]!.idempotencyKey !== key
    || !isDeepStrictEqual(object(rows.rows[0]!.payload), expected)) fail("candidate_event_outbox_invalid")
}
