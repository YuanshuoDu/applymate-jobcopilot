import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { cognitiveAgendaReceiptIdempotencyKey, parseCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
export type RootBudgetWaitAgendaEvent = Readonly<{ eventId: string; sequence: string }>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const id = (value: unknown): value is string => typeof value === "string" && ID.test(value)
function fail(code: string): never { throw new Error(`root_budget_wait_${code}`) }
function object(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const proto = Object.getPrototypeOf(parsed)
  return proto === Object.prototype || proto === null ? parsed as Row : null
}
function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^(?:0|[1-9][0-9]{0,18})$/.test(raw)) return null
  const parsed = BigInt(raw)
  return parsed <= 9_223_372_036_854_775_807n ? parsed : null
}

/** Reads the one canonical agenda receipt between a candidate's persisted start and model start. */
export async function readRootBudgetWakeAgendaEvent(client: Queryable, owner: TurnExecutionOwnerFence, input: {
  stepId: string; stepStartedEventId: string; stepStartedSequence: string
}): Promise<RootBudgetWaitAgendaEvent> {
  const receiptKey = cognitiveAgendaReceiptIdempotencyKey(input.stepId), startedSequence = sequence(input.stepStartedSequence)
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !id(input.stepId) || !id(input.stepStartedEventId)
    || !receiptKey || startedSequence === null) fail("candidate_agenda_identity_invalid")
  const key = `turn:${owner.turnId}:event:${receiptKey}`
  const rows = await client.query<Row>(`SELECT event."id", session."userId", event."sessionId", event."turnId", event."taskId", event."itemId",
      event."sequence", event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3
      AND event."type" = 'cognitive.agenda' AND event."correlationId" = $5 AND event."idempotencyKey" = $6
    FOR SHARE OF event, session`, [owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId, input.stepId, key])
  const event = rows.rows[0], eventSequence = sequence(event?.sequence)
  const receipt = parseCognitiveAgendaReceipt(event?.payload, { sessionId: owner.sessionId, turnId: owner.turnId,
    taskId: owner.rootTaskId, stepId: input.stepId })
  if (rows.rows.length !== 1 || !event || !id(event.id) || event.userId !== owner.userId || event.sessionId !== owner.sessionId
    || event.turnId !== owner.turnId || event.taskId !== owner.rootTaskId || event.itemId !== null || event.type !== "cognitive.agenda"
    || event.actor !== "orchestrator" || event.correlationId !== input.stepId || event.causationId !== input.stepStartedEventId
    || event.idempotencyKey !== key || event.id === input.stepStartedEventId || !eventSequence || eventSequence <= startedSequence || !receipt) {
    fail("candidate_agenda_receipt_invalid")
  }
  await assertAgendaOutbox(client, owner, event, eventSequence.toString())
  return { eventId: event.id, sequence: eventSequence.toString() }
}

async function assertAgendaOutbox(client: Queryable, owner: TurnExecutionOwnerFence, event: Row, eventSequence: string): Promise<void> {
  const key = `agent-event:${String(event.id)}`
  const rows = await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"
    FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR SHARE`, [key])
  const expected = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, itemId: null,
    sequence: eventSequence, type: "cognitive.agenda", actor: "orchestrator", correlationId: event.correlationId,
    causationId: event.causationId, idempotencyKey: event.idempotencyKey, payload: object(event.payload) }
  if (rows.rows.length !== 1 || rows.rows[0]!.id !== `agent-outbox-${event.id}` || rows.rows[0]!.topic !== "agent.events"
    || rows.rows[0]!.aggregateId !== owner.sessionId || rows.rows[0]!.idempotencyKey !== key
    || !isDeepStrictEqual(object(rows.rows[0]!.payload), expected)) fail("candidate_agenda_outbox_invalid")
}
