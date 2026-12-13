import type { PoolClient } from "pg"

type Row = Record<string, unknown>
export type RepairContinuationFinalReceiptScope = Readonly<{
  userId: string; sessionId: string; turnId: string; rootTaskId: string; finalItemId?: string
}>

function object(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined
}

function validSequence(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
    && (value.length < 19 || value <= "9223372036854775807")
}

export function resolveRepairContinuationFinalItemId(rootResult: unknown, receipts: readonly Row[], scope: RepairContinuationFinalReceiptScope,
  terminalEventId: unknown, terminalEventSequence: unknown): string {
  const result = object(rootResult), receipt = receipts[0], payload = object(receipt?.payload)
  const finalItemId = result?.finalItemId
  const receiptId = receipt?.id
  const locatorMatches = terminalEventId === null || terminalEventId === undefined
    || (typeof terminalEventId === "string" && !!terminalEventId.trim() && terminalEventId === receiptId)
  if (result?.status !== "completed" || typeof finalItemId !== "string" || !finalItemId.trim()
    || typeof receiptId !== "string" || !receiptId.trim() || !locatorMatches || receipts.length !== 1
    || !validSequence(terminalEventSequence) || !validSequence(receipt?.sequence) || receipt.sequence !== terminalEventSequence
    || receipt?.sessionId !== scope.sessionId || receipt?.turnId !== scope.turnId || receipt?.taskId !== scope.rootTaskId
    || receipt.type !== "turn.completed" || receipt.itemId !== finalItemId
    || receipt.actor !== "orchestrator" || payload?.turnId !== scope.turnId || payload.taskId !== scope.rootTaskId
    || payload.finalItemId !== finalItemId || (scope.finalItemId !== undefined && scope.finalItemId !== finalItemId)) {
    throw new Error("Coverage witness lost the exact durable final item receipt")
  }
  return finalItemId
}

/** Reads the completed owner/root and its terminal receipt in the caller's RLS snapshot. */
export async function readRepairContinuationFinalReceipt(client: Pick<PoolClient, "query">,
  scope: RepairContinuationFinalReceiptScope) {
  const { userId, sessionId, turnId, rootTaskId } = scope
  const { rows: parents } = await client.query<Row>(
    `SELECT session."userId", turn."id", turn."sessionId", turn."rootTaskId", turn."status", turn."finalResponse", turn."terminalEventId",
       turn."terminalEventSequence"::text AS "terminalEventSequence",
       root."status" AS "rootStatus", root."role" AS "rootRole", root."taskType" AS "rootTaskType", root."result" AS "rootResult"
     FROM "agent_sessions" AS session JOIN "agent_turns" AS turn ON turn."sessionId" = session."id" AND turn."userId" = session."userId"
     JOIN "sub_agent_tasks" AS root ON root."id" = $4 AND root."sessionId" = turn."sessionId" AND root."turnId" = turn."id"
       AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
     WHERE session."id" = $1 AND session."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4`,
    [sessionId, userId, turnId, rootTaskId])
  const turn = parents[0]
  const finalResponse = turn?.finalResponse
  if (parents.length !== 1 || turn?.status !== "completed" || typeof finalResponse !== "string") {
    throw new Error("Coverage witness has no completed owned Turn")
  }
  if (turn.rootStatus !== "completed" || turn.rootRole !== "orchestrator" || turn.rootTaskType !== "root") {
    throw new Error("Coverage witness has no completed owned Root")
  }
  const { rows: receipts } = await client.query<Row>(
    `SELECT "id", "sessionId", "turnId", "taskId", "type", "itemId", "actor", "payload", "sequence"::text AS "sequence" FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
       AND "taskId" = $3 AND "type" = 'turn.completed' ORDER BY "sequence" LIMIT 2`,
    [sessionId, turnId, rootTaskId])
  const finalItemId = resolveRepairContinuationFinalItemId(turn.rootResult, receipts, scope, turn.terminalEventId, turn.terminalEventSequence)
  return { turn, finalResponse, finalItemId }
}
