import type { PoolClient } from "pg"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { inspectReviewedSubmissionRequestProof } from "./reviewed-application-submit-request-fence.js"
import { readReviewedApplicationSubmitSelection } from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"

type ReviewedSubmissionFacts = NonNullable<ReturnType<typeof inspectReviewedSubmissionRequestProof>>

export const ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA = "agent-harness.v2.active-reviewed-fill-submit-generation.v1" as const
export const ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT = "reviewed_fill_submit_generation_captured" as const
const EVENT_BODY = "Active reviewed Fill submit generation captured"
const RECEIPT_KEYS = ["schemaVersion","sourceTurnId","rootTaskId","turnOwnerId","turnLeaseVersion","turnLeaseStartedAt","turnLeaseExpiresAt","turnRevision","rootAttemptCount","rootLeaseOwnerId","rootLeaseExpiresAt","fillerTaskId","fillerAttemptCount","userId","sessionId","turnId","fillTurnId","applicationTaskId","jobId","workerTaskId","approvalId","constraintHash","reservationId","artifactHash","consumedAt","executionId","startEventId"].sort()

export type ActiveReviewedFillSubmitGenerationCandidate = Readonly<{
  sourceTurnId: string; rootTaskId: string; turnOwnerId: string; turnLeaseVersion: number
  turnLeaseStartedAt: string; turnLeaseExpiresAt: string; turnRevision: number
  rootAttemptCount: number; rootLeaseOwnerId: string; rootLeaseExpiresAt: string
  fillerTaskId: string; fillerAttemptCount: number
}>
export type ActiveReviewedFillSubmitGeneration = ActiveReviewedFillSubmitGenerationCandidate & Readonly<{
  schemaVersion: typeof ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA
  userId: string; sessionId: string; turnId: string; fillTurnId: string
  applicationTaskId: string; jobId: string; workerTaskId: string
  approvalId: string; constraintHash: string; reservationId: string
  artifactHash: string; consumedAt: string; executionId: string; startEventId: string
}>
export type ActiveReviewedFillCaptureTarget = Readonly<Pick<ApplicationSubmissionStartScope,
  "userId" | "sessionId" | "turnId" | "fillTurnId" | "applicationTaskId" | "jobId" | "approvalId" | "constraintHash" | "workerTaskId">>
const CAPTURE_TARGET_KEYS = ["userId","sessionId","turnId","fillTurnId","applicationTaskId","jobId","approvalId","constraintHash","workerTaskId"] as const
const CAPTURE_TARGET_ERROR = "active_reviewed_fill_capture_target_invalid"
type TurnRow = { rootTaskId: string | null; status: string; executionMode: string | null; leaseOwnerId: string | null; leaseVersion: number; leaseStartedAt: Date | string | null; leaseExpiresAt: Date | string | null; revision: number }
type RootRow = { id: string; status: string; role: string; taskType: string; attemptCount: number; leaseOwner: string | null; leaseExpiresAt: Date | string | null }
type EventRow = { id: string; actor: string; body: string; data: unknown }

/** Locks the live canonical owner before the ordinary filler/application/job submit fence. */
export async function lockActiveReviewedFillSubmitGeneration(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<ActiveReviewedFillSubmitGenerationCandidate | null> {
  if (!validScope(scope) || scope.turnId !== scope.fillTurnId) return null
  const hint = await readReviewedApplicationSubmitSelection(client, scope)
  if (hint.kind !== "selected") return null
  await acquireSourceMaterialFence(client, [scope.userId])
  const selection = await readReviewedApplicationSubmitSelection(client, scope)
  if (selection.kind !== "selected" || selection.sourceTurnId !== hint.sourceTurnId) return null
  const sessions = await client.query<{ status: string }>(`SELECT "status" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`, [scope.sessionId, scope.userId])
  if (sessions.rows.length !== 1 || sessions.rows[0]?.status !== "running") return null
  const turns = await client.query<TurnRow>(`SELECT "rootTaskId","status","executionMode","leaseOwnerId","leaseVersion","leaseStartedAt","leaseExpiresAt","revision" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE`, [scope.turnId, scope.sessionId, scope.userId])
  const turn = turns.rows[0]
  if (turns.rows.length !== 1 || !turn?.rootTaskId || turn.status !== "in_progress" || turn.executionMode !== "canonical_task_graph"
    || !turn.leaseOwnerId || !positive(turn.leaseVersion) || !nonnegative(turn.revision)) return null
  const started = iso(turn.leaseStartedAt); const expires = iso(turn.leaseExpiresAt)
  if (!started || !expires) return null
  const roots = await client.query<RootRow>(`SELECT "id","status","role","taskType","attemptCount","leaseOwner","leaseExpiresAt" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 AND "parentTaskId" IS NULL AND "depth"=0
      AND "role"='orchestrator' AND "taskType"='root' AND "status"='running' AND "attemptCount"=1 AND "leaseOwner"=$4
      AND "leaseExpiresAt"=$5::timestamptz AND "leaseExpiresAt">clock_timestamp() AND "interruptRequestedAt" IS NULL
      AND "failureReason" IS NULL AND "completedAt" IS NULL AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL
      AND ("absoluteDeadlineAt" IS NULL OR "absoluteDeadlineAt">clock_timestamp()) FOR UPDATE`, [turn.rootTaskId, scope.sessionId, scope.turnId, turn.leaseOwnerId, expires])
  const root = roots.rows[0]; const rootExpiry = iso(root?.leaseExpiresAt)
  if (roots.rows.length !== 1 || root?.id !== turn.rootTaskId || root.status !== "running" || root.role !== "orchestrator"
    || root.taskType !== "root" || root.attemptCount !== 1 || root.leaseOwner !== turn.leaseOwnerId || rootExpiry !== expires) return null
  const fillers = await client.query<{ id: string; attemptCount: number }>(`SELECT filler."id",filler."attemptCount" FROM "sub_agent_tasks" filler
    JOIN "agent_turns" owner ON owner."id"=filler."turnId" AND owner."sessionId"=filler."sessionId" AND owner."userId"=$3
    WHERE filler."sessionId"=$1 AND filler."turnId"=$2 AND filler."rootTaskId"=$4 AND filler."role"='application_filler'
      AND filler."taskType"='application_fill_for_review' AND filler."status"='completed' AND filler."leaseOwner" IS NULL
      AND filler."leaseExpiresAt" IS NULL AND filler."interruptRequestedAt" IS NULL ORDER BY filler."id" LIMIT 2 FOR UPDATE OF filler`,
    [scope.sessionId, scope.fillTurnId, scope.userId, turn.rootTaskId])
  const filler = fillers.rows[0]
  if (fillers.rows.length !== 1 || !filler?.id || !positive(filler.attemptCount)) return null
  return Object.freeze({ sourceTurnId: selection.sourceTurnId, rootTaskId: turn.rootTaskId, turnOwnerId: turn.leaseOwnerId,
    turnLeaseVersion: turn.leaseVersion, turnLeaseStartedAt: started, turnLeaseExpiresAt: expires, turnRevision: turn.revision,
    rootAttemptCount: root.attemptCount, rootLeaseOwnerId: root.leaseOwner, rootLeaseExpiresAt: rootExpiry,
    fillerTaskId: filler.id, fillerAttemptCount: filler.attemptCount })
}

/** Writes a closed private receipt only beside the exact newly inserted start marker. */
export async function recordActiveReviewedFillSubmitGeneration(client: PoolClient, scope: ApplicationSubmissionStartScope,
  capability: unknown, candidate: ActiveReviewedFillSubmitGenerationCandidate): Promise<boolean> {
  const proof = inspectReviewedSubmissionRequestProof(capability, client, scope)
  if (!proof || !validScope(scope) || scope.turnId !== scope.fillTurnId || !validReviewedProof(proof) || !validCandidate(candidate)
    || candidate.sourceTurnId !== proof.sourceTurnId || !/^[a-f0-9]{64}$/.test(proof.artifactHash)) return false
  const startEventId = `evt_${scope.executionId}`
  const data: ActiveReviewedFillSubmitGeneration = Object.freeze({ schemaVersion: ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA,
    ...candidate, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, fillTurnId: scope.fillTurnId,
    applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, workerTaskId: scope.workerTaskId, approvalId: scope.approvalId,
    constraintHash: scope.constraintHash, reservationId: proof.reservationId, artifactHash: proof.artifactHash,
    consumedAt: proof.consumedAt, executionId: scope.executionId, startEventId })
  const inserted = await client.query<{ id: string }>(`INSERT INTO "application_task_events" ("id","taskId","type","actor","body","data","createdAt")
    SELECT $1,app."id",$2,'worker',$3,$4::jsonb,NOW() FROM "application_tasks" app
    WHERE app."id"=$5 AND app."userId"=$6 AND app."jobId"=$7 AND app."sessionId"=$8 AND app."fillTurnId"=$9
      AND app."fillTurnSessionId"=$8 AND app."fillTurnUserId"=$6 AND app."workerTaskId"=$10
      AND app."status"='filling' AND app."checkpoint"='submission_request_started'
      AND EXISTS (SELECT 1 FROM "Job" WHERE "id"=$7 AND "userId"=$6)
      AND EXISTS (SELECT 1 FROM "agent_sessions" WHERE "id"=$8 AND "userId"=$6 AND "status"='running')
      AND EXISTS (SELECT 1 FROM "agent_turns" t WHERE t."id"=$11 AND t."sessionId"=$8 AND t."userId"=$6
        AND t."rootTaskId"=$12 AND t."status"='in_progress' AND t."executionMode"='canonical_task_graph'
        AND t."leaseOwnerId"=$13 AND t."leaseVersion"=$14 AND t."leaseStartedAt"=$15::timestamptz
        AND t."leaseExpiresAt"=$16::timestamptz AND t."revision"=$17 AND t."leaseExpiresAt">clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId"=$8 AND "turnId"=$11 AND "type"='turn.interrupted'))
      AND EXISTS (SELECT 1 FROM "sub_agent_tasks" r WHERE r."id"=$12 AND r."sessionId"=$8 AND r."turnId"=$11
        AND r."rootTaskId"=r."id" AND r."parentTaskId" IS NULL AND r."depth"=0 AND r."role"='orchestrator'
        AND r."taskType"='root' AND r."status"='running' AND r."attemptCount"=$18 AND r."leaseOwner"=$19
        AND r."leaseExpiresAt"=$20::timestamptz AND r."leaseExpiresAt">clock_timestamp() AND r."interruptRequestedAt" IS NULL
        AND r."failureReason" IS NULL AND r."completedAt" IS NULL AND r."closedAt" IS NULL AND r."nextAttemptAt" IS NULL
        AND (r."absoluteDeadlineAt" IS NULL OR r."absoluteDeadlineAt">clock_timestamp()))
      AND EXISTS (SELECT 1 FROM "sub_agent_tasks" f WHERE f."id"=$21 AND f."sessionId"=$8 AND f."turnId"=$9
        AND f."rootTaskId"=$12 AND f."role"='application_filler' AND f."taskType"='application_fill_for_review'
        AND f."status"='completed' AND f."attemptCount"=$22 AND f."leaseOwner" IS NULL AND f."leaseExpiresAt" IS NULL AND f."interruptRequestedAt" IS NULL)
      AND EXISTS (SELECT 1 FROM "application_task_events" WHERE "id"=$23 AND "taskId"=$5 AND "type"='submission_execution_started'
        AND "actor"='worker' AND "body"='Submit execution started' AND "data"=$24::jsonb)
      AND NOT EXISTS (SELECT 1 FROM "application_task_events" prior WHERE prior."taskId"=$5 AND prior."type"=$2
        AND (prior."id"=$1 OR prior."data"->>'fillTurnId'=$9 OR prior."data"->>'workerTaskId'=$10
          OR prior."data"->>'approvalId'=$25 OR prior."data"->>'executionId'=$26)) RETURNING "id"`,
    [eventId(scope.executionId), ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT, EVENT_BODY, JSON.stringify(data), scope.applicationTaskId,
      scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId, scope.workerTaskId, scope.turnId, candidate.rootTaskId,
      candidate.turnOwnerId, candidate.turnLeaseVersion, candidate.turnLeaseStartedAt, candidate.turnLeaseExpiresAt,
      candidate.turnRevision, candidate.rootAttemptCount, candidate.rootLeaseOwnerId, candidate.rootLeaseExpiresAt,
      candidate.fillerTaskId, candidate.fillerAttemptCount, startEventId, JSON.stringify(startMarker(scope)), scope.approvalId, scope.executionId])
  return inserted.rowCount === 1 && inserted.rows[0]?.id === eventId(scope.executionId)
}

/** Reads only one exact same-owner receipt; malformed, extra, or duplicate data is unavailable. */
export async function readActiveReviewedFillSubmitGenerationReceipt(client: PoolClient, scope: ApplicationSubmissionStartScope,
  proof: ReviewedSubmissionFacts): Promise<ActiveReviewedFillSubmitGeneration | null> {
  if (!validScope(scope) || !validReviewedProof(proof)) return null
  const rows = await client.query<EventRow>(`SELECT "id","actor","body","data" FROM "application_task_events" WHERE "taskId"=$1 AND "type"=$2
    AND ("id"=$3 OR "data"->>'fillTurnId'=$4 OR "data"->>'workerTaskId'=$5 OR "data"->>'approvalId'=$6 OR "data"->>'executionId'=$7) LIMIT 2`,
    [scope.applicationTaskId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT, eventId(scope.executionId), scope.fillTurnId,
      scope.workerTaskId, scope.approvalId, scope.executionId])
  const row = rows.rows[0]; const receipt = row?.actor === "worker" && row.body === EVENT_BODY ? parseReceipt(row.data) : null
  return rows.rows.length === 1 && row?.id === eventId(scope.executionId) && receipt
    && sameScope(receipt, scope) && sameProof(receipt, proof) ? receipt : null
}

function parseReceipt(value: unknown): ActiveReviewedFillSubmitGeneration | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null
  const d = value as Record<string, unknown>
  if (Object.keys(d).sort().join("\0") !== RECEIPT_KEYS.join("\0") || d.schemaVersion !== ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA) return null
  const strings = ["sourceTurnId","rootTaskId","turnOwnerId","turnLeaseStartedAt","turnLeaseExpiresAt","rootLeaseOwnerId","rootLeaseExpiresAt","fillerTaskId","userId","sessionId","turnId","fillTurnId","applicationTaskId","jobId","workerTaskId","approvalId","reservationId","artifactHash","consumedAt","executionId","startEventId"]
  if (!strings.every(k => typeof d[k] === "string" && !!d[k] && (d[k] as string).length <= 512)
    || !/^[a-f0-9]{64}$/.test(String(d.constraintHash)) || !/^[a-f0-9]{64}$/.test(String(d.artifactHash))
    || !positive(d.turnLeaseVersion) || !nonnegative(d.turnRevision) || d.rootAttemptCount !== 1 || !positive(d.fillerAttemptCount)
    || !isIso(d.turnLeaseStartedAt) || !isIso(d.turnLeaseExpiresAt) || d.turnLeaseExpiresAt !== d.rootLeaseExpiresAt
    || d.turnOwnerId !== d.rootLeaseOwnerId || d.turnId !== d.fillTurnId
    || !isIso(d.rootLeaseExpiresAt) || !isIso(d.consumedAt) || d.startEventId !== "evt_" + String(d.executionId)) return null
  return Object.freeze({ ...d }) as unknown as ActiveReviewedFillSubmitGeneration
}
function sameScope(d: ActiveReviewedFillSubmitGeneration, s: ApplicationSubmissionStartScope): boolean {
  return d.userId===s.userId && d.sessionId===s.sessionId && d.turnId===s.turnId && d.fillTurnId===s.fillTurnId
    && d.applicationTaskId===s.applicationTaskId && d.jobId===s.jobId && d.workerTaskId===s.workerTaskId
    && d.approvalId===s.approvalId && d.constraintHash===s.constraintHash && d.executionId===s.executionId
}
function sameProof(d: ActiveReviewedFillSubmitGeneration, p: ReviewedSubmissionFacts): boolean {
  return d.sourceTurnId===p.sourceTurnId && d.reservationId===p.reservationId && d.artifactHash===p.artifactHash && d.consumedAt===p.consumedAt
}
function validCandidate(c: ActiveReviewedFillSubmitGenerationCandidate): boolean {
  return !!c.sourceTurnId && !!c.rootTaskId && !!c.turnOwnerId && c.turnOwnerId===c.rootLeaseOwnerId && !!c.fillerTaskId
    && positive(c.turnLeaseVersion) && nonnegative(c.turnRevision) && c.rootAttemptCount===1 && positive(c.fillerAttemptCount)
    && isIso(c.turnLeaseStartedAt) && isIso(c.turnLeaseExpiresAt) && c.turnLeaseExpiresAt===c.rootLeaseExpiresAt && isIso(c.rootLeaseExpiresAt)
}
function validReviewedProof(p: ReviewedSubmissionFacts): boolean {
  return !!p.sourceTurnId && p.sourceTurnId.length<=512 && !!p.reservationId && p.reservationId.length<=512
    && /^[a-f0-9]{64}$/.test(p.artifactHash) && isIso(p.consumedAt)
}
function validScope(s: ApplicationSubmissionStartScope): boolean {
  return [s.userId,s.sessionId,s.turnId,s.fillTurnId,s.applicationTaskId,s.jobId,s.workerTaskId,s.approvalId,s.executionId]
    .every(v=>typeof v==="string" && !!v.trim() && v.length<=512) && s.turnId===s.fillTurnId && /^[a-f0-9]{64}$/.test(s.constraintHash)
}
function startMarker(s: ApplicationSubmissionStartScope): Record<string,string> {
  return { executionId:s.executionId,workerTaskId:s.workerTaskId,applicationTaskId:s.applicationTaskId,userId:s.userId,
    jobId:s.jobId,sessionId:s.sessionId,fillTurnId:s.fillTurnId,approvalId:s.approvalId,constraintHash:s.constraintHash }
}
function eventId(id:string):string { return `evt_reviewed_submit_generation_${id}` }
function positive(v:unknown):v is number { return Number.isSafeInteger(v) && Number(v)>0 }
function nonnegative(v:unknown):v is number { return Number.isSafeInteger(v) && Number(v)>=0 }
function iso(v:Date|string|null|undefined):string|null {
  if (!(v instanceof Date || typeof v==="string")) return null
  const d=v instanceof Date?v:new Date(v); return Number.isFinite(d.getTime())?d.toISOString():null
}
function isIso(v:unknown):v is string { if(typeof v!=="string")return false; const d=new Date(v); return Number.isFinite(d.getTime())&&d.toISOString()===v }

/** Makes a closed matching hint; authorization still comes from the caller's reviewed owner fence. */
export function createActiveReviewedFillCaptureSelector(value: unknown): (scope: ApplicationSubmissionStartScope) => boolean {
  const target = parseCaptureTarget(value)
  if (!target) throw new Error(CAPTURE_TARGET_ERROR)
  return scope => CAPTURE_TARGET_KEYS.every(key => target[key] === scope[key])
}

function parseCaptureTarget(value: unknown): ActiveReviewedFillCaptureTarget | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.length !== CAPTURE_TARGET_KEYS.length || keys.some(key => typeof key !== "string" || !CAPTURE_TARGET_KEYS.includes(key as typeof CAPTURE_TARGET_KEYS[number]))) return null
    const fields = Object.create(null) as Record<string, unknown>
    for (const key of CAPTURE_TARGET_KEYS) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, "value")) return null
      fields[key] = descriptor.value
    }
    for (const key of CAPTURE_TARGET_KEYS) {
      const field = fields[key]
      if (key === "constraintHash") {
        if (typeof field !== "string" || !/^[a-f0-9]{64}$/.test(field)) return null
      } else if (typeof field !== "string" || field.length === 0 || field.length > 512 || field.trim() !== field || /[\u0000-\u001f\u007f-\u009f]/.test(field)) return null
    }
    if (fields.turnId !== fields.fillTurnId) return null
    return Object.freeze({ userId: fields.userId as string, sessionId: fields.sessionId as string,
      turnId: fields.turnId as string, fillTurnId: fields.fillTurnId as string,
      applicationTaskId: fields.applicationTaskId as string, jobId: fields.jobId as string,
      approvalId: fields.approvalId as string, constraintHash: fields.constraintHash as string,
      workerTaskId: fields.workerTaskId as string })
  } catch {
    return null
  }
}
