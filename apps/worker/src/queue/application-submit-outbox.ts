import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Pool, PoolClient } from "pg"
import { matchesApplyTaskSubmitPayload, type ApplyTaskSubmitIdentity, type ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import { ApplicationSubmitFenceError, withExactAttemptFence, type ApplicationSubmitIdentity } from "./application-submit-fence.js"
import {
  ensureSubmitQueueJob, inspectSubmitDelivery, reconcileClaimedTerminalSubmit,
  resetExpiredSubmitAuthorization, validateCurrentSubmit, type SubmitOutboxIntent as Intent, type SubmitOutboxQueue as SubmitQueue,
} from "./application-submit-outbox-terminal-recovery.js"
import { settledFillResumeAttachment, type SettledFillResumeAttachment } from "./application-submit-settled-resume-attachment.js"
import { recoverSettledSubmitDispatchAck } from "./application-submit-settled-dispatch-ack.js"
import {
  markSubmitOutboxFailure, markSubmitOutboxPublished, readSubmitOutbox, requireApplicationSubmitOutboxOwnerScope, selectSubmitOutboxRows,
  submitOutboxTransaction, type ApplicationSubmitOutboxOwnerScope, type SubmitOutboxOwner, type SubmitOutboxRow as OutboxRow,
} from "./application-submit-outbox-owner-scope.js"

export { APPLICATION_SUBMIT_OUTBOX_TOPIC } from "./application-submit-outbox-owner-scope.js"
const DEFAULT_POLL_MS = 1_000
const MAX_BATCH_SIZE = 25
const TERMINAL_ERROR_PREFIX = "terminal:"
type ProcessOutcome = "published" | "recovered" | "terminalized" | "skipped"
type DrainMode = SettledFillResumeAttachment | ApplicationSubmitOutboxOwnerScope
type StartOptions = { pollMs?: number } & (
  { ownerScope?: undefined; drain?: (pool: Pool, queue: SubmitQueue) => Promise<number>; settledFillResumeAttachment?: SettledFillResumeAttachment }
  | { ownerScope: ApplicationSubmitOutboxOwnerScope; drain?: never; settledFillResumeAttachment?: never }
)

function record(value: unknown): Record<string, unknown> | null { const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null }
function nonEmptyString(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value === value.trim() }
function sameKeys(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).sort().join(",") === [...keys].sort().join(",") }
function dispatchIds(identity: Pick<ApplyTaskSubmitIdentity, "applicationTaskId" | "fillTurnId" | "receiptId">) { const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")
  return { workerTaskId: `apply-submit-${digest}`, idempotencyKey: `application-submit:${digest}`, outboxId: `application-submit-outbox-${digest}` }
}
function parseIntent(value: unknown): Intent | null {
  const row = record(value)
  if (!row || !sameKeys(row, ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "receiptId", "constraintHash", "workerTaskId", "submitPayload"])) return null
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId } = row
  if (!nonEmptyString(applicationTaskId) || !nonEmptyString(userId) || !nonEmptyString(jobId) ||
    !nonEmptyString(sessionId) || !nonEmptyString(fillTurnId) || !nonEmptyString(receiptId) ||
    !nonEmptyString(workerTaskId) || typeof constraintHash !== "string" || !/^[a-f0-9]{64}$/.test(constraintHash)) return null
  const identity: ApplyTaskSubmitIdentity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash }
  const submitPayload = record(row.submitPayload)
  if (!submitPayload || !matchesApplyTaskSubmitPayload(submitPayload, identity)) return null
  const expectedKeys = ["applicationTaskId", "jobId", "userId", "applyUrl", "personaId", "resumePath", "operation", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
  if (submitPayload.coverLetterPath !== undefined) expectedKeys.push("coverLetterPath")
  if (submitPayload.dryRun !== undefined) expectedKeys.push("dryRun")
  if (!sameKeys(submitPayload, expectedKeys)) return null
  if (workerTaskId !== dispatchIds(identity).workerTaskId) return null
  return { ...identity, workerTaskId, submitPayload: submitPayload as ApplyTaskSubmitPayload }
}
function asAttempt(intent: Intent): ApplicationSubmitIdentity {
  return { applicationTaskId: intent.applicationTaskId, userId: intent.userId, jobId: intent.jobId,
    sessionId: intent.sessionId, fillTurnId: intent.fillTurnId, approvalId: intent.receiptId, constraintHash: intent.constraintHash }
}
function matchesOutboxRow(row: OutboxRow, intent: Intent): boolean {
  const keys = dispatchIds(intent)
  return row.id === keys.outboxId && row.aggregateId === intent.sessionId && row.idempotencyKey === keys.idempotencyKey
}
async function markTerminal(client: PoolClient, row: OutboxRow, reason: string, queue: SubmitQueue, candidate: string | Intent | undefined, published: boolean, owner?: SubmitOutboxOwner): Promise<boolean> {
  if (owner) {
    if (typeof candidate !== "object") return false
    const delivery = await inspectSubmitDelivery(queue, candidate, true)
    if (delivery !== "terminal" && delivery !== "absent") return false
    if (await (await queue.client).get(queue.toKey(`${candidate.workerTaskId}:lock`)) !== null) return false
  } else {
    if (await queue.isPaused()) return false
    if (typeof candidate === "string" && candidate) {
      const [job, lock] = await Promise.all([queue.getJob(candidate), (async () => (await queue.client).get(queue.toKey(`${candidate}:lock`)))()])
      if (lock !== null || (job?.id === candidate && await job.getState() === "active")) return false
    }
  }
  return markSubmitOutboxFailure(client, row, `${TERMINAL_ERROR_PREFIX}${reason}`, published, owner)
}
function stableJobId(value: unknown): string | undefined {
  const row = record(value)
  if (!row) return undefined
  const { applicationTaskId, fillTurnId, receiptId } = row
  if (nonEmptyString(applicationTaskId) && nonEmptyString(fillTurnId) && nonEmptyString(receiptId)) return dispatchIds({ applicationTaskId, fillTurnId, receiptId }).workerTaskId
  return nonEmptyString(row.workerTaskId) ? row.workerTaskId : undefined
}
async function terminalizeClaimed(
  pool: Pool, queue: SubmitQueue, id: string, intent: Intent, reason: string, published: boolean, owner?: SubmitOutboxOwner,
): Promise<ProcessOutcome> {
  return submitOutboxTransaction(pool, async client => {
    const finish = async (): Promise<ProcessOutcome> => {
      const row = await readSubmitOutbox(client, id, published, true, owner)
      const current = row && parseIntent(row.payload)
      if (!row || !current || current.workerTaskId !== intent.workerTaskId || current.receiptId !== intent.receiptId) return "skipped"
      if (owner && (!matchesOutboxRow(row, current) || !isDeepStrictEqual(current, intent))) return "skipped"
      return await markTerminal(client, row, reason, queue, owner ? current : intent.workerTaskId, published, owner) ? "terminalized" : "skipped"
    }
    if (!owner) return finish()
    const fenced = await withExactAttemptFence(client, asAttempt(intent), finish)
    return fenced.kind === "current" ? fenced.value : "skipped"
  }, owner)
}
async function processRow(
  pool: Pool, queue: SubmitQueue, id: string, published: boolean, attachment?: SettledFillResumeAttachment, owner?: SubmitOutboxOwner,
): Promise<ProcessOutcome> {
  let scanned: OutboxRow | undefined
  let terminalCleanup: { intent: Intent; reason: string } | undefined
  let recoveringSettledAck = false
  try {
    const outcome = await submitOutboxTransaction(pool, async client => {
      const row = await readSubmitOutbox(client, id, published, false, owner)
      if (!row) return "skipped"
      if (!owner) scanned = row
      const intent = parseIntent(row.payload)
      if (!intent || !matchesOutboxRow(row, intent) || (owner && intent.userId !== owner.userId)) {
        if (owner) return "skipped"
        const current = await readSubmitOutbox(client, id, published, true)
        if (current && await markTerminal(client, current, intent ? "outbox_identity_mismatch" : "invalid_intent_payload",
          queue, stableJobId(current.payload), published)) return "terminalized"
        return "skipped"
      }
      scanned = row
      if (!owner) await client.query("SELECT set_config($1, $2, true)", ["app.user_id", intent.userId])
      let fenced
      try {
        fenced = await withExactAttemptFence(client, asAttempt(intent), async () => {
          const row = await readSubmitOutbox(client, id, published, true, owner)
          if (!row) return "skipped" as const
          const currentIntent = parseIntent(row.payload)
          if (owner && (!currentIntent || !matchesOutboxRow(row, currentIntent) || !isDeepStrictEqual(currentIntent, intent)))
            return "skipped" as const
          if (!currentIntent || currentIntent.workerTaskId !== intent.workerTaskId || currentIntent.receiptId !== intent.receiptId ||
            currentIntent.fillTurnId !== intent.fillTurnId || currentIntent.applicationTaskId !== intent.applicationTaskId ||
            row.aggregateId !== intent.sessionId || row.idempotencyKey !== dispatchIds(intent).idempotencyKey) {
            const terminalized = await markTerminal(client, row, "outbox_identity_changed", queue, stableJobId(row.payload), published)
            return terminalized ? "terminalized" as const : "skipped" as const
          }
          const queueMismatch = async (): Promise<ProcessOutcome> =>
            !owner && await markTerminal(client, row, "queue_job_identity_mismatch", queue, currentIntent.workerTaskId, published) ? "terminalized" : "skipped"
          const reason = !matchesOutboxRow(row, currentIntent) ? "outbox_identity_mismatch"
            : await validateCurrentSubmit(client, currentIntent)
          if (reason === "claimed_delivery_recovery") {
            const delivery = await inspectSubmitDelivery(queue, currentIntent, true)
            if (delivery === "terminal" || delivery === "absent") terminalCleanup = { intent: currentIntent, reason: "terminal_submit_reconciled" }
            if (delivery === "mismatch") return queueMismatch()
            return "skipped" as const
          }
          if (reason === "approval_expired") {
            const delivery = await inspectSubmitDelivery(queue, currentIntent, true)
            if (delivery === "mismatch") return queueMismatch()
            if (delivery !== "absent" && delivery !== "terminal") return "skipped" as const
            await resetExpiredSubmitAuthorization(client, currentIntent)
            terminalCleanup = { intent: currentIntent, reason }
            return "skipped" as const
          }
          if (reason) {
            if (reason === "attempt_already_claimed_or_terminal") {
              if (owner && !published) {
                recoveringSettledAck = true
                return await recoverSettledSubmitDispatchAck(client, queue, row, currentIntent, owner) ? "recovered" as const : "skipped" as const
              }
              terminalCleanup = { intent: currentIntent, reason }
              return "skipped" as const
            }
            if (owner && (reason === "worker_task_id_mismatch" || reason === "application_task_scope_mismatch")) return "skipped" as const
            const terminalized = await markTerminal(client, row, reason, queue, owner ? currentIntent : currentIntent.workerTaskId, published, owner)
            return terminalized ? "terminalized" as const : "skipped" as const
          }
          const confirmation = await ensureSubmitQueueJob(queue, currentIntent)
          if (confirmation === "mismatch") return queueMismatch()
          if (confirmation === "deferred") return "skipped" as const
          if (!published) await markSubmitOutboxPublished(client, row, owner)
          return published ? "recovered" as const : "published" as const
        })
      } catch (error: unknown) {
        if (!(error instanceof ApplicationSubmitFenceError)) throw error
        if (owner) return "skipped"
        const row = await readSubmitOutbox(client, id, published, true)
        if (row && await markTerminal(client, row, error.code, queue, stableJobId(row.payload), published)) return "terminalized"
        return "skipped"
      }
      if (fenced.kind === "superseded") {
        if (owner) return "skipped"
        const row = await readSubmitOutbox(client, id, published, true)
        if (row && await markTerminal(client, row, "attempt_superseded", queue, stableJobId(row.payload), published)) return "terminalized"
        return "skipped"
      }
      return fenced.value
    }, owner)
    if (!terminalCleanup) return outcome
    const { intent: terminalIntent, reason } = terminalCleanup
    const recovery = await reconcileClaimedTerminalSubmit(pool, queue, terminalIntent, attachment)
    if (recovery === "mismatch") return owner ? "skipped"
      : terminalizeClaimed(pool, queue, id, terminalIntent, "queue_job_identity_mismatch", published)
    if (recovery !== "reconciled") return "skipped"
    return terminalizeClaimed(pool, queue, id, terminalIntent, reason, published, owner)
  } catch (error: unknown) {
    if (scanned && !published && !recoveringSettledAck) await submitOutboxTransaction(pool, client =>
      markSubmitOutboxFailure(client, scanned!, "queue_delivery_or_ack_failed", false, owner, true), owner).catch(() => undefined)
    throw error
  }
}
export async function drainApplicationSubmitOutbox(
  pool: Pool, queue: SubmitQueue, limit = MAX_BATCH_SIZE, mode?: DrainMode,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Application submit outbox batch size must be positive")
  const takeOwner = mode === undefined || mode === settledFillResumeAttachment ? undefined : requireApplicationSubmitOutboxOwnerScope(pool, mode)
  if (await queue.isPaused()) return 0
  const owner = takeOwner?.()
  const attachment = owner || mode === settledFillResumeAttachment ? settledFillResumeAttachment : undefined
  const bounded = Math.min(limit, MAX_BATCH_SIZE)
  let firstError: unknown
  const select = async (published: boolean) => {
    try { return await selectSubmitOutboxRows(pool, bounded, published, owner) }
    catch (error: unknown) {
      if (!owner) throw error
      firstError ??= error
      return []
    }
  }
  const rows = await select(false), publishedRows = await select(true)
  let recoveredCount = 0
  for (const [batch, isPublished] of [[rows, false], [publishedRows, true]] as const) for (const row of batch) {
    try { const outcome = await processRow(pool, queue, row.id, isPublished, attachment, owner); if (outcome === "published" || outcome === "recovered") recoveredCount++ }
    catch (error: unknown) { firstError ??= error }
  }
  if (firstError) throw firstError
  return recoveredCount
}
export function startApplicationSubmitOutboxPublisher(pool: Pool, queue: SubmitQueue, options: StartOptions = {}) {
  const configured = Number(options.pollMs ?? process.env.APPLICATION_SUBMIT_OUTBOX_POLL_MS ?? DEFAULT_POLL_MS)
  const pollMs = Number.isInteger(configured) && configured >= 250 && configured <= 30_000 ? configured : DEFAULT_POLL_MS
  const { drain, settledFillResumeAttachment: attachment, ownerScope } = options
  if (ownerScope !== undefined) {
    if (drain !== undefined || attachment !== undefined) throw new Error("application_submit_outbox_owner_scope_options_invalid")
    requireApplicationSubmitOutboxOwnerScope(pool, ownerScope)
  }
  let closed = false
  let inFlight: Promise<void> | null = null
  const run = () => {
    if (closed || inFlight) return
    const current = (drain ? drain(pool, queue) : drainApplicationSubmitOutbox(pool, queue, MAX_BATCH_SIZE, ownerScope ?? attachment))
      .catch(error => {
        if (ownerScope !== undefined) console.error("[application-submit-outbox] owner-scoped drain failed")
        else console.error("[application-submit-outbox] drain failed:", error)
      })
      .then(() => undefined).finally(() => { if (inFlight === current) inFlight = null })
    inFlight = current
  }
  const timer = setInterval(run, pollMs)
  timer.unref?.()
  run()
  return { async close() { closed = true; clearInterval(timer); await inFlight } }
}
