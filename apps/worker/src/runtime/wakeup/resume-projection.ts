import type pg from "pg"

type Row = Record<string, unknown>
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string; waitId: string }>
function object(value: unknown): Row {
  if (typeof value === "string") { try { return object(JSON.parse(value) as unknown) } catch { return {} } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}
function millis(value: unknown): number | undefined {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : undefined
  return parsed && Number.isFinite(parsed.getTime()) ? parsed.getTime() : undefined
}

/** Prove the same parked Root or its exact expired issuer before requeueing a Review Turn. */
export async function lockReviewedResumeRoot(client: Pick<pg.PoolClient, "query">, scope: Scope): Promise<boolean> {
  const result = await client.query<Row>(`SELECT root."id", root."sessionId", root."turnId", root."rootTaskId", root."parentTaskId",
      root."role", root."taskType", root."depth", root."attemptCount", root."status", root."result",
      root."leaseOwner", root."leaseExpiresAt", root."interruptRequestedAt", root."failureReason", root."completedAt",
      root."closedAt", root."nextAttemptAt", turn."leaseOwnerId", turn."leaseExpiresAt" AS "turnLeaseExpiresAt",
      COALESCE(turn."leaseOwnerId" IS NOT NULL AND turn."leaseExpiresAt" <= CURRENT_TIMESTAMP, FALSE) AS "turnLeaseExpired"
    FROM "sub_agent_tasks" root JOIN "agent_sessions" session ON session."id"=root."sessionId" AND session."userId"=$1
    JOIN "agent_turns" turn ON turn."id"=root."turnId" AND turn."sessionId"=root."sessionId" AND turn."userId"=session."userId"
    WHERE root."id"=$4 AND root."sessionId"=$2 AND root."turnId"=$3 AND turn."rootTaskId"=root."id"
      AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL AND root."role"='orchestrator'
      AND root."taskType"='root' AND root."depth"=0 AND root."attemptCount"=1 FOR UPDATE OF root`,
  [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId])
  if (result.rows.length !== 1) return false
  const row = result.rows[0]!, saved = object(row.result)
  if (row.id !== scope.rootTaskId || row.rootTaskId !== scope.rootTaskId || row.sessionId !== scope.sessionId
    || row.turnId !== scope.turnId || row.parentTaskId !== null || row.role !== "orchestrator" || row.taskType !== "root"
    || row.depth !== 0 || row.attemptCount !== 1 || row.interruptRequestedAt !== null || row.failureReason !== null
    || row.completedAt !== null || row.closedAt !== null || row.nextAttemptAt !== null) return false
  if (row.status === "waiting_for_user") {
    const released = row.leaseOwnerId === null && row.turnLeaseExpiresAt === null
    const expired = typeof row.leaseOwnerId === "string" && row.leaseOwnerId.trim().length > 0
      && millis(row.turnLeaseExpiresAt) !== undefined && row.turnLeaseExpired === true
    return (released || expired) && row.leaseOwner === null && row.leaseExpiresAt === null
      && saved.status === "waiting_for_approval" && saved.waitId === scope.waitId
  }
  const rootExpiry = millis(row.leaseExpiresAt), turnExpiry = millis(row.turnLeaseExpiresAt)
  return row.status === "running" && row.turnLeaseExpired === true && typeof row.leaseOwnerId === "string"
    && row.leaseOwnerId.trim().length > 0 && row.leaseOwner === row.leaseOwnerId && rootExpiry !== undefined && rootExpiry === turnExpiry
}
