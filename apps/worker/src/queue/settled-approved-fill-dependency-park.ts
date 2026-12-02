import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import { isDurableWaitId } from "../runtime/tools/redaction.js"

type Row = Record<string, unknown>
type Client = Pick<PoolClient, "query">
export type ReviewedFillDependencyIdentity = Readonly<{
  userId: string; sessionId: string; fillTurnId: string; rootTaskId: string
  applicationTaskId: string; jobId: string; approvalId: string
}>
export type ReviewedFillDependencyResult = Readonly<{ waitId: string; stepCount: number; toolCallCount: number }>
type DependencyProof = ReviewedFillDependencyResult & Readonly<{
  fillerTaskId: string; fillerAttemptCount: number; waitStepId: string; waitToolCallId: string
}>
const TYPE = "reviewed_fill_dependency_wait_consumed"
const BODY = "The Worker resolved the original reviewed Fill dependency and transferred control to its submit approval."

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

export function readReviewedFillDependencyResult(value: unknown): ReviewedFillDependencyResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { waitId, stepCount, toolCallCount } = value as Row
  if (!isDurableWaitId(waitId) || !isCount(stepCount) || !isCount(toolCallCount)
    || !isDeepStrictEqual(value, { status: "waiting_for_dependency", waitId, stepCount, toolCallCount, finalItemId: null })) return null
  return { waitId, stepCount, toolCallCount }
}

function receiptId(identity: ReviewedFillDependencyIdentity, waitId: string): string {
  const { userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId } = identity
  const digest = createHash("sha256").update(JSON.stringify([userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId, waitId])).digest("hex")
  return `reviewed-fill-wait-consumed-${digest}`
}

export function reviewedFillDependencyWaitReceipt(identity: ReviewedFillDependencyIdentity, proof: DependencyProof, consumedAt: Date) {
  const { userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId } = identity
  const { waitId, stepCount, toolCallCount, waitStepId, waitToolCallId, fillerTaskId, fillerAttemptCount } = proof
  return {
    id: receiptId(identity, waitId), type: TYPE, actor: "worker", body: BODY,
    data: { schemaVersion: "agent-harness.v2.reviewed-fill-dependency-wait-consumed.v1",
      userId, sessionId, fillTurnId, rootTaskId, applicationTaskId, jobId, approvalId, waitId, stepCount, toolCallCount,
      waitStepId, waitToolCallId, fillerTaskId, fillerAttemptCount, status: "ready", reason: "submit_application_approval",
      targetTaskIds: [fillerTaskId], matchedTaskIds: [fillerTaskId], consumedAt: consumedAt.toISOString() },
  }
}

export async function readCompletedReviewedFillFiller(client: Client, sessionId: string, turnId: string, rootTaskId: string) {
  const { rows } = await client.query<Row>(`SELECT "id", "attemptCount" FROM "sub_agent_tasks"
    WHERE "sessionId"=$1 AND "turnId"=$2 AND "rootTaskId"=$3 AND "parentTaskId"=$3 AND "role"='application_filler'
      AND "taskType"='application_fill_for_review' AND "status"='completed' AND "leaseOwner" IS NULL
      AND "leaseExpiresAt" IS NULL AND "interruptRequestedAt" IS NULL AND "completedAt" IS NOT NULL
      AND "closedAt" IS NULL AND "nextAttemptAt" IS NULL AND "failureReason" IS NULL LIMIT 2`,
  [sessionId, turnId, rootTaskId])
  const row = rows[0]
  return rows.length === 1 && row && isId(row.id) && isCount(row.attemptCount) && row.attemptCount >= 1
    ? { id: row.id, attemptCount: row.attemptCount } : null
}

/** Revalidates the ordinary Worker's receipt under the private caller's existing Session, Turn and Root fences. */
export async function readSettledApprovedFillDependencyPark(
  client: Client, identity: ReviewedFillDependencyIdentity, rootResult: unknown,
): Promise<DependencyProof | null> {
  const dependency = readReviewedFillDependencyResult(rootResult)
  if (!dependency) return null
  const { userId, sessionId, fillTurnId, rootTaskId, applicationTaskId } = identity
  const { waitId } = dependency
  const receipt = await client.query<Row>(`SELECT "id","type","actor","body","data","createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"=$2 AND ("id"=$3 OR "data"->>'fillTurnId'=$4 OR "data"->>'waitId'=$5) LIMIT 2`,
  [applicationTaskId, TYPE, receiptId(identity, waitId), fillTurnId, waitId])
  const row = receipt.rows[0], consumedAt = row?.createdAt
  if (receipt.rows.length !== 1 || !row || !(consumedAt instanceof Date) || !Number.isFinite(consumedAt.getTime())
    || !row.data || typeof row.data !== "object" || Array.isArray(row.data)) return null
  const { fillerTaskId, fillerAttemptCount, waitStepId, waitToolCallId } = row.data as Row
  if (!isId(fillerTaskId) || !isCount(fillerAttemptCount) || fillerAttemptCount < 1 || !isId(waitStepId) || !isId(waitToolCallId)) return null
  const proof = { ...dependency, fillerTaskId, fillerAttemptCount, waitStepId, waitToolCallId }
  const expected = reviewedFillDependencyWaitReceipt(identity, proof, consumedAt)
  if (!isDeepStrictEqual(row, { ...expected, createdAt: consumedAt })) return null

  // The restricted Worker can read precisely these four Wait columns.
  const waits = await client.query<Row>(`SELECT "id","userId","sessionId","consumedAt" FROM "agent_wait_conditions"
    WHERE "userId"=$1 AND "sessionId"=$2 AND ("id"=$3 OR "consumedAt" IS NULL)
      AND current_setting('app.user_id', true)=$1 LIMIT 2`, [userId, sessionId, waitId])
  if (waits.rows.length !== 1 || !isDeepStrictEqual(waits.rows[0], { id: waitId, userId, sessionId, consumedAt })) return null

  const fillers = await client.query<Row>(`SELECT filler."id",filler."attemptCount",filler."status",filler."taskType",
      filler."leaseOwner",filler."leaseExpiresAt",filler."interruptRequestedAt",filler."completedAt",
      filler."closedAt",filler."nextAttemptAt",filler."failureReason"
    FROM "sub_agent_tasks" AS filler
    JOIN "agent_steps" AS step ON step."id"=$5 AND step."sessionId"=$2 AND step."turnId"=$3
      AND (step."taskId"=$4 OR step."taskId" IS NULL) AND step."attempt"=1 AND step."status"='waiting_for_tool' AND step."completedAt" IS NOT NULL
    JOIN "agent_items" AS call_item ON call_item."sessionId"=$2 AND call_item."turnId"=$3 AND call_item."stepId"=step."id"
      AND (call_item."taskId"=$4 OR call_item."taskId" IS NULL) AND call_item."type"='tool_call' AND call_item."status"='completed'
      AND call_item."content"->>'toolCallId'=$6 AND call_item."content"->>'toolName' IN ('agent.wait','wait_subagents')
      AND call_item."content"->>'status'='completed' AND call_item."content"->'errorCode'='null'::jsonb
    JOIN "agent_events" AS tool ON tool."sessionId"=$2 AND tool."turnId"=$3 AND tool."taskId"=$4 AND tool."itemId"=call_item."id"
      AND tool."type"='tool_call.completed' AND tool."actor"='orchestrator' AND tool."correlationId"=$6
      AND tool."idempotencyKey"='turn:' || $3 || ':event:tool-finished:' || $6
    WHERE filler."sessionId"=$2 AND filler."turnId"=$3 AND filler."rootTaskId"=$4
      AND filler."parentTaskId"=$4 AND filler."role"='application_filler'
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$2 AND stopped."turnId"=$3
        AND stopped."type" IN ('turn.interrupt.requested','turn.interrupted'))
      AND NOT EXISTS (SELECT 1 FROM "sub_agent_tasks" AS child WHERE child."sessionId"=$2 AND child."turnId"=$3
        AND child."rootTaskId"=$4 AND child."id"<>$4 AND child."status" NOT IN ('completed','failed','interrupted','cancelled'))
      AND current_setting('app.user_id', true)=$1 LIMIT 2`, [userId, sessionId, fillTurnId, rootTaskId, waitStepId, waitToolCallId])
  const filler = fillers.rows[0]
  if (fillers.rows.length !== 1 || filler?.id !== fillerTaskId || filler.attemptCount !== fillerAttemptCount
    || filler.status !== "completed" || filler.taskType !== "application_fill_for_review" || !(filler.completedAt instanceof Date)
    || !Number.isFinite(filler.completedAt.getTime()) || filler.completedAt > consumedAt
    || filler.leaseOwner !== null || filler.leaseExpiresAt !== null || filler.interruptRequestedAt !== null
    || filler.closedAt !== null || filler.nextAttemptAt !== null || filler.failureReason !== null) return null
  return proof
}
