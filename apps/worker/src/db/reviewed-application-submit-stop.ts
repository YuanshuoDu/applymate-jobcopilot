import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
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
  if (found.rows.length !== 1 || !validWitness(found.rows[0], scope)) return false
  const witness = found.rows[0]!
  const data = JSON.stringify({
    schemaVersion: "agent-harness.reviewed-submission-stop.v1", outcome: "never_granted",
    userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, approvalId: scope.approvalId,
    constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId, executionId: scope.executionId,
    sourceTurnId, stopInputId: witness.inputId, stopAcceptedEventId: witness.eventId, stopInterruptedEventId: witness.interruptedId,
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
