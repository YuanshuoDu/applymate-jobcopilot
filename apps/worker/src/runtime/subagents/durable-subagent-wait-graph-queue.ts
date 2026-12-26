import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { DurableSubagentWaitHandoffLease } from "./durable-subagent-wait-handoff.js"
import { DurableSubagentWaitError } from "./durable-subagent-wait-store.js"
import { persistGraphTransition, prepareGraphTransition } from "./task-graph-pg-lifecycle.js"

type Client = Pick<pg.PoolClient, "query">

export async function completeImmediateDurableWaitGraphHandoff(client: pg.PoolClient, input: {
  lease: DurableSubagentWaitHandoffLease
  waitId: string
  stepId: string
  waitStatus: "ready" | "timed_out"
  now: Date
}): Promise<void> {
  const { lease, waitId, stepId, waitStatus, now } = input
  const queued = await prepareGraphTransition(client, {
    taskId: lease.id, sessionId: lease.sessionId, type: "task.queued", attemptCount: lease.attemptCount, waitRowId: waitId,
  })
  if (!queued || "blocked" in queued) throw new Error("child_wait_graph_resume_blocked")
  const changed = await client.query(`UPDATE "sub_agent_tasks" SET "status" = 'queued', "updatedAt" = $1
    WHERE "id" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5 AND "status" = 'waiting'
      AND "leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL AND "nextAttemptAt" IS NULL AND "completedAt" IS NULL
      AND "attemptCount" = $6 AND "interruptRequestedAt" IS NULL
      AND EXISTS (SELECT 1 FROM "agent_sessions" AS session
        JOIN "agent_turns" AS turn ON turn."id" = $4 AND turn."sessionId" = $3 AND turn."userId" = session."userId"
        JOIN "sub_agent_tasks" AS root ON root."id" = $5 AND root."sessionId" = $3 AND root."turnId" = $4
        WHERE session."id" = $3 AND session."userId" = $7 AND session."status" NOT IN ('aborted', 'archived')
          AND turn."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')
          AND root."status" NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed'))
      AND EXISTS (SELECT 1 FROM "agent_wait_conditions" AS wait JOIN "agent_steps" AS step
        ON step."id" = wait."stepId" AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId" AND step."taskId" = wait."parentTaskId"
        WHERE wait."id" = $8 AND wait."userId" = $7 AND wait."sessionId" = $3 AND wait."turnId" = $4
          AND wait."parentTaskId" = $2 AND wait."stepId" = $9 AND wait."status" = $10
          AND wait."suspendedAt" IS NOT NULL AND wait."consumedAt" IS NULL AND step."attempt" = $6
          AND step."status" = 'waiting_for_tool' AND step."ordinal" = (SELECT MAX(current."ordinal")
            FROM "agent_steps" AS current WHERE current."sessionId" = $3 AND current."turnId" = $4
              AND current."taskId" = $2 AND current."attempt" = $6))`,
  [now, lease.id, lease.sessionId, lease.turnId, lease.rootTaskId, lease.attemptCount, lease.userId, waitId, stepId, waitStatus])
  if (changed.rowCount !== 1) throw new DurableSubagentWaitError("wait_scope_error", "Queued child wait changed during handoff")
  await dispatchDurableWaitTask(client, lease)
  await persistGraphTransition(client, queued, now)
}

export async function dispatchDurableWaitTask(client: Client, lease: DurableSubagentWaitHandoffLease): Promise<void> {
  const payload = { taskId: lease.id, sessionId: lease.sessionId, rootTaskId: lease.rootTaskId, ownerId: dispatchOwner(lease.ownerId) }
  const result = await client.query(`INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
    SELECT $1, 'agent.subagent.dispatch', $2, $3, $4::jsonb
    WHERE EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = $2 AND session."status" NOT IN ('aborted', 'archived'))
    ON CONFLICT ("idempotencyKey") DO UPDATE SET "payload" = EXCLUDED."payload", "publishedAt" = NULL,
      "lastError" = NULL
    WHERE "agent_outbox"."topic" = 'agent.subagent.dispatch' AND "agent_outbox"."aggregateId" = EXCLUDED."aggregateId"
    RETURNING "idempotencyKey"`, [randomUUID(), lease.sessionId, `subagent-dispatch:${lease.id}`, JSON.stringify(payload)])
  if (result.rowCount !== 1) throw new DurableSubagentWaitError("wait_scope_error", "Child dispatch could not be fenced")
}

function dispatchOwner(ownerId?: string): string { return `${ownerId ? `${ownerId}-` : ""}child-wait-${randomUUID()}` }
