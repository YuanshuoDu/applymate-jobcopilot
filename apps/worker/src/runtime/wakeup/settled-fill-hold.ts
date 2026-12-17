import { createHash } from "node:crypto"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import { reviewedApplicationFillSelector } from "../reviewed-application-fill-binding.js"
import { protocolScope } from "../approval/types.js"
import type { ApplicationSubmitIdentity } from "../../queue/application-submit-fence.js"
import type pg from "pg"
import { AGENT_TURN_WAKEUP_TOPIC, SETTLED_FILL_WAKE_HOLD_MODE, type AgentTurnWakeupPayload,
  exactWakeKeys, isExactWakeEnvelope, matchesIssuedPayload, matchesWakePayload, parseWakeup, readWakeObject, readWakeRecord,
  readWakeCursor, sameWakeRowRecord, sameWakeup, type SettledFillWakeOwners, type WakeCursor,
  type WakeIdentity as WakeIdentityType, type WakeupConsumerOptions, type WakeRow, date, validWakeEventId,
  validWakeId, wakeSequenceBefore } from "./types.js"
export type { WakeIdentity } from "./types.js"

type WakeupPool = Pick<pg.Pool, "connect">
type App = WakeRow
export type SettledFillWakeHint = Readonly<{
  id: string; aggregateId: string; payload: unknown; createdAt?: Date | string; publishedAt?: Date | string | null; nominatedOwnerUserId?: string
}>

export type ReviewedFillMarker =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "selected"; sourceTurnId: string }>

export async function withWakeupTransaction<T>(pool: WakeupPool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

const TITLE = "Final submission authorization"
const BODY = "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission."
const HEX = /^[a-f0-9]{64}$/
const QUEUED_BODY = "User approved this job for background submission."
const ownerNominations = new WeakMap<object, Readonly<{ pool: object; userIds: readonly string[] }>>()
const ownerCursor = new WeakMap<object, number>()
const ownerRowCursor = new WeakMap<object, Map<string, WakeCursor>>()

/** Makes a process-local nomination that is valid only for this exact restricted Pool. */
export function createSettledFillWakeupOptions(pool: WakeupPool, userIds: readonly string[]): WakeupConsumerOptions {
  if (!userIds.length || userIds.length > 64 || userIds.some(userId => !validWakeId(userId))
    || new Set(userIds).size !== userIds.length) throw new TypeError("settled_fill_wakeup_owner_scope_invalid")
  const token = Object.freeze({}) as SettledFillWakeOwners
  ownerNominations.set(token, { pool, userIds: Object.freeze([...userIds]) })
  return Object.freeze({ settledFillWakeHold: SETTLED_FILL_WAKE_HOLD_MODE, settledFillWakeOwners: token })
}

/** Reads owner-scoped wake hints only after setting the tenant RLS context. */
export async function selectSettledFillWakeHints(
  pool: WakeupPool, options: WakeupConsumerOptions, batchSize: number,
): Promise<SettledFillWakeHint[]> {
  const scope = options.settledFillWakeOwners && ownerNominations.get(options.settledFillWakeOwners)
  if (options.settledFillWakeHold !== SETTLED_FILL_WAKE_HOLD_MODE || !scope || scope.pool !== pool)
    throw new Error("settled_fill_wakeup_owner_scope_unavailable")
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError("Wakeup batch size must be positive")
  const limit = Math.min(batchSize, 64), rowCursors = ownerRowCursor.get(pool) ?? new Map<string, WakeCursor>()
  ownerRowCursor.set(pool, rowCursors)
  const start = ownerCursor.get(pool) ?? 0
  ownerCursor.set(pool, (start + 1) % scope.userIds.length)
  const owners = [...scope.userIds.slice(start), ...scope.userIds.slice(0, start)]
  const queues: SettledFillWakeHint[][] = []
  for (const userId of owners) {
    let rows = await readOwnerHints(pool, userId, limit, rowCursors.get(userId))
    if (!rows.length && rowCursors.has(userId)) {
      rowCursors.delete(userId)
      rows = await readOwnerHints(pool, userId, limit)
    }
    queues.push(rows)
  }
  const selected: SettledFillWakeHint[] = []
  for (let offset = 0; selected.length < limit; offset++) {
    let found = false
    for (const queue of queues) {
      const row = queue[offset]
      if (row) { selected.push(row); found = true; if (selected.length === limit) break }
    }
    if (!found) break
  }
  for (const row of selected) {
    const cursor = readWakeCursor(row)
    if (!cursor || !row.nominatedOwnerUserId) throw new Error("settled_fill_wakeup_owner_cursor_invalid")
    rowCursors.set(row.nominatedOwnerUserId, cursor)
  }
  return selected
}

async function readOwnerHints(pool: WakeupPool, userId: string, limit: number, cursor?: WakeCursor): Promise<SettledFillWakeHint[]> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT set_config($1,$2,true)", ["app.user_id", userId])
    const result = await client.query<WakeRow>(`SELECT wake."id",wake."aggregateId",wake."payload",wake."createdAt"::text AS "createdAt",wake."publishedAt",
        session."userId" AS "nominatedOwnerUserId" FROM "agent_outbox" AS wake
      JOIN "agent_sessions" AS session ON session."id"=wake."aggregateId" AND session."userId"=$1
      WHERE wake."topic"=$2 AND wake."publishedAt" IS NULL
        AND ($3::timestamp IS NULL OR (wake."createdAt",wake."id")>($3::timestamp,$4::text))
      ORDER BY wake."createdAt",wake."id" LIMIT $5`, [userId, AGENT_TURN_WAKEUP_TOPIC, cursor?.createdAt ?? null, cursor?.id ?? null, limit])
    if (result.rows.some(row => row.nominatedOwnerUserId !== userId || !readWakeCursor(row)))
      throw new Error("settled_fill_wakeup_owner_scope_changed")
    await client.query("COMMIT")
    return result.rows as SettledFillWakeHint[]
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

export function readReviewedFillMarker(input: unknown): ReviewedFillMarker {
  const record = readWakeRecord(input)
  if (!record || !Object.hasOwn(record, "reviewedApplicationMaterialSource")) return { kind: "absent" }
  const selection = reviewedApplicationFillSelector(input)
  return selection.kind === "selected" ? selection : { kind: "invalid" }
}

export async function lockAndAcknowledge(client: pg.PoolClient, id: string, sessionId: string,
  payload: AgentTurnWakeupPayload, code: "settled_fill_approval_held" | "settled_fill_approval_blocked", userId: string): Promise<boolean> {
  const current = await client.query<WakeRow>(`SELECT wake."id",wake."aggregateId",wake."payload",wake."publishedAt" FROM "agent_outbox" AS wake
    WHERE wake."id"=$1 AND wake."topic"=$2 AND wake."aggregateId"=$3
      AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id"=$3 AND session."userId"=$4)
    FOR UPDATE OF wake`, [id, AGENT_TURN_WAKEUP_TOPIC, sessionId, userId])
  const row = current.rows[0]
  if (!row || row.publishedAt !== null) return false
  const currentPayload = parseWakeup(row.payload)
  if (row.aggregateId !== sessionId || sessionId !== payload.sessionId || !currentPayload || !sameWakeup(payload, currentPayload)
    || !isExactWakeEnvelope(row.payload, payload)) throw unavailable()
  const ack = await client.query(`UPDATE "agent_outbox" SET "publishedAt"=CURRENT_TIMESTAMP,
      "attemptCount"="attemptCount"+1,"lastError"=$4 WHERE "id"=$1 AND "topic"=$2 AND "aggregateId"=$3
      AND "publishedAt" IS NULL AND EXISTS (SELECT 1 FROM "agent_sessions" AS session
        WHERE session."id"=$3 AND session."userId"=$5)`, [id, AGENT_TURN_WAKEUP_TOPIC, sessionId, code, userId])
  if (ack.rowCount !== 1) throw new Error("settled_fill_wakeup_ack_missing")
  return true
}

export async function scopeMatches(approval: WakeRow, identity: ApplicationSubmitIdentity): Promise<boolean> {
  const expiresAt = date(approval.expiresAt), revision = approval.revision
  if (!expiresAt || !Number.isSafeInteger(revision) || !validWakeId(approval.nonceHash)) return false
  const scope = { userId: identity.userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, jobId: identity.jobId,
    toolCallId: "application-submit:" + identity.applicationTaskId, action: "submit_application" as const,
    resourceHash: String(approval.resourceHash), materialHash: String(approval.materialHash), answersHash: String(approval.answersHash),
    revision: Number(revision), expiresAt }
  return await hashApprovalScope(protocolScope(scope, String(approval.nonceHash))) === approval.scopeHash
}

export async function exactQueuePhase(client: pg.PoolClient, identity: ApplicationSubmitIdentity, app: WakeRow, job: WakeRow): Promise<boolean> {
  const digest = createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.approvalId])).digest("hex")
  const workerTaskId = `apply-submit-${digest}`, outboxId = `application-submit-outbox-${digest}`, key = `application-submit:${digest}`
  const queued = await client.query<WakeRow>(`SELECT "id","actor","body","data" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='submission_queued' LIMIT 2 FOR SHARE`, [identity.applicationTaskId])
  const outbox = await client.query<WakeRow>(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 2`, [outboxId, key])
  const prequeue = app.status === "waiting_for_authorization" && app.checkpoint === "form_filled" && app.workerTaskId === null
    && app.question === null && !!app.resumeId && job.status === "saved" && job.workflowState === "ready_to_apply"
    && job.appliedAt === null && validHttps(job.url)
  if (prequeue) return queued.rows.length === 0 && outbox.rows.length === 0
  if (app.status !== "filling" || app.checkpoint !== "submission_authorized" || app.workerTaskId !== workerTaskId
    || app.question !== null || !app.resumeId || job.status !== "saved" || job.workflowState !== "queued" || job.appliedAt !== null
    || !validHttps(job.url) || queued.rows.length !== 1 || outbox.rows.length !== 1) return false
  const event = queued.rows[0], data = readWakeObject(event?.data), row = outbox.rows[0], body = readWakeObject(row?.payload)
  const eventData = { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, approvalId: identity.approvalId, receiptId: identity.approvalId,
    constraintHash: identity.constraintHash, workerTaskId }
  const outboxData = { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, receiptId: identity.approvalId,
    constraintHash: identity.constraintHash, workerTaskId }
  if (event?.actor !== "user" || event.body !== QUEUED_BODY || !sameWakeRowRecord(data, eventData)
    || row.id !== outboxId || row.topic !== "application.submit.dispatch" || row.aggregateId !== identity.sessionId || row.idempotencyKey !== key
    || !body || !sameWakeRowRecord(body, { ...outboxData, submitPayload: body.submitPayload })) return false
  const submit = readWakeObject(body.submitPayload), applyUrl = typeof job.url === "string" ? job.url : ""
  const allowed = ["applicationTaskId", "jobId", "userId", "applyUrl", "personaId", "resumePath", "operation", "sessionId", "fillTurnId", "receiptId", "constraintHash"]
  return body.workerTaskId === workerTaskId && !!submit && matchesApplyTaskSubmitPayload(submit, {
    applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId, sessionId: identity.sessionId,
    fillTurnId: identity.fillTurnId, receiptId: identity.approvalId, constraintHash: identity.constraintHash,
  }) && Object.keys(submit).sort().join(",") === allowed.sort().join(",")
    && submit.applyUrl === applyUrl && submit.personaId === "server-side" && submit.resumePath === "" && submit.operation === "submit"
}

export function exactApprovedFillWait(input: Readonly<{
  payload: AgentTurnWakeupPayload
  identity: WakeIdentityType
  approval: WakeRow
  item: WakeRow
  events: readonly WakeRow[]
  consumedReservation: boolean
  allowExpired?: boolean
  now: Date
}>): boolean {
  const { payload, identity, approval, item, events } = input
  const data = readWakeRecord(approval.payload), impact = readWakeRecord(approval.impact), content = readWakeRecord(item.content)
  const itemImpact = readWakeRecord(content.impact), expiry = date(approval.expiresAt), decided = date(approval.decidedAt)
  const consumed = approval.status === "consumed"
  if (approval.id !== identity.approvalId || approval.userId !== identity.userId || approval.sessionId !== identity.sessionId
    || approval.turnId !== identity.turnId || approval.taskId !== identity.applicationTaskId || approval.jobId !== identity.jobId
    || approval.type !== "submit_application" || (approval.status !== "approved" && !consumed)
    || (consumed ? !input.consumedReservation || !date(approval.consumedAt) : approval.consumedAt !== null)
    || approval.title !== TITLE || approval.body !== BODY || approval.toolCallId !== identity.toolCallId
    || !HEX.test(String(approval.scopeHash)) || !HEX.test(String(approval.resourceHash))
    || !HEX.test(String(approval.materialHash)) || !HEX.test(String(approval.answersHash)) || !HEX.test(String(approval.nonceHash))
    || !Number.isSafeInteger(approval.revision) || Number(approval.revision) < 0 || !expiry || !decided
    || decided > input.now || decided > expiry || (!consumed && !input.allowExpired && expiry <= input.now)
    || (consumed && date(approval.consumedAt)!.getTime() > expiry.getTime())
    || !exactWakeKeys(data, ["applicationTaskId", "coverLetterId", "jobId", "resumeId"])
    || data.applicationTaskId !== identity.applicationTaskId || data.jobId !== identity.jobId
    || !exactWakeKeys(impact, ["externalSubmission", "jobId"]) || impact.externalSubmission !== true || impact.jobId !== identity.jobId
    || item.id !== identity.itemId || item.sessionId !== identity.sessionId || item.turnId !== identity.turnId
    || item.type !== "approval_request" || item.status !== "completed" || item.taskId !== null || item.stepId !== null
    || item.revision !== 1 || !exactWakeKeys(content, ["action", "approvalId", "body", "decision", "expiresAt", "impact",
      "receiptRevision", "respondedAt", "responseAvailable", "scopeHash", "title", "toolCallId", "waitKind"])
    || content.waitKind !== "approval" || content.approvalId !== identity.approvalId
    || content.toolCallId !== identity.toolCallId || content.action !== "submit_application" || content.title !== TITLE
    || content.body !== BODY || content.scopeHash !== approval.scopeHash || Number(content.receiptRevision) !== Number(approval.revision)
    || content.expiresAt !== expiry.toISOString() || content.decision !== "approved" || content.responseAvailable !== true
    || content.respondedAt !== decided.toISOString() || !exactWakeKeys(itemImpact, ["externalSubmission", "jobId"])
    || itemImpact.externalSubmission !== true || itemImpact.jobId !== identity.jobId
    || payload.waitKind !== "approval" || payload.status !== "approved" || payload.waitId !== identity.approvalId
    || payload.itemId !== identity.itemId || payload.turnId !== identity.turnId || payload.toolCallId !== identity.toolCallId
    || payload.nextTurnRevision !== identity.turnRevision || events.length !== 3) return false

  const issued = events.find(event => event.type === "approval.requested")
  const resolved = events.find(event => event.type === "approval.resolved")
  const wake = events.find(event => event.type === "turn.wakeup")
  if (!issued || !resolved || !wake || events.some(event => !validWakeEventId(event.id))
    || issued.sessionId !== identity.sessionId || issued.turnId !== identity.turnId || issued.taskId !== identity.applicationTaskId
    || issued.actor !== "orchestrator" || issued.correlationId !== identity.approvalId
    || issued.idempotencyKey !== "approval:" + identity.approvalId + ":requested"
    || !matchesIssuedPayload(issued.payload, identity, Number(approval.revision))
    || resolved.sessionId !== identity.sessionId || resolved.turnId !== identity.turnId || resolved.itemId !== identity.itemId
    || resolved.taskId !== identity.applicationTaskId || resolved.actor !== "user" || resolved.correlationId !== identity.approvalId
    || resolved.causationId !== identity.itemId || typeof resolved.idempotencyKey !== "string"
    || !resolved.idempotencyKey.startsWith("agent-wait-command:")
    || !matchesWakePayload(resolved.payload, identity, Number(approval.revision) + 2, false)
    || wake.id !== payload.eventId || wake.sessionId !== identity.sessionId || wake.turnId !== identity.turnId
    || wake.itemId !== identity.itemId || wake.taskId !== null || wake.actor !== "user"
    || wake.correlationId !== identity.turnId || wake.causationId !== resolved.id
    || wake.idempotencyKey !== resolved.idempotencyKey + ":wakeup"
    || !matchesWakePayload(wake.payload, identity, identity.turnRevision, true)) return false
  return wakeSequenceBefore(issued.sequence, resolved.sequence) && wakeSequenceBefore(resolved.sequence, wake.sequence)
}
export function unavailable(): Error { return new Error("settled_fill_wakeup_unavailable") }
export function validHttps(value: unknown): boolean { try { return typeof value === "string" && new URL(value).protocol === "https:" } catch { return false } }
