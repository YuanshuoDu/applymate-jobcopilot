import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { reviewedApplicationFillSelector } from "../reviewed-application-fill-binding.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { readCanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { hasExactApprovedFillWake } from "../wakeup/application-fill-terminal-only-receipt.js"
import { readReviewedFillWakeDisposition } from "../wakeup/reviewed-fill-wake-disposition.js"
import type { TurnLease } from "./lease.js"

export const ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA = "agent-harness.v2.active-reviewed-fill-step-origin.v1" as const
export const ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC = "agent.reviewed-fill.active-step-origin.v1" as const
const KEYS = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "turnOwnerId", "turnLeaseVersion",
  "turnLeaseStartedAt", "turnLeaseExpiresAt", "turnRevision", "rootAttemptCount", "rootLeaseOwnerId", "rootLeaseExpiresAt",
  "stepId", "stepOrdinal", "stepAttempt", "inputThroughSequence", "recordedAt"].sort()
type Client = Pick<PoolClient, "query">
type Row = Record<string, unknown>
type OriginDiagnosticStage = "input_scope" | "turn_scope" | "root_scope" | "root_lease"
  | "application_scope" | "prior_wait_shape" | "prior_wait_status" | "prior_wait_final_item" | "prior_wait_counts"
  | "prior_wait_application" | "prior_wait_id_missing" | "prior_wait_id_mismatch" | "prior_wait_dependency"
  | "lease_window" | "existing_record" | "insert" | "readback"

export type ActiveReviewedFillStepOrigin = Readonly<{
  schemaVersion: typeof ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA
  userId: string; sessionId: string; turnId: string; rootTaskId: string; turnOwnerId: string; turnLeaseVersion: number
  turnLeaseStartedAt: string; turnLeaseExpiresAt: string; turnRevision: number; rootAttemptCount: number
  rootLeaseOwnerId: string; rootLeaseExpiresAt: string; stepId: string; stepOrdinal: number; stepAttempt: number
  inputThroughSequence: string; recordedAt: string
}>
export type ActiveReviewedFillStepOriginRecord = Readonly<{
  outboxId: string; idempotencyKey: string; origin: ActiveReviewedFillStepOrigin
}>
export type ActiveReviewedFillStepOriginScope = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; stepId: string
}>
export type LockedReviewedFillTurn = Readonly<{
  id: unknown; sessionId: unknown; userId: unknown; source: unknown; executionMode: unknown; input: unknown
  rootTaskId: unknown; status: unknown; completedAt: unknown; error: unknown; revision: unknown
  leaseOwnerId: unknown; leaseVersion: unknown; leaseStartedAt: unknown; leaseExpiresAt: unknown
}>
export type ActiveReviewedFillStepOriginWrite = Readonly<{
  client: Client; owner: TurnExecutionOwnerFence; turn: LockedReviewedFillTurn
  stepId: string; stepOrdinal: number; stepAttempt: number; inputThroughSequence: bigint; mode: "created" | "replay"
}>

/** Adds or verifies an origin inside the caller's locked Session/Turn transaction. */
export async function retainActiveReviewedFillStepOriginWithClient(
  input: ActiveReviewedFillStepOriginWrite,
): Promise<ActiveReviewedFillStepOriginRecord | null> {
  const { client, owner, turn } = input
  const selector = reviewedApplicationFillSelector(turn.input)
  if (selector.kind === "absent") return null
  if (selector.kind !== "selected" || selector.sourceTurnId === owner.turnId || owner.kind !== "turn"
    || owner.taskId !== owner.rootTaskId || !validStepInput(input)) throw unconfirmed("input_scope")
  const root = await readLockedRoot(client, owner, turn)
  const apps = await client.query<Row>(`SELECT "id","userId","sessionId","jobId","fillTurnId","fillTurnSessionId","fillTurnUserId"
    FROM "application_tasks" WHERE "fillTurnId"=$1 AND "fillTurnSessionId"=$2 AND "fillTurnUserId"=$3
      AND "userId"=$3 AND "sessionId"=$2 LIMIT 2`, [owner.turnId, owner.sessionId, owner.userId])
  if (apps.rows.length !== 1 || !validApplication(apps.rows[0], owner)) throw unconfirmed("application_scope")
  const priorWaitFailure = priorWaitFailureStage(root.result, owner, apps.rows[0]?.id)
  if (priorWaitFailure && (priorWaitFailure !== "prior_wait_dependency"
    || !await exactResumedDependencyApproval(client, owner, turn, apps.rows[0], await databaseNow(client)))) {
    throw unconfirmed(priorWaitFailure)
  }
  const dbClock = await client.query<{ now: unknown }>(`SELECT clock_timestamp() AS "now"`)
  const recordedAt = iso(dbClock.rows[0]?.now), turnStarted = iso(root.turnLeaseStartedAt)
  const turnExpires = iso(root.turnLeaseExpiresAt), rootExpires = iso(root.rootLeaseExpiresAt)
  const deadline = root.absoluteDeadlineAt === null ? null : iso(root.absoluteDeadlineAt)
  if (!recordedAt || !turnStarted || !turnExpires || !rootExpires || (root.absoluteDeadlineAt !== null && !deadline)
    || new Date(turnStarted) > new Date(recordedAt) || new Date(turnExpires) <= new Date(recordedAt)
    || new Date(rootExpires) <= new Date(recordedAt) || (deadline !== null && new Date(deadline) <= new Date(recordedAt))) throw unconfirmed("lease_window")
  const origin = makeOrigin(owner, turn, root, input, recordedAt)
  const identity = originIdentity(owner.turnId, input.stepId)
  if (input.mode === "created") {
    const prior = await readRows(client, identity.idempotencyKey)
    if (prior.length !== 0) throw unconfirmed("existing_record")
    const inserted = await client.query<{ id: string }>(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"`,
    [identity.id, ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC, owner.sessionId, identity.idempotencyKey, JSON.stringify(origin)])
    if (inserted.rowCount !== 1 || inserted.rows.length !== 1 || inserted.rows[0]?.id !== identity.id) throw unconfirmed("insert")
  }
  const saved = await readActiveReviewedFillStepOriginWithClient(client, { ...scope(owner, input.stepId) })
  if (!saved || !sameCurrentOrigin(saved.origin, origin)) throw unconfirmed("readback")
  return saved
}

/** Reads one exact inert row on the supplied transaction client; it grants identity data only. */
export async function readActiveReviewedFillStepOriginWithClient(
  client: Client, requested: ActiveReviewedFillStepOriginScope,
): Promise<ActiveReviewedFillStepOriginRecord | null> {
  if (!validScope(requested)) return null
  const identity = originIdentity(requested.turnId, requested.stepId)
  const rows = await readRows(client, identity.idempotencyKey)
  if (rows.length !== 1) return null
  const row = rows[0]!, origin = parseOrigin(row.payload)
  if (!origin || row.id !== identity.id || row.topic !== ACTIVE_REVIEWED_FILL_STEP_ORIGIN_TOPIC
    || row.aggregateId !== requested.sessionId || row.idempotencyKey !== identity.idempotencyKey
    || row.publishedAt !== null || row.attemptCount !== 0 || row.lastError !== null
    || origin.userId !== requested.userId || origin.sessionId !== requested.sessionId || origin.turnId !== requested.turnId
    || origin.rootTaskId !== requested.rootTaskId || origin.stepId !== requested.stepId) return null
  return Object.freeze({ outboxId: identity.id, idempotencyKey: identity.idempotencyKey, origin })
}

async function exactResumedDependencyApproval(client: Client, owner: TurnExecutionOwnerFence, turn: LockedReviewedFillTurn,
  application: Row | undefined, now: Date | null): Promise<boolean> {
  if (!now || !application || !validId(application.id) || !validId(application.jobId)) return false
  const startedAt = iso(turn.leaseStartedAt), expiresAt = iso(turn.leaseExpiresAt), ownerExpiresAt = iso(owner.leaseExpiresAt)
  if (!startedAt || !expiresAt || expiresAt !== ownerExpiresAt || turn.leaseOwnerId !== owner.ownerId
    || turn.leaseVersion !== owner.leaseVersion) return false
  const lease: TurnLease = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
    ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: new Date(startedAt), leaseExpiresAt: new Date(expiresAt) }
  const proof = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease, rootTaskId: owner.rootTaskId, now })
  const approvalId = `application-fill:${application.id}:${owner.turnId}`
  if (!proof || proof.userId !== owner.userId || proof.sessionId !== owner.sessionId || proof.turnId !== owner.turnId
    || proof.rootTaskId !== owner.rootTaskId || proof.turnOwnerId !== owner.ownerId || proof.turnLeaseVersion !== owner.leaseVersion
    || proof.turnRevision !== Number(turn.revision) || proof.applicationTaskId !== application.id || proof.jobId !== application.jobId
    || proof.approvalId !== approvalId || proof.waitItemId !== `agent-wait:approval:${approvalId}`
    || proof.state !== "submission_authorized" || !validId(proof.workerTaskId) || !validId(proof.outboxId)) return false
  if (!await hasExactApprovedFillWake(client, lease, proof)) return false
  return await readReviewedFillWakeDisposition(client, {
    userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId,
    applicationTaskId: proof.applicationTaskId, approvalId: proof.approvalId, itemId: proof.waitItemId,
    toolCallId: `application-submit:${proof.applicationTaskId}`,
  }, undefined, { lease, approvalRevision: proof.approvalRevision, turnRevision: proof.turnRevision }) === "ordinary"
}

async function databaseNow(client: Client): Promise<Date | null> {
  const result = await client.query<{ now: unknown }>(`SELECT clock_timestamp() AS "now"`)
  const value = result.rows[0]?.now
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed instanceof Date && Number.isFinite(parsed.getTime()) ? parsed : null
}

async function readRows(client: Client, key: string): Promise<Row[]> {
  const result = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "idempotencyKey"=$1 LIMIT 2`, [key])
  return result.rows
}

async function readLockedRoot(client: Client, owner: TurnExecutionOwnerFence, turn: LockedReviewedFillTurn): Promise<Row> {
  if (turn.id !== owner.turnId || turn.sessionId !== owner.sessionId || turn.userId !== owner.userId || turn.source !== "user"
    || turn.executionMode !== "canonical_task_graph" || turn.rootTaskId !== owner.rootTaskId || turn.status !== "in_progress"
    || turn.completedAt != null || turn.error != null || turn.leaseOwnerId !== owner.ownerId || turn.leaseVersion !== owner.leaseVersion
    || !nonnegative(turn.revision) || !validId(owner.rootTaskId)) throw unconfirmed("turn_scope")
  const turns = await client.query<Row>(`SELECT root."id",root."status",root."role",root."taskType",root."depth",root."parentTaskId",
      root."attemptCount",root."leaseOwner",root."leaseExpiresAt",root."absoluteDeadlineAt",root."interruptRequestedAt",
      root."failureReason",root."completedAt",root."closedAt",root."nextAttemptAt",root."result",
      turn."leaseStartedAt",turn."leaseExpiresAt" AS "turnLeaseExpiresAt"
    FROM "sub_agent_tasks" root JOIN "agent_turns" turn ON turn."id"=root."turnId" AND turn."sessionId"=root."sessionId"
    WHERE root."id"=$1 AND root."rootTaskId"=$1 AND root."parentTaskId" IS NULL AND root."depth"=0
      AND root."role"='orchestrator' AND root."taskType"='root' AND root."status"='running' AND root."attemptCount"=1
      AND root."leaseOwner"=$2 AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL
      AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
      AND turn."id"=$3 AND turn."sessionId"=$4 AND turn."userId"=$5 AND turn."rootTaskId"=$1
      AND turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."status"='in_progress'
      AND turn."leaseOwnerId"=$2 AND turn."leaseVersion"=$6 AND turn."completedAt" IS NULL AND turn."error" IS NULL
      AND root."leaseExpiresAt"=turn."leaseExpiresAt" FOR UPDATE OF root`,
  [owner.rootTaskId, owner.ownerId, owner.turnId, owner.sessionId, owner.userId, owner.leaseVersion])
  const row = turns.rows[0]
  if (turns.rows.length !== 1 || !row || row.id !== owner.rootTaskId || row.role !== "orchestrator" || row.taskType !== "root"
    || row.depth !== 0 || row.parentTaskId !== null || row.status !== "running" || row.attemptCount !== 1
    || row.leaseOwner !== owner.ownerId || row.interruptRequestedAt != null || row.failureReason != null || row.completedAt != null
    || row.closedAt != null || row.nextAttemptAt != null) throw unconfirmed("root_scope")
  const turnStarted = iso(turn.leaseStartedAt), rootTurnStarted = iso(row.leaseStartedAt)
  const turnExpires = iso(turn.leaseExpiresAt), rootExpires = iso(row.turnLeaseExpiresAt), rootLeaseExpires = iso(row.leaseExpiresAt)
  if (!turnStarted || !turnExpires || turnStarted !== rootTurnStarted || turnExpires !== rootExpires || turnExpires !== rootLeaseExpires
    || turn.leaseExpiresAt === null || (row.absoluteDeadlineAt !== null && !iso(row.absoluteDeadlineAt))) throw unconfirmed("root_lease")
  return { ...row, turnLeaseStartedAt: turnStarted, turnLeaseExpiresAt: turnExpires, rootLeaseExpiresAt: rootLeaseExpires }
}

function validApplication(row: Row | undefined, owner: TurnExecutionOwnerFence): boolean {
  return !!row && validId(row.id) && validId(row.jobId) && row.userId === owner.userId && row.sessionId === owner.sessionId
    && row.fillTurnId === owner.turnId && row.fillTurnSessionId === owner.sessionId && row.fillTurnUserId === owner.userId
}
function priorWaitFailureStage(value: unknown, owner: TurnExecutionOwnerFence, applicationTaskId: unknown): OriginDiagnosticStage | null {
  if (value === null) return null
  const result = record(value)
  if (!result) return "prior_wait_shape"
  if (result.status === "waiting_for_dependency") return "prior_wait_dependency"
  if (Object.keys(result).sort().join("\0") !== ["finalItemId", "status", "stepCount", "toolCallCount", "waitId"].sort().join("\0")) return "prior_wait_shape"
  if (result.status !== "waiting_for_approval") return "prior_wait_status"
  if (result.finalItemId !== null) return "prior_wait_final_item"
  if (!nonnegative(result.stepCount) || !nonnegative(result.toolCallCount)) return "prior_wait_counts"
  if (!validId(applicationTaskId)) return "prior_wait_application"
  if (result.waitId === null) return "prior_wait_id_missing"
  return result.waitId === `application-fill:${applicationTaskId}:${owner.turnId}` ? null : "prior_wait_id_mismatch"
}
function makeOrigin(owner: TurnExecutionOwnerFence, _turn: LockedReviewedFillTurn, root: Row, step: ActiveReviewedFillStepOriginWrite,
  recordedAt: string): ActiveReviewedFillStepOrigin {
  return Object.freeze({ schemaVersion: ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA, userId: owner.userId, sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, turnOwnerId: owner.ownerId, turnLeaseVersion: owner.leaseVersion,
    turnLeaseStartedAt: root.turnLeaseStartedAt as string, turnLeaseExpiresAt: root.turnLeaseExpiresAt as string,
    turnRevision: Number(step.turn.revision), rootAttemptCount: Number(root.attemptCount), rootLeaseOwnerId: String(root.leaseOwner),
    rootLeaseExpiresAt: root.rootLeaseExpiresAt as string, stepId: step.stepId, stepOrdinal: step.stepOrdinal,
    stepAttempt: step.stepAttempt, inputThroughSequence: step.inputThroughSequence.toString(), recordedAt })
}
function sameCurrentOrigin(left: ActiveReviewedFillStepOrigin, right: ActiveReviewedFillStepOrigin): boolean {
  return left.userId === right.userId && left.sessionId === right.sessionId && left.turnId === right.turnId
    && left.rootTaskId === right.rootTaskId && left.turnOwnerId === right.turnOwnerId && left.turnLeaseVersion === right.turnLeaseVersion
    && left.turnLeaseStartedAt === right.turnLeaseStartedAt && left.turnRevision === right.turnRevision
    && left.rootAttemptCount === right.rootAttemptCount && left.rootLeaseOwnerId === right.rootLeaseOwnerId
    && left.stepId === right.stepId && left.stepOrdinal === right.stepOrdinal && left.stepAttempt === right.stepAttempt
    && left.inputThroughSequence === right.inputThroughSequence
}
function parseOrigin(value: unknown): ActiveReviewedFillStepOrigin | null {
  const row = record(value)
  if (!row || Object.keys(row).sort().join("\0") !== KEYS.join("\0") || row.schemaVersion !== ACTIVE_REVIEWED_FILL_STEP_ORIGIN_SCHEMA
    || !["userId","sessionId","turnId","rootTaskId","turnOwnerId","rootLeaseOwnerId","stepId"].every(key => validId(row[key]))
    || !positive(row.turnLeaseVersion) || !positive(row.rootAttemptCount) || row.rootAttemptCount !== 1
    || !nonnegative(row.turnRevision) || !nonnegative(row.stepOrdinal) || !positive(row.stepAttempt)
    || !sequence(row.inputThroughSequence) || ![row.turnLeaseStartedAt,row.turnLeaseExpiresAt,row.rootLeaseExpiresAt,row.recordedAt].every(validIso)
    || row.turnOwnerId !== row.rootLeaseOwnerId || row.turnLeaseExpiresAt !== row.rootLeaseExpiresAt
    || new Date(String(row.turnLeaseStartedAt)) > new Date(String(row.recordedAt))
    || new Date(String(row.turnLeaseExpiresAt)) <= new Date(String(row.recordedAt))) return null
  return Object.freeze(row as unknown as ActiveReviewedFillStepOrigin)
}
function validStepInput(value: ActiveReviewedFillStepOriginWrite): boolean {
  return validId(value.stepId) && nonnegative(value.stepOrdinal) && positive(value.stepAttempt)
    && typeof value.inputThroughSequence === "bigint" && value.inputThroughSequence >= 0n && value.inputThroughSequence <= MAX_SEQUENCE
}
function validScope(scope: ActiveReviewedFillStepOriginScope): boolean {
  return [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, scope.stepId].every(validId)
}
function scope(owner: TurnExecutionOwnerFence, stepId: string): ActiveReviewedFillStepOriginScope {
  return { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId }
}
function originIdentity(turnId: string, stepId: string) {
  const idempotencyKey = `active-reviewed-fill-step-origin:v1:${createHash("sha256").update(`${turnId}\0${stepId}`).digest("hex")}`
  return { id: `agent-reviewed-fill-step-origin-${createHash("sha256").update(idempotencyKey).digest("hex")}`, idempotencyKey }
}
function record(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { return Object.getPrototypeOf(value) === Object.prototype ? value as Row : null } catch { return null }
}
function validId(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value) }
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 }
const MAX_SEQUENCE = 9_223_372_036_854_775_807n
function sequence(value: unknown): value is string { return typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= MAX_SEQUENCE }
function iso(value: unknown): string | null { const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date.toISOString() : null }
function validIso(value: unknown): value is string { return typeof value === "string" && iso(value) === value }
function unconfirmed(stage: OriginDiagnosticStage): Error {
  const error = new Error("active_reviewed_fill_step_origin_unconfirmed")
  error.name = "TurnEnginePersistenceConflict"
  Object.defineProperty(error, "activeReviewedFillStepOriginDiagnostic", { value: `active_reviewed_fill_origin_${stage}_invalid` })
  return error
}
