import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type { Pool, PoolClient } from "pg"
import { getPool } from "../db/apply-results.js"
import { isUserActive, type ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { completedFillDispatchTopic, COMPLETED_FILL_DISPATCH_TOPIC, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import { inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { readCompletedFillSubmitReservationScope, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { checkRateLimit } from "../rate-limit.js"
import { matchesSubmitJobPayload } from "./application-submit-outbox-terminal-recovery.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"
import { claimCompletedFillSubmission, consumeConfirmedCompletedFillClaimFailure, matchesCompletedFillDelivery } from "./application-completed-fill-claim.js"

const admissionBrand: unique symbol = Symbol("completedFillAdmission")
export type CompletedFillAdmission = Readonly<{ [admissionBrand]: true }>
const handoffBrand: unique symbol = Symbol("completedFillClaimHandoff")
export type CompletedFillClaimHandoff = Readonly<{ [handoffBrand]: true }>
type ClaimHandoff = { job: Job<ApplyTaskPayload>; isQueuePaused: () => Promise<boolean>; target: CompletedFillDispatchTarget;
  scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding; pool: Pool; current: () => boolean;
  attachStop: (stop: () => void) => boolean; stop?: () => void; active: boolean; consumed: boolean }
const handoffs = new WeakMap<CompletedFillClaimHandoff, ClaimHandoff>()
const activeLeases = new WeakMap<Job<ApplyTaskPayload>, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; renew: () => Promise<boolean> }>>()
const COMPLETED_FILL_LOCK_RENEW_MS = 30_000

/** Renew only the original live BullMQ Job and exact private execution. */
export async function renewCompletedFillJobLease(job: Job<ApplyTaskPayload>, scope: Readonly<ApplicationSubmissionStartScope>): Promise<boolean> {
  try {
    const lease = activeLeases.get(job)
    return !!lease && Object.keys(lease.scope).every(key => lease.scope[key as keyof ApplicationSubmissionStartScope] === scope[key as keyof ApplicationSubmissionStartScope])
      && await lease.renew()
  } catch { return false }
}
const claimedFailures = new WeakMap<Error, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }>>()
/** Recover only process-private, confirmed claim authority; no identifiers are attached to the error. */
export function consumeCompletedFillClaimFailure(error: unknown): Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }> | null {
  if (!(error instanceof Error)) return null
  const authority = claimedFailures.get(error)
  claimedFailures.delete(error)
  return authority ?? null
}
function claimedFailure(scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding, message: string): UnrecoverableError {
  const error = new UnrecoverableError(message)
  claimedFailures.set(error, Object.freeze({ scope, binding }))
  return error
}
export function consumeCompletedFillClaimHandoff(handoff: CompletedFillClaimHandoff): Readonly<Omit<ClaimHandoff, "active" | "consumed" | "stop">> | null {
  const record = handoffs.get(handoff)
  if (!record || !record.active || record.consumed) return null
  record.consumed = true
  const { job, isQueuePaused, target, scope, binding, pool, current, attachStop } = record
  return Object.freeze({ job, isQueuePaused, target, scope, binding, pool, current, attachStop })
}
type ReadyHandler = (scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding, handoff: CompletedFillClaimHandoff) => Promise<void>
type AdmissionBinding = {
  readonly target: CompletedFillDispatchTarget
  readonly pool?: Pool
  readonly onReady: ReadyHandler
  handedOff: boolean
  revoked: boolean
  activeHandoff?: ClaimHandoff
}
const bindings = new WeakMap<CompletedFillAdmission, AdmissionBinding>()

/** The dedicated fixture binds one persisted submit intent and a handler that owns later phases. */
export function createCompletedFillAdmission(input: Readonly<{
  target: CompletedFillDispatchTarget
  pool?: Pool
  onReady: ReadyHandler
}>): CompletedFillAdmission {
  const { target, pool, onReady } = input
  const topic = completedFillDispatchTopic(target)
  if (!topic || (topic === COMPLETED_FILL_DISPATCH_TOPIC && !pool)) throw unavailable()
  const admission: CompletedFillAdmission = Object.freeze({ [admissionBrand]: true })
  bindings.set(admission, {
    target: Object.freeze({ ...target, submitPayload: Object.freeze({ ...target?.submitPayload }) }),
    pool, onReady,
    handedOff: false, revoked: false,
  })
  return admission
}

/** Revocation prevents a previously created processor from handing off the selected job. */
export function revokeCompletedFillAdmission(admission: CompletedFillAdmission): void {
  const binding = bindings.get(admission)
  if (binding) { binding.revoked = true; try { binding.activeHandoff?.stop?.() } catch { /* Remains revoked. */ } }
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
      const pool = binding.pool ?? getPool()
      if (await isQueuePaused() || !await isUserActive(pool, scope.userId)
        || !(await evaluateUnattendedApplyControl(pool, target.submitPayload.applyUrl, scope.userId)).allowed) {
        throw unavailable()
      }
      const privateDispatch = completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC
      const observed = await observeBoundReadiness(pool, scope, target, privateDispatch)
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
    const leaseCurrent = () => !binding.revoked && !signal?.aborted && job.id === target.workerTaskId
      && matchesSubmitJobPayload(job.data, target) && typeof token === "string" && !!token.trim() && token !== "0" && job.token === token
    const renewLease = async () => {
      try { return leaseCurrent() && await job.extendLock(token!, COMPLETED_FILL_LOCK_RENEW_MS) === 1 && leaseCurrent() }
      catch { return false }
    }
    let reservationBinding: CompletedFillSubmitReservationBinding
    try {
      const privateDispatch = completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC
      reservationBinding = privateDispatch
        ? await claimCompletedFillSubmission(binding.pool ?? getPool(), scope, target, renewLease, token)
        : await claimCompletedFillSubmission(binding.pool ?? getPool(), scope, target, renewLease)
    } catch (error: unknown) {
      const confirmed = consumeConfirmedCompletedFillClaimFailure(error)
      const bound = confirmed && readCompletedFillSubmitReservationScope(confirmed.binding, scope)
      if (confirmed && bound && readCompletedFillSubmitReservationScope(confirmed.binding, confirmed.scope) === bound
        && [scope, confirmed.scope].every(value => value.turnId === bound.turnId && value.workerTaskId === bound.workerTaskId
          && value.executionId === bound.executionId)) throw claimedFailure(scope, confirmed.binding, "completed_fill_admission_unavailable")
      throw unavailable()
    }
    if (!await renewLease()) {
      throw claimedFailure(scope, reservationBinding, "completed_fill_admission_unavailable")
    }
    const handoff: CompletedFillClaimHandoff = Object.freeze({ [handoffBrand]: true })
    const record: ClaimHandoff = { job, isQueuePaused, target, scope, binding: reservationBinding, pool: binding.pool ?? getPool(), active: true, consumed: false,
      current: () => record.active && !binding.revoked && !signal?.aborted && job.id === target.workerTaskId && matchesSubmitJobPayload(job.data, target),
      attachStop: stop => { if (!record.current() || record.stop) return false; record.stop = stop; return true } }
    binding.activeHandoff = record
    activeLeases.set(job, Object.freeze({ scope, renew: () => record.current() ? renewLease() : Promise.resolve(false) }))
    handoffs.set(handoff, record)
    const stop = () => { try { record.stop?.() } catch { /* The private lane remains closed. */ } }
    signal?.addEventListener("abort", stop, { once: true })
    if (signal?.aborted) stop()
    try {
      await onReady(scope, reservationBinding, handoff)
    } catch {
      throw claimedFailure(scope, reservationBinding, "completed_fill_handoff_failed")
    } finally { record.active = false; activeLeases.delete(job); stop(); signal?.removeEventListener("abort", stop); binding.activeHandoff = undefined }
  }
}

function buildScope(target: CompletedFillDispatchTarget, job: Job<ApplyTaskPayload>): Readonly<ApplicationSubmissionStartScope> | null {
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
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget, privateDispatch: boolean,
): Promise<"ready" | "not_ready" | "unavailable"> {
  const client = await pool.connect()
  let open = false, beginSent = false, commitSent = false, discard = false
  try {
    beginSent = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw unavailable()
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const observation = privateDispatch
      ? await inspectQueuedReviewedSubmissionReadiness(pool, client as PoolClient, scope, { privateDispatch: true })
      : await inspectQueuedReviewedSubmissionReadiness(pool, client as PoolClient, scope)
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
