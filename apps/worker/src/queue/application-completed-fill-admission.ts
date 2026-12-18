import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload, type ApplyTaskPayload } from "@jobcopilot/shared"
import { DelayedError, UnrecoverableError, type Job } from "bullmq"
import type { Pool, PoolClient } from "pg"
import { getPool } from "../db/apply-results.js"
import { isUserActive, type ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import {
  createCompletedFillSubmitReservationBinding, type CompletedFillSubmitReservationBinding,
} from "../db/reviewed-application-submit-material.js"
import { inspectApprovedReviewedSubmissionStart, inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { claimUnattendedSubmissionWithClient } from "../db/submission-guard.js"
import { checkRateLimit } from "../rate-limit.js"
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js"
import { matchesSubmitJobPayload, type SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js"

const admissionBrand: unique symbol = Symbol("completedFillAdmission")
export type CompletedFillAdmission = Readonly<{ [admissionBrand]: true }>
type ReadyHandler = (scope: Readonly<ApplicationSubmissionStartScope>) => Promise<void>
type AdmissionBinding = {
  readonly target: SubmitOutboxIntent
  readonly onReady: ReadyHandler
  handedOff: boolean
}
const bindings = new WeakMap<CompletedFillAdmission, AdmissionBinding>()

declare const confirmedClaimBrand: unique symbol
export type ConfirmedCompletedFillBrowserClaim = Readonly<{ [confirmedClaimBrand]: true }>
export type CompletedFillClaimHandoff = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  completedFillBinding: CompletedFillSubmitReservationBinding
  submitPayload: Readonly<SubmitOutboxIntent["submitPayload"]>
  job: Job<ApplyTaskPayload>
  isQueuePaused: () => Promise<boolean>
  workerSignal: AbortSignal | undefined
  isCurrent: () => boolean
}>
export type CompletedFillClaimSettlement = Pick<CompletedFillClaimHandoff, "scope" | "completedFillBinding">
type ClaimAdmission = Pick<CompletedFillClaimHandoff, "job" | "isQueuePaused" | "workerSignal"> & {
  readonly pool: Pool
  readonly target: SubmitOutboxIntent
  open: boolean
  state: "ready" | "requested" | "transferred"
}
const pendingClaims = new WeakMap<Readonly<ApplicationSubmissionStartScope>, ClaimAdmission>()
const confirmedClaims = new WeakMap<ConfirmedCompletedFillBrowserClaim, Readonly<{ admission: ClaimAdmission; contents: CompletedFillClaimHandoff }>>()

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
    let pool: Pool
    try {
      pool = getPool()
      if (await isQueuePaused() || !await isUserActive(pool, scope.userId)
        || !(await evaluateUnattendedApplyControl(pool, target.submitPayload.applyUrl, scope.userId)).allowed) {
        throw unavailable()
      }
      const observed = await turnEngineTenantTransaction(pool, scope.userId, client =>
        readBoundQueuedReadinessWithClient(pool, client as PoolClient, scope, target))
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
    const claimAdmission: ClaimAdmission = { pool, target, job, isQueuePaused, workerSignal: signal, open: true, state: "ready" }
    pendingClaims.set(scope, claimAdmission)
    try {
      await onReady(scope)
      if (claimAdmission.state === "requested") throw unavailable()
    } catch {
      throw new UnrecoverableError("completed_fill_handoff_failed")
    } finally {
      claimAdmission.open = false
      pendingClaims.delete(scope)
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
  let browserCurrent = true
  const isCurrent = () => browserCurrent &&= admission.open && !signal?.aborted && !workerSignal?.aborted
    && job.id === scope.workerTaskId && matchesSubmitJobPayload(job.data, target)
  if (!isCurrent()) return null
  const completedFillBinding = await claimInTransaction(admission, scope, isCurrent)
  if (!completedFillBinding || !admission.open) return null
  // Capture any loss of browser eligibility before exposing the commit proof.
  isCurrent()
  const claim = Object.freeze({}) as ConfirmedCompletedFillBrowserClaim
  const contents = Object.freeze({
    scope, completedFillBinding, submitPayload: admission.target.submitPayload, job, isQueuePaused, workerSignal, isCurrent,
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
  return taken && Object.freeze({ scope: taken.scope, completedFillBinding: taken.completedFillBinding })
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

async function claimInTransaction(
  admission: ClaimAdmission, scope: Readonly<ApplicationSubmissionStartScope>, isCurrent: () => boolean,
): Promise<CompletedFillSubmitReservationBinding | null> {
  const { pool, target } = admission
  let client: PoolClient | undefined
  let transactionOpen = false
  let committing = false
  let discard = false
  try {
    client = await pool.connect()
    if (!isCurrent()) return null
    transactionOpen = true
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    if (!isCurrent() || await readBoundQueuedReadinessWithClient(pool, client, scope, target) !== "ready"
      || !isCurrent()) throw unavailable()
    if (await claimUnattendedSubmissionWithClient(client, scope, scope.workerTaskId) !== "claimed" || !isCurrent()) throw unavailable()
    const binding = createCompletedFillSubmitReservationBinding(scope)
    const postClaim = await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding)
    if (postClaim?.kind !== "approved_reviewed_unreserved" || !isCurrent()) throw unavailable()
    committing = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw unavailable()
    transactionOpen = false
    return binding
  } catch {
    const rollback = transactionOpen && await client?.query("ROLLBACK").catch(() => undefined)
    discard = committing || (transactionOpen && (!rollback || rollback.command !== "ROLLBACK"))
    return null
  } finally {
    client?.release(discard || undefined)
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

async function readBoundQueuedReadinessWithClient(
  pool: Pool, client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, target: SubmitOutboxIntent,
): Promise<"ready" | "not_ready" | "unavailable"> {
  const observation = await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)
  if (observation.kind !== "ready" && observation.kind !== "not_ready") return "unavailable"
  // The readiness reader checks intent identity and material. Bind the full delivery and destination under its locks.
  const delivery = await client.query<{ exact: boolean }>(`SELECT job."url" = $3 AND EXISTS (
    SELECT 1 FROM "agent_outbox" AS outbox WHERE outbox."topic" = 'application.submit.dispatch'
      AND outbox."aggregateId" = $4 AND outbox."payload"->>'workerTaskId' = $5
      AND outbox."payload"->'submitPayload' = $6::jsonb) AS "exact"
    FROM "Job" AS job WHERE job."id" = $1 AND job."userId" = $2 LIMIT 2`,
  [scope.jobId, scope.userId, target.submitPayload.applyUrl, scope.sessionId, scope.workerTaskId,
    JSON.stringify(target.submitPayload)])
  return delivery.rows.length === 1 && delivery.rows[0]?.exact === true ? observation.kind : "unavailable"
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
