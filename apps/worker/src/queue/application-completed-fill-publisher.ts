import { randomUUID } from "node:crypto"
import type { Job, Queue } from "bullmq"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload, type ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import { readCompletedFillDispatchStateWithClient, publishCompletedFillDispatchWithClient, type CompletedFillDispatchIdentity } from "../db/application-completed-fill-execution-ledger.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, matchesCompletedFillPrivateOutbox, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js"
import { inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME, completedFillDispatchKeys, stageCompletedFillDispatchWithClient,
  type CompletedFillDispatchKeys } from "./application-completed-fill-outbox.js"
import { matchesSubmitJobPayload } from "./application-submit-outbox-terminal-recovery.js"

const BATCH_LIMIT = 25
const HOLD_DELAY_MS = 2_147_000_000
const RUNNABLE_STATES = new Set(["waiting", "wait", "active", "prioritized"])
const OUTER_KEYS = "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,submitPayload,userId,workerTaskId"
const SUBMIT_KEYS = "applicationTaskId,applyUrl,constraintHash,fillTurnId,jobId,operation,personaId,receiptId,resumePath,sessionId,userId"
type SourceRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown; publishedAt: Date | string | null; attemptCount: number; lastError: string | null }>
type PublisherQueue = Pick<Queue<ApplyTaskPayload>, "add" | "getJob" | "isPaused" | "name">
const cursors = new WeakMap<Pool, string>()

/** Publishes a bounded page only when an explicitly composed private runtime enables it. */
export async function publishCompletedFillDispatchBatch(input: Readonly<{
  enabled: boolean; pool: Pool; queue: PublisherQueue; limit?: number
}>): Promise<number> {
  if (input.enabled !== true) return 0
  if (input.queue.name !== COMPLETED_FILL_DISPATCH_QUEUE_NAME) throw unavailable()
  const limit = input.limit ?? BATCH_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > BATCH_LIMIT) throw unavailable()
  let paused: boolean, rows: SourceRow[]
  try { paused = await input.queue.isPaused(); if (paused) return 0; rows = await selectPage(input.pool, limit) }
  catch { throw unavailable() }
  let published = 0, firstError = false
  for (const row of rows) {
    try { if (await publishOne(input.pool, input.queue, row)) published++ }
    catch { firstError = true }
  }
  if (firstError) throw unavailable()
  return published
}

async function selectPage(pool: Pool, limit: number): Promise<SourceRow[]> {
  const page = async (after?: string) => (await pool.query<SourceRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload",
      "publishedAt", "attemptCount", "lastError" FROM "agent_outbox" WHERE "topic" = $1
      AND ($2::text IS NULL OR "id" > $2::text) ORDER BY "id" ASC LIMIT $3`,
  [COMPLETED_FILL_DISPATCH_TOPIC, after ?? null, limit])).rows
  let cursor = cursors.get(pool), rows = await page(cursor)
  if (!rows.length && cursor !== undefined) { cursor = undefined; rows = await page() }
  if (rows.length) cursors.set(pool, rows[rows.length - 1]!.id)
  return rows
}

async function publishOne(pool: Pool, queue: PublisherQueue, scanned: SourceRow): Promise<boolean> {
  if (!validSource(scanned)) return false
  const target = parseTarget(scanned)
  if (!target) return false
  const scope: Readonly<ApplicationSubmissionStartScope> = Object.freeze({
    userId: target.userId, sessionId: target.sessionId, turnId: target.fillTurnId, fillTurnId: target.fillTurnId,
    applicationTaskId: target.applicationTaskId, jobId: target.jobId, approvalId: target.receiptId,
    constraintHash: target.constraintHash, workerTaskId: target.workerTaskId, executionId: randomUUID(),
  })
  const client = await pool.connect()
  let open = false, commitSent = false, discard = false, shouldPromote = false
  try {
    if ((await client.query("BEGIN")).command !== "BEGIN") { discard = true; throw unavailable() }
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    if ((await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)).kind !== "ready") return false
    const source = await lockSource(client, scanned.id)
    if (!source || !sameSource(source, scanned)) return false
    const selection = await readReviewedApplicationSubmitSelection(client, scope)
    if (selection.kind !== "selected") return false
    const [job, approval] = await Promise.all([
      client.query<{ url: unknown }>('SELECT "url" FROM "Job" WHERE "id" = $1 AND "userId" = $2', [scope.jobId, scope.userId]),
      client.query<{ resourceHash: unknown }>(`SELECT "resourceHash" FROM "agent_approvals" WHERE "id" = $1 AND "userId" = $2
        AND "sessionId" = $3 AND "turnId" = $4 AND "taskId" = $5 AND "jobId" = $6 AND "type" = 'submit_application'
        AND "status" = 'approved' AND "scopeHash" = $7 FOR UPDATE`,
      [scope.approvalId, scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId, scope.constraintHash]),
    ])
    const artifactHash = approval.rows[0]?.resourceHash
    if (job.rows.length !== 1 || approval.rows.length !== 1 || !validHash(artifactHash)
      || !matchesCompletedFillPrivateOutbox(sourceProjection(source), target, job.rows[0]?.url)) return false
    if (source.publishedAt === null && (source.attemptCount !== 0 || source.lastError !== null)) return false
    if (source.publishedAt !== null && (source.attemptCount !== 1 || source.lastError !== null)) return false
    const dispatchScope = { ...target, approvalId: target.receiptId, sourceTurnId: selection.sourceTurnId, artifactHash }
    const keys = completedFillDispatchKeys(dispatchScope, 1)
    if (!keys) return false
    const identity = dispatchIdentity(scope, selection.sourceTurnId, artifactHash, keys)
    if (source.publishedAt === null && !await stageCompletedFillDispatchWithClient(client, dispatchScope, 1)) return false
    const state = await readCompletedFillDispatchStateWithClient(client, identity)
    if (!state || state.sourcePublished !== (source.publishedAt !== null) || state.executionState !== "queued") return false
    if (state.dispatchState === "closed") return false
    if (state.dispatchState === "pending" && source.publishedAt === null) {
      const job = await ensureHeldJob(queue, target)
      if (!job) return false
      if (!await publishCompletedFillDispatchWithClient(client, identity)) throw unavailable()
      shouldPromote = true
    } else if (state.dispatchState === "published" && source.publishedAt !== null) {
      const job = await exactJob(queue, target)
      if (!job) return false
      const queueState = await job.getState()
      if (queueState !== "delayed" && !RUNNABLE_STATES.has(queueState)) return false
      shouldPromote = queueState === "delayed"
    } else return false
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") { discard = true; throw unavailable() }
    open = false
  } catch {
    if (open && !commitSent) {
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rollback || rollback.command !== "ROLLBACK"
      open = false
    } else if (commitSent) discard = true
    throw unavailable()
  } finally {
    let rollbackUnconfirmed = false
    if (open && !commitSent) {
      const rollback = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rollback || rollback.command !== "ROLLBACK"
      rollbackUnconfirmed = discard
      open = false
    }
    if (commitSent && open) { discard = true; open = false }
    client.release(discard || undefined)
    if (rollbackUnconfirmed) throw unavailable()
  }
  if (!shouldPromote) return false
  const job = await exactJob(queue, target)
  if (!job || !await promoteHeldJob(queue, job)) throw unavailable()
  return true
}

async function ensureHeldJob(queue: PublisherQueue, target: CompletedFillDispatchTarget): Promise<Job<ApplyTaskPayload> | null> {
  if (await queue.isPaused()) return null
  let job = await queue.getJob(target.workerTaskId)
  if (!job) {
    const added = await queue.add("apply", target.submitPayload, { jobId: target.workerTaskId, delay: HOLD_DELAY_MS,
      attempts: 1, removeOnComplete: false, removeOnFail: false })
    if (added.id !== target.workerTaskId) return null
    job = await queue.getJob(target.workerTaskId)
  }
  if (!job || !matchesJob(job, target) || await job.getState() !== "delayed") return null
  return job
}

async function exactJob(queue: PublisherQueue, target: CompletedFillDispatchTarget): Promise<Job<ApplyTaskPayload> | null> {
  const job = await queue.getJob(target.workerTaskId)
  return job && matchesJob(job, target) ? job : null
}
function matchesJob(job: Job<ApplyTaskPayload>, target: CompletedFillDispatchTarget): boolean {
  return job.id === target.workerTaskId && job.name === "apply" && matchesSubmitJobPayload(job.data, target)
}
async function promoteHeldJob(queue: PublisherQueue, job: Job<ApplyTaskPayload>): Promise<boolean> {
  if (await queue.isPaused()) return false
  try {
    const state = await job.getState()
    if (state !== "delayed") return RUNNABLE_STATES.has(state)
    await job.promote()
    return RUNNABLE_STATES.has(await job.getState())
  } catch {
    const state = await job.getState().catch(() => "unknown")
    return RUNNABLE_STATES.has(state)
  }
}

async function lockSource(client: PoolClient, id: string): Promise<SourceRow | null> {
  const result = await client.query<SourceRow>(`SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload", "publishedAt", "attemptCount", "lastError"
    FROM "agent_outbox" WHERE "id" = $1 AND "topic" = $2 FOR UPDATE`, [id, COMPLETED_FILL_DISPATCH_TOPIC])
  return result.rows.length === 1 ? result.rows[0]! : null
}
function dispatchIdentity(scope: Readonly<ApplicationSubmissionStartScope>, sourceTurnId: string, artifactHash: string,
  keys: CompletedFillDispatchKeys): CompletedFillDispatchIdentity {
  return { scope: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, fillTurnId: scope.fillTurnId,
    applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, approvalId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId },
  ledgerId: keys.ledgerId, outboxId: keys.outboxId, sourceTurnId, artifactHash, generation: 1,
  dispatchKey: keys.dispatchKey, queueJobId: keys.queueJobId, sourceOutboxId: keys.sourceOutboxId,
  sourceIdempotencyKey: keys.sourceIdempotencyKey }
}
function parseTarget(row: SourceRow): CompletedFillDispatchTarget | null {
  const outer = record(row.payload), submit = record(outer?.submitPayload)
  if (!outer || !submit || Object.keys(outer).sort().join(",") !== OUTER_KEYS || Object.keys(submit).sort().join(",") !== SUBMIT_KEYS) return null
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId } = outer
  if (!validId(applicationTaskId) || !validId(userId) || !validId(jobId) || !validId(sessionId)
    || !validId(fillTurnId) || !validId(receiptId) || !validId(workerTaskId) || !validHash(constraintHash)) return null
  const identity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash }
  if (!matchesApplyTaskSubmitPayload(submit, identity)) return null
  return Object.freeze({ ...identity, workerTaskId, submitPayload: submit as unknown as ApplyTaskSubmitPayload,
    dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC })
}
function sourceProjection(row: SourceRow) {
  return { id: row.id, topic: row.topic, aggregateId: row.aggregateId, idempotencyKey: row.idempotencyKey, payload: row.payload }
}
function sameSource(current: SourceRow, scanned: SourceRow): boolean {
  return current.id === scanned.id && current.topic === scanned.topic && current.aggregateId === scanned.aggregateId
    && current.idempotencyKey === scanned.idempotencyKey
}
function validSource(row: SourceRow): boolean {
  return row.topic === COMPLETED_FILL_DISPATCH_TOPIC && validId(row.id) && validId(row.aggregateId)
    && validId(row.idempotencyKey) && Number.isSafeInteger(row.attemptCount) && row.attemptCount >= 0
    && (row.publishedAt === null || row.publishedAt instanceof Date || typeof row.publishedAt === "string")
    && (row.lastError === null || typeof row.lastError === "string")
}
function record(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { return Object.getPrototypeOf(parsed) === Object.prototype || Object.getPrototypeOf(parsed) === null ? parsed as Record<string, unknown> : null } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value) }
function validHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }
function unavailable(): Error { return new Error("completed_fill_dispatch_unavailable") }
