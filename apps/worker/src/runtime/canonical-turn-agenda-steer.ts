import type pg from "pg"
import { redactSensitiveText } from "@jobcopilot/shared"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Step = Readonly<{ id: string; ordinal: number; cursor: bigint; inputIds: readonly string[] }>
type QueryClient = Pick<pg.PoolClient, "query">

function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function sequence(value: unknown): bigint | null {
  if (typeof value !== "bigint" && (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value))) return null
  const parsed = BigInt(value)
  return parsed >= 0n && parsed <= 9_223_372_036_854_775_807n ? parsed : null
}
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export async function hasExactConsumedAgendaSteer(input: Readonly<{
  client: QueryClient; scope: Scope; previous: Step; latest: Step
}>): Promise<boolean> {
  const { client, scope, previous, latest } = input
  const result = await client.query<Row>(`
    SELECT input."id", input."userId", input."sessionId", input."targetTurnId", input."delivery", input."status",
           input."consumedByStepId", input."acceptedSequence", input."clientMessageId", accepted."payload" AS "acceptedPayload",
           (input."consumedAt" IS NOT NULL AND input."cancelledAt" IS NULL) AS "liveConsumption",
           (accepted."type" = 'input.accepted' AND accepted."actor" = 'user' AND accepted."taskId" IS NULL
             AND accepted."correlationId" = $2 AND accepted."causationId" IS NULL
             AND accepted."idempotencyKey" = 'agent-command:' || input."clientMessageId"
             AND message."type" = 'user_message' AND message."status" = 'completed'
             AND message."stepId" IS NULL AND message."taskId" IS NULL
             AND message."content"->>'clientMessageId' = input."clientMessageId" AND message."content"->>'source' = 'user'
             AND message."content"->>'disposition' = accepted."payload"->>'disposition'
             AND jsonb_typeof(message."content"->'parts') = 'array'
             AND message."content" - ARRAY['clientMessageId', 'disposition', 'parts', 'source'] = '{}'::jsonb
             AND message."content"->'parts' = input."content") AS "acceptedUserMessage"
    FROM "agent_inputs" AS input LEFT JOIN "agent_events" AS accepted
      ON accepted."sessionId" = input."sessionId" AND accepted."turnId" = input."targetTurnId"
      AND accepted."sequence" = input."acceptedSequence"
    LEFT JOIN "agent_items" AS message ON message."id" = accepted."itemId"
      AND message."sessionId" = input."sessionId" AND message."turnId" = input."targetTurnId"
    WHERE input."sessionId" = $1 AND input."targetTurnId" = $2 AND input."userId" = $3
      AND (input."consumedByStepId" = $4 OR input."id" = ANY($5::text[]))
    ORDER BY input."acceptedSequence", input."id" LIMIT $6`, [
    scope.sessionId, scope.turnId, scope.userId, latest.id, latest.inputIds, latest.inputIds.length + 1,
  ])
  if (result.rows.length !== latest.inputIds.length) return false
  let cursor = previous.cursor
  for (const [index, row] of result.rows.entries()) {
    const accepted = sequence(row.acceptedSequence), payload = object(row.acceptedPayload)
    if (row.id !== latest.inputIds[index] || !identifier(row.id) || !identifier(row.clientMessageId)
      || row.sessionId !== scope.sessionId || row.targetTurnId !== scope.turnId || row.userId !== scope.userId
      || row.delivery !== "steer" || row.status !== "consumed" || row.consumedByStepId !== latest.id
      || row.liveConsumption !== true || row.acceptedUserMessage !== true || accepted === null || accepted <= cursor
      || Object.keys(payload).sort().join(",") !== "clientMessageId,delivery,disposition,inputId,source"
      || payload.delivery !== "steer" || payload.source !== "user" || !identifier(payload.disposition)
      || payload.clientMessageId !== redactSensitiveText(row.clientMessageId)
      || (payload.inputId !== row.id && (!UUID.test(row.id) || payload.inputId !== redactSensitiveText(row.id)))) return false
    cursor = accepted
  }
  return cursor === latest.cursor
}
