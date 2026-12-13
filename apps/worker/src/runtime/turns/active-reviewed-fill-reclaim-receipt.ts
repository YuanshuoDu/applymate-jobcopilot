import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "../../db/application-task-state.js"
import { readActiveReviewedFillSubmitGenerationReceipt, type ActiveReviewedFillSubmitGeneration } from "../../db/active-reviewed-fill-submit-generation.js"
import type { SubmissionRequestProof } from "../../db/reviewed-application-submit-request-fence.js"
import { readSettledApprovedFillDependencyPark } from "../../queue/settled-approved-fill-dependency-park.js"
import { activeReviewedFillReclaimKeyPrefix, parseTurnJobPayload } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey } from "./recovery-scanner-common.js"

export { activeReviewedFillReclaimKeyPrefix } from "./lease.js"

export const ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA = "agent-harness.v2.active-reviewed-fill-reclaim.v1" as const
export const ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC = "agent.reviewed-fill.active-reclaim.v1" as const
export class ActiveReviewedFillReclaimReceiptWriteError extends Error {
  readonly candidateLocalReceiptWriteFailure = true

  constructor(message: string) {
    super(message)
    this.name = "ActiveReviewedFillReclaimReceiptWriteError"
  }
}
export function isActiveReviewedFillReclaimReceiptWriteError(error: unknown): error is ActiveReviewedFillReclaimReceiptWriteError {
  return typeof error === "object" && error !== null && "name" in error
    && error.name === "ActiveReviewedFillReclaimReceiptWriteError"
    && "candidateLocalReceiptWriteFailure" in error && error.candidateLocalReceiptWriteFailure === true
}
const BODY_KEYS = ["schemaVersion","generationEventId","sourceTurnId","rootTaskId","rootAttemptCount","rootLeaseOwnerId","rootLeaseExpiresAt",
  "fillerTaskId","fillerAttemptCount","userId","sessionId","turnId","fillTurnId","applicationTaskId","jobId","workerTaskId",
  "approvalId","constraintHash","reservationId","artifactHash","consumedAt","executionId","startEventId","turnOwnerId",
  "turnLeaseVersion","turnLeaseStartedAt","generationLeaseExpiresAt","turnRevision","effectiveLeaseExpiresAt","effectiveRootLeaseExpiresAt",
  "priorDispatchId","priorDispatchKey","priorDispatchOwnerId","priorDispatchAttemptCount","priorDispatchPublishedAt",
  "queuedStatus","queuedLeaseOwnerId","queuedLeaseStartedAt","queuedLeaseExpiresAt","queuedLeaseVersion","queuedRevision","reclaimedAt"].sort()

export type ActiveReviewedFillReclaimReceipt = Readonly<{
  schemaVersion: typeof ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA; generationEventId: string; sourceTurnId: string; rootTaskId: string
  rootAttemptCount: number; rootLeaseOwnerId: string; rootLeaseExpiresAt: string; fillerTaskId: string; fillerAttemptCount: number
  userId: string; sessionId: string; turnId: string; fillTurnId: string; applicationTaskId: string; jobId: string; workerTaskId: string
  approvalId: string; constraintHash: string; reservationId: string; artifactHash: string; consumedAt: string; executionId: string; startEventId: string
  turnOwnerId: string; turnLeaseVersion: number; turnLeaseStartedAt: string; generationLeaseExpiresAt: string; turnRevision: number
  effectiveLeaseExpiresAt: string; effectiveRootLeaseExpiresAt: string; queuedStatus: "queued"; queuedLeaseOwnerId: null
  priorDispatchId: string; priorDispatchKey: string; priorDispatchOwnerId: string; priorDispatchAttemptCount: number; priorDispatchPublishedAt: string
  queuedLeaseStartedAt: null; queuedLeaseExpiresAt: null; queuedLeaseVersion: number; queuedRevision: number; reclaimedAt: string
}>
export type ActiveReviewedFillReclaimScope = Readonly<{ userId: string; sessionId: string; turnId: string }>
export type ActiveReviewedFillReclaimRecord = Readonly<{
  outboxId: string; idempotencyKey: string; receipt: ActiveReviewedFillReclaimReceipt
}>

export type ActiveReviewedFillReclaimCas = Readonly<{
  id: string; userId: string; sessionId: string; sessionUserId: string; sessionStatus: string; rootTaskId: string | null
  source: string; executionMode: string | null; leaseOwnerId: string | null; leaseVersion: number
  leaseStartedAt: Date | string | null; leaseExpiresAt: Date | string | null; revision: number
  queuedLeaseVersion: number; queuedRevision: number
}>

/** Record only an exact expired reviewed generation; ordinary scanner reclamation remains independent. */
export async function recordActiveReviewedFillReclaimReceipt(client: PoolClient, row: ActiveReviewedFillReclaimCas, now: Date): Promise<boolean> {
  if (!validDate(now) || row.source !== "user" || row.executionMode !== "canonical_task_graph" || row.sessionStatus !== "running"
    || row.userId !== row.sessionUserId || !validId(row.id) || !validId(row.userId) || !validId(row.sessionId)
    || !validId(row.rootTaskId) || !validId(row.leaseOwnerId) || !positive(row.leaseVersion) || !nonnegative(row.revision)
    || !nonnegative(row.queuedRevision) || row.queuedLeaseVersion !== row.leaseVersion + 1
    || row.queuedRevision !== row.revision + 1) return false
  const started = iso(row.leaseStartedAt), effectiveExpiry = iso(row.leaseExpiresAt)
  if (!started || !effectiveExpiry || new Date(effectiveExpiry) > now) return false
  const candidate = await readCandidate(client, row)
  if (!candidate || !matchesGeneration(candidate, row, started)) return false
  const root = await client.query<Record<string, unknown>>(`SELECT "id","status","role","taskType","attemptCount","leaseOwner","leaseExpiresAt",
      "interruptRequestedAt","failureReason","completedAt","closedAt","nextAttemptAt","result"
    FROM "sub_agent_tasks" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 AND "parentTaskId" IS NULL
      AND "depth"=0 FOR SHARE`, [candidate.rootTaskId, row.sessionId, row.id])
  const r = root.rows[0], rootExpiry = iso(r?.leaseExpiresAt as Date | string | null | undefined)
  if (root.rows.length !== 1 || r?.status !== "running" || r.role !== "orchestrator" || r.taskType !== "root"
    || r.attemptCount !== candidate.rootAttemptCount || r.leaseOwner !== row.leaseOwnerId || rootExpiry !== effectiveExpiry
    || r.interruptRequestedAt != null || r.failureReason != null || r.completedAt != null || r.closedAt != null || r.nextAttemptAt != null) return false
  const filler = await client.query<Record<string, unknown>>(`SELECT "id","status","attemptCount","leaseOwner","leaseExpiresAt","interruptRequestedAt"
    FROM "sub_agent_tasks" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$4
      AND "role"='application_filler' AND "taskType"='application_fill_for_review' LIMIT 2 FOR SHARE`,
  [candidate.fillerTaskId, row.sessionId, row.id, candidate.rootTaskId])
  const f = filler.rows[0]
  if (filler.rows.length !== 1 || f?.id !== candidate.fillerTaskId || f.status !== "completed" || f.attemptCount !== candidate.fillerAttemptCount
    || f.leaseOwner != null || f.leaseExpiresAt != null || f.interruptRequestedAt != null) return false
  if (isDependencyPark(r.result)) {
    const previous = await client.query<{ userId: string | null }>(`SELECT current_setting('app.user_id', true) AS "userId"`)
    if (previous.rows.length !== 1 || (previous.rows[0]?.userId !== null && typeof previous.rows[0]?.userId !== "string")) return false
    await client.query(`SELECT set_config('app.user_id',$1,true)`, [row.userId])
    let dependency: Awaited<ReturnType<typeof readSettledApprovedFillDependencyPark>>
    try {
      dependency = await readSettledApprovedFillDependencyPark(client, { userId: candidate.userId, sessionId: candidate.sessionId,
        fillTurnId: candidate.fillTurnId, rootTaskId: candidate.rootTaskId, applicationTaskId: candidate.applicationTaskId,
        jobId: candidate.jobId, approvalId: candidate.approvalId }, r.result)
    } finally {
      await client.query(`SELECT set_config('app.user_id',$1,true)`, [previous.rows[0]?.userId ?? ""])
    }
    if (!dependency || dependency.fillerTaskId !== f.id || dependency.fillerAttemptCount !== f.attemptCount) return false
  }
  const stopped = await client.query(`SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='turn.interrupted' LIMIT 1`, [row.sessionId, row.id])
  if (stopped.rows.length) return false
  const paused = await client.query(`SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=$1 AND pause."turnId"=$2
    AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" resume
      WHERE resume."sessionId"=pause."sessionId" AND resume."turnId"=pause."turnId"
        AND resume."type"='session.resume_requested' AND resume."sequence">pause."sequence") LIMIT 1`, [row.sessionId, row.id])
  if (paused.rows.length) return false
  const prefix = activeReviewedFillReclaimKeyPrefix(row.id)
  const prior = await client.query(`SELECT 1 FROM "agent_outbox" WHERE left("idempotencyKey",length($1))=$1 LIMIT 2`, [prefix])
  if (prior.rows.length) return false
  const priorDispatch = await readPriorDispatch(client, row)
  if (!priorDispatch) return false
  const receipt = makeReceipt(candidate, row, started, effectiveExpiry, rootExpiry!, priorDispatch, now.toISOString())
  const identity = rowIdentity(receipt)
  let inserted
  try {
    inserted = await client.query<{ id: string }>(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING "id"`,
    [identity.id, ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC, receipt.sessionId, identity.idempotencyKey, JSON.stringify(receipt)])
  } catch (error) {
    if (!isCandidateLocalReceiptWriteFailure(error)) throw error
    throw new ActiveReviewedFillReclaimReceiptWriteError("active_reviewed_fill_reclaim_receipt_write_failed")
  }
  if (inserted.rowCount !== 1 || inserted.rows.length !== 1 || inserted.rows[0]?.id !== identity.id) {
    throw new ActiveReviewedFillReclaimReceiptWriteError("active_reviewed_fill_reclaim_receipt_unconfirmed")
  }
  return true
}

/** Reads the one immutable first-link record under the caller's trusted owner/session/Turn scope. */
export async function readActiveReviewedFillReclaimReceipt(client: PoolClient, scope: ActiveReviewedFillReclaimScope): Promise<ActiveReviewedFillReclaimRecord | null> {
  if (!validId(scope.userId) || !validId(scope.sessionId) || !validId(scope.turnId)) return null
  const result = await client.query<Record<string, unknown>>(`SELECT "id","topic","aggregateId","idempotencyKey","payload"
    FROM "agent_outbox" WHERE left("idempotencyKey",length($1))=$1 LIMIT 2`, [activeReviewedFillReclaimKeyPrefix(scope.turnId)])
  const record = result.rows.length === 1 ? parseReceipt(result.rows[0]) : null
  return record?.receipt.userId === scope.userId && record.receipt.sessionId === scope.sessionId
    && record.receipt.turnId === scope.turnId ? record : null
}

async function readCandidate(client: PoolClient, row: ActiveReviewedFillReclaimCas): Promise<ActiveReviewedFillSubmitGeneration | null> {
  const result = await client.query<Record<string, unknown>>(`SELECT app."id" AS "applicationTaskId",app."userId",app."sessionId",app."jobId",
      app."fillTurnId",app."fillTurnSessionId",app."fillTurnUserId",app."workerTaskId",event."data"
    FROM "application_tasks" app JOIN "application_task_events" event ON event."taskId"=app."id"
      AND event."type"='reviewed_fill_submit_generation_captured'
    JOIN "Job" job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."fillTurnId"=$1 AND app."sessionId"=$2 AND app."userId"=$3 LIMIT 2`, [row.id, row.sessionId, row.userId])
  if (result.rows.length !== 1) return null
  const app = result.rows[0]!, data = record(app.data)
  if (!data) return null
  const text = (key: string) => validId(data[key]) ? data[key] as string : null
  const userId=text("userId"), sessionId=text("sessionId"), turnId=text("turnId"), fillTurnId=text("fillTurnId")
  const applicationTaskId=text("applicationTaskId"), jobId=text("jobId"), workerTaskId=text("workerTaskId")
  const approvalId=text("approvalId"), constraintHash=text("constraintHash"), executionId=text("executionId")
  const sourceTurnId=text("sourceTurnId"), reservationId=text("reservationId"), artifactHash=text("artifactHash"), consumedAt=text("consumedAt")
  if (![userId,sessionId,turnId,fillTurnId,applicationTaskId,jobId,workerTaskId,approvalId,constraintHash,executionId,
    sourceTurnId,reservationId,artifactHash,consumedAt].every(Boolean)) return null
  const scope: ApplicationSubmissionStartScope = { userId:userId!,sessionId:sessionId!,turnId:turnId!,fillTurnId:fillTurnId!,
    applicationTaskId:applicationTaskId!,jobId:jobId!,workerTaskId:workerTaskId!,approvalId:approvalId!,constraintHash:constraintHash!,executionId:executionId! }
  const proof: SubmissionRequestProof = { kind:"reviewed",sourceTurnId:sourceTurnId!,reservationId:reservationId!,artifactHash:artifactHash!,consumedAt:consumedAt! }
  const generation = await readActiveReviewedFillSubmitGenerationReceipt(client, scope, proof)
  return generation && app.applicationTaskId===scope.applicationTaskId && app.userId===scope.userId && app.sessionId===scope.sessionId
    && app.jobId===scope.jobId && app.fillTurnId===scope.fillTurnId && app.fillTurnSessionId===scope.sessionId
    && app.fillTurnUserId===scope.userId && app.workerTaskId===scope.workerTaskId ? generation : null
}

function matchesGeneration(g: ActiveReviewedFillSubmitGeneration, row: ActiveReviewedFillReclaimCas, started: string): boolean {
  return g.userId===row.userId && g.sessionId===row.sessionId && g.turnId===row.id && g.fillTurnId===row.id
    && g.rootTaskId===row.rootTaskId && g.turnOwnerId===row.leaseOwnerId && g.turnLeaseVersion===row.leaseVersion
    && g.turnLeaseStartedAt===started && g.turnRevision===row.revision && g.turnId===g.fillTurnId
}
type PriorDispatch = Readonly<{ id: string; key: string; ownerId: string; attemptCount: number; publishedAt: string }>
async function readPriorDispatch(client: PoolClient, row: ActiveReviewedFillReclaimCas): Promise<PriorDispatch | null> {
  const key=turnDispatchKey(row.id)
  const result=await client.query<Record<string,unknown>>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","attemptCount","publishedAt","lastError"
    FROM "agent_outbox" WHERE "topic"=$1 AND "aggregateId"=$2 AND "idempotencyKey"=$3 FOR UPDATE`,
  [TURN_DISPATCH_TOPIC,row.sessionId,key])
  const dispatch=result.rows[0], payload=parseTurnJobPayload(dispatch?.payload), publishedAt=iso(dispatch?.publishedAt)
  if(result.rows.length!==1||!dispatch||!validId(dispatch.id)||dispatch.topic!==TURN_DISPATCH_TOPIC||dispatch.aggregateId!==row.sessionId
    ||dispatch.idempotencyKey!==key||!payload||payload.turnId!==row.id||payload.sessionId!==row.sessionId
    ||payload.ownerId!==row.leaseOwnerId||!positive(dispatch.attemptCount)||!publishedAt||dispatch.lastError!==null) return null
  return Object.freeze({id:dispatch.id,key,ownerId:payload.ownerId,attemptCount:dispatch.attemptCount,publishedAt})
}
function makeReceipt(g: ActiveReviewedFillSubmitGeneration, row: ActiveReviewedFillReclaimCas, started: string,
  effectiveExpiry: string, rootExpiry: string, priorDispatch: PriorDispatch, reclaimedAt: string): ActiveReviewedFillReclaimReceipt {
  return Object.freeze({ schemaVersion:ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA,generationEventId:`evt_reviewed_submit_generation_${g.executionId}`,
    sourceTurnId:g.sourceTurnId,rootTaskId:g.rootTaskId,rootAttemptCount:g.rootAttemptCount,rootLeaseOwnerId:g.turnOwnerId,
    rootLeaseExpiresAt:rootExpiry,fillerTaskId:g.fillerTaskId,fillerAttemptCount:g.fillerAttemptCount,userId:g.userId,
    sessionId:g.sessionId,turnId:g.turnId,fillTurnId:g.fillTurnId,applicationTaskId:g.applicationTaskId,jobId:g.jobId,
    workerTaskId:g.workerTaskId,approvalId:g.approvalId,constraintHash:g.constraintHash,reservationId:g.reservationId,
    artifactHash:g.artifactHash,consumedAt:g.consumedAt,executionId:g.executionId,startEventId:g.startEventId,
    turnOwnerId:row.leaseOwnerId!,turnLeaseVersion:row.leaseVersion,turnLeaseStartedAt:started,generationLeaseExpiresAt:g.turnLeaseExpiresAt,
    turnRevision:row.revision,effectiveLeaseExpiresAt:effectiveExpiry,effectiveRootLeaseExpiresAt:rootExpiry,
    priorDispatchId:priorDispatch.id,priorDispatchKey:priorDispatch.key,priorDispatchOwnerId:priorDispatch.ownerId,
    priorDispatchAttemptCount:priorDispatch.attemptCount,priorDispatchPublishedAt:priorDispatch.publishedAt,
    queuedStatus:"queued",queuedLeaseOwnerId:null,queuedLeaseStartedAt:null,queuedLeaseExpiresAt:null,
    queuedLeaseVersion:row.queuedLeaseVersion,queuedRevision:row.queuedRevision,reclaimedAt })
}
function rowIdentity(receipt: ActiveReviewedFillReclaimReceipt) {
  const idempotencyKey=`${activeReviewedFillReclaimKeyPrefix(receipt.turnId)}${receipt.turnLeaseVersion}:${receipt.executionId}`
  const id=`agent-active-reviewed-fill-reclaim-${createHash("sha256").update(idempotencyKey).digest("hex")}`
  return { id,idempotencyKey }
}
function parseReceipt(value: unknown): ActiveReviewedFillReclaimRecord | null {
  const row=record(value), payload=record(row?.payload)
  if(!row||!payload||Object.keys(payload).sort().join("\0")!==BODY_KEYS.join("\0")
    ||payload.schemaVersion!==ACTIVE_REVIEWED_FILL_RECLAIM_SCHEMA||payload.queuedStatus!=="queued"
    ||payload.queuedLeaseOwnerId!==null||payload.queuedLeaseStartedAt!==null||payload.queuedLeaseExpiresAt!==null
    ||!Number.isSafeInteger(payload.rootAttemptCount)||payload.rootAttemptCount!==1
    ||!positive(payload.fillerAttemptCount)||!positive(payload.turnLeaseVersion)||!nonnegative(payload.turnRevision)
    ||payload.queuedLeaseVersion!==Number(payload.turnLeaseVersion)+1||payload.queuedRevision!==Number(payload.turnRevision)+1
    ||payload.turnOwnerId!==payload.rootLeaseOwnerId||payload.rootLeaseOwnerId!==payload.turnOwnerId
    ||payload.priorDispatchKey!==turnDispatchKey(String(payload.turnId))||payload.priorDispatchOwnerId!==payload.turnOwnerId
    ||!positive(payload.priorDispatchAttemptCount)
    ||payload.rootLeaseExpiresAt!==payload.effectiveRootLeaseExpiresAt||payload.generationEventId!==`evt_reviewed_submit_generation_${String(payload.executionId)}`
    ||payload.startEventId!==`evt_${String(payload.executionId)}`||!allIds(payload)||!allDates(payload)
    ||!/^([a-f0-9]{64})$/.test(String(payload.constraintHash))||!/^([a-f0-9]{64})$/.test(String(payload.artifactHash))
    ||new Date(String(payload.generationLeaseExpiresAt))<=new Date(String(payload.turnLeaseStartedAt))) return null
  const receipt=payload as unknown as ActiveReviewedFillReclaimReceipt, identity=rowIdentity(receipt)
  return row.id===identity.id&&row.idempotencyKey===identity.idempotencyKey&&row.topic===ACTIVE_REVIEWED_FILL_RECLAIM_TOPIC
    &&row.aggregateId===receipt.sessionId&&new Date(receipt.effectiveLeaseExpiresAt)<=new Date(receipt.reclaimedAt)
    &&receipt.effectiveLeaseExpiresAt===receipt.effectiveRootLeaseExpiresAt
    ?Object.freeze({outboxId:identity.id,idempotencyKey:identity.idempotencyKey,receipt:Object.freeze(receipt)}):null
}
function allIds(v: Record<string, unknown>): boolean {
  return ["generationEventId","sourceTurnId","rootTaskId","rootLeaseOwnerId","fillerTaskId","userId","sessionId","turnId","fillTurnId",
    "applicationTaskId","jobId","workerTaskId","approvalId","reservationId","executionId","startEventId","turnOwnerId"]
    .every(k=>validId(v[k]))&&validId(v.priorDispatchId)&&validId(v.priorDispatchOwnerId)
}
function allDates(v: Record<string, unknown>): boolean {
  return ["rootLeaseExpiresAt","turnLeaseStartedAt","generationLeaseExpiresAt","effectiveLeaseExpiresAt","effectiveRootLeaseExpiresAt","priorDispatchPublishedAt","consumedAt","reclaimedAt"]
    .every(k=>validIso(v[k]))
}
function record(v:unknown):Record<string,unknown>|null {
  try { return typeof v==="object"&&v!==null&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype?v as Record<string,unknown>:null } catch { return null }
}
function validId(v:unknown):v is string{return typeof v==="string"&&!!v.trim()&&v===v.trim()&&v.length<=512&&!/[\u0000-\u001f\u007f]/.test(v)}
function isCandidateLocalReceiptWriteFailure(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error) || !("code" in error)) return false
  const code = error.code
  return typeof code === "string" && (/^23[A-Z0-9]{3}$/.test(code) || code === "P0001")
}
function positive(v:unknown):v is number{return Number.isSafeInteger(v)&&Number(v)>0}
function nonnegative(v:unknown):v is number{return Number.isSafeInteger(v)&&Number(v)>=0}
function validDate(v:unknown):v is Date{return v instanceof Date&&Number.isFinite(v.getTime())}
function iso(v:unknown):string|null{const d=v instanceof Date?v:typeof v==="string"?new Date(v):null;return d&&Number.isFinite(d.getTime())?d.toISOString():null}
function validIso(v:unknown):v is string{return typeof v==="string"&&iso(v)===v}
function isDependencyPark(v:unknown):boolean{return record(v)?.status==="waiting_for_dependency"}
