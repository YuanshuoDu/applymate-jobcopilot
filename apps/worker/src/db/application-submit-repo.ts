import { randomUUID } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import type { ReviewedApplicationFillSourceSelection } from "@jobcopilot/shared"
import { appendFencedSubmitAudit, lockApplicationSubmitFence, type ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import {
  hasReviewedSubmissionEvidence, readCompletedFillSubmitReservationScope,
  readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection, reviewedApplicationSubmitIsOpen,
  type CompletedFillSubmitReservationBinding, type ReviewedApplicationSubmitMaterial,
} from "./reviewed-application-submit-material.js"
import { readCompletedFillReservationAuthorityWithClient } from "./reviewed-application-submit-pre-arm.js"
import { hasExpectedApplicationSubmissionStartMarkerWithClient } from "./reviewed-application-submit-turn-state.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"

export type SubmissionAttemptState = "reserved" | "submitted" | "failed"
export type ApplicationTarget = { readonly id: string; readonly userId: string; readonly jobId: string; readonly company: string; readonly role: string; readonly applyUrl: string; readonly source: string | null }
export type SubmissionAttempt = {
  readonly id: string; readonly userId: string; readonly jobId: string; readonly receiptId: string; readonly constraintHash: string; readonly artifactHash: string
  readonly state: SubmissionAttemptState; readonly responseRef: string | null; readonly errorCode: string | null; readonly createdAt: Date; readonly updatedAt: Date
}
export type SubmissionAuthorization = { readonly kind: "authorized"; readonly artifactHash: string } | { readonly kind: "fenced" }
export type SubmissionClaim =
  | { readonly kind: "reserved"; readonly attempt: SubmissionAttempt; readonly artifactHash: string; readonly reviewedCoverLetter?: string }
  | { readonly kind: "replay"; readonly attempt: SubmissionAttempt; readonly artifactHash: string }
  | { readonly kind: "fenced" }
export type ReviewedReservationOptions = Readonly<{
  reviewedSubmissionReady: true
  completedFillBinding?: CompletedFillSubmitReservationBinding
}>
export type SubmissionClaimAuthorizer = (client: PoolClient, mode: "new" | "replay") => Promise<SubmissionAuthorization>
export type SubmissionAttemptWrite = { readonly kind: "updated"; readonly attempt: SubmissionAttempt } | { readonly kind: "fenced" }

export class ApplicationSubmitRepositoryError extends Error {
  constructor(readonly code: "idempotency_conflict" | "idempotency_replay" | "not_found" | "invalid_state", message: string) {
    super(message)
    this.name = "ApplicationSubmitRepositoryError"
  }
}

const attemptColumns = `"id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash", "state", "responseRef", "errorCode", "createdAt", "updatedAt"`
function isUniqueViolation(error: unknown): boolean { return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "23505") }
function asDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(date.getTime())) throw new ApplicationSubmitRepositoryError("invalid_state", "The database returned an invalid submission timestamp.")
  return date
}
function asAttempt(row: Record<string, unknown>): SubmissionAttempt {
  if (!["reserved", "submitted", "failed"].includes(String(row.state)) ||
      !["id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash"].every(key => typeof row[key] === "string")) {
    throw new ApplicationSubmitRepositoryError("invalid_state", "The database returned an invalid submission attempt.")
  }
  return { id: row.id as string, userId: row.userId as string, jobId: row.jobId as string, receiptId: row.receiptId as string,
    constraintHash: row.constraintHash as string, artifactHash: row.artifactHash as string, state: row.state as SubmissionAttemptState,
    responseRef: typeof row.responseRef === "string" ? row.responseRef : null, errorCode: typeof row.errorCode === "string" ? row.errorCode : null,
    createdAt: asDate(row.createdAt), updatedAt: asDate(row.updatedAt) }
}
function asTarget(row: Record<string, unknown>): ApplicationTarget {
  if (typeof row.id !== "string" || typeof row.userId !== "string" || typeof row.company !== "string" || typeof row.role !== "string" || typeof row.url !== "string" || !row.url.trim()) {
    throw new ApplicationSubmitRepositoryError("not_found", "The application target has no usable server-owned URL.")
  }
  return { id: row.id, userId: row.userId, jobId: row.id, company: row.company, role: row.role, applyUrl: row.url, source: typeof row.source === "string" ? row.source : null }
}
async function withTransaction<T>(pool: Pool, userId: string, work: (client: PoolClient) => Promise<T>, requireCommit = false): Promise<T> {
  const client = await pool.connect()
  let commitSent = false, discard = false
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const result = await work(client)
    commitSent = true
    const commit = await client.query("COMMIT")
    if (requireCommit && commit.command !== "COMMIT") throw new Error("completed_fill_reservation_commit_unconfirmed")
    return result
  } catch (error: unknown) {
    if (requireCommit && commitSent) discard = true
    else if (requireCommit) {
      try { discard = (await client.query("ROLLBACK")).command !== "ROLLBACK" } catch { discard = true }
    }
    else await client.query("ROLLBACK")
    throw error
  } finally { if (discard) client.release(true); else client.release() }
}
function matches(attempt: SubmissionAttempt, identity: ApplicationSubmitIdentity): boolean {
  return attempt.userId === identity.userId && attempt.jobId === identity.jobId && attempt.receiptId === identity.approvalId && attempt.constraintHash === identity.constraintHash
}

function sameSelection(a: ReviewedApplicationFillSourceSelection, b: ReviewedApplicationFillSourceSelection): boolean {
  return a.kind === b.kind && (a.kind !== "selected" || (b.kind === "selected" && a.sourceTurnId === b.sourceTurnId))
}

async function authorizeReviewedSubmission(
  pool: Pool, client: PoolClient, identity: ApplicationSubmitIdentity, sourceTurnId: string, mode: "new" | "replay",
  completedFillScope?: Readonly<ApplicationSubmissionStartScope>,
): Promise<ReviewedApplicationSubmitMaterial | null> {
  const issuing = mode === "new"
  if (issuing && !completedFillScope && !await reviewedApplicationSubmitIsOpen(client, identity)) return null
  const completedFillAuthority = completedFillScope
    ? await readCompletedFillReservationAuthorityWithClient(pool, client, completedFillScope, sourceTurnId)
    : undefined
  if (completedFillAuthority === null) return null
  const store = createPgApprovalStore(pool, { userId: identity.userId })
  const receipt = completedFillAuthority?.approval ?? await store.inspectSubmissionInTransaction(client, identity.approvalId, identity)
  if (!receipt || receipt.scope.toolCallId !== `application-submit:${identity.applicationTaskId}`
    || (issuing ? receipt.status !== "approved" || receipt.consumedAt !== null : receipt.status !== "consumed" || !receipt.consumedAt)) return null
  const material = completedFillAuthority?.material ?? await readReviewedApplicationSubmitMaterial({
    client, identity, sourceTurnId,
    approval: { ...receipt.scope, payload: receipt.payload },
    currentSource: issuing,
  })
  if (!issuing) return material
  if (!material?.reviewedCoverLetter) return null

  // Native consumption rechecks the signed scope and expiry with a fresh clock after the proof read.
  const consumed = await store.consumeSubmissionInTransaction(client, identity.approvalId, identity)
  if (!consumed) return null
  if (consumed.status !== "consumed" || consumed.scopeHash !== receipt.scopeHash || consumed.scope.resourceHash !== material.artifactHash) {
    throw new ApplicationSubmitRepositoryError("invalid_state", "Reviewed submission receipt changed during reservation.")
  }
  return material
}

export function createApplicationSubmitRepository(pool: Pool) {
  return {
    async findTarget(userId: string, applicationTargetId: string): Promise<ApplicationTarget | null> {
      const result = await pool.query<Record<string, unknown>>(`SELECT "id", "userId", "company", "role", "url", "source" FROM "Job" WHERE "id" = $1 AND "userId" = $2 AND "url" IS NOT NULL`, [applicationTargetId, userId])
      return result.rows[0] ? asTarget(result.rows[0]) : null
    },
    async reserveAndConsume(
      identity: ApplicationSubmitIdentity, authorize: SubmissionClaimAuthorizer, reviewed?: ReviewedReservationOptions,
    ): Promise<SubmissionClaim> {
      const binding = reviewed?.completedFillBinding
      const completedFillScope = binding === undefined ? undefined : readCompletedFillSubmitReservationScope(binding, identity)
      if (completedFillScope === null || (completedFillScope && reviewed?.reviewedSubmissionReady !== true)) return { kind: "fenced" }
      try {
        return await withTransaction(pool, identity.userId, async client => {
          const hint = await readReviewedApplicationSubmitSelection(client, identity)
          if (completedFillScope && hint.kind !== "selected") return { kind: "fenced" }
          if (hint.kind === "selected") await acquireSourceMaterialFence(client, [identity.userId])
          if (await lockApplicationSubmitFence(client, identity) === "superseded") {
            await appendFencedSubmitAudit(client, identity, "claim")
            return { kind: "fenced" }
          }
          const source = await readReviewedApplicationSubmitSelection(client, identity)
          if (source.kind === "invalid" || !sameSelection(hint, source)) return { kind: "fenced" }
          if (source.kind === "absent" && await hasReviewedSubmissionEvidence(client, identity)) return { kind: "fenced" }
          const existingRow = await client.query<Record<string, unknown>>(`SELECT ${attemptColumns} FROM "submission_attempt" WHERE "receiptId" = $1 FOR UPDATE`, [identity.approvalId])
          const existing = existingRow.rows[0] ? asAttempt(existingRow.rows[0]) : null
          if (existing) {
            if (!matches(existing, identity)) throw new ApplicationSubmitRepositoryError("idempotency_conflict", "This approval is already bound to a different submission attempt.")
            const authorization = source.kind === "selected"
              ? await authorizeReviewedSubmission(pool, client, identity, source.sourceTurnId, "replay")
              : await authorize(client, "replay")
            if (!authorization || ("kind" in authorization && authorization.kind === "fenced")
              || (completedFillScope && existing.state === "submitted"
                && !await hasExpectedApplicationSubmissionStartMarkerWithClient(client, completedFillScope, "boundary"))) {
              await appendFencedSubmitAudit(client, identity, "replay")
              return { kind: "fenced" }
            }
            if (authorization.artifactHash !== existing.artifactHash) throw new ApplicationSubmitRepositoryError("idempotency_conflict", "This approval no longer matches its original artifact.")
            return { kind: "replay", attempt: existing, artifactHash: existing.artifactHash }
          }
          // The two-argument caller still points at the legacy browser adapter.
          if (source.kind === "selected" && reviewed?.reviewedSubmissionReady !== true) return { kind: "fenced" }
          const authorization = source.kind === "selected"
            ? await authorizeReviewedSubmission(pool, client, identity, source.sourceTurnId, "new", completedFillScope)
            : await authorize(client, "new")
          if (!authorization || ("kind" in authorization && authorization.kind === "fenced")) {
            await appendFencedSubmitAudit(client, identity, "claim")
            return { kind: "fenced" }
          }
          if (!/^[a-f0-9]{64}$/.test(authorization.artifactHash)) throw new ApplicationSubmitRepositoryError("invalid_state", "Approval artifact hash is invalid.")
          const result = await client.query<Record<string, unknown>>(
            `INSERT INTO "submission_attempt" (${attemptColumns}) VALUES ($1, $2, $3, $4, $5, $6, 'reserved', NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING ${attemptColumns}`,
            [randomUUID(), identity.userId, identity.jobId, identity.approvalId, identity.constraintHash, authorization.artifactHash],
          )
          const reviewedCoverLetter = source.kind === "selected" && "reviewedCoverLetter" in authorization
            ? authorization.reviewedCoverLetter : undefined
          return {
            kind: "reserved", attempt: asAttempt(result.rows[0] ?? {}), artifactHash: authorization.artifactHash,
            ...(reviewedCoverLetter ? { reviewedCoverLetter } : {}),
          }
        }, completedFillScope !== undefined)
      } catch (error: unknown) {
        if (isUniqueViolation(error)) throw new ApplicationSubmitRepositoryError("idempotency_replay", "This approval already has a submission attempt.")
        throw error
      }
    },
    async isCurrent(identity: ApplicationSubmitIdentity): Promise<boolean> {
      return withTransaction(pool, identity.userId, async client => {
        if (await lockApplicationSubmitFence(client, identity) === "current") return true
        await appendFencedSubmitAudit(client, identity, "pre_submit")
        return false
      })
    },
    async markSubmitted(identity: ApplicationSubmitIdentity, responseRef: string): Promise<SubmissionAttemptWrite> {
      return withTransaction(pool, identity.userId, async client => {
        if (await lockApplicationSubmitFence(client, identity) === "superseded") {
          await appendFencedSubmitAudit(client, identity, "success")
          return { kind: "fenced" }
        }
        const result = await client.query<Record<string, unknown>>(
          `UPDATE "submission_attempt" SET "state" = 'submitted', "responseRef" = $1, "errorCode" = NULL, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = $2 AND "jobId" = $3 AND "receiptId" = $4 AND "constraintHash" = $5 AND "state" = 'reserved' RETURNING ${attemptColumns}`,
          [responseRef, identity.userId, identity.jobId, identity.approvalId, identity.constraintHash],
        )
        if (result.rows[0]) return { kind: "updated", attempt: asAttempt(result.rows[0]) }
        const current = await client.query<Record<string, unknown>>(`SELECT ${attemptColumns} FROM "submission_attempt" WHERE "userId" = $1 AND "jobId" = $2 AND "receiptId" = $3 AND "constraintHash" = $4`, [identity.userId, identity.jobId, identity.approvalId, identity.constraintHash])
        const attempt = current.rows[0] ? asAttempt(current.rows[0]) : null
        if (attempt?.state === "submitted" && attempt.responseRef === responseRef) return { kind: "updated", attempt }
        throw new ApplicationSubmitRepositoryError("invalid_state", "The submission attempt is no longer reservable.")
      })
    },
    async markFailed(identity: ApplicationSubmitIdentity, errorCode: string): Promise<SubmissionAttemptWrite> {
      return withTransaction(pool, identity.userId, async client => {
        if (await lockApplicationSubmitFence(client, identity) === "superseded") {
          await appendFencedSubmitAudit(client, identity, `failure:${errorCode}`)
          return { kind: "fenced" }
        }
        const result = await client.query<Record<string, unknown>>(
          `UPDATE "submission_attempt" SET "state" = 'failed', "errorCode" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = $2 AND "jobId" = $3 AND "receiptId" = $4 AND "constraintHash" = $5 AND "state" = 'reserved' RETURNING ${attemptColumns}`,
          [errorCode, identity.userId, identity.jobId, identity.approvalId, identity.constraintHash],
        )
        if (result.rows[0]) return { kind: "updated", attempt: asAttempt(result.rows[0]) }
        const current = await client.query<Record<string, unknown>>(`SELECT ${attemptColumns} FROM "submission_attempt" WHERE "userId" = $1 AND "jobId" = $2 AND "receiptId" = $3 AND "constraintHash" = $4`, [identity.userId, identity.jobId, identity.approvalId, identity.constraintHash])
        const attempt = current.rows[0] ? asAttempt(current.rows[0]) : null
        if (attempt?.state === "failed") return { kind: "updated", attempt }
        throw new ApplicationSubmitRepositoryError("invalid_state", "The submission attempt cannot be marked failed.")
      })
    },
  }
}
