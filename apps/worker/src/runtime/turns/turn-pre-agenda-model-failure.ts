import type pg from "pg"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { parsePreAgendaStep } from "./turn-pre-agenda-resume.js"
import { readStoredInputBoundStepAgenda } from "./turn-committed-agenda-resume.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
const sequence = (value: unknown): bigint | null => {
  if (typeof value !== "string" && typeof value !== "bigint") return null
  if (!/^(0|[1-9][0-9]{0,18})$/.test(String(value))) return null
  return BigInt(value)
}

export type PreAgendaModelFailureEvidence = Readonly<{ kind: "failed" | "started_unresolved"; startEventId: string; failureEventId: string | null }>

/** Read only inside the caller's owner-fenced transaction; a start alone does not prove a provider failure. */
export async function readPreAgendaModelFailureEvidence(client: Client, owner: ExecutionOwnerFence, stepId: string, agendaEventId: string): Promise<PreAgendaModelFailureEvidence | null> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !stepId || !agendaEventId) return null
  const { lockTaskGraphScope } = await import("../subagents/task-graph-pg-state.js")
  await lockTaskGraphScope(client, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId,
    rootTaskId: owner.rootTaskId, parentTaskId: owner.rootTaskId, stepId, parentAttemptCount: 1,
    turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion, parentLeaseOwner: owner.ownerId }, true)
  const result = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "status" = 'streaming'
      AND "finishReason" IS NULL AND "completedAt" IS NULL AND "providerResponseId" IS NULL AND "providerConversationId" IS NULL FOR UPDATE`,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId])
  const step = result.rows.length === 1 ? parsePreAgendaStep(result.rows[0]!, owner.rootTaskId) : null
  if (!step) return null
  const scope = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId }
  const agenda = await readStoredInputBoundStepAgenda(client, scope, step)
  if (!agenda || agenda.eventId !== agendaEventId) return null
  const events = await client.query<Row>(`SELECT event."id", event."type", event."actor", event."taskId", event."itemId", event."sequence",
      event."correlationId", event."causationId", event."idempotencyKey", event."payload"
    FROM "agent_events" AS event WHERE event."sessionId" = $1 AND event."turnId" = $2
      AND event."type" IN ('model.started', 'model.failed', 'model.completed', 'model.usage')
      AND (event."correlationId" = $3 OR event."payload"->>'stepId' = $3 OR event."payload"->'payload'->>'stepId' = $3
        OR event."idempotencyKey" = ANY($4::text[]) OR (event."type" = 'model.started' AND event."causationId" = $5)
        OR event."causationId" IN (SELECT candidate."id" FROM "agent_events" AS candidate
          WHERE candidate."sessionId" = $1 AND candidate."turnId" = $2 AND candidate."type" = 'model.started'
            AND (candidate."correlationId" = $3 OR candidate."idempotencyKey" = 'turn:' || $2 || ':event:model-started:' || $3 OR candidate."causationId" = $5)))
    ORDER BY event."sequence" LIMIT 3`,
  [owner.sessionId, owner.turnId, stepId, ["started", "failed", "completed", "usage"].map(kind => `turn:${owner.turnId}:event:model-${kind}:${stepId}`), agendaEventId])
  if (events.rows.length < 1 || events.rows.length > 2) return null
  const [start, failure] = events.rows, startPayload = object(start!.payload)
  const profile = object(result.rows[0]!.modelProfileSnapshot), startSequence = sequence(start!.sequence)
  const exact = (row: Row, type: string) => row.type === type && row.actor === "orchestrator" && row.taskId === owner.rootTaskId
    && row.itemId === null && row.correlationId === stepId && row.idempotencyKey === `turn:${owner.turnId}:event:${type.replace(".", "-")}:${stepId}`
  if (!(exact(start!, "model.started") && typeof start!.id === "string" && !!start!.id && start!.causationId === agendaEventId
    && startSequence !== null && agenda.sequence < startSequence && Object.keys(startPayload).sort().join(",") === "model,provider,taskId"
    && typeof profile.provider === "string" && !!profile.provider && typeof profile.model === "string" && !!profile.model
    && startPayload.taskId === owner.rootTaskId && startPayload.provider === profile.provider && startPayload.model === profile.model)) return null
  if (!failure) return { kind: "started_unresolved", startEventId: start!.id as string, failureEventId: null }
  const failedPayload = object(failure.payload), failureSequence = sequence(failure.sequence)
  return exact(failure, "model.failed") && typeof failure.id === "string" && !!failure.id && failure.causationId === start!.id
    && failureSequence !== null && startSequence < failureSequence && Object.keys(failedPayload).sort().join(",") === "errorCode,model,provider,taskId"
    && failedPayload.taskId === owner.rootTaskId && failedPayload.provider === profile.provider && failedPayload.model === profile.model
    && typeof failedPayload.errorCode === "string" && /^[A-Za-z0-9_]{1,64}$/.test(failedPayload.errorCode)
    ? { kind: "failed", startEventId: start!.id as string, failureEventId: failure.id as string } : null
}

export async function inspectPreAgendaModelFailure(client: Client, owner: ExecutionOwnerFence, stepId: string, agendaEventId: string): Promise<"failed" | "started_unresolved" | null> {
  return (await readPreAgendaModelFailureEvidence(client, owner, stepId, agendaEventId))?.kind ?? null
}

export async function readPreAgendaModelFailure(client: Client, owner: ExecutionOwnerFence, stepId: string, agendaEventId: string): Promise<boolean> {
  return await inspectPreAgendaModelFailure(client, owner, stepId, agendaEventId) === "failed"
}
