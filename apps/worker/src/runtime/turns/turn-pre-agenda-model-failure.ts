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

async function lockProviderUnknownScope(client: Client, owner: Extract<ExecutionOwnerFence, { kind: "turn" }>): Promise<boolean> {
  const session = await client.query(`SELECT "id" FROM "agent_sessions"
    WHERE "id"=$1 AND "userId"=$2 AND "status" NOT IN ('aborted','archived') FOR UPDATE`, [owner.sessionId, owner.userId])
  if (session.rows.length !== 1) return false
  const turn = await client.query(`SELECT "id" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3
    AND "rootTaskId"=$4 AND "leaseOwnerId"=$5 AND "leaseVersion"=$6 AND "status"='in_progress' FOR UPDATE`,
  [owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion])
  if (turn.rows.length !== 1) return false
  const root = await client.query(`SELECT task."id" FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session
    ON session."id"=task."sessionId" WHERE task."id"=$1 AND task."sessionId"=$2 AND task."turnId"=$3
      AND task."rootTaskId"=$1 AND task."parentTaskId" IS NULL AND session."userId"=$4
      AND task."role"='orchestrator' AND task."taskType"='root' AND task."attemptCount"=1
      AND task."status"='running' AND task."interruptRequestedAt" IS NULL FOR UPDATE OF task`,
  [owner.rootTaskId, owner.sessionId, owner.turnId, owner.userId])
  return root.rows.length === 1
}

async function exactTurnAndRecoverableRootLease(client: Client, owner: Extract<ExecutionOwnerFence, { kind: "turn" }>): Promise<boolean> {
  const result = await client.query<Record<string, unknown>>(`WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "at")
    SELECT turn."leaseExpiresAt" > wall_clock."at" AS "turnLeaseValid",
      ((root."leaseOwner"=$4 AND root."leaseExpiresAt" > wall_clock."at")
        OR (root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" <= wall_clock."at")) AS "rootLeaseRecoverable"
    FROM wall_clock JOIN "agent_turns" AS turn ON turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3
      AND turn."rootTaskId"=$5 AND turn."leaseOwnerId"=$4 AND turn."leaseVersion"=$6 AND turn."status"='in_progress'
    JOIN "sub_agent_tasks" AS root ON root."id"=$5 AND root."sessionId"=$2 AND root."turnId"=$1
      AND root."rootTaskId"=$5 AND root."parentTaskId" IS NULL AND root."role"='orchestrator'
      AND root."taskType"='root' AND root."attemptCount"=1 AND root."status"='running' AND root."interruptRequestedAt" IS NULL`,
  [owner.turnId, owner.sessionId, owner.userId, owner.ownerId, owner.rootTaskId, owner.leaseVersion])
  return result.rows[0]?.turnLeaseValid === true && result.rows[0]?.rootLeaseRecoverable === true
}

/** Read only inside the caller's owner-fenced transaction; a start alone does not prove a provider failure. */
export async function readPreAgendaModelFailureEvidence(client: Client, owner: ExecutionOwnerFence, stepId: string, agendaEventId: string): Promise<PreAgendaModelFailureEvidence | null> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !stepId || !agendaEventId) return null
  if (!await lockProviderUnknownScope(client, owner)) return null
  const result = await client.query<Row>(`SELECT "id", "taskId", "ordinal", "attempt", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
    FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4 AND "status" = 'streaming'
      AND "finishReason" IS NULL AND "completedAt" IS NULL AND "providerResponseId" IS NULL AND "providerConversationId" IS NULL FOR UPDATE`,
  [stepId, owner.sessionId, owner.turnId, owner.rootTaskId])
  const step = result.rows.length === 1 ? parsePreAgendaStep(result.rows[0]!, owner.rootTaskId) : null
  if (!step || !await exactTurnAndRecoverableRootLease(client, owner)) return null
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
