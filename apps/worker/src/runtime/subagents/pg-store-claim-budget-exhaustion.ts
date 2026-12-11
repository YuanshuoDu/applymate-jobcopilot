import type { Queryable } from "./pg-store-persistence.js"
import { deleteGraphDispatch, persistGraphTransition, prepareGraphTransition, reconcileGraphDependents } from "./task-graph-pg-lifecycle.js"
import { TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON } from "../planning/task-graph-transition-rules.js"
import { childRetryClaimHasCapacity } from "../turns/turn-engine-root-step-reservations.js"

export type ChildRetryBudgetExhaustion = Readonly<{
  userId: string
  sessionId: string
  turnId: string
  rootTaskId: string
  taskId: string
  attemptCount: number
  now: Date
}>

/** Persist a capacity rejection while the caller still owns Session→Turn→Root→Task locks. */
export async function admitQueuedChildRetryOrFail(client: Queryable, input: ChildRetryBudgetExhaustion): Promise<boolean> {
  if (await childRetryClaimHasCapacity(client, { userId: input.userId, sessionId: input.sessionId,
    turnId: input.turnId, rootTaskId: input.rootTaskId })) return true
  const graph = await prepareGraphTransition(client, {
    taskId: input.taskId, sessionId: input.sessionId, type: "task.failed",
    attemptCount: input.attemptCount, failureReason: TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON,
  })
  if (!graph || "blocked" in graph) throw new Error("child_retry_budget_graph_transition_unavailable")
  const failed = await client.query(`UPDATE "sub_agent_tasks" AS task SET "status" = 'failed',
      "failureReason" = $8, "nextAttemptAt" = NULL, "completedAt" = $9, "updatedAt" = $9
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $4
      AND task."parentTaskId" = $4 AND task."role" = 'scout' AND task."taskType" = 'job_discovery'
      AND task."status" = 'queued' AND task."attemptCount" = $5 AND task."maxAttempts" > $5
      AND task."completedAt" IS NULL AND task."interruptRequestedAt" IS NULL
      AND task."leaseOwner" IS NULL AND task."leaseExpiresAt" IS NULL
      AND (task."nextAttemptAt" IS NULL OR task."nextAttemptAt" <= clock_timestamp())
      AND (task."absoluteDeadlineAt" IS NULL OR task."absoluteDeadlineAt" > clock_timestamp())
      AND EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = $2
        AND session."userId" = $6 AND session."status" NOT IN ('aborted', 'archived'))
      AND EXISTS (SELECT 1 FROM "agent_turns" AS turn WHERE turn."id" = $3 AND turn."sessionId" = $2
        AND turn."userId" = $6 AND turn."rootTaskId" = $4 AND turn."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled'))
      AND EXISTS (SELECT 1 FROM "sub_agent_tasks" AS root WHERE root."id" = $4 AND root."sessionId" = $2
        AND root."turnId" = $3 AND root."rootTaskId" = $4 AND root."parentTaskId" IS NULL
        AND root."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
        AND root."interruptRequestedAt" IS NULL)
    RETURNING task."id"`,
  [input.taskId, input.sessionId, input.turnId, input.rootTaskId, input.attemptCount, input.userId,
    TASK_GRAPH_SHARED_STEP_BUDGET_FAILURE_REASON, input.now])
  if (failed.rowCount !== 1) throw new Error("child_retry_budget_terminal_fence_lost")
  await deleteGraphDispatch(client, input.sessionId, input.taskId)
  await persistGraphTransition(client, graph, input.now)
  await reconcileGraphDependents(client, graph.scope, input.now)
  return false
}
