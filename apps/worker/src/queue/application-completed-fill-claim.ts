import { createHash } from "node:crypto"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { completedFillDispatchTopic, COMPLETED_FILL_DISPATCH_TOPIC, LEGACY_SUBMIT_DISPATCH_TOPIC,
  lockCompletedFillPrivateSource, matchesCompletedFillPrivateSubmitPayload, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import { createCompletedFillSubmitReservationBinding, readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitSelection,
  type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { claimCompletedFillExecutionWithClient, matchesCompletedFillLedgerScope, readCompletedFillDispatchStateWithClient,
  type CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"
import { inspectApprovedReviewedSubmissionStart, inspectQueuedReviewedSubmissionReadiness } from "../db/reviewed-application-submit-pre-arm.js"
import { claimUnattendedSubmissionWithClient, withExactSubmissionClientWrite } from "../db/submission-guard.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { completedFillQueueClaimIdentities } from "./application-completed-fill-outbox.js"

const committedTargets = new WeakMap<CompletedFillSubmitReservationBinding, SubmitOutboxIntent>()
const committedLedgers = new WeakMap<CompletedFillSubmitReservationBinding, CompletedFillLedgerIdentity>()
const confirmedFailures = new WeakMap<Error, Readonly<{ scope: Readonly<ApplicationSubmissionStartScope>; binding: CompletedFillSubmitReservationBinding }>>()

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

/** Returns only the ledger committed with this exact private reservation binding. */
export function readCommittedCompletedFillLedgerIdentity(
  binding: CompletedFillSubmitReservationBinding, scope: Readonly<ApplicationSubmissionStartScope>,
): CompletedFillLedgerIdentity | null {
  try {
    const identity = committedLedgers.get(binding)
    const bound = readCompletedFillSubmitReservationScope(binding, scope)
    return identity && bound && matchesCompletedFillLedgerScope(identity, bound, identity.sourceTurnId, identity.artifactHash)
      ? identity : null
  } catch { return null }
}

/** Caller uses this read only after acquiring the queued readiness locks. */
export async function matchesCompletedFillDelivery(client: PoolClient, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget): Promise<boolean> {
  const topic = completedFillDispatchTopic(target)
  if (scope.userId !== target.userId || scope.sessionId !== target.sessionId || scope.fillTurnId !== target.fillTurnId
    || scope.turnId !== target.fillTurnId || scope.applicationTaskId !== target.applicationTaskId || scope.jobId !== target.jobId
    || scope.approvalId !== target.receiptId || scope.constraintHash !== target.constraintHash || scope.workerTaskId !== target.workerTaskId
    || !topic || !matchesApplyTaskSubmitPayload(target.submitPayload, target)
    || (topic === COMPLETED_FILL_DISPATCH_TOPIC && !matchesCompletedFillPrivateSubmitPayload(target.submitPayload, target, target.submitPayload.applyUrl))) return false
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

/** The binding is returned only after the canonical claim and its proof commit together. */
export async function claimCompletedFillSubmission(
  pool: Pool, scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget, isCurrent: () => boolean | Promise<boolean>,
  queueToken?: string,
): Promise<CompletedFillSubmitReservationBinding> {
  scope = Object.freeze({ ...scope })
  target = Object.freeze({ ...target, submitPayload: Object.freeze({ ...target.submitPayload }) })
  const topic = completedFillDispatchTopic(target)
  const privateDispatch = topic === COMPLETED_FILL_DISPATCH_TOPIC
  if (!topic || !matchesClaimScope(scope, target, privateDispatch)) throw new Error("completed_fill_claim_unavailable")
  if (privateDispatch && (typeof queueToken !== "string" || !queueToken.trim() || queueToken === "0" || queueToken !== queueToken.trim())) {
    throw new Error("completed_fill_claim_unavailable")
  }
  const client = await pool.connect()
  let open = false, beginSent = false, commitSent = false, discard = false
  let committedBinding: CompletedFillSubmitReservationBinding | undefined
  let committedLedger: CompletedFillLedgerIdentity | undefined
  const requireCurrent = async () => { if (!await isCurrent()) throw new Error("completed_fill_claim_unavailable") }
  try {
    beginSent = true
    if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("completed_fill_claim_unavailable")
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    await requireCurrent()
    const privateReadOptions = privateDispatch ? { privateDispatch: true as const } : undefined
    const queuedRead = privateReadOptions
      ? await inspectQueuedReviewedSubmissionReadiness(pool, client, scope, privateReadOptions)
      : await inspectQueuedReviewedSubmissionReadiness(pool, client, scope)
    if (queuedRead.kind !== "ready"
      || !await matchesCompletedFillDelivery(client, scope, target)) throw new Error("completed_fill_claim_unavailable")
    await requireCurrent()
    const binding = createCompletedFillSubmitReservationBinding(scope)
    const claim = await withExactSubmissionClientWrite(client, scope, "claim_unattended_submission", () =>
      claimUnattendedSubmissionWithClient(client, scope, scope.workerTaskId))
    if (claim.kind !== "current" || claim.value !== "claimed") throw new Error("completed_fill_claim_unavailable")
    await requireCurrent()
    const postClaimRead = privateReadOptions
      ? await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding, privateReadOptions)
      : await inspectApprovedReviewedSubmissionStart(pool, client, scope, binding)
    if (postClaimRead?.kind !== "approved_reviewed_unreserved") {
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
      const identities = typeof artifactHash === "string"
        ? completedFillQueueClaimIdentities(scope, source.sourceTurnId, artifactHash, queueToken) : null
      if (approval.rows.length !== 1 || !identities) throw new Error("completed_fill_claim_unavailable")
      const state = await readCompletedFillDispatchStateWithClient(client, identities.dispatch)
      if (!state || state.executionState !== "queued" || state.dispatchState !== "published" || !state.sourcePublished
        || !await claimCompletedFillExecutionWithClient(client, identities.ledger)) throw new Error("completed_fill_claim_unavailable")
      committedLedger = identities.ledger
      await requireCurrent()
    }
    commitSent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("completed_fill_claim_unavailable")
    open = false
    committedBinding = binding
    if (committedLedger) committedLedgers.set(binding, committedLedger)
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

function matchesClaimScope(scope: Readonly<ApplicationSubmissionStartScope>, target: CompletedFillDispatchTarget, privateDispatch: boolean): boolean {
  return scope.userId === target.userId && scope.sessionId === target.sessionId && scope.fillTurnId === target.fillTurnId
    && scope.turnId === target.fillTurnId && scope.applicationTaskId === target.applicationTaskId && scope.jobId === target.jobId
    && scope.approvalId === target.receiptId && scope.constraintHash === target.constraintHash && scope.workerTaskId === target.workerTaskId
    && matchesApplyTaskSubmitPayload(target.submitPayload, target)
    && (!privateDispatch || matchesCompletedFillPrivateSubmitPayload(target.submitPayload, target, target.submitPayload.applyUrl))
}
