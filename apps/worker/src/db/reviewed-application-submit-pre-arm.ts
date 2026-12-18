import { createHash } from "node:crypto"
import {
  matchesApplyTaskSubmitPayload,
  type ApplyTaskSubmitIdentity,
  type ReviewedApplicationFillSourceSelection,
} from "@jobcopilot/shared"
import { APPLICATION_SUBMISSION_STOP_STAGES, applicationSubmissionStopEventId } from "@jobcopilot/shared/application-submission-stop-protocol"
import type { Pool, PoolClient } from "pg"
import type { AgentApproval } from "@jobcopilot/agent-protocol"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import { hasNormallyCompletedApplicationSubmissionTurnWithClient, hasExpectedApplicationSubmissionStartMarkerWithClient } from "./reviewed-application-submit-turn-state.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { lockCompletedFillPrivateSource } from "./completed-fill-dispatch-intent.js"
import {
  readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection,
  type CompletedFillSubmitReservationBinding, type ReviewedApplicationSubmitMaterial,
} from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"

export type ApprovedReviewedSubmissionObservation = Readonly<{ kind: "approved_reviewed_unreserved" }>
export type QueuedReviewedSubmissionReadiness = Readonly<{ kind: "ready" | "not_ready" | "unavailable" }>
export type ReviewedSubmissionReadOptions = Readonly<{ privateDispatch?: true }>
type UnreservedReviewedAuthority = Readonly<{ approval: AgentApproval; material: ReviewedApplicationSubmitMaterial }>
const APPROVED_REVIEWED_UNRESERVED: ApprovedReviewedSubmissionObservation = Object.freeze({ kind: "approved_reviewed_unreserved" })
const READY: QueuedReviewedSubmissionReadiness = Object.freeze({ kind: "ready" })
const NOT_READY: QueuedReviewedSubmissionReadiness = Object.freeze({ kind: "not_ready" })
const UNAVAILABLE: QueuedReviewedSubmissionReadiness = Object.freeze({ kind: "unavailable" })

/** Private same-client queue observation. It establishes no permission to claim or send. */
export async function inspectQueuedReviewedSubmissionReadiness(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, options?: ReviewedSubmissionReadOptions,
): Promise<QueuedReviewedSubmissionReadiness> {
  try {
    if (!exactFillScope(scope)) return UNAVAILABLE
    const hint = await readReviewedApplicationSubmitSelection(client, scope)
    if (hint.kind !== "selected") return UNAVAILABLE
    await acquireSourceMaterialFence(client, [scope.userId])
    const fenced = await withExactAttemptFence(client, scope, async () => {
      const selection = await readReviewedApplicationSubmitSelection(client, scope)
      if (!sameSelection(hint, selection) || selection.kind !== "selected") return UNAVAILABLE
      const queued = await readQueuedOwnerState(client, scope)
      if (!queued || await hasSubmissionAttempt(client, scope)
        || !isFresh(await readUnreservedReviewedAuthority(pool, client, scope, selection.sourceTurnId, "queued", options?.privateDispatch === true))) return UNAVAILABLE
      if (queued.turnStatus === "completed") {
        return await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope) ? READY : UNAVAILABLE
      }
      if (queued.completedAt === null && ["in_progress", "waiting_for_approval"].includes(queued.turnStatus)
        && ["running", "waiting_for_user"].includes(queued.sessionStatus)) {
        // Any interrupt request or terminal event keeps an unfinished Turn out of the not-ready class.
        const terminalEvidence = await client.query(`SELECT "id" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
          AND "type" IN ('turn.completed', 'turn.failed', 'turn.interrupted', 'turn.interrupt.requested') LIMIT 3`,
        [scope.sessionId, scope.fillTurnId])
        return terminalEvidence.rows.length === 0 ? NOT_READY : UNAVAILABLE
      }
      return UNAVAILABLE
    })
    return fenced.kind === "current" ? fenced.value : UNAVAILABLE
  } catch {
    return UNAVAILABLE
  }
}

/** Post-claim observation. The private completed-Fill lane still requires a fresh proof at reservation. */
export async function inspectApprovedReviewedSubmissionStart(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, completedFillBinding?: CompletedFillSubmitReservationBinding,
  options?: ReviewedSubmissionReadOptions,
): Promise<ApprovedReviewedSubmissionObservation | null> {
  if (!exactFillScope(scope)) return null
  const completedFillScope = completedFillBinding === undefined ? undefined : readCompletedFillSubmitReservationScope(completedFillBinding, scope)
  if (completedFillScope === null || (completedFillScope && (completedFillScope.workerTaskId !== scope.workerTaskId
    || completedFillScope.executionId !== scope.executionId))) return null
  const hint = await readReviewedApplicationSubmitSelection(client, scope)
  if (hint.kind !== "selected") return null
  await acquireSourceMaterialFence(client, [scope.userId])
  const fenced = await withExactAttemptFence(client, scope, async () => {
    const selection = await readReviewedApplicationSubmitSelection(client, scope)
    if (!sameSelection(hint, selection) || selection.kind !== "selected") return null
    if (completedFillScope) {
      if (await hasSubmissionAttempt(client, completedFillScope)) return null
      const authority = await readCompletedFillReservationAuthorityWithClient(pool, client, completedFillScope, selection.sourceTurnId, options)
      return isFresh(authority) ? APPROVED_REVIEWED_UNRESERVED : null
    }
    const session = await client.query<{ status: string }>(
      'SELECT "status" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2', [scope.sessionId, scope.userId],
    )
    const turn = await client.query<{ status: string }>(
      'SELECT "status" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
      [scope.fillTurnId, scope.sessionId, scope.userId],
    )
    const interrupted = await client.query<{ stopped: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'turn.interrupted') AS "stopped"`,
      [scope.sessionId, scope.fillTurnId],
    )
    const sessionStatus = session.rows[0]?.status, turnStatus = turn.rows[0]?.status
    if (session.rows.length !== 1 || turn.rows.length !== 1 || interrupted.rows[0]?.stopped !== false
      || (sessionStatus !== "running" && sessionStatus !== "completed")
      || !["in_progress", "waiting_for_approval", "completed"].includes(turnStatus ?? "")
      || (sessionStatus === "completed" && turnStatus !== "completed")) return null

    if (!await hasReviewedOwnerState(client, scope, "submitting") || await hasSubmissionAttempt(client, scope)
      || !isFresh(await readUnreservedReviewedAuthority(pool, client, scope, selection.sourceTurnId, "active", options?.privateDispatch === true))) return null
    return APPROVED_REVIEWED_UNRESERVED
  })
  return fenced.kind === "current" ? fenced.value : null
}

/** Caller holds the source and exact attempt fences and has checked for an existing reservation. */
export async function readCompletedFillReservationAuthorityWithClient(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, sourceTurnId: string, options?: ReviewedSubmissionReadOptions,
): Promise<UnreservedReviewedAuthority | null> {
  if (!await hasNormallyCompletedApplicationSubmissionTurnWithClient(client, scope)
    || !await hasReviewedOwnerState(client, scope, "submitting")) return null
  return readUnreservedReviewedAuthority(pool, client, scope, sourceTurnId, "completed", options?.privateDispatch === true)
}

async function hasSubmissionAttempt(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const attempts = await client.query('SELECT "id" FROM "submission_attempt" WHERE "receiptId" = $1 LIMIT 2 FOR UPDATE', [scope.approvalId])
  return attempts.rows.length !== 0
}

function isFresh(authority: UnreservedReviewedAuthority | null): boolean {
  return !!authority && Date.parse(authority.approval.scope.expiresAt) > Date.now()
}

async function readUnreservedReviewedAuthority(
  pool: Pool, client: PoolClient, scope: ApplicationSubmissionStartScope, sourceTurnId: string, phase: "queued" | "active" | "completed",
  privateDispatch = false,
): Promise<UnreservedReviewedAuthority | null> {
  const approval = await createPgApprovalStore(pool, { userId: scope.userId }).inspectSubmissionInTransaction(client, scope.approvalId, scope)
  if (!approval || approval.status !== "approved" || approval.consumedAt !== null || approval.type !== "submit_application"
    || approval.scope.toolCallId !== `application-submit:${scope.applicationTaskId}`
    || !await hasExactQueuedSubmissionIntent(client, approval.payload, scope)) return null
  if (phase !== "active" && !await hasExactQueuedSubmissionOutbox(client, scope, privateDispatch)) return null
  const expiry = Date.parse(approval.scope.expiresAt), decided = Date.parse(approval.decidedAt ?? "")
  if (!Number.isFinite(expiry) || !Number.isFinite(decided) || decided >= expiry
    || (phase !== "completed" && expiry <= Date.now()) || !await hasExpectedApplicationSubmissionStartMarkerWithClient(client, scope, "marker")) return null
  const occupiedStart = await client.query<{ id: string }>(
    'SELECT "id" FROM "application_task_events" WHERE "id" = $1', [`evt_${scope.executionId}`],
  )
  if (occupiedStart.rows.length !== 0) return null
  const key = {
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, receiptId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
  }
  const stopIds = APPLICATION_SUBMISSION_STOP_STAGES.map(stage => applicationSubmissionStopEventId(key, stage))
  const stop = await client.query('SELECT "id" FROM "application_task_events" WHERE "id" = ANY($1::text[]) LIMIT 4', [stopIds])
  if (stop.rows.length !== 0) return null
  const material = await readReviewedApplicationSubmitMaterial({
    client, identity: scope, sourceTurnId, currentSource: true,
    approval: { ...approval.scope, payload: approval.payload },
  })
  return material?.reviewedCoverLetter && material.artifactHash === approval.scope.resourceHash ? { approval, material } : null
}

async function hasExactQueuedSubmissionIntent(client: PoolClient, payload: unknown, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const row = record(payload)
  if (!row || row.applicationTaskId !== scope.applicationTaskId || row.jobId !== scope.jobId) return false
  const expected = JSON.stringify({ applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, approvalId: scope.approvalId, receiptId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId })
  const result = await client.query<{ uniqueIntent: boolean; exactIntent: boolean }>(`SELECT COUNT(*) = 1 AS "uniqueIntent",
    COUNT(*) FILTER (WHERE "actor" = 'user' AND "body" = 'User approved this job for background submission.'
      AND "data" = $4::jsonb) = 1 AS "exactIntent" FROM "application_task_events"
    WHERE "taskId" = $1 AND "type" = 'submission_queued'
      AND ("data"->>'receiptId' = $2 OR "data"->>'workerTaskId' = $3)`,
  [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, expected])
  return result.rows.length === 1 && result.rows[0]?.uniqueIntent === true && result.rows[0]?.exactIntent === true
}

async function hasExactQueuedSubmissionOutbox(client: PoolClient, scope: ApplicationSubmissionStartScope, privateDispatch: boolean): Promise<boolean> {
  const digest = createHash("sha256").update(JSON.stringify([scope.applicationTaskId, scope.fillTurnId, scope.approvalId])).digest("hex")
  const ids = { id: `application-submit-outbox-${digest}`, topic: "application.submit.dispatch", key: `application-submit:${digest}`,
    workerTaskId: `apply-submit-${digest}` }
  if (scope.workerTaskId !== ids.workerTaskId) return false
  if (privateDispatch) return lockCompletedFillPrivateSource(client, scope)
  const rows = await client.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(
    `SELECT "id", "topic", "aggregateId", "idempotencyKey", "payload" FROM "agent_outbox"
     WHERE "id" = $1 OR "idempotencyKey" = $2 OR "payload"->>'workerTaskId' = $3 LIMIT 2`, [ids.id, ids.key, ids.workerTaskId],
  )
  const event = rows.rows[0], outer = record(event?.payload), submit = record(outer?.submitPayload)
  const identity: ApplyTaskSubmitIdentity = { applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, userId: scope.userId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, receiptId: scope.approvalId, constraintHash: scope.constraintHash }
  const required = ["applicationTaskId", "applyUrl", "constraintHash", "fillTurnId", "jobId", "operation", "personaId", "receiptId", "resumePath", "sessionId", "userId"]
  const submitKeys = submit && Object.keys(submit).sort().join(",")
  const allowed = [required, [...required, "coverLetterPath"].sort(), [...required, "dryRun"].sort(),
    [...required, "coverLetterPath", "dryRun"].sort()].map(keys => keys.join(","))
  return rows.rows.length === 1 && event?.id === ids.id && event.topic === ids.topic && event.aggregateId === scope.sessionId
    && event.idempotencyKey === ids.key && !!outer && Object.keys(outer).sort().join(",") ===
      "applicationTaskId,constraintHash,fillTurnId,jobId,receiptId,sessionId,submitPayload,userId,workerTaskId"
    && outer.applicationTaskId === scope.applicationTaskId && outer.userId === scope.userId && outer.jobId === scope.jobId
    && outer.sessionId === scope.sessionId && outer.fillTurnId === scope.fillTurnId && outer.receiptId === scope.approvalId
    && outer.constraintHash === scope.constraintHash && outer.workerTaskId === scope.workerTaskId
    && !!submit && !!submitKeys && allowed.includes(submitKeys) && matchesApplyTaskSubmitPayload(submit, identity)
}

async function hasReviewedOwnerState(
  client: PoolClient, scope: ApplicationSubmissionStartScope, workflowState: "queued" | "submitting",
): Promise<boolean> {
  const checkpoint = workflowState === "queued" ? "submission_authorized" : "browser_active"
  const task = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null }>(
    `SELECT "status", "checkpoint", "workerTaskId" FROM "application_tasks"
     WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4
       AND "fillTurnId" = $5 AND "fillTurnSessionId" = $4 AND "fillTurnUserId" = $2 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  if (task.rows.length !== 1 || task.rows[0]?.status !== "filling" || task.rows[0].checkpoint !== checkpoint
    || task.rows[0].workerTaskId !== scope.workerTaskId) return false
  const job = await client.query<{ status: string; workflowState: string }>(
    'SELECT "status", "workflowState" FROM "Job" WHERE "id" = $1 AND "userId" = $2', [scope.jobId, scope.userId],
  )
  return job.rows.length === 1 && job.rows[0]?.status === "saved" && job.rows[0].workflowState === workflowState
}

async function readQueuedOwnerState(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<{
  sessionStatus: string; turnStatus: string; completedAt: Date | null
} | null> {
  if (!await hasReviewedOwnerState(client, scope, "queued")) return null
  const state = await client.query<{ sessionStatus: string; turnStatus: string; completedAt: Date | null }>(
    `SELECT session."status" AS "sessionStatus", turn."status" AS "turnStatus", turn."completedAt"
     FROM "agent_sessions" AS session JOIN "agent_turns" AS turn
       ON turn."id" = $2 AND turn."sessionId" = session."id" AND turn."userId" = $3
     WHERE session."id" = $1 AND session."userId" = $3 LIMIT 2`, [scope.sessionId, scope.fillTurnId, scope.userId],
  )
  return state.rows.length === 1 && state.rows[0]?.sessionStatus && state.rows[0]?.turnStatus ? state.rows[0] : null
}

function exactFillScope(scope: ApplicationSubmissionStartScope): boolean {
  return scope.turnId === scope.fillTurnId && !!scope.turnId.trim() && !!scope.workerTaskId.trim() && !!scope.executionId.trim()
}
function sameSelection(a: ReviewedApplicationFillSourceSelection, b: ReviewedApplicationFillSourceSelection): boolean {
  return a.kind === b.kind && (a.kind !== "selected" || (b.kind === "selected" && a.sourceTurnId === b.sourceTurnId))
}
function record(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown } catch { return null } })() : value
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  try { return Object.getPrototypeOf(parsed) === Object.prototype ? parsed as Record<string, unknown> : null } catch { return null }
}
