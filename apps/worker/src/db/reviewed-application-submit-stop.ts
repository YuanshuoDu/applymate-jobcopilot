import { createHash, randomUUID } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js"
import { withExactAttemptFence } from "../queue/application-submit-fence.js"
import { readReviewedApplicationSubmitSelection, hasReviewedSubmissionEvidence, readReviewedApplicationSubmitMaterial } from "./reviewed-application-submit-material.js"
import { acquireSourceMaterialFence } from "./source-material-fence.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"

type Witness = {
  inputId: string; inputUserId: string; inputSessionId: string; inputTurnId: string; clientMessageId: string
  delivery: string; acceptedSequence: string | bigint; eventId: string; eventItemId: string | null
  eventSequence: string | bigint; eventActor: string; eventTaskId: string | null; eventCorrelationId: string | null
  eventCausationId: string | null; eventKey: string | null; eventPayload: unknown
  interruptedId: string; interruptedSequence: string | bigint; interruptedActor: string
  interruptedItemId: string | null; interruptedTaskId: string | null; interruptedCorrelationId: string | null
  interruptedCausationId: string | null; interruptedKey: string | null; interruptedPayload: unknown
}

/** Called only under the exact reviewed boundary fence, before the held request is released. */
export async function recordReviewedApplicationSubmitStop(
  client: PoolClient, scope: ApplicationSubmissionStartScope, sourceTurnId: string,
): Promise<boolean> {
  if (!sourceTurnId.trim() || scope.turnId !== scope.fillTurnId) return false
  const witness = await readStopWitness(client, scope)
  if (!witness) return false
  const attempt = await client.query<{ id: string }>(`SELECT "id" FROM "submission_attempt" WHERE "receiptId"=$1 AND "userId"=$2
    AND "jobId"=$3 AND "constraintHash"=$4 AND "state"='reserved' LIMIT 2 FOR UPDATE`,
  [scope.approvalId, scope.userId, scope.jobId, scope.constraintHash])
  if (attempt.rows.length !== 1 || !attempt.rows[0]?.id?.trim()) return false
  const data = JSON.stringify({
    schemaVersion: "agent-harness.reviewed-submission-stop.v1", outcome: "never_granted",
    userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, approvalId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId, executionId: scope.executionId,
    sourceTurnId, attemptId: attempt.rows[0].id, stopInputId: witness.inputId, stopAcceptedEventId: witness.eventId, stopInterruptedEventId: witness.interruptedId,
  })
  const written = await client.query(
    `INSERT INTO "application_task_events" ("id", "taskId", "type", "actor", "body", "data", "createdAt")
     SELECT $1, $2, 'reviewed_submission_stopped_before_release', 'worker', 'Reviewed submission stopped before release', $3::jsonb, NOW()
     WHERE NOT EXISTS (SELECT 1 FROM "application_task_events" WHERE "taskId"=$2
       AND "type" IN ('reviewed_submission_stopped_before_release', 'submission_execution_settled', 'submission_evidence_recorded')
       AND ("data"->>'approvalId' IS NULL OR "data"->>'workerTaskId' IS NULL OR "data"->>'executionId' IS NULL
         OR "data"->>'approvalId'=$4 OR "data"->>'workerTaskId'=$5 OR "data"->>'executionId'=$6)) RETURNING "id"`,
    [`evt_${randomUUID()}`, scope.applicationTaskId, data, scope.approvalId, scope.workerTaskId, scope.executionId],
  )
  return written.rowCount === 1
}

async function readStopWitness(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<Witness | null> {
  const found = await client.query<Witness>(
    `SELECT input."id" AS "inputId", input."userId" AS "inputUserId", input."sessionId" AS "inputSessionId",
       input."targetTurnId" AS "inputTurnId", input."clientMessageId", input."delivery", input."acceptedSequence",
       accepted."id" AS "eventId", accepted."itemId" AS "eventItemId", accepted."sequence" AS "eventSequence",
       accepted."actor" AS "eventActor", accepted."taskId" AS "eventTaskId", accepted."correlationId" AS "eventCorrelationId",
       accepted."causationId" AS "eventCausationId", accepted."idempotencyKey" AS "eventKey", accepted."payload" AS "eventPayload",
       stopped."id" AS "interruptedId", stopped."sequence" AS "interruptedSequence", stopped."actor" AS "interruptedActor",
       stopped."itemId" AS "interruptedItemId", stopped."taskId" AS "interruptedTaskId", stopped."correlationId" AS "interruptedCorrelationId",
       stopped."causationId" AS "interruptedCausationId", stopped."idempotencyKey" AS "interruptedKey", stopped."payload" AS "interruptedPayload"
     FROM "agent_inputs" input
     JOIN "agent_turns" turn ON turn."id"=input."targetTurnId" AND turn."sessionId"=input."sessionId"
       AND turn."userId"=input."userId" AND turn."status"='interrupted'
     JOIN "agent_events" accepted ON accepted."sessionId"=input."sessionId" AND accepted."turnId"=input."targetTurnId"
       AND accepted."sequence"=input."acceptedSequence" AND accepted."type"='input.accepted'
     JOIN "agent_events" stopped ON stopped."sessionId"=input."sessionId" AND stopped."turnId"=input."targetTurnId"
       AND stopped."type"='turn.interrupted' AND stopped."idempotencyKey"=accepted."idempotencyKey" || ':turn-interrupted'
     WHERE input."userId"=$1 AND input."sessionId"=$2 AND input."targetTurnId"=$3 AND input."delivery"='steer'
       AND accepted."actor"='user' AND accepted."payload"->>'source'='user' AND accepted."payload"->>'disposition'='interrupted'
     LIMIT 2`, [scope.userId, scope.sessionId, scope.fillTurnId],
  )
  return found.rows.length === 1 && validWitness(found.rows[0], scope) ? found.rows[0] : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function sequence(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "bigint") return null
  try { const result = BigInt(value); return result > 0n ? result : null } catch { return null }
}
function validWitness(row: Witness | undefined, scope: ApplicationSubmissionStartScope): row is Witness {
  if (!row) return false
  const payload = record(row.eventPayload), interrupted = record(row.interruptedPayload)
  const acceptedSequence = sequence(row.acceptedSequence), eventSequence = sequence(row.eventSequence), stopSequence = sequence(row.interruptedSequence)
  return !!row.inputId && !!row.eventId && !!row.interruptedId && !!row.eventItemId && !!row.clientMessageId
    && row.inputUserId === scope.userId && row.inputSessionId === scope.sessionId && row.inputTurnId === scope.fillTurnId
    && row.delivery === "steer" && acceptedSequence !== null && acceptedSequence === eventSequence
    && stopSequence !== null && stopSequence > acceptedSequence
    && row.eventActor === "user" && row.eventTaskId === null && row.eventCorrelationId === scope.fillTurnId
    && row.eventCausationId === null && row.eventKey === `agent-command:${row.clientMessageId}`
    && !!payload && Object.keys(payload).sort().join(",") === "clientMessageId,delivery,disposition,inputId,source"
    && payload.inputId === row.inputId && payload.delivery === "steer" && payload.source === "user" && payload.disposition === "interrupted"
    && row.interruptedActor === "orchestrator" && row.interruptedItemId === null && row.interruptedTaskId === null
    && row.interruptedCorrelationId === scope.fillTurnId && row.interruptedCausationId === null
    && row.interruptedKey === `${row.eventKey}:turn-interrupted` && !!interrupted
    && Object.keys(interrupted).sort().join(",") === "reason,turnId" && interrupted.reason === "command_interrupt"
    && interrupted.turnId === "[REDACTED]"
}

export type ReviewedStopSettlement = "stopped" | "legacy" | "uncertain" | "superseded" | "commit_unknown"
type SettlementOptions = Readonly<{ executionId?: string; verifyDelivery?: (client: PoolClient) => Promise<boolean> }>
type TaskState = { status: string; checkpoint: string | null; workerTaskId: string | null; jobStatus: string; workflowState: string; jobAppliedAt: Date | null }
type Reservation = { attemptId: string; state: string; errorCode: string | null; responseRef: string | null; artifactHash: string;
  resourceHash: string; materialHash: string; answersHash: string; payload: unknown; decidedAt: Date | string | null;
  consumedAt: Date | string | null; expiresAt: Date | string | null }
type Fact = { id: string; type: string; actor: string; data: unknown }

/** Settle only a committed exact Stop witness under the source and attempt locks. */
export async function settleReviewedApplicationSubmitStop(
  pool: Pool, identity: ApplicationSubmitIdentity, workerTaskId: string, options: SettlementOptions,
): Promise<ReviewedStopSettlement> {
  let client: PoolClient | undefined, open = false, commitSent = false, discard = false
  try {
    client = await pool.connect()
    await client.query("BEGIN"); open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", identity.userId])
    await acquireSourceMaterialFence(client, [identity.userId])
    const tx = client
    const fenced = await withExactAttemptFence(tx, identity, async () => {
      const selected = await readReviewedApplicationSubmitSelection(tx, identity)
      if (selected.kind === "absent") {
        const stop = await tx.query(`SELECT 1 FROM "application_task_events" WHERE "taskId"=$1 AND "type" IN ('reviewed_submission_stopped_before_release','reviewed_submission_stop_settled')
          AND ("data"->>'approvalId'=$2 OR "data"->>'workerTaskId'=$3 OR "data"->>'approvalId' IS NULL OR "data"->>'workerTaskId' IS NULL) LIMIT 1`,
        [identity.applicationTaskId, identity.approvalId, workerTaskId])
        return stop.rows.length || await hasReviewedSubmissionEvidence(tx, identity) ? "uncertain" as const : "legacy" as const
      }
      if (selected.kind !== "selected") return "uncertain" as const
      return settleLockedStop(tx, identity, workerTaskId, selected.sourceTurnId, options)
    })
    const result = fenced.kind === "current" ? fenced.value : "superseded"
    if (result !== "stopped") {
      await tx.query("ROLLBACK"); open = false
      return result
    }
    commitSent = true
    const committed = await tx.query("COMMIT")
    if (committed.command !== "COMMIT") { discard = true; return "commit_unknown" }
    open = false
    return "stopped"
  } catch {
    discard = true
    if (open && !commitSent) await client?.query("ROLLBACK").catch(() => undefined)
    return commitSent ? "commit_unknown" : "uncertain"
  } finally { try { client?.release(discard) } catch { /* Preserve the transaction outcome. */ } }
}

async function settleLockedStop(
  client: PoolClient, identity: ApplicationSubmitIdentity, workerTaskId: string, sourceTurnId: string, options: SettlementOptions,
): Promise<"stopped" | "uncertain"> {
  if (!workerTaskId.trim() || options.executionId !== undefined && !options.executionId.trim()) return "uncertain"
  const task = await client.query<TaskState>(`SELECT app."status", app."checkpoint", app."workerTaskId",
    job."status" AS "jobStatus", job."workflowState", job."appliedAt" AS "jobAppliedAt" FROM "application_tasks" app
    JOIN "Job" job ON job."id"=app."jobId" AND job."userId"=app."userId"
    WHERE app."id"=$1 AND app."userId"=$2 AND app."jobId"=$3 AND app."sessionId"=$4
      AND app."fillTurnId"=$5 AND app."fillTurnSessionId"=$4 AND app."fillTurnUserId"=$2 LIMIT 2`,
  [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId])
  const current = task.rows[0]
  const fresh = current?.status === "filling" && current.checkpoint === "submission_request_started" && current.workflowState === "submitting"
  const replay = current?.status === "cancelled" && current.checkpoint === "turn_stopped_before_submit" && current.workflowState === "ready_to_apply"
  if (task.rows.length !== 1 || !current || current.workerTaskId !== workerTaskId || current.jobStatus !== "saved" || current.jobAppliedAt !== null || !fresh && !replay) return "uncertain"
  const facts = await client.query<Fact>(`SELECT "id", "type", "actor", "data" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type" IN ('submission_execution_started','reviewed_submission_stopped_before_release','submission_evidence_recorded')
      AND ("data"->>'approvalId'=$2 OR "data"->>'workerTaskId'=$3 OR "data"->>'approvalId' IS NULL OR "data"->>'workerTaskId' IS NULL) LIMIT 3`,
  [identity.applicationTaskId, identity.approvalId, workerTaskId])
  const start = facts.rows.find(row => row.type === "submission_execution_started")
  const stop = facts.rows.find(row => row.type === "reviewed_submission_stopped_before_release")
  const startData = record(start?.data), stopData = record(stop?.data)
  if (facts.rows.length !== 2 || start?.actor !== "worker" || stop?.actor !== "worker" || !stop.id || !startData || !stopData
    || !closed(startData, "applicationTaskId,approvalId,constraintHash,executionId,fillTurnId,jobId,sessionId,userId,workerTaskId")
    || !closed(stopData, "applicationTaskId,approvalId,attemptId,constraintHash,executionId,fillTurnId,jobId,outcome,schemaVersion,sessionId,sourceTurnId,stopAcceptedEventId,stopInputId,stopInterruptedEventId,userId,workerTaskId")
    || typeof startData.executionId !== "string" || !startData.executionId.trim()
    || options.executionId !== undefined && startData.executionId !== options.executionId) return "uncertain"
  const scope: ApplicationSubmissionStartScope = { ...identity, turnId: identity.fillTurnId, workerTaskId, executionId: startData.executionId }
  if (!matchesScope(startData, scope) || !matchesScope(stopData, scope) || stopData.schemaVersion !== "agent-harness.reviewed-submission-stop.v1"
    || stopData.outcome !== "never_granted" || stopData.sourceTurnId !== sourceTurnId) return "uncertain"
  const witness = await readStopWitness(client, scope)
  if (!witness || stopData.stopInputId !== witness.inputId || stopData.stopAcceptedEventId !== witness.eventId
    || stopData.stopInterruptedEventId !== witness.interruptedId) return "uncertain"
  const reserved = await readStopReservation(client, scope)
  if (!reserved || stopData.attemptId !== reserved.attemptId || replay && reserved.state !== "failed") return "uncertain"
  const errorCode = reserved.state === "reserved" ? "user_stopped_before_release" : reserved.errorCode
  if (typeof errorCode !== "string" || !errorCode.trim() || errorCode.length > 256) return "uncertain"
  const settlement = { ...stopData, schemaVersion: "agent-harness.reviewed-submission-stop-settlement.v1",
    stopReceiptId: stop.id, attemptErrorHash: createHash("sha256").update(errorCode, "utf8").digest("hex") }
  const saved = await client.query<Fact>(`SELECT "id", "type", "actor", "data" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"='reviewed_submission_stop_settled'
      AND ("data"->>'approvalId'=$2 OR "data"->>'workerTaskId'=$3 OR "data"->>'approvalId' IS NULL OR "data"->>'workerTaskId' IS NULL) LIMIT 2`,
  [identity.applicationTaskId, identity.approvalId, workerTaskId])
  if (fresh && saved.rows.length || replay && (saved.rows.length !== 1 || saved.rows[0]?.actor !== "worker"
    || !sameClosed(record(saved.rows[0]?.data), settlement))) return "uncertain"
  const proof = await readReviewedApplicationSubmitMaterial({ client, identity, sourceTurnId, currentSource: true,
    approval: { resourceHash: reserved.resourceHash, materialHash: reserved.materialHash, answersHash: reserved.answersHash, payload: reserved.payload } })
  if (proof?.artifactHash !== reserved.artifactHash || options.verifyDelivery && !await options.verifyDelivery(client)) return "uncertain"
  if (replay) return "stopped"
  if (reserved.state === "reserved") {
    const attempt = await client.query(`UPDATE "submission_attempt" SET "state"='failed', "errorCode"='user_stopped_before_release', "updatedAt"=NOW()
      WHERE "receiptId"=$1 AND "userId"=$2 AND "jobId"=$3 AND "constraintHash"=$4 AND "state"='reserved' RETURNING "id"`,
    [identity.approvalId, identity.userId, identity.jobId, identity.constraintHash])
    if (attempt.rowCount !== 1) throw new Error("Reviewed Stop attempt changed")
  }
  const stopped = await client.query(`UPDATE "application_tasks" SET "status"='cancelled', "checkpoint"='turn_stopped_before_submit',
    "completedAt"=NOW(), "updatedAt"=NOW() WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4
      AND "fillTurnId"=$5 AND "workerTaskId"=$6 AND "status"='filling' AND "checkpoint"='submission_request_started' RETURNING "id"`,
  [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId, workerTaskId])
  if (stopped.rowCount !== 1) throw new Error("Reviewed Stop task changed")
  const job = await client.query(`UPDATE "Job" SET "workflowState"='ready_to_apply', "updatedAt"=NOW()
    WHERE "id"=$1 AND "userId"=$2 AND "status"='saved' AND "appliedAt" IS NULL AND "workflowState"='submitting' RETURNING "id"`, [identity.jobId, identity.userId])
  if (job.rowCount !== 1) throw new Error("Reviewed Stop job changed")
  const event = await client.query(`INSERT INTO "application_task_events" ("id", "taskId", "type", "actor", "body", "data", "createdAt")
    VALUES ($1, $2, 'reviewed_submission_stop_settled', 'worker', 'Reviewed submission stopped before release', $3::jsonb, NOW()) RETURNING "id"`,
  [`evt_${randomUUID()}`, identity.applicationTaskId, JSON.stringify(settlement)])
  if (event.rowCount !== 1) throw new Error("Reviewed Stop settlement changed")
  return "stopped"
}

function closed(value: Record<string, unknown>, keys: string): boolean { return Object.keys(value).sort().join(",") === keys }
function sameClosed(left: Record<string, unknown> | null, right: Record<string, unknown>): boolean {
  return !!left && Object.keys(left).sort().join(",") === Object.keys(right).sort().join(",")
    && Object.entries(right).every(([key, value]) => left[key] === value)
}
function matchesScope(value: Record<string, unknown>, scope: ApplicationSubmissionStartScope): boolean {
  return value.userId === scope.userId && value.sessionId === scope.sessionId && value.fillTurnId === scope.fillTurnId
    && value.applicationTaskId === scope.applicationTaskId && value.jobId === scope.jobId && value.approvalId === scope.approvalId
    && value.constraintHash === scope.constraintHash && value.workerTaskId === scope.workerTaskId && value.executionId === scope.executionId
}

async function readStopReservation(client: PoolClient, scope: ApplicationSubmissionStartScope): Promise<Reservation | null> {
  const result = await client.query<Reservation>(`SELECT attempt."id" AS "attemptId", attempt."state", attempt."errorCode", attempt."responseRef", attempt."artifactHash",
    approval."resourceHash", approval."materialHash", approval."answersHash", approval."payload", approval."decidedAt", approval."consumedAt", approval."expiresAt"
    FROM "submission_attempt" attempt JOIN "agent_approvals" approval ON approval."id"=attempt."receiptId"
    WHERE attempt."receiptId"=$1 AND attempt."userId"=$2 AND attempt."jobId"=$3 AND attempt."constraintHash"=$4
      AND approval."userId"=$2 AND approval."jobId"=$3 AND approval."sessionId"=$5 AND approval."turnId"=$6
      AND approval."taskId"=$7 AND approval."toolCallId"='application-submit:' || $7 AND approval."type"='submit_application'
      AND approval."status"='consumed' AND approval."scopeHash"=$4 AND approval."decidedAt" IS NOT NULL AND approval."consumedAt" IS NOT NULL
      AND approval."decidedAt" <= approval."consumedAt" AND approval."consumedAt" <= approval."expiresAt" LIMIT 2 FOR UPDATE OF attempt, approval`,
  [scope.approvalId, scope.userId, scope.jobId, scope.constraintHash, scope.sessionId, scope.fillTurnId, scope.applicationTaskId])
  const row = result.rows[0]
  return result.rows.length === 1 && !!row?.attemptId?.trim() && !!row && validApprovalConsumption(row)
    && row.responseRef === null && row.artifactHash === row.resourceHash
    && (row.state === "reserved" || row.state === "failed" && typeof row.errorCode === "string" && !!row.errorCode.trim()) ? row : null
}

function validApprovalConsumption(row: Reservation): boolean {
  const timestamp = (value: Date | string | null) => value instanceof Date ? value.getTime()
    : typeof value === "string" ? Date.parse(value) : NaN
  const decided = timestamp(row.decidedAt), consumed = timestamp(row.consumedAt), expires = timestamp(row.expiresAt)
  return Number.isFinite(decided) && Number.isFinite(consumed) && Number.isFinite(expires) && decided <= consumed && consumed <= expires
}
