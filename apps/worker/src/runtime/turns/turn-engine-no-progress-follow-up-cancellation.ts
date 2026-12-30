import { createHash } from "node:crypto"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineEvent, TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool, TurnEngineQueryClient, TurnEngineRow } from "./turn-engine-owner-sql.js"

type AppendEvents = (pool: TurnEnginePool, inputs: readonly TurnEngineEventInput[], client: TurnEngineQueryClient) => Promise<readonly { id: string }[]>
type CancellationRow = TurnEngineRow & { inputId: string; acceptedEventId: string; acceptedItemId: string }

export async function cancelNoProgressFollowUps(input: Readonly<{
  pool: TurnEnginePool
  client: TurnEngineQueryClient
  owner: Extract<ExecutionOwnerFence, { kind: "turn" }>
  now: Date
  appendEvents: AppendEvents
}>): Promise<readonly TurnEngineEvent[]> {
  const updated = await input.client.query<TurnEngineRow>(`UPDATE "agent_inputs" SET "status"='cancelled',"cancelledAt"=$4
    WHERE "sessionId"=$1 AND "userId"=$2 AND "targetTurnId"=$3 AND "delivery"='follow_up'
      AND "status" IN ('accepted','queued','consumed') AND "cancelledAt" IS NULL RETURNING "id"`,
  [input.owner.sessionId, input.owner.userId, input.owner.turnId, input.now])
  if (updated.rows.some(row => typeof row.id !== "string" || row.id.length === 0)) throw new Error("no-progress follow-up cancellation row identity")
  const ids = updated.rows.map(row => String(row.id))
  if (new Set(ids).size !== ids.length) throw new Error("no-progress follow-up cancellation row identity")
  if (ids.length === 0) return []

  const rows = await input.client.query<CancellationRow>(`SELECT input."id" AS "inputId", accepted."id" AS "acceptedEventId", message."id" AS "acceptedItemId"
    FROM "agent_inputs" AS input
    JOIN "agent_events" AS accepted ON accepted."sessionId"=input."sessionId" AND accepted."turnId"=input."targetTurnId"
      AND accepted."sequence"=input."acceptedSequence" AND accepted."type"='input.accepted' AND accepted."actor"='user'
      AND accepted."taskId" IS NULL AND accepted."itemId" IS NOT NULL AND accepted."correlationId"=input."targetTurnId"
      AND accepted."causationId" IS NULL AND accepted."idempotencyKey"=('agent-command:' || input."clientMessageId")
      AND accepted."payload"->>'inputId'=input."id" AND accepted."payload"->>'clientMessageId'=input."clientMessageId"
      AND accepted."payload"->>'source'='user' AND accepted."payload"->>'delivery'='follow_up'
      AND accepted."payload"->>'disposition'='queued_follow_up'
    JOIN "agent_items" AS message ON message."id"=accepted."itemId" AND message."sessionId"=input."sessionId"
      AND message."turnId"=input."targetTurnId" AND message."taskId" IS NULL AND message."stepId" IS NULL
      AND message."type"='user_message' AND message."status"='completed'
      AND message."content"->>'clientMessageId'=input."clientMessageId" AND message."content"->>'source'='user'
      AND message."content"->>'disposition'='queued_follow_up'
    WHERE input."id"=ANY($1::text[]) AND input."sessionId"=$2 AND input."userId"=$3 AND input."targetTurnId"=$4
      AND input."delivery"='follow_up' AND input."status"='cancelled' AND input."cancelledAt"=$5
    ORDER BY input."acceptedSequence", input."id"`, [ids, input.owner.sessionId, input.owner.userId, input.owner.turnId, input.now])
  const byInput = new Map<string, CancellationRow[]>()
  for (const row of rows.rows) {
    if (typeof row.inputId !== "string") continue
    byInput.set(row.inputId, [...(byInput.get(row.inputId) ?? []), row])
  }

  const orderedIds = rows.rows.map(row => row.inputId)
  const events: TurnEngineEvent[] = []
  for (const inputId of orderedIds) {
    const matches = byInput.get(inputId)
    if (!ids.includes(inputId) || matches?.length !== 1) continue
    const match = matches[0]!
    if (typeof match.acceptedEventId !== "string" || typeof match.acceptedItemId !== "string") {
      continue
    }
    const digest = createHash("sha256").update(`agent-input-cancelled:v1\0${input.owner.userId}\0${input.owner.sessionId}\0${input.owner.turnId}\0${inputId}\0no_progress`).digest("hex")
    const event: TurnEngineEventInput = {
      owner: input.owner, id: `agent-input-cancelled:${digest}`, itemId: null, type: "input.cancelled",
      correlationId: input.owner.turnId, causationId: match.acceptedEventId,
      idempotencyKey: `agent-input-cancelled:v1:${digest}`,
      payload: { delivery: "follow_up", reasonCode: "no_progress" },
    }
    const existing = await input.client.query<TurnEngineRow>(`SELECT "id", "sessionId", "turnId", "taskId", "itemId", "type", "actor", "correlationId", "causationId", "payload"
      FROM "agent_events" WHERE "sessionId"=$1 AND "idempotencyKey"=$2 FOR UPDATE`, [input.owner.sessionId, event.idempotencyKey])
    if (existing.rows.length > 1 || (existing.rows[0] && !sameCancellationEnvelope(existing.rows[0], event))) {
      throw new Error("no-progress follow-up cancellation idempotency conflict")
    }
    const saved = await input.appendEvents(input.pool, [event], input.client)
    if (saved.length !== 1) throw new Error("no-progress follow-up cancellation receipt was not persisted")
    events.push({ id: saved[0]!.id, type: event.type, itemId: event.itemId, correlationId: event.correlationId,
      causationId: event.causationId, payload: event.payload })
  }
  return events
}

function sameCancellationEnvelope(row: TurnEngineRow, event: TurnEngineEventInput): boolean {
  let payload = row.payload
  if (typeof payload === "string") { try { payload = JSON.parse(payload) as unknown } catch { return false } }
  return row.id === event.id && row.sessionId === event.owner.sessionId && row.turnId === event.owner.turnId
    && row.taskId === event.owner.taskId && row.itemId === null && row.type === event.type && row.actor === "orchestrator"
    && row.correlationId === event.correlationId && row.causationId === event.causationId
    && payload !== null && typeof payload === "object" && !Array.isArray(payload)
    && Object.keys(payload).sort().join(",") === "delivery,reasonCode"
    && (payload as Record<string, unknown>).delivery === "follow_up" && (payload as Record<string, unknown>).reasonCode === "no_progress"
}
