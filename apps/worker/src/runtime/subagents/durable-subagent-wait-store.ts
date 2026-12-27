import { randomUUID } from "node:crypto"
import { Buffer } from "node:buffer"
import type pg from "pg"
import { redactSensitiveText } from "@jobcopilot/shared"
import type { SubagentLease } from "./types.js"
import { markCanonicalSubagentWaitId, markCanonicalSubagentWaitTargetIds, safeSubagentWaitJson } from "./subagent-wait-structural-ids.js"
import { canManageChildrenWithWaitAction } from "./child-executor-admission.js"
import { getSubagentRolePolicy } from "./role-policy.js"
import { redactDurableWaitOutput } from "../tools/durable-wait-output-redaction.js"
import { rehydratePersistedSponsorshipWaitResult, stripSponsorshipWaitObservations } from "./sponsorship-durable-wait.js"
export { safeSubagentWaitJson } from "./subagent-wait-structural-ids.js"
type Queryable = Pick<pg.PoolClient, "query">
type Pool = Pick<pg.Pool, "connect">
type Row = Record<string, unknown>
export type DurableSubagentWaitStatus = "waiting" | "ready" | "timed_out"
export type DurableSubagentWaitTask = Readonly<{ taskId: string; status: string; role: string; result: unknown; failureReason: string | null }>
export type DurableSubagentWaitResult = Readonly<{
  waitId: string; status: DurableSubagentWaitStatus; taskIds: readonly string[]; deadlineAt: string
  matchedTaskIds: readonly string[]; tasks: readonly DurableSubagentWaitTask[]
}>
export type RegisterDurableSubagentWaitInput = Readonly<{
  lease: Pick<SubagentLease, "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "ownerId" | "attemptCount" | "leaseExpiresAt">; stepId: string; idempotencyKey: string; targetTaskIds: readonly string[]
  mode: "any" | "all"; timeoutMs: number; now?: Date
}>
const MAX_WAIT_MS = 24 * 60 * 60 * 1_000
const MAX_TARGETS = 8
const OPEN_SESSION = `session."status" NOT IN ('aborted', 'archived')`
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "closed", "passed", "skipped"])
export class DurableSubagentWaitError extends Error {
  constructor(readonly code: "wait_invalid" | "wait_scope_error" | "wait_conflict", message: string) { super(message); this.name = "DurableSubagentWaitError" }
}
export function projectDurableSubagentWait(row: Row, taskRows: readonly Row[], status: DurableSubagentWaitStatus, matchedTaskIds: readonly string[]): DurableSubagentWaitResult {
  const ids = parseIds(row.targetTaskIds)
  const byId = new Map(taskRows.map(task => [String(task.id), task]))
  const persistedIds = structuralIds(row.targetTaskIds)
  const targetRows = taskRows.map(task => task.id)
  const completeTargets = persistedIds !== undefined && sameIdsInOrder(persistedIds, ids) && taskRows.length === ids.length
    && targetRows.every((id): id is string => typeof id === "string" && ids.includes(id)) && new Set(targetRows).size === ids.length
  const projection: DurableSubagentWaitResult = {
    waitId: String(row.id), status, taskIds: ids,
    deadlineAt: dateValue(row.deadlineAt, "deadlineAt").toISOString(), matchedTaskIds: [...matchedTaskIds].sort(),
    tasks: ids.map(taskId => {
      const task = byId.get(taskId)
      return { taskId, status: task ? safeText(task.status, 32) : "unknown", role: safeText(task?.role, 80),
        result: task?.result === null || task?.result === undefined ? null : safeSubagentWaitJson(stripSponsorshipWaitObservations(task.result)),
        failureReason: task?.failureReason === null || task?.failureReason === undefined ? null : safeText(task.failureReason, 256) }
    }),
  }
  markCanonicalSubagentWaitId(projection, projection.waitId)
  if (completeTargets) markCanonicalSubagentWaitTargetIds({ targetTaskIds: ids }, projection, ids)
  return projection
}
export function parseIds(value: unknown): string[] { const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return [] } })() : value
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [] }
export function dateValue(value: unknown, name: string): Date {
  const parsed = value instanceof Date ? value : new Date(String(value))
  if (!Number.isFinite(parsed.getTime())) throw new DurableSubagentWaitError("wait_scope_error", `${name} is invalid`); return parsed
}
function protectedWaitResult(projection: DurableSubagentWaitResult): DurableSubagentWaitResult {
  if (!projection.tasks.some(task => !!object(task.result).sponsorshipObservations)) return projection
  try {
    const safe = redactDurableWaitOutput(projection, "wait_subagents", "task")
    if (Buffer.byteLength(JSON.stringify(safe), "utf8") <= 16_384 && isDurableWaitProjection(safe)) return safe
  } catch { /* unsupported IDs, malformed frames, and overflow use the legacy projection */ }
  return { ...projection, tasks: projection.tasks.map(task => ({ ...task,
    result: task.result === null ? null : safeSubagentWaitJson(stripSponsorshipWaitObservations(task.result)) })) }
}
function isDurableWaitProjection(value: unknown): value is DurableSubagentWaitResult {
  const row = object(value), ids = structuralIds(row.taskIds), matched = structuralIds(row.matchedTaskIds, 0, 8), tasks = Array.isArray(row.tasks) ? row.tasks : []
  return typeof row.waitId === "string" && ["ready", "timed_out"].includes(String(row.status)) && typeof row.deadlineAt === "string" && !!ids && !!matched
    && matched.every(id => ids.includes(id)) && tasks.length === ids.length && tasks.every((value, index) => {
      const task = object(value); return task.taskId === ids[index] && typeof task.status === "string" && typeof task.role === "string"
        && (task.failureReason === null || typeof task.failureReason === "string") })
}
export function waitResult(row: Row, eligibleSponsorshipTaskIds: readonly string[] = []): DurableSubagentWaitResult {
  const raw = object(row.result).outcome
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const candidate = raw as Record<string, unknown>
    if (candidate.waitId === row.id && Array.isArray(candidate.tasks)) {
      const ids = parseIds(row.targetTaskIds)
      const persistedIds = structuralIds(row.targetTaskIds), candidateIds = structuralIds(candidate.taskIds)
      const matchedIds = structuralIds(row.matchedTaskIds, 0, 8)?.sort(), candidateMatchedIds = structuralIds(candidate.matchedTaskIds, 0, 8)
      const savedTasks = candidate.tasks.filter((task): task is Record<string, unknown> => !!task && typeof task === "object" && !Array.isArray(task))
      const exactTargets = persistedIds !== undefined && sameIdsInOrder(persistedIds, ids) && candidateIds !== undefined && sameIdsInOrder(candidateIds, ids)
        && matchedIds !== undefined && candidateMatchedIds !== undefined && sameIdsInOrder(candidateMatchedIds, matchedIds)
        && candidate.tasks.length === ids.length && savedTasks.length === ids.length && savedTasks.every((task, index) => task.taskId === ids[index])
      const exactSnapshot = exactTargets && candidate.status === row.status && ["ready", "timed_out"].includes(String(row.status))
      const eligible = new Set(eligibleSponsorshipTaskIds), matched = new Set(matchedIds ?? [])
      const tasks = ids.map(taskId => {
        const task = savedTasks.find(item => item.taskId === taskId)
        const allowObservation = exactSnapshot && eligible.has(taskId) && matched.has(taskId) && task?.status === "completed" && task.role === "scout"
        const restored = allowObservation && task?.result !== null && task?.result !== undefined
          ? rehydratePersistedSponsorshipWaitResult(task.result) : undefined
        return { taskId, status: safeText(task?.status, 32), role: safeText(task?.role, 80),
          result: task?.result === null || task?.result === undefined ? null : restored ?? safeSubagentWaitJson(stripSponsorshipWaitObservations(task.result)),
          failureReason: task?.failureReason === null || task?.failureReason === undefined ? null : safeText(task.failureReason, 256) }
      })
      const status = ["waiting", "ready", "timed_out"].includes(String(row.status))
        ? String(row.status) as DurableSubagentWaitStatus : "waiting"
      const projection: DurableSubagentWaitResult = {
        waitId: String(row.id), status, taskIds: ids,
        deadlineAt: dateValue(row.deadlineAt, "deadlineAt").toISOString(),
        matchedTaskIds: parseIds(row.matchedTaskIds).sort(), tasks,
      }
      const safe = protectedWaitResult(projection)
      markCanonicalSubagentWaitId(safe, safe.waitId)
      if (exactTargets) markCanonicalSubagentWaitTargetIds({ targetTaskIds: ids }, safe, ids)
      return safe
    }
  }
  const status = ["waiting", "ready", "timed_out"].includes(String(row.status)) ? String(row.status) as DurableSubagentWaitStatus : "waiting"
  return projectDurableSubagentWait(row, [], status, parseIds(row.matchedTaskIds))
}
export function object(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}
export function safeText(value: unknown, max: number): string { return typeof value === "string" ? redactSensitiveText(value).slice(0, max) : "unknown" }
function structuralIds(value: unknown, min = 1, max = 8): string[] | undefined {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return undefined } })() : value
  if (!Array.isArray(parsed) || parsed.length < min || parsed.length > max
    || !parsed.every(id => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id)
    || new Set(parsed).size !== parsed.length) return undefined
  return parsed as string[]
}
function sameIdsInOrder(actual: readonly string[], expected: readonly string[]): boolean { return actual.length === expected.length && actual.every((id, index) => id === expected[index]) }
export function required(value: unknown, name: string, max = 256): string { if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > max) throw new DurableSubagentWaitError("wait_invalid", `${name} is invalid`); return value }
export function assertLease(row: Row, lease: Pick<SubagentLease, "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "ownerId" | "attemptCount" | "leaseExpiresAt">, now: Date, expired = false): void {
  const expires = dateValue(row.leaseExpiresAt, "leaseExpiresAt")
  if (String(row.id) !== lease.id || String(row.userId) !== lease.userId || String(row.sessionId) !== lease.sessionId
    || String(row.turnId) !== lease.turnId || String(row.rootTaskId) !== lease.rootTaskId || row.status !== "running"
    || String(row.leaseOwner) !== lease.ownerId || Number(row.attemptCount) !== lease.attemptCount || expired && expires.getTime() !== dateValue(lease.leaseExpiresAt, "leaseExpiresAt").getTime()
    || row.interruptRequestedAt !== null && row.interruptRequestedAt !== undefined || (expired ? expires > now : expires <= now)) {
    throw new DurableSubagentWaitError("wait_scope_error", "Child task lease is stale")
  }
}
async function transaction<T>(pool: Pool, userId: string, work: (client: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect(); let committed = false
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
    const result = await work(client)
    await client.query("COMMIT"); committed = true
    return result
  } catch (error: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}
function sameIds(left: readonly string[], right: readonly string[]): boolean { return [...left].sort().join("\u0000") === [...right].sort().join("\u0000") }
function replayMatches(row: Row, input: RegisterDurableSubagentWaitInput, ids: readonly string[]): boolean {
  const request = object(object(row.result).request)
  return String(row.userId) === input.lease.userId && String(row.sessionId) === input.lease.sessionId
    && String(row.turnId) === input.lease.turnId && String(row.parentTaskId) === input.lease.id && String(row.stepId) === input.stepId
    && String(row.idempotencyKey) === input.idempotencyKey && String(row.mode) === input.mode
    && Number(request.timeoutMs) === input.timeoutMs && sameIds(parseIds(request.targetTaskIds ?? row.targetTaskIds), ids)
}
export type ExpiredWaitRegistration = Readonly<{ registered: true } | { rejectedCallId: string }>
export async function recoverExpiredWaitRegistration(client: Queryable, lease: RegisterDurableSubagentWaitInput["lease"], now: Date): Promise<ExpiredWaitRegistration | undefined> {
  const rows = (await client.query<Row>(`SELECT started."id" AS "eventId", started."createdAt", started."idempotencyKey" AS "eventIdempotencyKey", task."role", task."allowedActions", step."id" AS "stepId", call."content"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $2 AND ${OPEN_SESSION} JOIN "agent_steps" AS step ON step."taskId" = task."id" AND step."sessionId" = task."sessionId" AND step."turnId" = task."turnId" JOIN "agent_items" AS call ON call."stepId" = step."id" AND call."taskId" = task."id" AND call."sessionId" = task."sessionId" JOIN "agent_events" AS started ON started."itemId" = call."id" AND started."sessionId" = task."sessionId" AND started."turnId" = task."turnId" AND started."taskId" = task."id"
    WHERE task."id" = $1 AND task."sessionId" = $3 AND task."turnId" = $4 AND task."rootTaskId" = $5 AND task."parentTaskId" IS NOT NULL AND task."status" = 'running' AND task."leaseOwner" = $6 AND task."attemptCount" = $7 AND task."leaseExpiresAt" = $8 AND task."leaseExpiresAt" <= $9 AND task."interruptRequestedAt" IS NULL
      AND step."attempt" = $7 AND step."status" = 'streaming' AND step."ordinal" = (SELECT MAX(current."ordinal") FROM "agent_steps" AS current WHERE current."taskId" = $1 AND current."sessionId" = $3 AND current."turnId" = $4 AND current."attempt" = $7)
      AND call."type" = 'tool_call' AND call."status" IN ('started', 'streaming') AND call."content"->>'toolName' = 'wait_subagents' AND call."content"->>'toolVersion' = '1' AND started."type" = 'tool_call.started' AND started."itemId" = call."id" AND started."correlationId" = call."content"->>'toolCallId'
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS settled WHERE settled."sessionId" = started."sessionId" AND settled."taskId" = started."taskId" AND settled."correlationId" = started."correlationId" AND settled."type" IN ('tool_call.completed', 'tool_call.failed', 'tool_call.interrupted'))
      AND NOT EXISTS (SELECT 1 FROM "agent_items" AS result WHERE result."sessionId" = call."sessionId" AND result."turnId" = call."turnId" AND result."taskId" = call."taskId" AND result."stepId" = call."stepId" AND result."type" = 'tool_result' AND result."content"->>'toolCallId' = call."content"->>'toolCallId') AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait WHERE wait."parentTaskId" = task."id" AND (wait."stepId" = step."id" OR wait."idempotencyKey" = call."content"->'input'->>'idempotencyKey'))
    ORDER BY started."createdAt" DESC, started."id" DESC LIMIT 2 FOR UPDATE OF task, step, call`,
  [lease.id, lease.userId, lease.sessionId, lease.turnId, lease.rootTaskId, lease.ownerId, lease.attemptCount, lease.leaseExpiresAt, now])).rows
  if (rows.length !== 1) return undefined
  const row = rows[0]!, call = object(row.content), input = object(call.input), eventId = String(row.eventId), reject = (): ExpiredWaitRegistration => ({ rejectedCallId: eventId })
  const claimKey = `task:${lease.id}:event:child-wait-claim:${lease.attemptCount}:${String(row.stepId)}`
  if (row.eventIdempotencyKey === claimKey || typeof call.toolCallId !== "string" || !call.toolCallId.trim()
    || row.eventIdempotencyKey !== `task:${lease.id}:event:tool-started:${call.toolCallId}`) return undefined
  if (!canManageChildrenWithWaitAction(getSubagentRolePolicy(String(row.role)), row.allowedActions) || Object.keys(input).sort().join(",") !== "idempotencyKey,mode,taskIds,timeoutMs"
    || typeof input.idempotencyKey !== "string" || !(input.mode === "any" || input.mode === "all") || !Number.isSafeInteger(input.timeoutMs)
    || Number(input.timeoutMs) < 1 || Number(input.timeoutMs) > MAX_WAIT_MS || !Array.isArray(input.taskIds) || input.taskIds.some(id => typeof id !== "string")) return reject()
  let startedAt: Date
  try { startedAt = dateValue(row.createdAt, "startedAt") } catch { return reject() }; if (startedAt > now) return reject()
  const request: RegisterDurableSubagentWaitInput = { lease, stepId: String(row.stepId), idempotencyKey: input.idempotencyKey, targetTaskIds: input.taskIds as string[], mode: input.mode, timeoutMs: Number(input.timeoutMs), now: startedAt }
  try {
    const ids = [...request.targetTaskIds]
    required(request.idempotencyKey, "idempotencyKey")
    if (!ids.length || ids.length > MAX_TARGETS || ids.some(id => !id.trim() || id !== id.trim() || id.length > 256) || new Set(ids).size !== ids.length || ids.includes(lease.id)) return reject()
    await registerOnClient(client, request, ids.sort(), startedAt, now); return { registered: true }
  } catch (error: unknown) { if (error instanceof DurableSubagentWaitError) return reject(); throw error }
}
export async function registerDurableSubagentWait(pool: Pool, input: RegisterDurableSubagentWaitInput): Promise<DurableSubagentWaitResult> {
  const lease = input.lease; const now = input.now ?? new Date()
  required(lease.id, "taskId"); required(lease.userId, "userId"); required(lease.sessionId, "sessionId"); required(lease.turnId, "turnId"); required(lease.rootTaskId, "rootTaskId"); required(lease.ownerId, "ownerId")
  required(input.stepId, "stepId"); required(input.idempotencyKey, "idempotencyKey")
  if (!(input.mode === "any" || input.mode === "all") || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_WAIT_MS || !(now instanceof Date) || !Number.isFinite(now.getTime()) || !Array.isArray(input.targetTaskIds)) throw new DurableSubagentWaitError("wait_invalid", "Wait request is invalid")
  const targetIds = [...input.targetTaskIds]
  if (!targetIds.length || targetIds.length > MAX_TARGETS || targetIds.some(id => typeof id !== "string" || !id.trim() || id !== id.trim() || id.length > 256) || new Set(targetIds).size !== targetIds.length || targetIds.includes(lease.id)) throw new DurableSubagentWaitError("wait_invalid", "Wait targets are invalid")
  targetIds.sort(); return transaction(pool, lease.userId, client => registerOnClient(client, input, targetIds, now))
}
async function registerOnClient(client: Queryable, input: RegisterDurableSubagentWaitInput, targetIds: readonly string[], now: Date, expiredAt?: Date): Promise<DurableSubagentWaitResult> {
    const lease = input.lease
    const session = (await client.query<Row>(`SELECT "id", "userId", "status" FROM "agent_sessions"
      WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN ('aborted', 'archived') FOR UPDATE`, [lease.sessionId, lease.userId])).rows[0]
    if (!session) throw new DurableSubagentWaitError("wait_scope_error", "Session is unavailable")
    const task = (await client.query<Row>(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."status", task."attemptCount", task."leaseOwner", task."leaseExpiresAt", task."interruptRequestedAt", session."userId" AS "userId", turn."status" AS "turnStatus", root."status" AS "rootStatus"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
      JOIN "agent_turns" AS turn ON turn."id" = task."turnId" AND turn."sessionId" = task."sessionId"
      JOIN "sub_agent_tasks" AS root ON root."id" = task."rootTaskId" AND root."sessionId" = task."sessionId" AND root."turnId" = task."turnId"
      WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND session."userId" = $5
        AND ${OPEN_SESSION} FOR UPDATE OF task`, [lease.id, lease.sessionId, lease.turnId, lease.rootTaskId, lease.userId])).rows[0]
    if (!task) throw new DurableSubagentWaitError("wait_scope_error", "Child task is unavailable")
    assertLease(task, lease, expiredAt ?? now, expiredAt !== undefined)
    if (String(task.turnStatus).match(/^(completed|failed|interrupted|cancelled)$/) || String(task.rootStatus).match(/^(completed|failed|interrupted|cancelled|closed)$/)) throw new DurableSubagentWaitError("wait_scope_error", "Child task tree is closed")
    const step = (await client.query<Row>(`SELECT step."id", step."taskId", step."attempt", step."ordinal", step."status",
        (SELECT MAX(current."ordinal") FROM "agent_steps" AS current WHERE current."sessionId" = step."sessionId" AND current."turnId" = step."turnId" AND current."taskId" = step."taskId" AND current."attempt" = step."attempt") AS "latestOrdinal"
      FROM "agent_steps" AS step WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4 FOR SHARE OF step`,
    [input.stepId, lease.sessionId, lease.turnId, lease.id])).rows[0]
    if (!step || Number(step.attempt) !== lease.attemptCount || Number(step.ordinal) !== Number(step.latestOrdinal)
      || !["streaming", "waiting_for_tool"].includes(String(step.status))) throw new DurableSubagentWaitError("wait_scope_error", "Wait step is outside the current child attempt")
    const targets = (await client.query<Row>(`SELECT task."id", task."parentTaskId", task."rootTaskId", task."turnId", task."sessionId", task."status", task."role", task."taskType", task."result", task."failureReason", session."userId" AS "userId"
      FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId"
      WHERE task."id" = ANY($1::text[]) AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4 AND session."userId" = $5
        AND task."parentTaskId" = $6 AND ${OPEN_SESSION} FOR SHARE OF task`, [targetIds, lease.sessionId, lease.turnId, lease.rootTaskId, lease.userId, lease.id])).rows
    if (targets.length !== targetIds.length || targets.some(target => String(target.parentTaskId) !== lease.id)) throw new DurableSubagentWaitError("wait_scope_error", "Every target must be an exact direct child")
    const eligibleSponsorshipTaskIds = targets.filter(target => target.status === "completed" && target.role === "scout" && target.taskType === "job_discovery").map(target => String(target.id))
    const existingRows = (await client.query<Row>(`SELECT "id", "userId", "sessionId", "turnId", "parentTaskId", "stepId", "idempotencyKey", "targetTaskIds", "mode", "status", "deadlineAt", "matchedTaskIds", "result", "createdAt"
      FROM "agent_wait_conditions" WHERE "parentTaskId" = $1 AND ("idempotencyKey" = $2 OR "stepId" = $3)
        AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = "agent_wait_conditions"."sessionId" AND ${OPEN_SESSION})
      ORDER BY "createdAt" DESC, "id" DESC LIMIT 2 FOR UPDATE`, [lease.id, input.idempotencyKey, input.stepId])).rows
    if (existingRows.length > 1) throw new DurableSubagentWaitError("wait_conflict", "Multiple waits already match this child step")
    const existing = existingRows[0]
    if (existing) {
      if (!replayMatches(existing, input, targetIds)) throw new DurableSubagentWaitError("wait_conflict", "Wait idempotency key has conflicting payload")
      return waitResult(existing, eligibleSponsorshipTaskIds)
    }
    const deadlineAt = new Date(now.getTime() + input.timeoutMs)
    const status: DurableSubagentWaitStatus = "waiting"
    const initial: Row = { id: randomUUID(), targetTaskIds: targetIds, deadlineAt, matchedTaskIds: [] }
    const result = { request: { targetTaskIds: targetIds, mode: input.mode, timeoutMs: input.timeoutMs }, outcome: projectDurableSubagentWait(initial, targets, status, []) }
    const inserted = await client.query<Row>(`INSERT INTO "agent_wait_conditions"
      ("id", "userId", "sessionId", "turnId", "parentTaskId", "stepId", "idempotencyKey", "targetTaskIds", "mode", "status", "deadlineAt", "matchedTaskIds", "result", "createdAt", "updatedAt")
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $14)
      ON CONFLICT ("parentTaskId", "idempotencyKey") DO NOTHING
      RETURNING "id", "userId", "sessionId", "turnId", "parentTaskId", "stepId", "idempotencyKey", "targetTaskIds", "mode", "status", "deadlineAt", "matchedTaskIds", "result", "createdAt"`,
    [initial.id, lease.userId, lease.sessionId, lease.turnId, lease.id, input.stepId, input.idempotencyKey, JSON.stringify(targetIds), input.mode, status, deadlineAt, JSON.stringify([]), JSON.stringify(result), now])
    if (inserted.rows[0]) return waitResult(inserted.rows[0], eligibleSponsorshipTaskIds)
    const raced = (await client.query<Row>(`SELECT "id", "userId", "sessionId", "turnId", "parentTaskId", "stepId", "idempotencyKey", "targetTaskIds", "mode", "status", "deadlineAt", "matchedTaskIds", "result", "createdAt"
      FROM "agent_wait_conditions" WHERE "parentTaskId" = $1 AND "idempotencyKey" = $2 FOR UPDATE`, [lease.id, input.idempotencyKey])).rows[0]
    if (!raced || !replayMatches(raced, input, targetIds)) throw new DurableSubagentWaitError("wait_conflict", "Concurrent wait registration conflicted")
    return waitResult(raced, eligibleSponsorshipTaskIds)
}
