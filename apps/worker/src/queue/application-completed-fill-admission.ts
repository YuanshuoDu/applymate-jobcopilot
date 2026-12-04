import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type { Pool, PoolClient } from "pg"
import { getPool } from "../db/apply-results.js"
import { isUserActive, type ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import type { CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { checkRateLimit } from "../rate-limit.js"
import { matchesSubmitJobPayload, type SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"
import { claimCompletedFillSubmission, matchesCompletedFillDelivery } from "./application-completed-fill-claim.js"

const admissionBrand: unique symbol = Symbol("completedFillAdmission")
export type CompletedFillAdmission = Readonly<{ [admissionBrand]: true }>
type ReadyHandler = (scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding) => Promise<void>
type AdmissionBinding = {
  readonly target: SubmitOutboxIntent
  readonly onReady: ReadyHandler
  handedOff: boolean
  revoked: boolean
}
const bindings = new WeakMap<CompletedFillAdmission, AdmissionBinding>()

/** The dedicated fixture binds one persisted submit intent and a handler that owns later phases. */
export function createCompletedFillAdmission(input: Readonly<{
  target: SubmitOutboxIntent
  onReady: ReadyHandler
}>): CompletedFillAdmission {
  const { target, onReady } = input
  const admission: CompletedFillAdmission = Object.freeze({ [admissionBrand]: true })
  bindings.set(admission, {
    target: Object.freeze({ ...target, submitPayload: Object.freeze({ ...target?.submitPayload }) }),
    onReady,
    handedOff: false, revoked: false,
  })
  return admission
}

/** Revocation prevents a previously created processor from handing off the selected job. */
export function revokeCompletedFillAdmission(admission: CompletedFillAdmission): void {
  const binding = bindings.get(admission)
  if (binding) binding.revoked = true
}

function unavailable(): UnrecoverableError {
  return new UnrecoverableError("completed_fill_admission_unavailable")
}

/** A configured Worker processes only its bound attempt. */
export function createCompletedFillJobProcessor(admission: CompletedFillAdmission, isQueuePaused: () => Promise<boolean>) {
  const binding = bindings.get(admission)
  return async (job: Job<ApplyTaskPayload>, token?: string, signal?: AbortSignal): Promise<void> => {
    if (!binding || binding.revoked || binding.handedOff || typeof binding.onReady !== "function" || signal?.aborted) throw unavailable()
    const { target, onReady } = binding
    let scope: Readonly<ApplicationSubmissionStartScope> | null
    try { scope = buildScope(target, job) } catch { throw unavailable() }
    if (!scope) throw unavailable()

    let readiness: "ready" | "not_ready"
    try {
      const pool = getPool()
      if (await isQueuePaused() || !await isUserActive(pool, scope.userId)
        || !(await evaluateUnattendedApplyControl(pool, target.submitPayload.applyUrl, scope.userId)).allowed) {
        throw unavailable()
      }
      const observed = await observeBoundReadiness(pool, scope, target)
      if (observed !== "ready" && observed !== "not_ready") throw unavailable()
      readiness = observed
    } catch {
      throw unavailable()
    }

    if (binding.revoked || signal?.aborted || job.id !== target.workerTaskId || !matchesSubmitJobPayload(job.data, target)) throw unavailable()
    if (readiness === "not_ready") return deferUnfinishedJob(job, token)
    try {
      const domain = new URL(target.submitPayload.applyUrl).hostname.replace(/^www\./, "")
      if (!(await checkRateLimit(scope.userId, domain)).allowed || binding.revoked || binding.handedOff || signal?.aborted
        || job.id !== target.workerTaskId || !matchesSubmitJobPayload(job.data, target)) throw unavailable()
    } catch {
      throw unavailable()
    }

    binding.handedOff = true
    let reservationBinding: CompletedFillSubmitReservationBinding
    try {
      reservationBinding = await claimCompletedFillSubmission(getPool(), scope, target, () => !binding.revoked && !signal?.aborted
        && job.id === target.workerTaskId && matchesSubmitJobPayload(job.data, target))
    } catch { throw unavailable() }
    if (binding.revoked || signal?.aborted || job.id !== target.workerTaskId || !matchesSubmitJobPayload(job.data, target)) throw unavailable()
    try {
      await onReady(scope, reservationBinding)
    } catch {
      throw new UnrecoverableError("completed_fill_handoff_failed")
    }
  }
}

function buildScope(target: SubmitOutboxIntent, job: Job<ApplyTaskPayload>): Readonly<ApplicationSubmissionStartScope> | null {
  const { workerTaskId, submitPayload, applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash } = target
  if (typeof workerTaskId !== "string" || !workerTaskId.trim() || workerTaskId !== job.id
    || !/^[a-f0-9]{64}$/.test(constraintHash) || !matchesApplyTaskSubmitPayload(submitPayload, target)
    || submitPayload.dryRun === true || !matchesSubmitJobPayload(job.data, target)) return null

  try {
    const destination = new URL(submitPayload.applyUrl)
    if (destination.protocol !== "https:" || destination.username || destination.password) return null
  } catch {
    return null
  }
  return Object.freeze({ applicationTaskId, userId, jobId, sessionId, fillTurnId, approvalId: receiptId,
    constraintHash, workerTaskId, executionId: randomUUID(), turnId: fillTurnId })
}

async function observeBoundReadiness(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, target: SubmitOutboxIntent,
): Promise<"ready" | "not_ready" | "unavailable"> {
  const client = await pool.connect()
  let open = false, beginSent = false, commitSent = false, discard = false
  try {
    beginSent = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw unavailable()
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const observation = await inspectQueuedReviewedSubmissionReadiness(pool, client as PoolClient, scope)
    if (observation.kind !== "ready" && observation.kind !== "not_ready") throw unavailable()
    // The readiness reader checks intent identity and material. Bind the full delivery and destination under its locks.
    if (!await matchesCompletedFillDelivery(client, scope, target)) throw unavailable()
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw unavailable()
    open = false
    return observation.kind
  } catch (error: unknown) {
    if (open && !commitSent) {
      const rolledBack = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if (commitSent || (beginSent && !open)) discard = true
    throw error
  } finally { client.release(discard || undefined) }
}

async function deferUnfinishedJob(job: Job<ApplyTaskPayload>, token: string | undefined): Promise<never> {
  const { attempts, backoff } = job.opts ?? {}
  const delay = typeof backoff === "number" ? backoff : backoff?.delay
  const { attemptsStarted, attemptsMade } = job
  if (typeof token !== "string" || !token.trim() || token === "0" || token !== job.token
    || typeof attempts !== "number" || !Number.isSafeInteger(attempts)
    || !Number.isSafeInteger(attemptsStarted) || !Number.isSafeInteger(attemptsMade) || attemptsMade < 0
    // A successful explicit delay does not increment attemptsMade.
    || attemptsStarted <= attemptsMade || attemptsStarted >= attempts
    || typeof delay !== "number" || !Number.isSafeInteger(delay) || delay <= 0) throw unavailable()

  const moveAt = Date.now() + delay
  if (!Number.isSafeInteger(moveAt)) throw unavailable()
  try {
    // BullMQ verifies this token against the current lock on the same job.
    await job.moveToDelayed(moveAt, token)
  } catch {
    throw unavailable()
  }
  throw new DelayedError()
}
