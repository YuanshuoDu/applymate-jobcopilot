import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { readSettledApprovedFillDependencyPark, readReviewedFillDependencyResult, type ReviewedFillDependencyIdentity } from "../../queue/settled-approved-fill-dependency-park.js"
import { TerminalWakeupError } from "../wait-settlement.js"
import { readReviewedFillMarker, withWakeupTransaction, type SettledFillWakeHint } from "./settled-fill-hold.js"
import { matchesResumedApprovalOwner, type ResumedApprovalOwner } from "./resumed-reviewed-fill-approval.js"
import { AGENT_TURN_WAKEUP_TOPIC, exactWakeKeys, isExactWakeEnvelope, isReviewedSubmitWakeCandidate, readWakeCursor, readWakeRecord,
  reviewedSubmitCandidateTaskId, sameWakeRowRecord, validWakeId, wakeSequenceBefore, type AgentTurnWakeupPayload,
  type WakeCursor, type WakeupResult } from "./types.js"

type Client = Pick<PoolClient, "query">; type Pool = Readonly<{ connect: () => Promise<PoolClient> }>
type Row = Record<string, unknown>; type WakeSweep = Readonly<{ through: WakeCursor; after?: WakeCursor }>
const genericCursor = new WeakMap<object, WakeSweep>()
const MAX_GENERIC_WAKEUP_PAGES = 16
const HANDOFF_TOPIC = "application.submit.enqueue-handoff.v1"
const HANDOFF_SCHEMA = "agent-harness.v2.workbench-submit-enqueue-handoff.v1"
const HEX_256 = /^[a-f0-9]{64}$/
const HANDOFF_FIELDS = ["schemaVersion","userId","sessionId","fillTurnId","applicationTaskId","jobId","approvalId","decisionEventId","scopeHash","approvedTurnRevision"]
export const DEFAULT_WAKEUP_BATCH_SIZE = 10, DEFAULT_WAKEUP_POLL_MS = 1_000
export type WakeupRowOutcome = "published" | "deferred" | "protected_deferred" | "retry" | "skipped"
export type ReviewedFillWakeIdentity = Pick<ReviewedFillDependencyIdentity, "userId" | "sessionId" | "fillTurnId" | "rootTaskId" | "applicationTaskId" | "approvalId"> & Readonly<{ itemId: string; toolCallId: string }>
export type ReviewedFillWakeDisposition = "ordinary" | "parked" | "handoff_pending" | "blocked"
export function isExactReviewedSubmitWakeCandidate(payload: AgentTurnWakeupPayload): boolean {
  const taskId = reviewedSubmitCandidateTaskId(payload)
  return isReviewedSubmitWakeCandidate(payload) && !!taskId && payload.waitId === `application-fill:${taskId}:${payload.turnId}`
    && payload.itemId === `agent-wait:approval:${payload.waitId}` && payload.toolCallId === `application-submit:${taskId}`
}
/** Advances only after each row is processed, so stop/retry keeps the unvisited range. */
export function createGenericWakeupPager(pool: Pool, batchSize: number) {
  let pages = 0
  return {
    async next(): Promise<SettledFillWakeHint[]> {
      if (pages >= MAX_GENERIC_WAKEUP_PAGES) return []
      const sweep = genericCursor.get(pool)
      const page = await withWakeupTransaction(pool, async client => {
        const bounds = sweep?.through ? null : await client.query<SettledFillWakeHint>(`SELECT "id","createdAt"::text AS "createdAt"
          FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL ORDER BY "createdAt" DESC,"id" DESC LIMIT 1`, [AGENT_TURN_WAKEUP_TOPIC])
        const through = sweep?.through ?? readWakeCursor((bounds?.rows[0] ?? {}) as unknown as Row)
        if (bounds?.rows.length && !through) throw new Error("agent_wakeup_cursor_invalid")
        if (!through) return null
        const result = await client.query<SettledFillWakeHint>(`SELECT "id","aggregateId","payload","createdAt"::text AS "createdAt"
          FROM "agent_outbox" WHERE "topic"=$1 AND "publishedAt" IS NULL
            AND ($2::timestamp IS NULL OR ("createdAt","id")>($2::timestamp,$3::text))
            AND ("createdAt","id")<=($4::timestamp,$5::text)
          ORDER BY "createdAt","id" LIMIT $6 FOR UPDATE SKIP LOCKED`,
        [AGENT_TURN_WAKEUP_TOPIC, sweep?.after?.createdAt ?? null, sweep?.after?.id ?? null,
          through.createdAt, through.id, batchSize])
        if (result.rows.some(row => !readWakeCursor(row as unknown as Row))) throw new Error("agent_wakeup_cursor_invalid")
        return { rows: result.rows, through }
      })
      if (page?.rows.length) {
        pages += 1
        genericCursor.set(pool, { through: page.through, after: sweep?.after })
      } else genericCursor.delete(pool)
      return page?.rows ?? []
    },
    advance(row: SettledFillWakeHint): void {
      const nextCursor = readWakeCursor(row as unknown as Row)
      const sweep = genericCursor.get(pool)
      if (!sweep || !nextCursor) throw new Error("agent_wakeup_cursor_invalid")
      genericCursor.set(pool, { ...sweep, after: nextCursor })
    },
  }
}
/** Returns a deferred result only for a verified dependency park; bad scope terminalizes. */
export async function deferProtectedReviewedSubmitWake(
  client: Client, payload: AgentTurnWakeupPayload, userId: string, rootTaskId: string | null,
): Promise<WakeupResult | null> {
  if (!isReviewedSubmitWakeCandidate(payload)) return null
  const applicationTaskId = reviewedSubmitCandidateTaskId(payload)
  if (!applicationTaskId || !rootTaskId) throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed Fill wake identity is invalid")
  const toolCallId = payload.toolCallId ?? ""
  const disposition = await readReviewedFillWakeDisposition(client, { userId, sessionId: payload.sessionId,
    fillTurnId: payload.turnId, rootTaskId, applicationTaskId, approvalId: payload.waitId,
    itemId: payload.itemId, toolCallId }, payload)
  if (disposition === "blocked") throw new TerminalWakeupError("wait_scope_mismatch", "Reviewed Fill Root disposition is not exact")
  return disposition === "parked" || disposition === "handoff_pending" ? {
    status: "deferred", sessionId: payload.sessionId, turnId: payload.turnId,
    itemId: payload.itemId, toolCallId: payload.toolCallId,
  } : null
}
/** Observes a parked duplicate without changing existing already-resumed outcomes. */
export async function observeProtectedReviewedSubmitWake(
  client: Client, payload: AgentTurnWakeupPayload, userId: string, rootTaskId: string | null,
): Promise<WakeupResult | null> {
  if (!isReviewedSubmitWakeCandidate(payload) || !rootTaskId) return null
  const applicationTaskId = reviewedSubmitCandidateTaskId(payload)
  if (!applicationTaskId) return null
  const disposition = await readReviewedFillWakeDisposition(client, { userId, sessionId: payload.sessionId,
    fillTurnId: payload.turnId, rootTaskId, applicationTaskId, approvalId: payload.waitId,
    itemId: payload.itemId, toolCallId: payload.toolCallId ?? "" }, payload)
  return disposition === "parked" || disposition === "handoff_pending" ? {
    status: "deferred", sessionId: payload.sessionId, turnId: payload.turnId,
    itemId: payload.itemId, toolCallId: payload.toolCallId,
  } : null
}
/** Distinguishes an ordinary approval Root from a dependency park under its existing owner fences. */
export async function readReviewedFillWakeDisposition(
  client: Client, identity: ReviewedFillWakeIdentity, wake?: AgentTurnWakeupPayload, resumed?: ResumedApprovalOwner,
): Promise<ReviewedFillWakeDisposition> {
  if (!validIdentity(identity)) return "blocked"
  await client.query("SELECT set_config($1,$2,true)", ["app.user_id", identity.userId])
  const roots = await client.query<Row>(`SELECT root."id",root."sessionId",root."turnId",root."rootTaskId",root."parentTaskId",
      root."role",root."taskType",root."depth",root."attemptCount",root."status",root."result",root."leaseOwner",
      root."leaseExpiresAt",root."interruptRequestedAt",root."completedAt",root."closedAt",root."nextAttemptAt",root."failureReason",
      turn."source" AS "turnSource",turn."executionMode" AS "turnExecutionMode",turn."input" AS "turnInput",
      turn."status" AS "turnStatus",turn."revision" AS "turnRevision",turn."leaseOwnerId" AS "turnLeaseOwnerId",
      turn."leaseVersion" AS "turnLeaseVersion",turn."leaseStartedAt" AS "turnLeaseStartedAt",turn."leaseExpiresAt" AS "turnLeaseExpiresAt"
    FROM "sub_agent_tasks" AS root
    JOIN "agent_sessions" AS session ON session."id"=root."sessionId"
    JOIN "agent_turns" AS turn ON turn."id"=root."turnId" AND turn."sessionId"=root."sessionId" AND turn."userId"=session."userId"
    WHERE root."id"=$1 AND root."sessionId"=$2 AND root."turnId"=$3 AND root."rootTaskId"=$1 AND root."parentTaskId" IS NULL
      AND session."userId"=$4 AND session."status" IN ('running','waiting_for_user')
      AND current_setting('app.user_id',true)=$4 AND root."role"='orchestrator'
      AND root."taskType"='root' AND root."depth"=0 AND root."attemptCount"=1
      AND root."status" IN ('running','waiting','waiting_for_user') AND root."interruptRequestedAt" IS NULL
      AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL
    FOR UPDATE OF root`, [identity.rootTaskId, identity.sessionId, identity.fillTurnId, identity.userId])
  const root = roots.rows[0]
  if (roots.rows.length !== 1 || !exactRoot(root, identity)) return "blocked"
  const tasks = await client.query<Row>(`SELECT "id","userId","jobId","sessionId","fillTurnId","fillTurnSessionId","fillTurnUserId",
      "status","checkpoint","workerTaskId","resumeId","coverLetterId","question" FROM "application_tasks"
    WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "fillTurnId"=$4 FOR UPDATE`,
  [identity.applicationTaskId, identity.userId, identity.sessionId, identity.fillTurnId])
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || !exactTask(task, identity)) return "blocked"
  const dependency = readReviewedFillDependencyResult(root.result)
  const resultStatus = readWakeRecord(root.result).status
  if (dependency || resultStatus === "waiting_for_dependency" || root.status === "waiting") {
    if (!dependency || !authorizedTask(task) || (root.status !== "waiting" && root.status !== "running")) return "blocked"
    const proof = await readSettledApprovedFillDependencyPark(client, { ...identity, jobId: String(task.jobId) }, root.result)
    const currentApproval = !!wake && isExactReviewedSubmitWakeCandidate(wake) && validWakeId(wake.eventId)
      && wake.sessionId === identity.sessionId && wake.turnId === identity.fillTurnId && wake.waitId === identity.approvalId && wake.nextTurnRevision === root.turnRevision
      && root.status === "waiting" && root.leaseOwner === null && root.leaseExpiresAt === null
      && root.turnStatus === "waiting_for_approval" && root.turnSource === "user" && root.turnExecutionMode === "canonical_task_graph"
    const resumedApproval = resumed && matchesResumedApprovalOwner(root, identity, resumed)
    return proof && proof.stepCount === dependency.stepCount && proof.toolCallCount === dependency.toolCallCount
      ? currentApproval || resumedApproval ? "ordinary" : "parked" : "blocked"
  }
  if (root.status !== "running" && root.status !== "waiting_for_user") return "blocked"
  if (authorizedTask(task)) return root.result === null || ordinaryApprovalResult(root.result, identity.approvalId) ? "ordinary" : "blocked"
  return await exactPendingHandoff(client, identity, root, task, wake) ? "handoff_pending" : "blocked"
}
function validIdentity(value: ReviewedFillWakeIdentity): boolean {
  return [value.userId, value.sessionId, value.fillTurnId, value.rootTaskId, value.applicationTaskId,
    value.approvalId, value.itemId, value.toolCallId].every(validWakeId)
    && value.approvalId === `application-fill:${value.applicationTaskId}:${value.fillTurnId}`
    && value.itemId === `agent-wait:approval:${value.approvalId}`
    && value.toolCallId === `application-submit:${value.applicationTaskId}`
}
function exactRoot(row: Row | undefined, identity: ReviewedFillWakeIdentity): boolean {
  if (!row || row.id !== identity.rootTaskId || row.rootTaskId !== identity.rootTaskId
    || row.sessionId !== identity.sessionId || row.turnId !== identity.fillTurnId || row.parentTaskId !== null
    || row.role !== "orchestrator" || row.taskType !== "root" || row.depth !== 0 || row.attemptCount !== 1
    || row.interruptRequestedAt !== null || row.completedAt !== null || row.closedAt !== null
    || row.nextAttemptAt !== null || row.failureReason !== null) return false
  if (row.status === "waiting" || row.status === "waiting_for_user") return row.leaseOwner === null && row.leaseExpiresAt === null
  return row.status === "running" && validWakeId(row.leaseOwner)
    && readDate(row.leaseExpiresAt) !== null
}
function exactTask(row: Row | undefined, identity: ReviewedFillWakeIdentity): boolean {
  return !!row && row.id === identity.applicationTaskId && row.userId === identity.userId
    && row.sessionId === identity.sessionId && row.fillTurnId === identity.fillTurnId
    && row.fillTurnSessionId === identity.sessionId && row.fillTurnUserId === identity.userId
    && validWakeId(row.jobId)
}
function authorizedTask(row: Row): boolean {
  return row.status === "filling" && row.checkpoint === "submission_authorized" && validWakeId(row.workerTaskId)
}
async function exactPendingHandoff(client: Client, identity: ReviewedFillWakeIdentity, root: Row, task: Row,
  wake: AgentTurnWakeupPayload | undefined): Promise<boolean> {
  const marker = readReviewedFillMarker(root.turnInput)
  if (!wake || wake.status !== "approved" || wake.waitKind !== "approval" || root.turnStatus !== "waiting_for_approval"
    || root.turnSource !== "user" || root.turnExecutionMode !== "canonical_task_graph" || root.turnRevision !== wake.nextTurnRevision
    || !(ordinaryApprovalResult(root.result, identity.approvalId) || (root.status === "running" && root.result === null))
    || marker.kind !== "selected" || marker.sourceTurnId === identity.fillTurnId || task.question !== null
    || task.status !== "waiting_for_authorization" || task.checkpoint !== "form_filled" || task.workerTaskId !== null
    || !validWakeId(task.resumeId) || (task.coverLetterId !== null && !validWakeId(task.coverLetterId))) return false
  const jobId = String(task.jobId), digest = createHash("sha256")
    .update(JSON.stringify([identity.userId, identity.sessionId, identity.fillTurnId, identity.applicationTaskId, jobId, identity.approvalId])).digest("hex")
  const id = `application-submit-enqueue-handoff-${digest}`, key = `${HANDOFF_TOPIC}:${digest}`
  const rows = await client.query<Row>(`SELECT "id","aggregateId","topic","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "topic"=$1 AND "aggregateId"=$2 AND ("id"=$3 OR "idempotencyKey"=$4) LIMIT 2`,
  [HANDOFF_TOPIC, identity.sessionId, id, key])
  const outbox = rows.rows[0], handoff = readWakeRecord(outbox?.payload)
  if (rows.rows.length !== 1 || !outbox || !exactWakeKeys(handoff, HANDOFF_FIELDS) || outbox.id !== id || outbox.aggregateId !== identity.sessionId
    || outbox.topic !== HANDOFF_TOPIC || outbox.idempotencyKey !== key || outbox.publishedAt !== null || outbox.attemptCount !== 0
    || outbox.lastError !== null || handoff.schemaVersion !== HANDOFF_SCHEMA || handoff.userId !== identity.userId
    || handoff.sessionId !== identity.sessionId || handoff.fillTurnId !== identity.fillTurnId
    || handoff.applicationTaskId !== identity.applicationTaskId || handoff.jobId !== jobId || handoff.approvalId !== identity.approvalId
    || !validWakeId(handoff.decisionEventId) || !HEX_256.test(String(handoff.scopeHash ?? ""))
    || handoff.approvedTurnRevision !== wake.nextTurnRevision) return false
  const [scope, events] = await Promise.all([
    client.query<Row>(`SELECT approval."id",approval."userId",approval."sessionId",approval."turnId",approval."taskId",approval."jobId",
        approval."type",approval."status",approval."scopeHash",approval."resourceHash",approval."materialHash",approval."answersHash",
        approval."revision",approval."consumedAt",approval."decidedAt",approval."expiresAt",approval."payload" AS "approvalPayload",
        task."resumeId",task."coverLetterId",job."url" FROM "agent_approvals" approval
      JOIN "application_tasks" task ON task."id"=approval."taskId" AND task."userId"=approval."userId"
        AND task."sessionId"=approval."sessionId" AND task."fillTurnId"=approval."turnId"
        AND task."status"='waiting_for_authorization' AND task."checkpoint"='form_filled' AND task."workerTaskId" IS NULL
        AND task."question" IS NULL
      JOIN "Job" job ON job."id"=task."jobId" AND job."userId"=task."userId" AND job."status"='saved'
        AND job."workflowState"='ready_to_apply' AND job."appliedAt" IS NULL AND job."url" IS NOT NULL
      WHERE approval."id"=$1 AND approval."userId"=$2 AND approval."sessionId"=$3 AND approval."turnId"=$4
        AND approval."taskId"=$5 AND approval."jobId"=$6 AND approval."type"='submit_application'
        AND approval."status"='approved' AND approval."consumedAt" IS NULL LIMIT 2`,
    [identity.approvalId, identity.userId, identity.sessionId, identity.fillTurnId, identity.applicationTaskId, jobId]),
    client.query<Row>(`SELECT "id" AS "eventId","sessionId","turnId","itemId","taskId","sequence"::text AS "sequence","type","actor",
        "correlationId","causationId","idempotencyKey","payload" FROM "agent_events"
      WHERE "sessionId"=$1 AND "turnId"=$2 AND "itemId"=$3 AND "id" IN ($4,$5) LIMIT 3`,
    [identity.sessionId, identity.fillTurnId, identity.itemId, handoff.decisionEventId, wake.eventId]),
  ])
  const receipt = scope.rows[0], material = readWakeRecord(receipt?.approvalPayload)
  const decision = events.rows.find(event => event.eventId === handoff.decisionEventId), wakeEvent = events.rows.find(event => event.eventId === wake.eventId)
  const revision = receipt?.revision, decidedAt = readDate(receipt?.decidedAt), expiresAt = readDate(receipt?.expiresAt)
  const decisionBody = { waitKind: "approval", waitId: identity.approvalId, itemId: identity.itemId, turnId: identity.fillTurnId,
    toolCallId: identity.toolCallId, status: "approved", nextTurnRevision: wake.nextTurnRevision, answerAvailable: false }
  const receiptValid = scope.rows.length === 1 && events.rows.length === 2 && receipt?.id === identity.approvalId
    && receipt.userId === identity.userId && receipt.sessionId === identity.sessionId && receipt.turnId === identity.fillTurnId
    && receipt.taskId === identity.applicationTaskId && receipt.jobId === jobId && receipt.type === "submit_application"
    && receipt.status === "approved" && receipt.consumedAt === null && HEX_256.test(String(receipt.scopeHash ?? ""))
    && handoff.scopeHash === receipt.scopeHash && [receipt.resourceHash, receipt.materialHash, receipt.answersHash].every(value => HEX_256.test(String(value ?? "")))
    && Number.isSafeInteger(revision) && Number(revision) >= 0 && handoff.approvedTurnRevision === Number(revision) + 2
    && !!decidedAt && !!expiresAt && decidedAt.getTime() <= Date.now() && expiresAt.getTime() > Date.now()
    && material?.applicationTaskId === identity.applicationTaskId && material.jobId === jobId && material.resumeId === task.resumeId
    && material.coverLetterId === task.coverLetterId && receipt.resumeId === task.resumeId && receipt.coverLetterId === task.coverLetterId
    && typeof receipt.url === "string" && receipt.url.trim().length > 0
    && exactWakeKeys(material, ["applicationTaskId","coverLetterId","jobId","resumeId"])
  const decisionValid = sameWakeRowRecord(readWakeRecord(decision?.payload), decisionBody) && decision?.eventId === handoff.decisionEventId
    && decision.sessionId === identity.sessionId && decision.turnId === identity.fillTurnId && decision.itemId === identity.itemId
    && decision.taskId === identity.applicationTaskId && decision.type === "approval.resolved" && decision.actor === "user"
    && decision.correlationId === identity.approvalId && decision.causationId === identity.itemId
    && decision.idempotencyKey === `agent-wait-command:legacy-approval:${identity.approvalId}:approved`
    && typeof decision.sequence === "string" && decision.sequence !== "0"
  const wakeValid = !!wakeEvent && isExactWakeEnvelope(wakeEvent, wake) && wakeEvent.causationId === handoff.decisionEventId
    && typeof wakeEvent.sequence === "string" && wakeSequenceBefore(decision?.sequence, wakeEvent.sequence)
  return receiptValid && decisionValid && wakeValid
}

function readDate(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed instanceof Date && Number.isFinite(parsed.getTime()) ? parsed : null
}
function ordinaryApprovalResult(value: unknown, approvalId: string): boolean {
  const row = readWakeRecord(value)
  return Object.keys(row).sort().join(",") === "finalItemId,status,stepCount,toolCallCount,waitId"
    && row.status === "waiting_for_approval" && row.finalItemId === null && row.waitId === approvalId
    && Number.isSafeInteger(row.stepCount) && Number(row.stepCount) >= 0
    && Number.isSafeInteger(row.toolCallCount) && Number(row.toolCallCount) >= 0
}
