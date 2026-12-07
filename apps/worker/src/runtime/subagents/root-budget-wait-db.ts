import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { parsePersistedTaskGraphReceipt } from "./task-graph-pg-event-validation.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_ITEM_TYPE, taskGraphItemId } from "./task-graph-snapshot.js"
import { parseRootBudgetWaitAnchor, parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitOutcome, parseRootBudgetWaitTargetTaskIds,
  rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest, ROOT_BUDGET_WAIT_STATUSES,
  type RootBudgetWaitAnchor, type RootBudgetWaitOutcome, type RootBudgetWaitStatus } from "./root-budget-wait-protocol.js"

export type RootBudgetWaitPool = Pick<pg.Pool, "connect">
export type RootBudgetWaitRow = Record<string, unknown> & { id: string; userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string;
  status: string; protocolVersion: number; idempotencyKey: string; anchorReceiptEventId: string; deadlineAt: Date | string }
export type RootBudgetWaitDbRow = Record<string, unknown>
type Queryable = Pick<pg.PoolClient, "query">
type LockedRootWait = { session: RootBudgetWaitDbRow; turn: RootBudgetWaitDbRow; root: RootBudgetWaitDbRow; wait: RootBudgetWaitRow }
const OPEN_SESSION = `session."status" NOT IN ('aborted', 'archived')`

export class RootBudgetWaitError extends Error {
  constructor(readonly code: "wait_invalid" | "wait_scope_error", message = "Root budget wait is unavailable") { super(message); this.name = "RootBudgetWaitError" }
}
export function failRootBudgetWait(code: RootBudgetWaitError["code"] = "wait_scope_error"): never { throw new RootBudgetWaitError(code) }
export function rootBudgetWaitObject(value: unknown): RootBudgetWaitDbRow | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as RootBudgetWaitDbRow : null
}
function jsonValue(value: unknown): unknown { if (typeof value !== "string") return value; try { return JSON.parse(value) as unknown } catch { return undefined } }
export function rootBudgetWaitDate(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : value == null ? null : new Date(String(value)); return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
export function rootBudgetWaitText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.trim() === value && value.length <= 256 }
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i])
function anchorFromRow(wait: RootBudgetWaitRow): RootBudgetWaitAnchor | null {
  return parseRootBudgetWaitAnchor({ kind: wait.anchorKind, receiptEventId: wait.anchorReceiptEventId, stepId: wait.anchorStepId,
    stepOrdinal: Number(wait.anchorStepOrdinal), revision: wait.anchorRevision == null ? null : Number(wait.anchorRevision) })
}

export async function withRootBudgetWaitTransaction<T>(pool: RootBudgetWaitPool, userId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect(); let committed = false
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
    const result = await work(client); await client.query("COMMIT"); committed = true; return result
  } catch (error: unknown) { if (!committed) await client.query("ROLLBACK").catch(() => undefined); throw error }
  finally { client.release() }
}

/** Checks the canonical work fence after the caller has locked Session and Turn. */
export async function rootBudgetWaitWorkAdmitted(client: Queryable, scope: { userId: string; sessionId: string; turnId: string }): Promise<boolean> {
  const result = await client.query<RootBudgetWaitDbRow>(`SELECT session."id" FROM "agent_sessions" AS session
    WHERE session."id" = $1 AND session."userId" = $2 AND ${SESSION_WORK_ADMISSION}`, [scope.sessionId, scope.userId, scope.turnId])
  return result.rows.length === 1 && result.rows[0]?.id === scope.sessionId
}

/** Locks the exact owner lineage in Session → Turn → Root → Wait order; RLS is defense in depth. */
export async function lockRootBudgetWaitScope(client: Queryable, scope: { userId: string; sessionId: string; waitId: string }): Promise<LockedRootWait> {
  const identity = (await client.query<RootBudgetWaitDbRow>(`SELECT "turnId", "rootTaskId" FROM "agent_root_budget_waits"
    WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3`, [scope.waitId, scope.userId, scope.sessionId])).rows[0]
  if (!identity || !rootBudgetWaitText(identity.turnId) || !rootBudgetWaitText(identity.rootTaskId) || !rootBudgetWaitCandidateStepId(scope.waitId)) failRootBudgetWait("wait_invalid")
  const session = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "userId", "status" FROM "agent_sessions"
    WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [scope.sessionId, scope.userId])).rows[0]
  if (!session) failRootBudgetWait()
  const turn = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "userId", "sessionId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion", "leaseExpiresAt", "leaseStartedAt"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 FOR UPDATE`, [identity.turnId, scope.sessionId, scope.userId])).rows[0]
  if (!turn || turn.rootTaskId !== identity.rootTaskId) failRootBudgetWait()
  const root = (await client.query<RootBudgetWaitDbRow>(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."role", task."taskType",
    task."status", task."leaseOwner", task."leaseExpiresAt", task."interruptRequestedAt", task."closedAt", task."attemptCount" FROM "sub_agent_tasks" AS task
    JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $1
      AND session."userId" = $4 FOR UPDATE OF task`, [identity.rootTaskId, scope.sessionId, identity.turnId, scope.userId])).rows[0]
  if (!root || root.parentTaskId !== null || root.role !== "orchestrator" || root.taskType !== "root" || Number(root.attemptCount) !== 1) failRootBudgetWait()
  const wait = (await client.query<RootBudgetWaitDbRow>(`SELECT * FROM "agent_root_budget_waits" WHERE "id" = $1 AND "userId" = $2 AND "sessionId" = $3
    AND "turnId" = $4 AND "rootTaskId" = $5 FOR UPDATE`, [scope.waitId, scope.userId, scope.sessionId, identity.turnId, identity.rootTaskId])).rows[0] as RootBudgetWaitRow | undefined
  if (!wait || wait.protocolVersion !== 1 || !ROOT_BUDGET_WAIT_STATUSES.includes(wait.status as RootBudgetWaitStatus)
    || !rootBudgetWaitText(wait.idempotencyKey) || wait.id !== scope.waitId || !rootBudgetWaitText(wait.stepId)) failRootBudgetWait()
  return { session, turn, root, wait }
}

export async function validateRootBudgetWaitAnchor(client: Queryable, wait: RootBudgetWaitRow): Promise<boolean> {
  const anchor = anchorFromRow(wait), stepIds = [...new Set([wait.stepId, wait.anchorStepId])]
  if (!anchor || anchor.kind === "task_graph" && (anchor.revision === null || anchor.revision < 1)) return false
  const steps = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "taskId", "attempt", "ordinal", "status", "errorCode", "completedAt"
    FROM "agent_steps" WHERE "id" = ANY($1::text[]) AND "sessionId" = $2 AND "turnId" = $3 FOR SHARE`, [stepIds, wait.sessionId, wait.turnId])).rows
  const waitStep = steps.find(row => row.id === wait.stepId), anchorStep = steps.find(row => row.id === wait.anchorStepId)
  if (steps.length !== stepIds.length || !waitStep || !anchorStep || waitStep.taskId !== wait.rootTaskId || anchorStep.taskId !== wait.rootTaskId
    || Number(waitStep.attempt) !== 1 || Number(anchorStep.attempt) !== 1 || Number(anchorStep.ordinal) !== anchor.stepOrdinal
    || Number(waitStep.ordinal) <= anchor.stepOrdinal || !["streaming", "waiting_for_dependency", "completed"].includes(String(anchorStep.status))) return false
  if (wait.status === "waiting" ? waitStep.status !== "waiting_for_dependency"
    : wait.status === "interrupted" || wait.status === "closed" ? waitStep.status !== "interrupted"
      : waitStep.status === "completed" ? !await validateBoundRootBudgetWait(client, wait, waitStep) : waitStep.status !== "waiting_for_dependency") return false
  const itemId = taskGraphItemId(wait.rootTaskId)
  const item = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "revision", "content" FROM "agent_items" WHERE "id" = $1 AND "sessionId" = $2
    AND "turnId" = $3 AND "taskId" = $4 AND "type" = $5 FOR SHARE`, [itemId, wait.sessionId, wait.turnId, wait.rootTaskId, TASK_GRAPH_ITEM_TYPE])).rows[0]
  const revision = Number(item?.revision); if (!item || !Number.isSafeInteger(revision) || revision < 1) return false
  let snapshot; try { snapshot = parseTaskGraphSnapshot(item.content) } catch { return false }
  const events = (await client.query<RootBudgetWaitDbRow>(`SELECT event."id", event."sessionId", event."turnId", event."itemId", event."taskId", event."type", event."actor",
    event."correlationId", event."causationId", event."idempotencyKey", event."payload" FROM "agent_events" AS event
    JOIN "agent_turns" AS turn ON turn."id" = event."turnId" AND turn."sessionId" = event."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
    WHERE event."id" = $1 AND event."sessionId" = $2 AND event."turnId" = $3 AND event."itemId" = $4 AND event."taskId" = $5
      AND turn."userId" = $6 AND session."userId" = $6 FOR SHARE OF event`,
  [anchor.receiptEventId, wait.sessionId, wait.turnId, itemId, wait.rootTaskId, wait.userId])).rows
  const event = events[0], payload = rootBudgetWaitObject(event?.payload), eventRevision = Number(payload?.revision)
  if (events.length !== 1 || !event || event.id !== anchor.receiptEventId || event.itemId !== itemId || event.taskId !== wait.rootTaskId
    || event.actor !== "orchestrator" || event.correlationId !== wait.turnId || event.causationId !== anchor.stepId
    || !["item.started", "item.delta"].includes(String(event.type)) || !payload || payload.kind !== (anchor.kind === "task_graph" ? "proposal" : "native_command")
    || !Number.isSafeInteger(eventRevision) || eventRevision < 1 || eventRevision > revision
    || anchor.kind === "task_graph" && eventRevision !== anchor.revision) return false
  try { parsePersistedTaskGraphReceipt(event.type, event.payload, { id: itemId, revision }, snapshot,
    { sessionId: wait.sessionId, turnId: wait.turnId, rootTaskId: wait.rootTaskId, parentTaskId: wait.rootTaskId },
    { itemId: event.itemId, taskId: event.taskId, idempotencyKey: event.idempotencyKey, type: event.type }) }
  catch { return false }
  return true
}

async function validateBoundRootBudgetWait(client: Queryable, wait: RootBudgetWaitRow, waitStep: RootBudgetWaitDbRow): Promise<boolean> {
  if (wait.consumedAt == null || !["ready", "timed_out", "scope_conflict"].includes(String(wait.status))
    || waitStep.id !== wait.stepId || waitStep.taskId !== wait.rootTaskId || Number(waitStep.attempt) !== 1
    || waitStep.status !== "completed" || rootBudgetWaitDate(waitStep.completedAt) === null) return false
  const outcome = parseRootBudgetWaitOutcome(wait.result), digest = rootBudgetWaitOutcomeDigest(outcome), candidateId = rootBudgetWaitCandidateStepId(wait.id)
  if (!outcome || !digest || !candidateId) return false
  const bindings = (await client.query<RootBudgetWaitDbRow>(`SELECT * FROM agent_internal.lock_agent_root_budget_wait_binding($1, $2, $3, $4, $5, $6)`,
  [wait.id, wait.userId, wait.sessionId, wait.turnId, wait.rootTaskId, candidateId])).rows
  if (bindings.length !== 1) return false
  const binding = bindings[0]
  const through = binding?.inputThroughSequence, consumed = jsonValue(binding?.consumedInputIds)
  if (!binding || binding.userId !== wait.userId || binding.sessionId !== wait.sessionId || binding.turnId !== wait.turnId || binding.rootTaskId !== wait.rootTaskId
    || binding.stepId !== candidateId || binding.outcomeDigest !== digest || typeof binding.contextDigest !== "string" || !/^[0-9a-f]{64}$/.test(binding.contextDigest)
    || typeof through !== "string" && typeof through !== "bigint"
    || !/^(0|[1-9][0-9]*)$/.test(String(through)) || !Array.isArray(consumed) || consumed.length > 256
    || consumed.some(id => !rootBudgetWaitText(id)) || new Set(consumed).size !== consumed.length) return false
  const candidate = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "taskId", "attempt", "ordinal", "status", "inputThroughSequence", "consumedInputIds"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR SHARE`, [candidateId, wait.sessionId, wait.turnId])).rows[0]
  return !!candidate && candidate.id === candidateId && candidate.taskId === wait.rootTaskId && Number(candidate.attempt) === 1
    && Number(candidate.ordinal) > Number(waitStep.ordinal) && String(candidate.inputThroughSequence) === String(through)
    && ["queued", "streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user", "waiting_for_dependency", "completed", "failed", "interrupted"].includes(String(candidate.status))
    && isDeepStrictEqual(jsonValue(candidate.consumedInputIds), consumed)
}

export async function hasExactRootBudgetWaitBinding(client: Queryable, wait: RootBudgetWaitRow): Promise<boolean> {
  const step = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "taskId", "attempt", "ordinal", "status", "errorCode", "completedAt"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR SHARE`, [wait.stepId, wait.sessionId, wait.turnId])).rows[0]
  return !!step && await validateBoundRootBudgetWait(client, wait, step)
}

/** Refuses stale Wait replays and unbound predecessor generations on the same Turn. */
export async function assertLatestRootBudgetWait(client: Queryable, wait: RootBudgetWaitRow): Promise<void> {
  const createdAt = rootBudgetWaitDate(wait.createdAt)
  if (!createdAt || !rootBudgetWaitText(wait.id)) failRootBudgetWait()
  const newer = await client.query<RootBudgetWaitDbRow>(`SELECT "id" FROM "agent_root_budget_waits"
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "id" <> $5 AND "createdAt" >= $6
    LIMIT 2 FOR SHARE`, [wait.userId, wait.sessionId, wait.turnId, wait.rootTaskId, wait.id, createdAt])
  if (newer.rows.length !== 0) failRootBudgetWait()
  const prior = await client.query<RootBudgetWaitDbRow>(`SELECT * FROM "agent_root_budget_waits"
    WHERE "userId" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "rootTaskId" = $4 AND "createdAt" < $5
    ORDER BY "createdAt", "id" FOR SHARE`, [wait.userId, wait.sessionId, wait.turnId, wait.rootTaskId, createdAt])
  for (const row of prior.rows) {
    if (!rootBudgetWaitText(row.id) || row.consumedAt == null || !await hasExactRootBudgetWaitBinding(client, row as RootBudgetWaitRow)) failRootBudgetWait()
  }
}

export function outcomeFromRootBudgetWaitRow(wait: RootBudgetWaitRow): RootBudgetWaitOutcome {
  const targets = parseRootBudgetWaitTargetTaskIds(wait.targetTaskIds), matched = targets && parseRootBudgetWaitMatchedTaskIds(wait.matchedTaskIds, targets)
  const outcome = parseRootBudgetWaitOutcome(wait.result)
  if (!targets || !matched || !outcome || outcome.waitId !== wait.id || outcome.status !== wait.status
    || outcome.errorCode !== (wait.errorCode ?? null) || !sameIds(outcome.targetTaskIds, targets) || !sameIds(outcome.matchedTaskIds, matched)
    || outcome.deadlineAt !== rootBudgetWaitDate(wait.deadlineAt)?.toISOString()) failRootBudgetWait()
  return outcome
}

export async function writeRootBudgetWaitEvent(client: Queryable, input: { userId: string; sessionId: string; turnId: string; taskId: string | null; itemId: string | null;
  type: string; actor: string; correlationId: string; causationId: string | null; idempotencyKey: string; payload: RootBudgetWaitDbRow; topic: "agent.events" | "agent.session.event" }): Promise<void> {
  const existing = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "turnId", "itemId", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload", "sequence"
    FROM "agent_events" WHERE "sessionId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [input.sessionId, input.idempotencyKey])).rows[0]
  let eventId: string, sequence: string
  if (existing) {
    if (existing.turnId !== input.turnId || existing.itemId !== input.itemId || existing.taskId !== input.taskId || existing.type !== input.type
      || existing.actor !== input.actor || existing.correlationId !== input.correlationId || existing.causationId !== input.causationId
      || existing.idempotencyKey !== input.idempotencyKey || !isDeepStrictEqual(rootBudgetWaitObject(existing.payload), input.payload)) failRootBudgetWait()
    eventId = String(existing.id); sequence = String(existing.sequence)
  } else {
    eventId = randomUUID()
    const next = await client.query<{ eventSequence: string | bigint }>(`UPDATE "agent_sessions" SET "eventSequence" = "eventSequence" + 1
      WHERE "id" = $1 AND "userId" = $2 RETURNING "eventSequence"`, [input.sessionId, input.userId])
    if (next.rows[0]?.eventSequence === undefined) failRootBudgetWait()
    sequence = String(next.rows[0].eventSequence)
    await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "itemId", "taskId", "sequence", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
    [eventId, input.sessionId, input.turnId, input.itemId, input.taskId, sequence, input.type, input.actor, input.correlationId, input.causationId, input.idempotencyKey, JSON.stringify(input.payload)])
  }
  const outboxKey = `agent-event:${eventId}`, outboxPayload = { eventId, sessionId: input.sessionId, turnId: input.turnId, itemId: input.itemId,
    taskId: input.taskId, sequence, type: input.type, actor: input.actor, correlationId: input.correlationId,
    causationId: input.causationId, idempotencyKey: input.idempotencyKey, payload: input.payload }
  const inserted = await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
  [`agent-outbox-${eventId}`, input.topic, input.sessionId, outboxKey, JSON.stringify(outboxPayload)])
  if (inserted.rowCount !== 1) {
    const saved = (await client.query<RootBudgetWaitDbRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox" WHERE "idempotencyKey" = $1 FOR UPDATE`, [outboxKey])).rows[0]
    if (!saved || saved.id !== `agent-outbox-${eventId}` || saved.topic !== input.topic || saved.aggregateId !== input.sessionId
      || saved.idempotencyKey !== outboxKey || !isDeepStrictEqual(rootBudgetWaitObject(saved.payload), outboxPayload)) failRootBudgetWait()
  }
}
