import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type { Pool, PoolClient } from "pg"
import { getPool } from "../db/apply-results.js"
import { isUserActive, type ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, completedFillDispatchTopic, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import type { CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"
import type { CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { checkRateLimit } from "../rate-limit.js"
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js"
import { matchesSubmitJobPayload, type SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { claimCompletedFillSubmission, consumeCommittedCompletedFillLedger, consumeConfirmedCompletedFillClaimFailure,
  forgetCompletedFillQueueLease, inspectCompletedFillQueuedReadiness, rememberCompletedFillQueueLease, renewCompletedFillQueueLease } from "./application-completed-fill-claim.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"

const admissionBrand: unique symbol = Symbol("completedFillAdmission")
export type CompletedFillAdmission = Readonly<{ [admissionBrand]: true }>
type ReadyHandler = (scope: Readonly<ApplicationSubmissionStartScope>) => Promise<void>
type AdmissionBinding = {
  readonly target: CompletedFillDispatchTarget
  readonly pool?: Pool
  readonly onReady: ReadyHandler
  handedOff: boolean
}
const bindings = new WeakMap<CompletedFillAdmission, AdmissionBinding>()

declare const confirmedClaimBrand: unique symbol
export type ConfirmedCompletedFillBrowserClaim = Readonly<{ [confirmedClaimBrand]: true }>
export type CompletedFillClaimHandoff = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  completedFillBinding: CompletedFillSubmitReservationBinding
  completedFillLedger: CompletedFillLedgerIdentity | null
  submitPayload: Readonly<SubmitOutboxIntent["submitPayload"]>
  job: Job<ApplyTaskPayload>
  pool: Pool
  isQueuePaused: () => Promise<boolean>
  workerSignal: AbortSignal | undefined
  isCurrent: () => boolean
}>
export type CompletedFillClaimSettlement = Pick<CompletedFillClaimHandoff, "scope" | "completedFillBinding" | "completedFillLedger" | "pool">
type ClaimAdmission = Pick<CompletedFillClaimHandoff, "job" | "isQueuePaused" | "workerSignal"> & {
  readonly pool: Pool
  readonly target: CompletedFillDispatchTarget
  readonly queueToken?: string
  readonly renewQueueLease: () => Promise<boolean>
  open: boolean
  state: "ready" | "requested" | "transferred"
}
const pendingClaims = new WeakMap<Readonly<ApplicationSubmissionStartScope>, ClaimAdmission>()
const confirmedClaims = new WeakMap<ConfirmedCompletedFillBrowserClaim, Readonly<{ admission: ClaimAdmission; contents: CompletedFillClaimHandoff }>>()

/** Renew only the exact BullMQ job lease retained by its private admission. */
export async function renewCompletedFillJobLease(job: Job<ApplyTaskPayload>, scope: Readonly<ApplicationSubmissionStartScope>): Promise<boolean> {
  return renewCompletedFillQueueLease(job, scope)
}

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
    ...(pool ? { pool } : {}),
    onReady,
    handedOff: false,
  })
  return admission
}

function unavailable(): UnrecoverableError {
  return new UnrecoverableError("completed_fill_admission_unavailable")
}

/** A configured Worker processes only its bound attempt. Its handler owns claim and subsequent writes. */
export function createCompletedFillJobProcessor(admission: CompletedFillAdmission, isQueuePaused: () => Promise<boolean>) {
  const binding = bindings.get(admission)
  return async (job: Job<ApplyTaskPayload>, token?: string, signal?: AbortSignal): Promise<void> => {
    if (!binding || binding.handedOff || typeof binding.onReady !== "function" || signal?.aborted) throw unavailable()
    const { target, onReady } = binding
    const scope = buildScope(target, job)
    if (!scope) throw unavailable()

    let readiness: "ready" | "not_ready"
    let pool = binding.pool ?? getPool()
    const privateDispatch = completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC
    const leaseCurrent = () => !signal?.aborted && job.id === target.workerTaskId && job.token === token
      && typeof token === "string" && !!token.trim() && token !== "0" && matchesSubmitJobPayload(job.data, target)
    const renewQueueLease = async () => {
      try { return leaseCurrent() && await job.extendLock(token!, 30_000) === 1 && leaseCurrent() } catch { return false }
    }
    if (privateDispatch && !leaseCurrent()) throw unavailable()
    try {
      if (await isQueuePaused() || !await isUserActive(pool, scope.userId)
        || !(await evaluateUnattendedApplyControl(pool, target.submitPayload.applyUrl, scope.userId)).allowed) {
        throw unavailable()
      }
      const observed = await turnEngineTenantTransaction(pool, scope.userId, client =>
        inspectCompletedFillQueuedReadiness(pool, client as PoolClient, scope, target))
      if (observed !== "ready" && observed !== "not_ready") throw unavailable()
      readiness = observed
    } catch {
      throw unavailable()
    }

    if (signal?.aborted) throw unavailable()
    if (readiness === "not_ready") return deferUnfinishedJob(job, token)
    try {
      const domain = new URL(target.submitPayload.applyUrl).hostname.replace(/^www\./, "")
      if (!(await checkRateLimit(scope.userId, domain)).allowed || binding.handedOff || signal?.aborted) throw unavailable()
    } catch {
      throw unavailable()
    }

    binding.handedOff = true
    const claimAdmission: ClaimAdmission = { pool, target, job, isQueuePaused, workerSignal: signal, queueToken: token,
      renewQueueLease, open: true, state: "ready" }
    pendingClaims.set(scope, claimAdmission)
    try {
      await onReady(scope)
      if (claimAdmission.state === "requested") throw unavailable()
    } catch {
      throw new UnrecoverableError("completed_fill_handoff_failed")
    } finally {
      claimAdmission.open = false
      pendingClaims.delete(scope)
      forgetCompletedFillQueueLease(job)
    }
  }
}

/** Claims once from the original live readiness handoff. */
export async function claimCompletedFillBrowser(
  scope: Readonly<ApplicationSubmissionStartScope>, signal?: AbortSignal,
): Promise<ConfirmedCompletedFillBrowserClaim | null> {
  const admission = pendingClaims.get(scope)
  if (!admission) return null
  pendingClaims.delete(scope)
  admission.state = "requested"
  const { job, isQueuePaused, workerSignal, target } = admission
  const privateDispatch = completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC
  let browserCurrent = true
  const isCurrent = () => browserCurrent &&= admission.open && !signal?.aborted && !workerSignal?.aborted
    && job.id === scope.workerTaskId && matchesSubmitJobPayload(job.data, target)
    && (!privateDispatch || (typeof admission.queueToken === "string" && job.token === admission.queueToken))
  if (!isCurrent()) return null
  let completedFillBinding: CompletedFillSubmitReservationBinding | undefined
  try {
    completedFillBinding = await claimCompletedFillSubmission(admission.pool, scope, target,
      async () => isCurrent() && (!privateDispatch || await admission.renewQueueLease()), undefined, admission.queueToken)
  } catch (error: unknown) {
    const confirmed = consumeConfirmedCompletedFillClaimFailure(error)
    if (!confirmed || !sameClaimScope(confirmed.scope, scope)) return null
    completedFillBinding = confirmed.binding
    browserCurrent = false
  }
  if (!completedFillBinding || !admission.open) return null
  const completedFillLedger = privateDispatch ? consumeCommittedCompletedFillLedger(completedFillBinding, scope) : null
  if (privateDispatch && !completedFillLedger) return null
  if (privateDispatch && browserCurrent) rememberCompletedFillQueueLease(job, scope, admission.renewQueueLease)
  // Capture any loss of browser eligibility before exposing the commit proof.
  isCurrent()
  const claim = Object.freeze({}) as ConfirmedCompletedFillBrowserClaim
  const contents = Object.freeze({
    scope, completedFillBinding, completedFillLedger, submitPayload: admission.target.submitPayload, job, pool: admission.pool,
    isQueuePaused, workerSignal, isCurrent,
  })
  confirmedClaims.set(claim, { admission, contents })
  return claim
}

export function takeConfirmedCompletedFillBrowserClaim(claim: ConfirmedCompletedFillBrowserClaim): CompletedFillClaimHandoff | null {
  return takeConfirmedClaim(claim, "browser")
}

/** A confirmed commit can be settled by its original live handler after browser authority closes. */
export function takeConfirmedCompletedFillClaimForSettlement(
  claim: ConfirmedCompletedFillBrowserClaim, scope: Readonly<ApplicationSubmissionStartScope>,
): CompletedFillClaimSettlement | null {
  const taken = takeConfirmedClaim(claim, "settlement", scope)
  return taken && Object.freeze({ scope: taken.scope, completedFillBinding: taken.completedFillBinding,
    completedFillLedger: taken.completedFillLedger, pool: taken.pool })
}

function takeConfirmedClaim(
  claim: ConfirmedCompletedFillBrowserClaim, purpose: "browser" | "settlement", scope?: Readonly<ApplicationSubmissionStartScope>,
): CompletedFillClaimHandoff | null {
  const admitted = confirmedClaims.get(claim)
  if (!admitted?.admission.open || (purpose === "settlement" && admitted.contents.scope !== scope)
    || admitted.contents.isCurrent() !== (purpose === "browser")) return null
  confirmedClaims.delete(claim)
  admitted.admission.state = "transferred"
  return admitted.contents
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

function sameClaimScope(a: Readonly<ApplicationSubmissionStartScope>, b: Readonly<ApplicationSubmissionStartScope>): boolean {
  const keys: readonly (keyof ApplicationSubmissionStartScope)[] = ["userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId",
    "jobId", "approvalId", "constraintHash", "workerTaskId", "executionId"]
  return keys.every(key => a[key] === b[key])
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
