import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { cognitiveAgendaReceiptIdempotencyKey, parseCognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { writeRootBudgetWaitEvent, type RootBudgetWaitDbRow } from "../subagents/root-budget-wait-db.js"
import type { RootStepReservations } from "./turn-engine-root-step-reservations.js"
import { readRootStepReservations } from "./turn-engine-root-step-reservations.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { readRootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import type { TurnEngineStep } from "./turn-engine-types.js"
import { canonicalJson } from "../context/context-compaction-canonical.js"
import { rootTerminalResultsProjectionDigest } from "./root-budget-terminal-result-model-request.js"

export const ROOT_TERMINAL_BINDING_EVENT = "agent.root_budget_terminal_results.bound.v1" as const
export const ROOT_TERMINAL_BINDING_SCHEMA = "agent.root_budget_terminal_results.bound.v1" as const
export type RootTerminalAnchor = NonNullable<RootStepReservations["continuationAnchor"]>
export type RootTerminalState = Readonly<{ reservations: RootStepReservations; projection: RootAllTerminalResultProjection }>
type QueryClient = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const text = (value: unknown): value is string => typeof value === "string" && ID.test(value)
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed"])
function fail(code: string): never { throw new Error(`root_budget_terminal_${code}`) }
function record(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { const prototype = Object.getPrototypeOf(parsed); return prototype === Object.prototype || prototype === null ? parsed as Row : null } catch { return null }
}
function exact(value: Row | null, keys: readonly string[]): boolean { return !!value && Object.keys(value).sort().join(",") === [...keys].sort().join(",") }
function same(left: unknown, right: unknown): boolean { try { return canonicalJson(left) === canonicalJson(right) } catch { return false } }
function sequence(value: unknown): bigint | null {
  const raw = typeof value === "bigint" ? value.toString() : String(value ?? "")
  if (!/^(0|[1-9][0-9]{0,18})$/.test(raw)) return null
  try { const parsed = BigInt(raw); return parsed <= 9_223_372_036_854_775_807n ? parsed : null } catch { return null }
}
export async function readRootTerminalState(client: QueryClient, owner: TurnExecutionOwnerFence): Promise<RootTerminalState | null> {
  const rows = await client.query<Row>(`SELECT task."id", task."parentTaskId", task."rootTaskId", task."sessionId", task."turnId", task."status", session."userId"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
    WHERE task."sessionId" = $1 AND task."turnId" = $2 AND task."rootTaskId" = $3 AND session."userId" = $4
      AND turn."userId" = $4 AND turn."rootTaskId" = $3 ORDER BY task."id" FOR SHARE OF task`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId])
  if (rows.rows.length < 2) return null
  if (rows.rows.length > 257 || rows.rows.some(row => row.sessionId !== owner.sessionId || row.turnId !== owner.turnId
    || row.rootTaskId !== owner.rootTaskId || row.userId !== owner.userId) || new Set(rows.rows.map(row => row.id)).size !== rows.rows.length) fail("family_identity_invalid")
  const root = rows.rows.find(row => row.id === owner.rootTaskId), children = rows.rows.filter(row => row.id !== owner.rootTaskId)
  if (!root || root.parentTaskId !== null || root.status !== "running") fail("root_identity_invalid")
  if (children.some(row => typeof row.status !== "string" || !["queued", "running", "retrying", "waiting", "waiting_for_user", ...TERMINAL].includes(row.status))) fail("task_status_invalid")
  if (children.some(row => !TERMINAL.has(String(row.status)))) return null
  const reservations = await readRootStepReservations(client, owner)
  const projection = await readRootAllTerminalResultProjection(client, { scope: { userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, parentTaskId: owner.rootTaskId }, expectedDescendantCount: children.length })
  if (!projection || !rootTerminalResultsProjectionDigest(projection)) fail("projection_unavailable")
  return { reservations, projection }
}
export function rootTerminalExpectedAnchor(reservations: RootStepReservations, stepId: string): RootTerminalAnchor {
  const anchor = reservations.continuationAnchor
  if (!anchor || reservations.rootContinuationStepId !== stepId || !text(anchor.receiptEventId) || !text(anchor.stepId)
    || !Number.isSafeInteger(anchor.stepOrdinal) || anchor.stepOrdinal < 0) return fail("anchor_invalid")
  return anchor
}
function ids(value: unknown): string[] | null {
  const parsed = record({ ids: typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value })?.ids
  return Array.isArray(parsed) && parsed.length <= 256 && parsed.every(text) && new Set(parsed).size === parsed.length ? [...parsed] : null
}
export function rootTerminalStep(row: Row, owner: TurnExecutionOwnerFence, stepId: string): TurnEngineStep {
  const ordinal = Number(row.ordinal)
  if (row.id !== stepId || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId || row.taskId !== owner.rootTaskId
    || Number(row.attempt) !== 1 || !Number.isSafeInteger(ordinal) || ordinal < 0) fail("step_identity_invalid")
  return { id: stepId, ordinal }
}
export async function readRootTerminalStep(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string, lock = true): Promise<Row | undefined> {
  const rows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "attempt", "ordinal", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3${lock ? " FOR UPDATE" : " FOR SHARE"}`,
  [stepId, owner.sessionId, owner.turnId])
  if (rows.rows.length > 1) fail("step_ambiguous")
  return rows.rows[0]
}
export async function assertRootTerminalInputFence(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string, through: bigint, expectedIds: readonly string[]): Promise<void> {
  const rows = await client.query<Row>(`SELECT "id", "sessionId", "targetTurnId", "userId", "delivery", "status", "acceptedSequence", "consumedByStepId", "consumedAt"
    FROM "agent_inputs" WHERE "sessionId" = $1 AND "targetTurnId" = $2 AND "userId" = $3 AND "status" = 'consumed' AND "consumedByStepId" = $4
    ORDER BY "acceptedSequence", "id" FOR SHARE`, [owner.sessionId, owner.turnId, owner.userId, stepId])
  if (!isDeepStrictEqual(rows.rows.map(row => row.id), expectedIds)) fail("input_fence_invalid")
  for (const row of rows.rows) {
    let accepted: bigint; try { accepted = BigInt(String(row.acceptedSequence)) } catch { return fail("input_fence_invalid") }
    if (!text(row.id) || row.sessionId !== owner.sessionId || row.targetTurnId !== owner.turnId || row.userId !== owner.userId
      || !["steer", "follow_up"].includes(String(row.delivery)) || row.status !== "consumed" || row.consumedByStepId !== stepId
      || !(row.consumedAt instanceof Date || typeof row.consumedAt === "string") || accepted < 0n || accepted > through) fail("input_fence_invalid")
  }
}
export async function readRootTerminalLifecycleEvents(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string): Promise<Row[]> {
  const rows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "itemId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload", "sequence"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND ("correlationId" = $4
      AND "type" IN ('step.started', 'model.started', 'model.completed', 'model.failed', 'model.usage') OR "idempotencyKey" = $5)
    ORDER BY "sequence" LIMIT 32 FOR SHARE`, [owner.sessionId, owner.turnId, owner.rootTaskId, stepId, `turn:${owner.turnId}:event:step-started:${stepId}`])
  return rows.rows
}
export function rootTerminalStartedReceipt(events: readonly Row[], owner: TurnExecutionOwnerFence, step: TurnEngineStep, expectedCause?: string): Row {
  const key = `turn:${owner.turnId}:event:step-started:${step.id}`, starts = events.filter(row => row.type === "step.started")
  const event = starts[0], payload = record(event?.payload)
  if (starts.length !== 1 || !event || !text(event.id) || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId
    || event.taskId !== owner.rootTaskId || event.itemId !== null || event.actor !== "orchestrator" || event.correlationId !== step.id
    || event.idempotencyKey !== key || !payload || !exact(payload, ["stepId", "ordinal", "taskId"]) || payload.stepId !== step.id
    || Number(payload.ordinal) !== step.ordinal || payload.taskId !== owner.rootTaskId || !text(event.causationId)
    || expectedCause !== undefined && event.causationId !== expectedCause) fail("step_start_receipt_invalid")
  return event
}
export async function readRootTerminalModelEvents(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string): Promise<Row[]> {
  const result = await client.query<Row>(`SELECT "id", "type" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
    AND "correlationId" = $4 AND "type" IN ('model.started', 'model.completed', 'model.failed', 'model.usage') ORDER BY "sequence" LIMIT 8 FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, stepId])
  if (result.rows.length > 4) fail("model_event_ambiguous")
  return result.rows
}
function bindingPayload(stepId: string, anchor: RootTerminalAnchor, projection: RootAllTerminalResultProjection, projectionDigest: string, contextDigest: string): RootBudgetWaitDbRow {
  return { schemaVersion: ROOT_TERMINAL_BINDING_SCHEMA, stepId, anchor, graphRevision: projection.graphRevision, projectionDigest, contextDigest }
}
function bindingKey(stepId: string): string { return `root-terminal-results:${stepId}:bound` }
export async function readRootTerminalBindingReceipt(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string, anchor: RootTerminalAnchor,
  projection: RootAllTerminalResultProjection, projectionDigest: string, contextDigest: string): Promise<string | null> {
  const key = bindingKey(stepId), type = ROOT_TERMINAL_BINDING_EVENT, payload = bindingPayload(stepId, anchor, projection, projectionDigest, contextDigest)
  const rows = await client.query<Row>(`SELECT "id", "sessionId", "turnId", "taskId", "itemId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload", "sequence"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
      AND ("idempotencyKey" = $4 OR ("type" = $5 AND "correlationId" = $6)) ORDER BY "sequence" LIMIT 2 FOR SHARE`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, key, type, stepId])
  if (rows.rows.length > 1) fail("binding_receipt_ambiguous")
  const event = rows.rows[0]
  if (!event) return null
  if (!text(event.id) || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId || event.taskId !== owner.rootTaskId
    || event.itemId !== null || event.type !== type || event.actor !== "system" || event.correlationId !== stepId
    || event.causationId !== null || event.idempotencyKey !== key || !same(record(event.payload), payload)) fail("binding_receipt_mismatch")
  const sequence = String(event.sequence), outboxPayload = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, itemId: null,
    taskId: owner.rootTaskId, sequence, type, actor: "system", correlationId: stepId, causationId: null, idempotencyKey: key, payload }
  const outboxKey = `agent-event:${event.id}`, saved = (await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"
    FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR SHARE`, [outboxKey])).rows[0]
  if (!saved || saved.id !== `agent-outbox-${event.id}` || saved.topic !== "agent.events" || saved.aggregateId !== owner.sessionId
    || saved.idempotencyKey !== outboxKey || !same(record(saved.payload), outboxPayload)) fail("binding_outbox_mismatch")
  return String(event.id)
}
export async function writeRootTerminalBindingReceipt(client: QueryClient, owner: TurnExecutionOwnerFence, stepId: string, anchor: RootTerminalAnchor,
  projection: RootAllTerminalResultProjection, projectionDigest: string, contextDigest: string): Promise<string> {
  const existing = await readRootTerminalBindingReceipt(client, owner, stepId, anchor, projection, projectionDigest, contextDigest)
  if (existing) return existing
  await writeRootBudgetWaitEvent(client, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
    itemId: null, type: ROOT_TERMINAL_BINDING_EVENT, actor: "system", correlationId: stepId, causationId: null, idempotencyKey: bindingKey(stepId),
    payload: bindingPayload(stepId, anchor, projection, projectionDigest, contextDigest), topic: "agent.events" })
  const saved = await readRootTerminalBindingReceipt(client, owner, stepId, anchor, projection, projectionDigest, contextDigest)
  if (!saved) fail("binding_receipt_write_failed")
  return saved
}
export async function readRootTerminalAgendaReceipt(client: QueryClient, owner: TurnExecutionOwnerFence, step: TurnEngineStep, startedEventId: string,
  startedSequence: unknown, through: bigint, expectedIds: readonly string[]): Promise<Row> {
  const agendaKey = cognitiveAgendaReceiptIdempotencyKey(step.id), priorSequence = sequence(startedSequence)
  if (!agendaKey || !text(startedEventId) || priorSequence === null) fail("agenda_key_invalid")
  const key = `turn:${owner.turnId}:event:${agendaKey}`
  const rows = await client.query<Row>(`SELECT event."id", session."userId", event."sessionId", event."turnId", event."taskId", event."itemId",
      event."type", event."actor", event."correlationId", event."causationId", event."idempotencyKey", event."payload", event."sequence"
    FROM "agent_events" AS event JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $6
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."taskId" = $3 AND (event."idempotencyKey" = $4
      OR (event."type" = 'cognitive.agenda' AND event."correlationId" = $5)) ORDER BY event."sequence" LIMIT 2 FOR SHARE OF event, session`,
  [owner.sessionId, owner.turnId, owner.rootTaskId, key, step.id, owner.userId])
  const event = rows.rows[0], receipt = parseCognitiveAgendaReceipt(event?.payload, { sessionId: owner.sessionId, turnId: owner.turnId,
    taskId: owner.rootTaskId, stepId: step.id }), fence = receipt?.resumeFence, eventSequence = sequence(event?.sequence)
  if (rows.rows.length !== 1 || !event || !text(event.id) || event.userId !== owner.userId || event.sessionId !== owner.sessionId || event.turnId !== owner.turnId
    || event.taskId !== owner.rootTaskId || event.itemId !== null || event.type !== "cognitive.agenda" || event.actor !== "orchestrator"
    || event.correlationId !== step.id || event.causationId !== startedEventId || event.idempotencyKey !== key || !receipt || !fence
    || eventSequence === null || eventSequence <= priorSequence
    || !/^(0|[1-9][0-9]*)$/.test(fence.inputThroughSequence) || BigInt(fence.inputThroughSequence) !== through
    || !isDeepStrictEqual(fence.consumedInputIds, expectedIds)) fail("agenda_receipt_invalid")
  const persistedSequence = eventSequence.toString(), outboxPayload = { eventId: event.id, sessionId: owner.sessionId, turnId: owner.turnId, itemId: null,
    taskId: owner.rootTaskId, sequence: persistedSequence, type: "cognitive.agenda", actor: "orchestrator", correlationId: step.id,
    causationId: startedEventId, idempotencyKey: key, payload: event.payload }
  const outboxKey = `agent-event:${event.id}`, saved = (await client.query<Row>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload"
    FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR SHARE`, [outboxKey])).rows[0]
  if (!saved || saved.id !== `agent-outbox-${event.id}` || saved.topic !== "agent.events" || saved.aggregateId !== owner.sessionId
    || saved.idempotencyKey !== outboxKey || !same(record(saved.payload), outboxPayload)) fail("agenda_outbox_invalid")
  return event
}
