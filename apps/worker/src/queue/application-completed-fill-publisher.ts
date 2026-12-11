import { randomUUID } from "node:crypto"
import type { Job, Queue } from "bullmq"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload, type ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import { readCompletedFillDispatchStateWithClient, publishCompletedFillDispatchWithClient, type CompletedFillDispatchIdentity } from "../db/application-completed-fill-execution-ledger.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js"
import { inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { COMPLETED_FILL_DISPATCH_QUEUE_NAME, completedFillDispatchKeys, stageCompletedFillDispatchWithClient,
  type CompletedFillDispatchKeys } from "./application-completed-fill-outbox.js"
import { matchesSubmitJobPayload } from "./application-submit-outbox-terminal-recovery.js"

const BATCH_LIMIT = 25
const HOLD_DELAY_MS = 2_147_000_000
const RUNNABLE_STATES = new Set(["waiting", "wait", "active", "prioritized"])
type SourceCandidate = Readonly<{ id: string; userId: string }>
type SourceRow = Readonly<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; userId: string;
  sessionId: string; fillTurnId: string; applicationTaskId: string; jobId: string; receiptId: string;
  constraintHash: string; workerTaskId: string; publishedAt: Date | string | null; attemptCount: number }>
type SourceIdentity = Pick<SourceRow, "applicationTaskId" | "userId" | "jobId" | "sessionId" | "fillTurnId"
  | "receiptId" | "constraintHash" | "workerTaskId">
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
  let paused: boolean, rows: SourceCandidate[]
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

/** Starts only when a caller explicitly composes the isolated private publisher. */
export function startCompletedFillDispatchPublisher(pool: Pool, queue: PublisherQueue, options: Readonly<{ enabled: boolean; pollMs?: number; onError?: () => void }>) {
  if (options.enabled !== true) return { async close() {} }
  const configured = Number(options.pollMs ?? 250), pollMs = Number.isInteger(configured) && configured >= 250 && configured <= 30_000 ? configured : 250
  let closed = false, inFlight: Promise<void> | null = null
  const run = () => { if (closed || inFlight) return; const current = publishCompletedFillDispatchBatch({ enabled: true, pool, queue })
    .then(() => undefined, () => { try { options.onError?.() } catch { /* Diagnostics cannot alter publication. */ } })
    .finally(() => { if (inFlight === current) inFlight = null }); inFlight = current }
  const timer = setInterval(run, pollMs); timer.unref?.(); run()
  return { async close() { closed = true; clearInterval(timer); await inFlight } }
}

async function selectPage(pool: Pool, limit: number): Promise<SourceCandidate[]> {
  const page = async (after?: string) => (await pool.query<SourceCandidate>(`SELECT "id", "userId"
    FROM public.completed_fill_execution_private_source_page_v1($1::text, $2::integer)`,
  [after ?? null, limit])).rows
  let cursor = cursors.get(pool), rows = await page(cursor)
  if (!rows.length && cursor !== undefined) { cursor = undefined; rows = await page() }
  if (rows.length) cursors.set(pool, rows[rows.length - 1]!.id)
  return rows
}

async function publishOne(pool: Pool, queue: PublisherQueue, scanned: SourceCandidate): Promise<boolean> {
  if (!validCandidate(scanned)) return false
  const client = await pool.connect()
  let open = false, commitSent = false, discard = false, shouldPromote = false
  let promoteTarget: CompletedFillDispatchTarget | null = null
  try {
    if ((await client.query("BEGIN")).command !== "BEGIN") { discard = true; throw unavailable() }
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scanned.userId])
    const source = await lockSource(client, scanned.id, scanned.userId)
    if (!source || !validSource(source) || source.id !== scanned.id || source.userId !== scanned.userId) return false
    const sourceIdentity = parseIdentity(source)
    if (!sourceIdentity) return false
    const scope: Readonly<ApplicationSubmissionStartScope> = Object.freeze({
      userId: sourceIdentity.userId, sessionId: sourceIdentity.sessionId, turnId: sourceIdentity.fillTurnId,
      fillTurnId: sourceIdentity.fillTurnId, applicationTaskId: sourceIdentity.applicationTaskId,
      jobId: sourceIdentity.jobId, approvalId: sourceIdentity.receiptId, constraintHash: sourceIdentity.constraintHash,
      workerTaskId: sourceIdentity.workerTaskId, executionId: randomUUID(),
    })
    if ((await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)).kind !== "ready") return false
    const selection = await readReviewedApplicationSubmitSelection(client, scope)
    if (selection.kind !== "selected") return false
    const job = await client.query<{ url: unknown }>('SELECT "url" FROM "Job" WHERE "id" = $1 AND "userId" = $2 FOR SHARE', [scope.jobId, scope.userId])
    if (job.rows.length !== 1) return false
    const approval = await client.query<{ resourceHash: unknown }>(`SELECT "resourceHash" FROM "agent_approvals" WHERE "id" = $1 AND "userId" = $2
      AND "sessionId" = $3 AND "turnId" = $4 AND "taskId" = $5 AND "jobId" = $6 AND "type" = 'submit_application'
      AND "status" = 'approved' AND "scopeHash" = $7 FOR UPDATE`,
    [scope.approvalId, scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId, scope.constraintHash])
    const artifactHash = approval.rows[0]?.resourceHash
    const target = parseTarget(sourceIdentity, job.rows[0]?.url)
    // Re-run the closed source predicate after the current Job row is locked. The first
    // definer read proves the candidate; this one closes a Job.url change between reads.
    const currentSource = await lockSource(client, source.id, source.userId)
    if (!sameSource(source, currentSource) || approval.rows.length !== 1 || !validHash(artifactHash) || !target) return false
    promoteTarget = target
    if (source.publishedAt === null && source.attemptCount !== 0) return false
    if (source.publishedAt !== null && source.attemptCount !== 1) return false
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
  if (!promoteTarget) throw unavailable()
  const job = await exactJob(queue, promoteTarget)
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

async function lockSource(client: PoolClient, id: string, userId: string): Promise<SourceRow | null> {
  const result = await client.query<SourceRow>(`SELECT * FROM public.completed_fill_execution_private_source_lock_v1($1::text, $2::text)`, [id, userId])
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
function parseIdentity(row: SourceRow): SourceIdentity | null {
  const identity = { applicationTaskId: row.applicationTaskId, userId: row.userId, jobId: row.jobId,
    sessionId: row.sessionId, fillTurnId: row.fillTurnId, receiptId: row.receiptId, constraintHash: row.constraintHash,
    workerTaskId: row.workerTaskId }
  return Object.values(identity).every(validId) && validHash(identity.constraintHash) ? identity : null
}
function parseTarget(identity: SourceIdentity, applyUrl: unknown): CompletedFillDispatchTarget | null {
  const submit: ApplyTaskSubmitPayload = { applicationTaskId: identity.applicationTaskId, userId: identity.userId,
    jobId: identity.jobId, sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.receiptId,
    constraintHash: identity.constraintHash, operation: "submit", applyUrl: typeof applyUrl === "string" ? applyUrl : "",
    personaId: "server-side", resumePath: "" }
  if (!matchesApplyTaskSubmitPayload(submit, identity)) return null
  return Object.freeze({ ...identity, submitPayload: submit, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC })
}
function sameSource(before: SourceRow, after: SourceRow | null): boolean {
  return !!after && before.id === after.id && before.topic === after.topic && before.aggregateId === after.aggregateId
    && before.idempotencyKey === after.idempotencyKey && before.userId === after.userId && before.sessionId === after.sessionId
    && before.fillTurnId === after.fillTurnId && before.applicationTaskId === after.applicationTaskId
    && before.jobId === after.jobId && before.receiptId === after.receiptId && before.constraintHash === after.constraintHash
    && before.workerTaskId === after.workerTaskId && before.attemptCount === after.attemptCount
    && new Date(before.publishedAt ?? 0).getTime() === new Date(after.publishedAt ?? 0).getTime()
}
function validCandidate(row: SourceCandidate): boolean { return validId(row.id) && validId(row.userId) }
function validSource(row: SourceRow): boolean {
  return row.topic === COMPLETED_FILL_DISPATCH_TOPIC && validId(row.id) && validId(row.aggregateId)
    && validId(row.idempotencyKey) && row.aggregateId === row.sessionId && row.idempotencyKey === row.workerTaskId.replace("apply-submit-", "application-submit:")
    && row.id === row.workerTaskId.replace("apply-submit-", "application-submit-outbox-")
    && Number.isSafeInteger(row.attemptCount) && row.attemptCount >= 0
    && (row.publishedAt === null || row.publishedAt instanceof Date || typeof row.publishedAt === "string")
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value) }
function validHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) }
function unavailable(): Error { return new Error("completed_fill_dispatch_unavailable") }
