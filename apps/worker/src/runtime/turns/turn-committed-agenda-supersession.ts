import { randomUUID } from "node:crypto"
import type pg from "pg"
import { canonicalJson } from "@jobcopilot/shared"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { readInputBoundStepAgenda, recheckCommittedAgenda, resolveCommittedAgendaRetirement, revokeCommittedAgendaProof,
  type CommittedAgendaResume, type PreAgendaStepResume } from "./turn-committed-agenda-resume.js"
import { SUPERSEDED_AGENDA_STEP_REASON, ownedPreAgendaRootEvent, parsePreAgendaStep, preAgendaSequence, readBoundAgendaSteer, readPreAgendaSuccessor,
  type BoundAgendaSteer, type PreAgendaScope, type PreAgendaStep } from "./turn-pre-agenda-resume.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type AppendEvent = (input: TurnEngineEventInput) => Promise<{ id: string }>
export type AgendaStepRetirement = Readonly<{ stepId: string; eventId: string; agendaEventId: string }>
export type AgendaSupersession = Readonly<{ step: PreAgendaStep; agenda: CommittedAgendaResume; steer: BoundAgendaSteer }>

const committedRetirements = new WeakMap<Error, AgendaStepRetirement>()

export async function noCommittedAgendaModelStart(client: Client, scope: PreAgendaScope, stepId: string): Promise<boolean> {
  const rows = await client.query<Row>(`SELECT event."id" FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
    WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" = 'model.started'
      AND (event."correlationId" = $4 OR event."idempotencyKey" = $5 OR event."payload"->>'stepId' = $4
        OR event."payload"->'payload'->>'stepId' = $4) LIMIT 2`,
  [scope.sessionId, scope.turnId, scope.userId, stepId, `turn:${scope.turnId}:event:model-started:${stepId}`])
  return rows.rows.length === 0
}

/** Call only when the Step close and its canonical event have committed. */
export function committedAgendaRetirement(receipt: AgendaStepRetirement): Error {
  const error = new Error(SUPERSEDED_AGENDA_STEP_REASON)
  committedRetirements.set(error, Object.freeze({ ...receipt }))
  return error
}

export function readCommittedAgendaRetirement(error: unknown): AgendaStepRetirement | undefined {
  return error instanceof Error ? committedRetirements.get(error) : undefined
}

export function supersededAgendaStep(row: Row | undefined): boolean {
  return row?.errorCode === SUPERSEDED_AGENDA_STEP_REASON
}

export function agendaSupersessionKey(stepId: string): string { return "step-agenda-superseded:" + stepId }

/** No retirement authority escapes until the exact Step close and causal event both commit. */
export async function commitAgendaRetirement(pool: Pick<pg.Pool, "connect">, owner: ExecutionOwnerFence, proof: PreAgendaStepResume,
  append: (client: pg.PoolClient, input: TurnEngineEventInput) => Promise<{ id: string }>): Promise<Error | undefined> {
  const client = await pool.connect(); let committed = false, commitAttempted = false, discard: Error | undefined
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", owner.userId])
    const candidate = await resolveCommittedAgendaRetirement(client, proof, owner)
    if (!candidate) { await client.query("ROLLBACK"); return undefined }
    const receipt = await retireCommittedAgendaStep(client, { ...candidate, owner, append: input => append(client, input) })
    commitAttempted = true
    const result = await client.query("COMMIT")
    if (result.command !== "COMMIT") throw new Error("agenda_supersession_commit_unconfirmed")
    committed = true; revokeCommittedAgendaProof(proof)
    return committedAgendaRetirement(receipt)
  } catch (error: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    if (commitAttempted && !committed) discard = new Error("agenda_supersession_commit_unconfirmed")
    throw error
  } finally { client.release(discard) }
}

/** The caller already holds the tenant Session, Turn, Root and exact Step locks. */
export async function retireCommittedAgendaStep(client: Client, input: AgendaSupersession & {
  owner: ExecutionOwnerFence; append: AppendEvent
}): Promise<AgendaStepRetirement> {
  const { owner, step, agenda, steer } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || steer.sequence <= step.cursor) throw new Error("agenda_supersession_fenced")
  const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
  const currentAgenda = await recheckCommittedAgenda(client, scope, step, agenda)
  const currentSteer = await readBoundAgendaSteer(client, scope, step.cursor)
  const start = await readPreAgendaSuccessor(client, scope, undefined, step, 0n, agenda.eventId)
  if (!currentAgenda || currentSteer === "none" || currentSteer === "conflict" || currentSteer.id !== steer.id
    || currentSteer.eventId !== steer.eventId || currentSteer.itemId !== steer.itemId || currentSteer.sequence !== steer.sequence
    || !start || start.eventId !== agenda.startEventId || start.sequence >= agenda.sequence) throw new Error("agenda_supersession_fenced")
  const retired = await client.query<Row>(`UPDATE "agent_steps" AS step
    SET "status" = 'interrupted', "errorCode" = $8, "completedAt" = clock_timestamp()
    WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
      AND step."ordinal" = $5 AND step."inputThroughSequence" = $6 AND step."consumedInputIds" = $7::jsonb
      AND step."attempt" = 1 AND step."status" = 'streaming' AND step."finishReason" IS NULL AND step."errorCode" IS NULL
      AND EXISTS (SELECT 1 FROM "agent_turns" AS turn JOIN "sub_agent_tasks" AS root ON root."id" = turn."rootTaskId"
        AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id" AND root."rootTaskId" = root."id"
        WHERE turn."id" = $3 AND turn."sessionId" = $2 AND turn."rootTaskId" = $4 AND turn."userId" = $9
          AND turn."leaseOwnerId" = $10 AND turn."leaseVersion" = $11 AND turn."leaseExpiresAt" > clock_timestamp()
          AND turn."status" = 'in_progress' AND root."leaseOwner" = $10 AND root."leaseExpiresAt" > clock_timestamp()
          AND root."attemptCount" = 1 AND root."status" = 'running' AND root."interruptRequestedAt" IS NULL)
    RETURNING step."id"`,
  [step.id, owner.sessionId, owner.turnId, owner.rootTaskId, step.ordinal, step.cursor.toString(), JSON.stringify(step.inputIds),
    SUPERSEDED_AGENDA_STEP_REASON, owner.userId, owner.ownerId, owner.leaseVersion])
  if (retired.rows.length !== 1 || retired.rows[0]?.id !== step.id) throw new Error("agenda_supersession_fenced")
  const id = randomUUID()
  const result = await input.append({ owner, id, type: "step.completed", itemId: null, correlationId: step.id,
    causationId: steer.eventId, idempotencyKey: `turn:${owner.turnId}:event:${agendaSupersessionKey(step.id)}`,
    payload: { stepId: step.id, taskId: owner.rootTaskId, status: "interrupted", errorCode: SUPERSEDED_AGENDA_STEP_REASON } })
  if (result.id !== id) throw new Error("agenda_supersession_receipt_conflict")
  return { stepId: step.id, eventId: id, agendaEventId: agenda.eventId }
}

export type AgendaPredecessor = Readonly<{ agendaId: string; closeId: string; agendaSequence: bigint; closedSequence: bigint;
  receipt: string; steer?: BoundAgendaSteer; wait?: Readonly<{ id: string; receipt: string }> }>

function agendaClosureRows(events: readonly Row[], scope: PreAgendaScope, stepId: string, type: string, key: string): Row[] {
  return events.filter(event => event.type === type && (event.correlationId === stepId
    || (event.payload as Row | null)?.stepId === stepId || (event.payload as { payload?: Row } | null)?.payload?.stepId === stepId
    || event.idempotencyKey === `turn:${scope.turnId}:event:${key}`))
}

function completedAgenda(events: readonly Row[], scope: PreAgendaScope, step: PreAgendaStep,
  expectedStatus: "completed" | "waiting_for_dependency" = "completed"): AgendaPredecessor | null {
  const agendaKey = cognitiveAgendaReceiptIdempotencyKey(step.id), closeKey = "step-completed:" + step.id
  if (!agendaKey) return null
  const agendas = agendaClosureRows(events, scope, step.id, COGNITIVE_AGENDA_EVENT_TYPE, agendaKey)
  const closes = agendaClosureRows(events, scope, step.id, "step.completed", closeKey)
  const agenda = agendas[0], close = closes[0]
  if (!agenda || agendas.length !== 1 || !close || closes.length !== 1 || typeof agenda.id !== "string" || typeof close.id !== "string"
    || agenda.userId !== scope.userId || close.userId !== scope.userId
    || !ownedPreAgendaRootEvent(agenda, scope, step.id, agendaKey) || !ownedPreAgendaRootEvent(close, scope, step.id, closeKey)) return null
  const body = close.payload as Row | null
  if (!body) return null
  const keys = Object.keys(body).sort().join(",")
  if (body.stepId !== step.id || body.taskId !== scope.rootTaskId || body.status !== expectedStatus
    || (keys !== "status,stepId,taskId,toolCallCount" && !(expectedStatus === "completed" && keys === "status,stepId,taskId"))
    || Object.hasOwn(body, "toolCallCount") && (!Number.isSafeInteger(body.toolCallCount) || Number(body.toolCallCount) < (expectedStatus === "completed" ? 0 : 1))) return null
  const agendaSequence = preAgendaSequence(agenda.sequence), closedSequence = preAgendaSequence(close.sequence)
  if (agendaSequence === null || closedSequence === null || closedSequence <= agendaSequence) return null
  const payload = (agenda.payload as { payload?: unknown } | null)?.payload ?? agenda.payload
  return { agendaId: agenda.id, closeId: close.id, agendaSequence, closedSequence, receipt: canonicalJson(payload) }
}

const MAX_WAIT_TARGETS = 8, MAX_WAIT_TIMEOUT_MS = 24 * 60 * 60 * 1_000
const TERMINAL_WAIT_TASKS = new Set(["completed", "failed", "interrupted", "cancelled", "closed", "passed", "skipped"])
const VALID_WAIT_TASKS = new Set(["queued", "running", "retrying", "waiting", "waiting_for_user", ...TERMINAL_WAIT_TASKS])
function recordValue(value: unknown): Row | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Row : null
}
function waitDate(value: unknown): string | null {
  const parsed = value instanceof Date ? value : new Date(String(value))
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}
function waitIds(value: unknown): string[] | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return Array.isArray(parsed) && parsed.length <= MAX_WAIT_TARGETS
    && parsed.every(item => typeof item === "string" && item.trim() === item && item.length > 0 && item.length <= 256)
    && new Set(parsed).size === parsed.length ? ([...parsed] as string[]).sort() : null
}
function committedWait(row: Row, scope: PreAgendaScope, step: PreAgendaStep): { id: string; receipt: string } | null {
  const targets = waitIds(row.targetTaskIds), matched = waitIds(row.matchedTaskIds)
  const stored = recordValue(row.result), request = recordValue(stored?.request), outcome = recordValue(stored?.outcome)
  if (!targets || targets.length === 0 || !matched || !outcome || !request || Object.keys(stored ?? {}).sort().join(",") !== "outcome,request"
    || !["all", "any"].includes(String(row.mode)) || row.status !== "ready" || !row.suspendedAt || !row.resolvedAt || !row.consumedAt
    || row.userId !== scope.userId || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId
    || row.parentTaskId !== scope.rootTaskId || row.stepId !== step.id || typeof row.id !== "string" || !row.id || row.id.trim() !== row.id || row.id.length > 256
    || typeof row.idempotencyKey !== "string" || !row.idempotencyKey || row.idempotencyKey.trim() !== row.idempotencyKey || row.idempotencyKey.length > 256
    || matched.some(id => !targets.includes(id)) || matched.length === 0 || row.mode === "all" && matched.length !== targets.length) return null
  const deadlineAt = waitDate(row.deadlineAt), suspendedAt = waitDate(row.suspendedAt), resolvedAt = waitDate(row.resolvedAt), consumedAt = waitDate(row.consumedAt)
  if (Object.keys(request).sort().join(",") !== "mode,targetTaskIds,timeoutMs" || request.mode !== row.mode
    || !Number.isSafeInteger(request.timeoutMs) || Number(request.timeoutMs) < 1 || Number(request.timeoutMs) > MAX_WAIT_TIMEOUT_MS
    || canonicalJson(waitIds(request.targetTaskIds)) !== canonicalJson(targets)
    || !deadlineAt || !suspendedAt || !resolvedAt || !consumedAt
    || Date.parse(suspendedAt) > Date.parse(resolvedAt) || Date.parse(resolvedAt) > Date.parse(deadlineAt) || Date.parse(consumedAt) < Date.parse(resolvedAt)
    || Object.keys(outcome).sort().join(",") !== "deadlineAt,matchedTaskIds,status,taskIds,tasks,waitId"
    || outcome.waitId !== row.id || outcome.status !== "ready"
    || outcome.deadlineAt !== deadlineAt || canonicalJson(waitIds(outcome.taskIds)) !== canonicalJson(targets)
    || canonicalJson(waitIds(outcome.matchedTaskIds)) !== canonicalJson(matched)
    || !Array.isArray(outcome.tasks) || outcome.tasks.length !== targets.length) return null
  const tasks = outcome.tasks.map(recordValue)
  if (tasks.some(task => !task || Object.keys(task).sort().join(",") !== "failureReason,result,role,status,taskId"
    || typeof task.taskId !== "string" || !targets.includes(task.taskId) || typeof task.status !== "string" || !VALID_WAIT_TASKS.has(task.status)
    || typeof task.role !== "string" || !task.role.trim() || !(task.failureReason === null || typeof task.failureReason === "string"))
    || new Set(tasks.map(task => task?.taskId)).size !== targets.length) return null
  const terminal = tasks.filter((task): task is Row => !!task && typeof task.status === "string" && TERMINAL_WAIT_TASKS.has(task.status)).map(task => task.taskId).sort()
  if (canonicalJson(terminal) !== canonicalJson(matched)) return null
  return { id: row.id, receipt: canonicalJson({ id: row.id, mode: row.mode, request, outcome, targetTaskIds: targets, matchedTaskIds: matched, suspendedAt, resolvedAt, consumedAt }) }
}
async function readCommittedAgendaWaitPredecessor(client: Client, scope: PreAgendaScope, step: PreAgendaStep) {
  const result = await client.query<Row>(`SELECT "id", "userId", "sessionId", "turnId", "parentTaskId", "stepId", "idempotencyKey", "targetTaskIds", "mode",
      "status", "deadlineAt", "matchedTaskIds", "result", "suspendedAt", "resolvedAt", "consumedAt"
    FROM "agent_wait_conditions" WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3
      AND "parentTaskId" = $4 AND "stepId" = $5 ORDER BY "id" LIMIT 2 FOR SHARE`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, step.id])
  return result.rows.length === 1 ? committedWait(result.rows[0]!, scope, step) : null
}

/** Validates the closed receipt and its exact user acceptance, pending or already claimed by the adjacent successor. */
async function readRetiredAgenda(
  client: Client, scope: PreAgendaScope, row: Row | undefined, step: PreAgendaStep, events: readonly Row[], successor?: PreAgendaStep,
): Promise<AgendaPredecessor | null> {
  if (row?.status !== "interrupted" || !supersededAgendaStep(row) || row.finishReason !== null
    || Number(row.inputTokens) !== 0 || Number(row.outputTokens) !== 0 || Number(row.estimatedCostUsd) !== 0) return null
  const key = agendaSupersessionKey(step.id)
  const closes = agendaClosureRows(events, scope, step.id, "step.completed", key)
  const close = closes[0]
  if (closes.length !== 1 || !close || close.userId !== scope.userId || !ownedPreAgendaRootEvent(close, scope, step.id, key)
    || typeof close.id !== "string" || typeof close.causationId !== "string" || !close.causationId.trim()) return null
  const body = close.payload as Row | null, closedSequence = preAgendaSequence(close.sequence)
  if (!body || Object.keys(body).sort().join(",") !== "errorCode,status,stepId,taskId" || body.status !== "interrupted"
    || body.errorCode !== SUPERSEDED_AGENDA_STEP_REASON || body.stepId !== step.id || body.taskId !== scope.rootTaskId) return null
  const agenda = readInputBoundStepAgenda(events, scope, step)
  if (!agenda || closedSequence === null || closedSequence <= agenda.sequence) return null
  const start = await readPreAgendaSuccessor(client, scope, undefined, step, 0n, agenda.eventId, { eventId: close.id, sequence: closedSequence })
  if (!start || start.eventId !== agenda.startEventId || start.sequence >= agenda.sequence) return null
  const steer = await readBoundAgendaSteer(client, scope, step.cursor, { eventId: close.causationId, closedBefore: closedSequence, successor })
  return steer === "none" || steer === "conflict" ? null : { agendaId: agenda.eventId, closeId: close.id,
    agendaSequence: agenda.sequence, closedSequence, receipt: agenda.receiptJson, steer }
}

export async function readAgendaPredecessor(client: Client, scope: PreAgendaScope, row: Row | undefined, previous: PreAgendaStep,
  events: readonly Row[], successor?: PreAgendaStep): Promise<AgendaPredecessor | null> {
  if (row?.status === "completed" && row.errorCode === null) return completedAgenda(events, scope, previous)
  if (row?.status === "waiting_for_tool" && row.errorCode === null && row.finishReason === "tool_calls") {
    const closure = completedAgenda(events, scope, previous, "waiting_for_dependency")
    const wait = closure && await readCommittedAgendaWaitPredecessor(client, scope, previous)
    return closure && wait ? { ...closure, wait } : null
  }
  return supersededAgendaStep(row) ? readRetiredAgenda(client, scope, row, previous, events, successor) : null
}

export async function readStoredAgendaPredecessor(client: Client, scope: PreAgendaScope, stepId: string, successor?: PreAgendaStep):
  Promise<{ step: PreAgendaStep; closure: AgendaPredecessor } | null> {
  const coordinates = [scope.sessionId, scope.turnId, scope.rootTaskId, stepId]
  const step = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode", "inputThroughSequence",
    "consumedInputIds", "finishReason", "inputTokens", "outputTokens", "estimatedCostUsd"
    FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4`, coordinates)
  const row = step.rows[0], found = row && parsePreAgendaStep(row, scope.rootTaskId)
  if (step.rows.length !== 1 || !found) return null
  const events = await client.query<Row>(`SELECT event."id", event."actor", event."sessionId", event."turnId", event."taskId", event."itemId",
    event."sequence", event."type", event."correlationId", event."causationId", event."idempotencyKey", event."payload", session."userId" FROM "agent_events" AS event
    JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $4
    WHERE event."sessionId" = $1 AND event."turnId" = $2
      AND event."type" IN ('cognitive.agenda', 'step.completed') AND (event."correlationId" = $3
        OR event."payload"->>'stepId' = $3 OR event."payload"->'payload'->>'stepId' = $3 OR event."idempotencyKey" = ANY($5::text[]))
    ORDER BY event."sequence" LIMIT 3`, [scope.sessionId, scope.turnId, stepId, scope.userId, [
      "turn:" + scope.turnId + ":event:" + cognitiveAgendaReceiptIdempotencyKey(stepId),
      "turn:" + scope.turnId + ":event:step-completed:" + stepId,
      "turn:" + scope.turnId + ":event:" + agendaSupersessionKey(stepId),
    ]])
  const closure = await readAgendaPredecessor(client, scope, row, found, events.rows, successor)
  return closure ? { step: found, closure } : null
}
