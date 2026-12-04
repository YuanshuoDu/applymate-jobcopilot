import type { Pool, PoolClient } from "pg"
import {
  APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA,
  APPLICATION_SUBMISSION_STOP_STAGES,
  applicationSubmissionStopEventId,
  matchesExactApplicationSubmissionStopAttempt,
  parseApplicationSubmissionStopRecord,
  type ApplicationSubmissionStopAttempt,
  type ApplicationSubmissionStopEventKey,
  type ApplicationSubmissionStopStage,
} from "@jobcopilot/shared/application-submission-stop-protocol"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { withExactSubmissionClientWrite } from "./submission-guard.js"

export type WorkerSubmissionStopStage = Extract<ApplicationSubmissionStopStage, "armed" | "dispatch_granted">
/** `duplicate` confirms persisted state only; no return value authorizes browser continuation. */
export type WorkerSubmissionStopWrite = "recorded" | "duplicate" | "stopped" | "fenced"

type TaskRow = { status: string; checkpoint: string | null; workerTaskId: string | null }
type AttemptRow = { artifactHash: string; state: string }
type StartEventRow = { taskId: string; type: string; actor: string; data: unknown }
type StopEventRow = { id: string; taskId: string; type: string; actor: string; body: string; data: unknown }

const EVENT_TYPE = "submission_stop_protocol"
const EVENT_BODY = "Application submission Stop protocol state recorded."
const START_DATA_KEYS = "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId"
const AMBIGUOUS_COMMON_IDENTITY = ["sessionId", "fillTurnId", "applicationTaskId", "userId", "jobId", "constraintHash"]
  .map(key => `(jsonb_typeof("data"->'${key}') IS DISTINCT FROM 'string' OR btrim("data"->>'${key}') = '' OR "data"->>'${key}' ~ '^[[:space:]]|[[:space:]]$')`).join(" OR ")
const AMBIGUOUS_ATTEMPT_IDENTITY = ["approvalId", "workerTaskId", "executionId"]
  .map(key => `(jsonb_typeof("data"->'${key}') IS DISTINCT FROM 'string' OR btrim("data"->>'${key}') = '' OR "data"->>'${key}' ~ '^[[:space:]]|[[:space:]]$')`).join(" OR ")

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
}

function stopAttempt(scope: ApplicationSubmissionStartScope): ApplicationSubmissionStopAttempt {
  return { sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
    userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, receiptId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId, executionId: scope.executionId }
}

function stopEventKey(attempt: ApplicationSubmissionStopAttempt): ApplicationSubmissionStopEventKey {
  return { sessionId: attempt.sessionId, fillTurnId: attempt.fillTurnId, applicationTaskId: attempt.applicationTaskId,
    userId: attempt.userId, jobId: attempt.jobId, approvalId: attempt.approvalId, receiptId: attempt.receiptId,
    constraintHash: attempt.constraintHash, workerTaskId: attempt.workerTaskId }
}

function matchesStartedEvent(row: StartEventRow | undefined, attempt: ApplicationSubmissionStopAttempt): boolean {
  if (!row || row.taskId !== attempt.applicationTaskId || row.type !== "submission_execution_started" || row.actor !== "worker" || !plainRecord(row.data)) return false
  const data = row.data
  return Object.keys(data).sort().join(",") === START_DATA_KEYS
    && data.applicationTaskId === attempt.applicationTaskId && data.approvalId === attempt.approvalId
    && data.constraintHash === attempt.constraintHash && data.executionId === attempt.executionId
    && data.fillTurnId === attempt.fillTurnId && data.jobId === attempt.jobId
    && data.sessionId === attempt.sessionId && data.userId === attempt.userId && data.workerTaskId === attempt.workerTaskId
}

/** Caller must already hold the exact source and attempt locks in one tenant transaction. */
export async function hasExactApplicationSubmissionDispatchGrantWithClient(
  client: PoolClient, scope: ApplicationSubmissionStartScope,
): Promise<boolean> {
  if (scope.turnId !== scope.fillTurnId || !scope.turnId.trim()) return false
  const attempt = parseApplicationSubmissionStopRecord({ schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA,
    stage: "dispatch_granted", ...stopAttempt(scope) })
  if (!attempt) return false
  const stages = await readStopStages(client, attempt)
  return stages?.size === 2 && stages.has("armed") && stages.has("dispatch_granted") && !stages.has("stop_requested")
}

/** Caller holds the same tenant, source, attempt, approval and reservation locks. */
export async function hasExactApplicationSubmissionStopBeforeGrantWithClient(
  client: PoolClient, scope: ApplicationSubmissionStartScope,
): Promise<boolean> {
  if (!scope || typeof scope.turnId !== "string" || scope.turnId !== scope.fillTurnId || !scope.turnId.trim()) return false
  const attempt = parseApplicationSubmissionStopRecord({ schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA,
    stage: "stop_requested", ...stopAttempt(scope) })
  if (!attempt) return false
  const started = await client.query<StartEventRow>(`SELECT "taskId", "type", "actor", "data" FROM "application_task_events" WHERE "id" = $1`,
    [`evt_${attempt.executionId}`])
  if (started.rows.length !== 1 || !matchesStartedEvent(started.rows[0], attempt)) return false
  const extraStart = await client.query<{ id: string }>(`SELECT "id" FROM "application_task_events"
    WHERE "taskId" = $1 AND "type" = 'submission_execution_started' AND "id" <> $2
      AND (jsonb_typeof("data") IS DISTINCT FROM 'object'
        OR ${AMBIGUOUS_COMMON_IDENTITY}
        OR "data"->>'applicationTaskId' IS DISTINCT FROM "taskId"
        OR "data"->>'userId' IS DISTINCT FROM $6 OR "data"->>'jobId' IS DISTINCT FROM $7
        OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$' OR ${AMBIGUOUS_ATTEMPT_IDENTITY}
        OR "data"->>'approvalId' = $3 OR "data"->>'workerTaskId' = $4 OR "data"->>'executionId' = $5) LIMIT 1 FOR UPDATE`,
  [attempt.applicationTaskId, `evt_${attempt.executionId}`, attempt.approvalId, attempt.workerTaskId, attempt.executionId, attempt.userId, attempt.jobId])
  if (extraStart.rows.length !== 0) return false
  const stages = await readStopStages(client, attempt)
  if (!stages || stages.size !== 2 || !stages.has("armed") || !stages.has("stop_requested")) return false
  const ids = APPLICATION_SUBMISSION_STOP_STAGES.map(stage => applicationSubmissionStopEventId(stopEventKey(attempt), stage))
  const extra = await client.query<{ id: string }>(`SELECT "id" FROM "application_task_events"
    WHERE "taskId" = $1 AND "type" = $2 AND NOT ("id" = ANY($3::text[]))
      AND (jsonb_typeof("data") IS DISTINCT FROM 'object'
        OR ${AMBIGUOUS_COMMON_IDENTITY}
        OR "data"->>'applicationTaskId' IS DISTINCT FROM "taskId"
        OR "data"->>'userId' IS DISTINCT FROM $7 OR "data"->>'jobId' IS DISTINCT FROM $8
        OR jsonb_typeof("data"->'receiptId') IS DISTINCT FROM 'string' OR btrim("data"->>'receiptId') = ''
        OR "data"->>'receiptId' ~ '^[[:space:]]|[[:space:]]$' OR "data"->>'constraintHash' !~ '^[a-f0-9]{64}$'
        OR "data"->>'receiptId' IS DISTINCT FROM "data"->>'approvalId'
        OR ${AMBIGUOUS_ATTEMPT_IDENTITY}
        OR "data"->>'approvalId' = $4 OR "data"->>'workerTaskId' = $5 OR "data"->>'executionId' = $6) LIMIT 1 FOR UPDATE`,
  [attempt.applicationTaskId, EVENT_TYPE, ids, attempt.approvalId, attempt.workerTaskId, attempt.executionId, attempt.userId, attempt.jobId])
  return extra.rows.length === 0
}

/** Writes one Worker stage inside the caller's transaction; the caller commits before any request release. */
export async function recordApplicationSubmissionStopStage(
  pool: Pool,
  client: PoolClient,
  scope: ApplicationSubmissionStartScope,
  stage: WorkerSubmissionStopStage,
): Promise<WorkerSubmissionStopWrite> {
  if (scope.turnId !== scope.fillTurnId) return "fenced"
  const attempt = parseApplicationSubmissionStopRecord({ schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage, ...stopAttempt(scope) })
  if (!attempt) return "fenced"
  const key = stopEventKey(attempt)
  const eventIds = APPLICATION_SUBMISSION_STOP_STAGES.map(value => applicationSubmissionStopEventId(key, value))
  const approvalStore = createPgApprovalStore(pool, { userId: attempt.userId })
  const fenced = await withExactSubmissionClientWrite(client, attempt, `submission_stop_protocol_${stage}`, async () => {
    const taskRows = await client.query<TaskRow>(`SELECT "status", "checkpoint", "workerTaskId" FROM application_tasks
      WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5 FOR UPDATE`,
    [attempt.applicationTaskId, attempt.userId, attempt.jobId, attempt.sessionId, attempt.fillTurnId])
    const task = taskRows.rows[0]
    if (taskRows.rows.length !== 1 || task?.status !== "filling" || task.checkpoint !== "submission_request_started" || task.workerTaskId !== attempt.workerTaskId) return "fenced"

    const attempts = await client.query<AttemptRow>(`SELECT "artifactHash", "state" FROM "submission_attempt"
      WHERE "userId" = $1 AND "jobId" = $2 AND "receiptId" = $3 AND "constraintHash" = $4 FOR UPDATE`,
    [attempt.userId, attempt.jobId, attempt.receiptId, attempt.constraintHash])
    if (attempts.rows.length !== 1 || attempts.rows[0]?.state !== "reserved") return "fenced"

    const approval = await approvalStore.inspectSubmissionInTransaction(client, attempt.approvalId, attempt)
    if (!approval || approval.status !== "consumed" || !approval.consumedAt || approval.scope.resourceHash !== attempts.rows[0]?.artifactHash) return "fenced"

    const started = await client.query<StartEventRow>(`SELECT "taskId", "type", "actor", "data" FROM "application_task_events" WHERE "id" = $1`,
      [`evt_${attempt.executionId}`])
    if (started.rows.length !== 1 || !matchesStartedEvent(started.rows[0], attempt)) return "fenced"

    const existing = await readStopStages(client, attempt)
    if (!existing) return "fenced"
    const armed = existing.has("armed"), stopped = existing.has("stop_requested"), granted = existing.has("dispatch_granted")
    if (armed && stopped && !granted) return "stopped"
    if (stage === "armed" && armed && !stopped && !granted) return "duplicate"
    if (stage === "dispatch_granted" && armed && granted && !stopped) return "duplicate"
    if (stopped || granted || (stage === "dispatch_granted" && !armed) || (stage === "armed" && existing.size > 0)) return "fenced"

    const record = { ...attempt, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage }
    const inserted = await client.query(`INSERT INTO "application_task_events" ("id", "taskId", "type", "actor", "body", "data", "createdAt")
      VALUES ($1, $2, $3, 'worker', $4, $5::jsonb, NOW()) RETURNING "id"`,
    [applicationSubmissionStopEventId(key, stage), attempt.applicationTaskId, EVENT_TYPE, EVENT_BODY, JSON.stringify(record)])
    return inserted.rowCount === 1 ? "recorded" : "fenced"
  })
  return fenced.kind === "current" ? fenced.value : "fenced"
}

async function readStopStages(
  client: PoolClient, attempt: ApplicationSubmissionStopAttempt,
): Promise<Set<ApplicationSubmissionStopStage> | null> {
  const key = stopEventKey(attempt)
  const eventIds = APPLICATION_SUBMISSION_STOP_STAGES.map(stage => applicationSubmissionStopEventId(key, stage))
  const rows = await client.query<StopEventRow>(`SELECT "id", "taskId", "type", "actor", "body", "data" FROM "application_task_events"
    WHERE "id" = ANY($1::text[]) ORDER BY "id" ASC FOR UPDATE`, [eventIds])
  if (rows.rows.length > eventIds.length) return null
  const stageById = new Map(eventIds.map((id, index) => [id, APPLICATION_SUBMISSION_STOP_STAGES[index]!]))
  const existing = new Set<ApplicationSubmissionStopStage>()
  for (const row of rows.rows) {
    const stage = stageById.get(row.id), record = parseApplicationSubmissionStopRecord(row.data)
    const actor = stage === "stop_requested" ? "user" : "worker"
    if (!stage || row.taskId !== attempt.applicationTaskId || row.type !== EVENT_TYPE || row.actor !== actor || row.body !== EVENT_BODY
      || !record || record.stage !== stage || !matchesExactApplicationSubmissionStopAttempt(record, attempt) || existing.has(stage)) return null
    existing.add(stage)
  }
  return existing
}
