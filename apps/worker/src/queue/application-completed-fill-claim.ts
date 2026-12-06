import { createHash } from "node:crypto"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { createCompletedFillSubmitReservationBinding, readReviewedApplicationSubmitSelection, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { claimCompletedFillExecutionWithClient, readCompletedFillDispatchStateWithClient,
  type CompletedFillDispatchIdentity, type CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"
import { completedFillDispatchTopic, COMPLETED_FILL_DISPATCH_TOPIC, LEGACY_SUBMIT_DISPATCH_TOPIC,
  lockCompletedFillPrivateSource, matchesCompletedFillPrivateSubmitPayload, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import { inspectApprovedReviewedSubmissionStart, inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { claimUnattendedSubmissionWithClient, withExactSubmissionClientWrite } from "../db/submission-guard.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { completedFillQueueClaimIdentities } from "./application-completed-fill-outbox.js"

const committedTargets = new WeakMap<CompletedFillSubmitReservationBinding, SubmitOutboxIntent>()
const committedLedgers = new WeakMap<CompletedFillSubmitReservationBinding, CompletedFillLedgerIdentity>()
const confirmedFailures = new WeakMap<Error, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }>>()
const activeQueueLeases = new WeakMap<object, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; renew: () => Promise<boolean> }>>()

export function rememberCompletedFillQueueLease(
  job: object, scope: Readonly<ApplicationSubmissionStartScope>, renew: () => Promise<boolean>,
): void { activeQueueLeases.set(job, Object.freeze({ scope, renew })) }

export function forgetCompletedFillQueueLease(job: object): void { activeQueueLeases.delete(job) }

export async function renewCompletedFillQueueLease(job: object, scope: Readonly<ApplicationSubmissionStartScope>): Promise<boolean> {
  try {
    const lease = activeQueueLeases.get(job)
    return !!lease && sameScope(lease.scope, scope) && await lease.renew()
  } catch { return false }
}

/** A confirmed claim that lost currentness grants no browser target, but may be settled by its exact owner. */
export function consumeConfirmedCompletedFillClaimFailure(error: unknown): Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }> | null {
  if (!(error instanceof Error)) return null
  const authority = confirmedFailures.get(error)
  confirmedFailures.delete(error)
  return authority ?? null
}

/** A committed claim is private, bound to its exact delivery, and consumable once. */
export function consumeCommittedCompletedFillTarget(binding: CompletedFillSubmitReservationBinding): SubmitOutboxIntent | null {
  const target = committedTargets.get(binding)
  committedTargets.delete(binding)
  return target ?? null
}

/** Ledger identity is private to the committed binding and can be consumed only once. */
export function consumeCommittedCompletedFillLedger(
  binding: CompletedFillSubmitReservationBinding, scope: Readonly<ApplicationSubmissionStartScope>,
): CompletedFillLedgerIdentity | null {
  const identity = committedLedgers.get(binding)
  committedLedgers.delete(binding)
  if (!identity || !ledgerMatchesScope(identity, scope)) return null
  return identity
}

/** Caller uses this read only after acquiring the queued readiness locks. */
export async function matchesCompletedFillDelivery(client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget): Promise<boolean> {
  const topic = completedFillDispatchTopic(target)
  if (scope.userId !== target.userId || scope.sessionId !== target.sessionId || scope.fillTurnId !== target.fillTurnId
    || scope.turnId !== target.fillTurnId || scope.applicationTaskId !== target.applicationTaskId || scope.jobId !== target.jobId
    || scope.approvalId !== target.receiptId || scope.constraintHash !== target.constraintHash || scope.workerTaskId !== target.workerTaskId
    || !topic || !matchesApplyTaskSubmitPayload(target.submitPayload, target)) return false
  const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.approvalId])).digest("hex")
  if (scope.workerTaskId !== `apply-submit-${digest}`) return false
  if (topic === COMPLETED_FILL_DISPATCH_TOPIC) {
    if (!await lockCompletedFillPrivateSource(client, scope)) return false
    const job = await client.query<{ url: unknown }>('SELECT "url" FROM "Job" WHERE "id" = $1 AND "userId" = $2 FOR SHARE', [scope.jobId, scope.userId])
    return job.rows.length === 1 && matchesCompletedFillPrivateSubmitPayload(target.submitPayload, target, job.rows[0]?.url)
  }
  const delivery = await client.query<{ exact: boolean }>(`SELECT job."url" = $3 AND outbox."payload" = $6::jsonb AS "exact"
    FROM "Job" AS job JOIN "agent_outbox" AS outbox ON outbox."id" = $7 AND outbox."idempotencyKey" = $8
      AND outbox."topic" = $9 AND outbox."aggregateId" = $4
      AND outbox."payload"->>'workerTaskId' = $5
    WHERE job."id" = $1 AND job."userId" = $2 FOR UPDATE OF outbox`,
  [scope.jobId, scope.userId, target.submitPayload.applyUrl, scope.sessionId, scope.workerTaskId,
    JSON.stringify({ ...target, ...(topic === LEGACY_SUBMIT_DISPATCH_TOPIC ? {} : { dispatchTopic: undefined }) }),
    `application-submit-outbox-${digest}`, `application-submit:${digest}`, topic])
  return delivery.rows.length === 1 && delivery.rows[0]?.exact === true
}

export async function inspectCompletedFillQueuedReadiness(
  pool: Pool, client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget,
): Promise<"ready" | "not_ready" | "unavailable"> {
  const privateDispatch = completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC
  const observation = privateDispatch
    ? await inspectQueuedReviewedSubmissionReadiness(pool, client, scope, { privateDispatch: true })
    : await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)
  if (observation.kind !== "ready" && observation.kind !== "not_ready") return "unavailable"
  return await matchesCompletedFillDelivery(client, scope, target) ? observation.kind : "unavailable"
}

/** The binding is returned only after the canonical claim and its proof commit together. */
export async function claimCompletedFillSubmission(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget, isCurrent: () => boolean | Promise<boolean>,
  ledger?: CompletedFillLedgerIdentity, queueToken?: string,
): Promise<CompletedFillSubmitReservationBinding> {
  scope = Object.freeze({ ...scope })
  target = Object.freeze({ ...target, submitPayload: Object.freeze({ ...target.submitPayload }) })
  const topic = completedFillDispatchTopic(target)
  const privateDispatch = topic === COMPLETED_FILL_DISPATCH_TOPIC
  if (!topic || (privateDispatch && !validQueueToken(queueToken))) {
    throw new Error("completed_fill_claim_unavailable")
  }
  if (ledger) {
    try {
      const keys: readonly (keyof ApplicationSubmissionStartScope)[] = ["userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId",
        "jobId", "approvalId", "constraintHash", "workerTaskId", "executionId"]
      if (!ledger.scope || keys.some(key => ledger!.scope[key] !== scope[key])) throw new Error("completed_fill_claim_unavailable")
      ledger = Object.freeze({ ...ledger, scope })
    } catch { throw new Error("completed_fill_claim_unavailable") }
  }
  const client = await pool.connect()
  let open = false, beginSent = false, commitSent = false, discard = false
  let committedBinding: CompletedFillSubmitReservationBinding | undefined
  const requireCurrent = async () => { if (!await isCurrent()) throw new Error("completed_fill_claim_unavailable") }
  try {
    beginSent = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("completed_fill_claim_unavailable")
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    await requireCurrent()
    const privateReadOptions = privateDispatch ? { privateDispatch: true as const } : undefined
    const queued = privateReadOptions
      ? await inspectQueuedReviewedSubmissionReadiness(pool, client, scope, privateReadOptions)
      : await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)
    if (queued.kind !== "ready"
      || !await matchesCompletedFillDelivery(client, scope, target)) throw new Error("completed_fill_claim_unavailable")
    await requireCurrent()
    const binding = createCompletedFillSubmitReservationBinding(scope)
    const claim = await withExactSubmissionClientWrite(client, scope, "claim_unattended_submission", () =>
      claimUnattendedSubmissionWithClient(client, scope, scope.workerTaskId))
    if (claim.kind !== "current" || claim.value !== "claimed") throw new Error("completed_fill_claim_unavailable")
    await requireCurrent()
    const postClaim = privateReadOptions
      ? await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding, privateReadOptions)
      : await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding)
    if (postClaim?.kind !== "approved_reviewed_unreserved") {
      throw new Error("completed_fill_claim_unavailable")
    }
    await requireCurrent()
    if (privateDispatch) {
      const source = await readReviewedApplicationSubmitSelection(client, scope)
      if (source.kind !== "selected") throw new Error("completed_fill_claim_unavailable")
      const approval = await client.query<{ resourceHash: string }>(`SELECT "resourceHash" FROM "agent_approvals"
        WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "taskId"=$5 AND "jobId"=$6
          AND "type"='submit_application' AND "status"='approved' AND "scopeHash"=$7 FOR UPDATE`,
      [scope.approvalId, scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId, scope.constraintHash])
      const artifactHash = approval.rows[0]?.resourceHash
      const identities = typeof artifactHash === "string" && validQueueToken(queueToken)
        ? completedFillQueueClaimIdentities(scope, source.sourceTurnId, artifactHash, queueToken) : null
      const activeLedger = ledger ?? identities?.ledger
      if (approval.rows.length !== 1 || typeof artifactHash !== "string" || !activeLedger || !identities
        || activeLedger.sourceTurnId !== source.sourceTurnId || activeLedger.artifactHash !== artifactHash
        || !ledgerMatchesScope(activeLedger, scope) || identities.ledger.ledgerId !== activeLedger.ledgerId
        || identities.ledger.dispatchKey !== activeLedger.dispatchKey || identities.ledger.queueLeaseHash !== activeLedger.queueLeaseHash
        || !await readExactPublishedDispatch(client, identities.dispatch, activeLedger)
        || !await claimCompletedFillExecutionWithClient(client, activeLedger)) throw new Error("completed_fill_claim_unavailable")
      committedLedgers.set(binding, Object.freeze({ ...activeLedger, scope }))
      await requireCurrent()
    } else if (ledger) {
      throw new Error("completed_fill_claim_unavailable")
    }
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("completed_fill_claim_unavailable")
    open = false
    committedBinding = binding
    let current = false
    try { current = await isCurrent() } catch { /* The committed claim is no longer usable. */ }
    if (!current) {
      const error = new Error("completed_fill_claim_unavailable")
      confirmedFailures.set(error, Object.freeze({ scope: Object.freeze({ ...scope }), binding }))
      throw error
    }
    committedTargets.set(binding, target)
    return binding
  } catch (error: unknown) {
    if (open && !commitSent) {
      const rolledBack = await client.query("ROLLBACK").catch(() => undefined)
      discard = !rolledBack || rolledBack.command !== "ROLLBACK"
    } else if ((commitSent && open) || (!open && !commitSent && beginSent)) discard = true
    throw error
  } finally {
    try { client.release(discard || undefined) } catch {
      const error = new Error("completed_fill_claim_unavailable")
      if (committedBinding) {
        committedTargets.delete(committedBinding)
        confirmedFailures.set(error, Object.freeze({ scope, binding: committedBinding }))
      }
      throw error
    }
  }
}

async function readExactPublishedDispatch(
  client: PoolClient, dispatch: CompletedFillDispatchIdentity,
  ledger: CompletedFillLedgerIdentity,
): Promise<boolean> {
  if (!dispatch) return false
  const state = await readCompletedFillDispatchStateWithClient(client, dispatch)
  return !!state && state.executionState === "queued" && state.dispatchState === "published" && state.sourcePublished
    && ledger.generation === 1
}

function validQueueToken(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value === value.trim() && value !== "0" && value.length <= 512
}

function ledgerMatchesScope(ledger: CompletedFillLedgerIdentity, scope: Readonly<ApplicationSubmissionStartScope>): boolean {
  return !!ledger.scope && sameScope(ledger.scope, scope)
}

function sameScope(a: Readonly<ApplicationSubmissionStartScope>, b: Readonly<ApplicationSubmissionStartScope>): boolean {
  const keys: readonly (keyof ApplicationSubmissionStartScope)[] = ["userId", "sessionId", "turnId", "fillTurnId", "applicationTaskId",
    "jobId", "approvalId", "constraintHash", "workerTaskId", "executionId"]
  return keys.every(key => a[key] === b[key])
}
