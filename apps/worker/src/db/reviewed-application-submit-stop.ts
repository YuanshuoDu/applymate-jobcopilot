import type { Pool, PoolClient } from "pg"
import { parseReviewedApplicationFillBrowserStartEvent, type ReviewedApplicationFillBrowserStartBinding } from "@jobcopilot/shared"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { withExactSubmissionWrite } from "./submission-guard.js"

export const REVIEWED_SUBMISSION_STOP_EVENT = "submission_execution_stopped_before_release"
export const REVIEWED_SUBMISSION_STOP_SCHEMA = "agent-harness.v2.reviewed-submit-stop-before-release.v1"
export const STOPPED_BEFORE_SUBMISSION_MESSAGE = "Agent turn was stopped before the application submission request started."

export type ReviewedSubmissionStopProof = Readonly<{ sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string }>
type EventRow = Readonly<{ id: string; actor: string; data: unknown; createdAt?: Date | string }>
type InterruptRow = Readonly<{ id: string; actor: string; itemId: string | null; taskId: string | null; correlationId: string; causationId: string | null; idempotencyKey: string | null; payload: unknown }>
type AcceptedInputRow = InterruptRow & Readonly<{ sequence: bigint | string | number }>
type StoredInputRow = Readonly<{ id: string; acceptedSequence: bigint | string | number; delivery: string }>
type StopWitness = Readonly<{ interruptEventId: string; inputEventId: string; inputId: string }>
type StopRecord = Readonly<{
  schemaVersion: typeof REVIEWED_SUBMISSION_STOP_SCHEMA
  executionId: string; workerTaskId: string; applicationTaskId: string; userId: string; jobId: string
  sessionId: string; fillTurnId: string; approvalId: string; constraintHash: string
  sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string
  startMarkerId: string; browserStartEventId: string; browserStartBinding: unknown
  interruptEventId: string; inputEventId: string; inputId: string
}>

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { return Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : null } catch { return null }
}
function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value)
  return own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key))
}
function dateMillis(value: Date | string): number { return (value instanceof Date ? value : new Date(value)).getTime() }
function sameBinding(a: ReviewedApplicationFillBrowserStartBinding, b: ReviewedApplicationFillBrowserStartBinding): boolean {
  const keys = ["jobId", "sourceTurnId", "rootTaskId", "graphRevision", "writerTaskId", "reviewerTaskId", "reviewerToolCallId", "reviewHash", "artifactId", "version", "contentHash", "sourceDigest"] as const
  return a.schemaVersion === b.schemaVersion && a.userId === b.userId && a.sessionId === b.sessionId
    && a.fillTurnId === b.fillTurnId && a.jobId === b.jobId && a.applicationTaskId === b.applicationTaskId
    && a.fillerTaskId === b.fillerTaskId && a.attemptCount === b.attemptCount && a.leaseOwner === b.leaseOwner
    && a.leaseExpiresAt === b.leaseExpiresAt && keys.every(key => a.proof[key] === b.proof[key])
}
function stopRecord(scope: ApplicationSubmissionStartScope, proof: ReviewedSubmissionStopProof, witness: StopWitness,
  browserStartEventId: string, browserStartBinding: ReviewedApplicationFillBrowserStartBinding): StopRecord {
  return {
    schemaVersion: REVIEWED_SUBMISSION_STOP_SCHEMA, executionId: scope.executionId, workerTaskId: scope.workerTaskId,
    applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
    fillTurnId: scope.fillTurnId, approvalId: scope.approvalId, constraintHash: scope.constraintHash,
    sourceTurnId: proof.sourceTurnId, reservationId: proof.reservationId, artifactHash: proof.artifactHash,
    consumedAt: proof.consumedAt, startMarkerId: "evt_" + scope.executionId, browserStartEventId,
    browserStartBinding: {
      schemaVersion: browserStartBinding.schemaVersion, userId: browserStartBinding.userId, sessionId: browserStartBinding.sessionId,
      fillTurnId: browserStartBinding.fillTurnId, applicationTaskId: browserStartBinding.applicationTaskId,
      fillerTaskId: browserStartBinding.fillerTaskId, attemptCount: browserStartBinding.attemptCount,
      leaseOwner: browserStartBinding.leaseOwner, leaseExpiresAt: browserStartBinding.leaseExpiresAt, ...browserStartBinding.proof,
    },
    interruptEventId: witness.interruptEventId, inputEventId: witness.inputEventId, inputId: witness.inputId,
  }
}
function parseStopRecord(value: unknown): StopRecord | null {
  const row = record(value)
  const keys = ["schemaVersion", "executionId", "workerTaskId", "applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId",
    "approvalId", "constraintHash", "sourceTurnId", "reservationId", "artifactHash", "consumedAt", "startMarkerId",
    "browserStartEventId", "browserStartBinding", "interruptEventId", "inputEventId", "inputId"] as const
  if (!row || !hasKeys(row, keys) || row.schemaVersion !== REVIEWED_SUBMISSION_STOP_SCHEMA) return null
  const binding = parseReviewedApplicationFillBrowserStartEvent(row.browserStartBinding)
  const strings = keys.filter(key => key !== "browserStartBinding")
  if (!binding || !strings.every(key => typeof row[key] === "string" && (row[key] as string).length > 0)
    || !/^[a-f0-9]{64}$/.test(String(row.constraintHash)) || !/^[a-f0-9]{64}$/.test(String(row.artifactHash))
    || !Number.isFinite(Date.parse(String(row.consumedAt)))) return null
  return { ...Object.fromEntries(strings.map(key => [key, row[key]])), browserStartBinding: row.browserStartBinding } as StopRecord
}
async function explicitCommandInterrupt(client: Pick<PoolClient, "query">, scope: ApplicationSubmissionStartScope): Promise<StopWitness | null> {
  const interruptions = await client.query<InterruptRow>(
    `SELECT "id","actor","itemId","taskId","correlationId","causationId","idempotencyKey","payload" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='turn.interrupted' AND "actor"='orchestrator' LIMIT 2`,
    [scope.sessionId, scope.turnId],
  )
  if (interruptions.rows.length !== 1) return null
  const interruption = interruptions.rows[0]
  const payload = record(interruption?.payload), prefix = "agent-command:", suffix = ":turn-interrupted"
  const key = interruption?.idempotencyKey ?? ""
  if (!interruption?.id || interruption.itemId !== null || interruption.taskId !== null
    || interruption.correlationId !== scope.turnId || interruption.causationId !== null
    || !key.startsWith(prefix) || !key.endsWith(suffix) || !payload
    || !hasKeys(payload, ["turnId", "reason"]) || payload.turnId !== scope.turnId || payload.reason !== "command_interrupt") return null
  const clientMessageId = key.slice(prefix.length, key.length - suffix.length)
  if (!clientMessageId || clientMessageId.length > 256) return null
  const acceptedRows = await client.query<AcceptedInputRow>(
    `SELECT "id","sequence","actor","itemId","taskId","correlationId","causationId","idempotencyKey","payload" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "type"='input.accepted' AND "idempotencyKey"=$3 LIMIT 2`,
    [scope.sessionId, scope.turnId, prefix + clientMessageId],
  )
  const accepted = acceptedRows.rows[0], acceptedPayload = record(accepted?.payload)
  if (acceptedRows.rows.length !== 1 || !accepted?.id || accepted.actor !== "user" || accepted.itemId === null
    || accepted.taskId !== null || accepted.correlationId !== scope.turnId || accepted.causationId !== null
    || !acceptedPayload || !hasKeys(acceptedPayload, ["inputId", "clientMessageId", "delivery", "source", "disposition"])
    || acceptedPayload.clientMessageId !== clientMessageId || acceptedPayload.source !== "user"
    || acceptedPayload.disposition !== "interrupted" || acceptedPayload.delivery !== "steer"
    || typeof acceptedPayload.inputId !== "string" || !acceptedPayload.inputId.trim()) return null
  const inputs = await client.query<StoredInputRow>(
    `SELECT "id","acceptedSequence","delivery" FROM "agent_inputs" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "targetTurnId"=$4 AND "clientMessageId"=$5 LIMIT 2`,
    [acceptedPayload.inputId, scope.sessionId, scope.userId, scope.turnId, clientMessageId],
  )
  if (inputs.rows.length !== 1 || inputs.rows[0]?.id !== acceptedPayload.inputId || inputs.rows[0]?.delivery !== "steer"
    || String(inputs.rows[0]?.acceptedSequence) !== String(accepted.sequence)) return null
  return { interruptEventId: interruption.id, inputEventId: accepted.id, inputId: acceptedPayload.inputId }
}
async function currentBrowserStart(client: Pick<PoolClient, "query">, scope: ApplicationSubmissionStartScope,
  proof: ReviewedSubmissionStopProof): Promise<{ id: string; binding: ReviewedApplicationFillBrowserStartBinding } | null> {
  const events = await client.query<EventRow>(
    `SELECT "id","actor","data","createdAt" FROM "application_task_events" WHERE "taskId"=$1 AND "type"='reviewed_application_fill_browser_started' AND "data"->>'fillTurnId'=$2 LIMIT 2`,
    [scope.applicationTaskId, scope.fillTurnId],
  )
  const event = events.rows[0]
  const binding = events.rows.length === 1 && event?.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(event.data) : null
  if (!event?.id || !binding || binding.userId !== scope.userId || binding.sessionId !== scope.sessionId
    || binding.fillTurnId !== scope.fillTurnId || binding.jobId !== scope.jobId
    || binding.applicationTaskId !== scope.applicationTaskId || binding.proof.sourceTurnId !== proof.sourceTurnId
    || !event.createdAt || !(dateMillis(event.createdAt) < Date.parse(binding.leaseExpiresAt))) return null
  const fillers = await client.query<{ id: string; attemptCount: number }>(
    `SELECT "id","attemptCount" FROM "sub_agent_tasks" WHERE "sessionId"=$1 AND "turnId"=$2 AND "role"='application_filler' AND "taskType"='application_fill_for_review' AND "status"='completed' AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL AND "interruptRequestedAt" IS NULL LIMIT 2`,
    [scope.sessionId, scope.fillTurnId],
  )
  const filler = fillers.rows[0]
  if (fillers.rows.length !== 1 || !filler || filler.id !== binding.fillerTaskId
    || !Number.isSafeInteger(filler.attemptCount) || filler.attemptCount < binding.attemptCount) return null
  return { id: event.id, binding }
}
async function terminalPostconditions(client: Pick<PoolClient, "query">, scope: ApplicationSubmissionStartScope,
  taskStatus: string, taskCheckpoint: string, jobStatus: string, workflowState: string): Promise<boolean> {
  const rows = await client.query<{ status: string; checkpoint: string; workerTaskId: string | null; jobStatus: string; workflowState: string }>(
    `SELECT task."status",task."checkpoint",task."workerTaskId",job."status" AS "jobStatus",job."workflowState" FROM "application_tasks" task JOIN "Job" job ON job."id"=task."jobId" AND job."userId"=task."userId" WHERE task."id"=$1 AND task."userId"=$2 AND task."jobId"=$3 AND task."sessionId"=$4 AND task."fillTurnId"=$5 AND task."fillTurnSessionId"=$4 AND task."fillTurnUserId"=$2 LIMIT 2`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId],
  )
  const row = rows.rows[0]
  return rows.rows.length === 1 && row?.status === taskStatus && row.checkpoint === taskCheckpoint
    && row.workerTaskId === scope.workerTaskId && row.jobStatus === jobStatus && row.workflowState === workflowState
}

export async function persistReviewedSubmissionStopBeforeRelease(client: PoolClient, scope: ApplicationSubmissionStartScope, proof: ReviewedSubmissionStopProof): Promise<boolean> {
  const witness = await explicitCommandInterrupt(client, scope)
  const browserStart = await currentBrowserStart(client, scope, proof)
  if (!witness || !browserStart) return false
  const data = stopRecord(scope, proof, witness, browserStart.id, browserStart.binding), eventId = "evt_stopped_" + scope.executionId
  const prior = await client.query<EventRow>(
    `SELECT "id","actor","data" FROM "application_task_events" WHERE "id"=$1 AND "taskId"=$2 LIMIT 2 FOR UPDATE`,
    [eventId, scope.applicationTaskId],
  )
  if (prior.rows.length > 0) {
    const event = prior.rows[0]
    if (prior.rows.length !== 1 || event?.actor !== "worker" || event.id !== eventId
      || !sameStopRecord(event.data, data)
      || !await terminalPostconditions(client, scope, "failed", "turn_stopped_before_submit", "saved", "ready_to_apply")) {
      throw new Error("reviewed_submission_stop_receipt_conflict")
    }
    return true
  }
  const inserted = await client.query(
    `INSERT INTO "application_task_events" ("id","taskId","type","actor","body","data","createdAt") VALUES ($1,$2,$3,'worker',$4,$5::jsonb,NOW())`,
    [eventId, scope.applicationTaskId, REVIEWED_SUBMISSION_STOP_EVENT, STOPPED_BEFORE_SUBMISSION_MESSAGE, JSON.stringify(data)],
  )
  if (inserted.rowCount !== 1) throw new Error("reviewed_submission_stop_receipt_write_failed")
  return writeStoppedSubmissionTaskAndJobWithClient(client, scope)
}
/** Caller holds the exact owner locks and has validated the durable Stop proof. */
export async function writeStoppedSubmissionTaskAndJobWithClient(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<true> {
  const task = await client.query(
    `UPDATE "application_tasks" SET "status"='failed',"checkpoint"='turn_stopped_before_submit',error=$7,"completedAt"=NOW(),"updatedAt"=NOW() WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4 AND "fillTurnId"=$5 AND "fillTurnSessionId"=$4 AND "fillTurnUserId"=$2 AND "workerTaskId"=$6 AND "status"='filling' AND "checkpoint"='submission_request_started' RETURNING "id"`,
    [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId, scope.workerTaskId, STOPPED_BEFORE_SUBMISSION_MESSAGE],
  )
  if (task.rowCount !== 1) throw new Error("reviewed_submission_stop_task_changed")
  const job = await client.query(
    `UPDATE "Job" SET "status"='saved',"workflowState"='ready_to_apply',"updatedAt"=NOW() WHERE "id"=$1 AND "userId"=$2 AND "status"='saved' AND "workflowState"='submitting' RETURNING "id"`,
    [scope.jobId, scope.userId],
  )
  if (job.rowCount !== 1) throw new Error("reviewed_submission_stop_job_changed")
  return true
}
function sameStopRecord(value: unknown, expected: StopRecord): boolean {
  const parsed = parseStopRecord(value)
  if (!parsed) return false
  const parsedBinding = parseReviewedApplicationFillBrowserStartEvent(parsed.browserStartBinding)
  const expectedBinding = parseReviewedApplicationFillBrowserStartEvent(expected.browserStartBinding)
  if (!parsedBinding || !expectedBinding || !sameBinding(parsedBinding, expectedBinding)) return false
  const keys = Object.keys(expected) as (keyof StopRecord)[]
  return keys.filter(key => key !== "browserStartBinding").every(key => parsed[key] === expected[key])
}
async function readStopEvidence(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  const rows = await client.query<EventRow>(
    `SELECT "id","actor","data" FROM "application_task_events" WHERE "taskId"=$1 AND "type"=$2 AND "data"->>'executionId'=$3 LIMIT 2`,
    [scope.applicationTaskId, REVIEWED_SUBMISSION_STOP_EVENT, scope.executionId],
  )
  const event = rows.rows[0], parsed = rows.rows.length === 1 && event?.actor === "worker" ? parseStopRecord(event.data) : null
  const receiptBinding = parseReviewedApplicationFillBrowserStartEvent(parsed?.browserStartBinding)
  if (!event?.id || event.id !== "evt_stopped_" + scope.executionId || !parsed
    || parsed.startMarkerId !== "evt_" + scope.executionId || parsed.executionId !== scope.executionId
    || parsed.workerTaskId !== scope.workerTaskId || parsed.applicationTaskId !== scope.applicationTaskId
    || parsed.userId !== scope.userId || parsed.jobId !== scope.jobId || parsed.sessionId !== scope.sessionId
    || parsed.fillTurnId !== scope.fillTurnId || parsed.approvalId !== scope.approvalId || parsed.constraintHash !== scope.constraintHash
    || !receiptBinding || receiptBinding.userId !== scope.userId || receiptBinding.sessionId !== scope.sessionId
    || receiptBinding.fillTurnId !== scope.fillTurnId || receiptBinding.jobId !== scope.jobId
    || receiptBinding.applicationTaskId !== scope.applicationTaskId || receiptBinding.proof.sourceTurnId !== parsed.sourceTurnId) return false
  const witness = await explicitCommandInterrupt(client, scope)
  if (!witness || witness.interruptEventId !== parsed.interruptEventId
    || witness.inputEventId !== parsed.inputEventId || witness.inputId !== parsed.inputId) return false
  const marker = await client.query<EventRow>(
    `SELECT "id","actor","data" FROM "application_task_events" WHERE "id"=$1 AND "taskId"=$2 AND "type"='submission_execution_started' LIMIT 2`,
    [parsed.startMarkerId, scope.applicationTaskId],
  )
  const markerRow = marker.rows[0], markerData = record(markerRow?.data)
  const markerKeys = ["executionId", "workerTaskId", "applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash"]
  if (marker.rows.length !== 1 || markerRow?.actor !== "worker" || !markerData || !hasKeys(markerData, markerKeys)
    || markerData.executionId !== scope.executionId || markerData.workerTaskId !== scope.workerTaskId
    || markerData.applicationTaskId !== scope.applicationTaskId || markerData.userId !== scope.userId
    || markerData.jobId !== scope.jobId || markerData.sessionId !== scope.sessionId || markerData.fillTurnId !== scope.fillTurnId
    || markerData.approvalId !== scope.approvalId || markerData.constraintHash !== scope.constraintHash) return false
  const browserStart = await client.query<EventRow>(
    `SELECT "id","actor","data","createdAt" FROM "application_task_events" WHERE "id"=$1 AND "taskId"=$2 AND "type"='reviewed_application_fill_browser_started' LIMIT 2`,
    [parsed.browserStartEventId, scope.applicationTaskId],
  )
  const start = browserStart.rows[0], binding = browserStart.rows.length === 1 && start?.actor === "worker" ? parseReviewedApplicationFillBrowserStartEvent(start.data) : null
  if (!start?.createdAt || !binding || !sameBinding(binding, receiptBinding)
    || !(dateMillis(start.createdAt) < Date.parse(binding.leaseExpiresAt))) return false
  const attempts = await client.query<{ id: string; state: string; artifactHash: string; constraintHash: string }>(
    `SELECT "id","state","artifactHash","constraintHash" FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 LIMIT 2`,
    [scope.approvalId, scope.userId, scope.jobId],
  )
  const attempt = attempts.rows[0]
  if (attempts.rows.length !== 1 || attempt?.id !== parsed.reservationId || attempt.artifactHash !== parsed.artifactHash
    || attempt.constraintHash !== scope.constraintHash || !["reserved", "failed"].includes(attempt.state)) return false
  const approvals = await client.query<{ status: string; scopeHash: string; toolCallId: string; resourceHash: string; consumedAt: Date | string | null }>(
    `SELECT "status","scopeHash","toolCallId","resourceHash","consumedAt" FROM "agent_approvals" WHERE "id"=$1 AND "userId"=$2 AND "sessionId"=$3 AND "turnId"=$4 AND "taskId"=$5 AND "jobId"=$6 AND "type"='submit_application' LIMIT 2`,
    [scope.approvalId, scope.userId, scope.sessionId, scope.fillTurnId, scope.applicationTaskId, scope.jobId],
  )
  const approval = approvals.rows[0]
  const consumedAt = approval?.consumedAt ? new Date(approval.consumedAt).toISOString() : null
  return approvals.rows.length === 1 && approval?.status === "consumed" && approval.scopeHash === scope.constraintHash
    && approval.toolCallId === "application-submit:" + scope.applicationTaskId
    && approval.resourceHash === parsed.artifactHash && consumedAt === parsed.consumedAt
    && await terminalPostconditions(client, scope, "failed", "turn_stopped_before_submit", "saved", "ready_to_apply")
}

export async function hasCommittedReviewedSubmissionStopBeforeRelease(
  pool: Pool, scope: ApplicationSubmissionStartScope,
): Promise<boolean> {
  try {
    const result = await withExactSubmissionWrite(pool, scope, "reviewed_submission_stop_outcome_read",
      client => readStopEvidence(client, scope))
    return result.kind === "current" && result.value
  } catch {
    return false
  }
}
