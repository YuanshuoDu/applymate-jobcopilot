import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import {
  readActiveReviewedFillReclaimReceipt,
  type ActiveReviewedFillReclaimRecord,
} from "./active-reviewed-fill-reclaim-receipt.js"
import { TURN_MAX_LEASE_MS, type TurnLease } from "./lease.js"

type Row = Readonly<{ id: string }>

/** Rebinds only the expired Root nominated by the same durable reclaim receipt. */
export async function rebindActiveReviewedFillReclaimedRoot(
  client: PoolClient,
  nominated: ActiveReviewedFillReclaimRecord | null,
  lease: TurnLease,
  now: Date,
): Promise<boolean> {
  if (!nominated || !validLease(lease, now)) return false
  const current = await readActiveReviewedFillReclaimReceipt(client, {
    userId: lease.userId,
    sessionId: lease.sessionId,
    turnId: lease.turnId,
  })
  if (!current || !isDeepStrictEqual(current, nominated) || !matchesClaimedTurn(current, lease, now)) return false

  const receipt = current.receipt
  const result = await client.query<Row>(`UPDATE "sub_agent_tasks" AS root
    SET "leaseOwner"=turn."leaseOwnerId", "leaseExpiresAt"=turn."leaseExpiresAt", "updatedAt"=clock_timestamp()
    FROM "agent_sessions" AS session JOIN "agent_turns" AS turn
      ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
    WHERE root."id"=$1 AND root."rootTaskId"=$1 AND root."sessionId"=$3 AND root."turnId"=$4
      AND root."parentTaskId" IS NULL AND root."depth"=0 AND root."role"='orchestrator' AND root."taskType"='root'
      AND root."attemptCount"=1 AND root."status"='running' AND root."leaseOwner"=$10
      AND root."leaseExpiresAt"=$11 AND root."leaseExpiresAt"<=clock_timestamp()
      AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL
      AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
      AND (root."absoluteDeadlineAt" IS NULL OR root."absoluteDeadlineAt">clock_timestamp())
      AND session."id"=$3 AND session."userId"=$2 AND session."status"='running'
      AND current_setting('app.user_id',true)=$2
      AND turn."id"=$4 AND turn."userId"=$2 AND turn."rootTaskId"=$1
      AND turn."source"='user' AND turn."executionMode"='canonical_task_graph'
      AND turn."status"='in_progress' AND turn."completedAt" IS NULL AND turn."error" IS NULL
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseStartedAt"=$7
      AND turn."leaseExpiresAt"=$8 AND turn."leaseStartedAt"<=clock_timestamp()
      AND turn."leaseExpiresAt">clock_timestamp() AND turn."revision"=$9
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped
        WHERE stopped."sessionId"=$3 AND stopped."turnId"=$4 AND stopped."type"='turn.interrupted')
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS stopped
        WHERE stopped."idempotencyKey"=$12)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause
        WHERE pause."sessionId"=$3 AND pause."turnId"=$4 AND pause."type"='session.pause_requested'
          AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed
            WHERE resumed."sessionId"=$3 AND resumed."turnId"=$4 AND resumed."type"='session.resume_requested'
              AND resumed."sequence">pause."sequence"))
    RETURNING root."id"`, [receipt.rootTaskId, lease.userId, lease.sessionId, lease.turnId, lease.ownerId,
    lease.leaseVersion, lease.leaseStartedAt, lease.leaseExpiresAt, receipt.queuedRevision + 1,
    receipt.rootLeaseOwnerId, new Date(receipt.effectiveRootLeaseExpiresAt), `agent-task-graph-stop:${lease.sessionId}:${lease.turnId}`])
  return result.rowCount === 1 && result.rows.length === 1 && result.rows[0]?.id === receipt.rootTaskId
}

function matchesClaimedTurn(record: ActiveReviewedFillReclaimRecord, lease: TurnLease, now: Date): boolean {
  const receipt = record.receipt
  return receipt.userId === lease.userId && receipt.sessionId === lease.sessionId && receipt.turnId === lease.turnId
    && receipt.fillTurnId === lease.turnId && receipt.queuedStatus === "queued" && receipt.queuedLeaseOwnerId === null
    && receipt.queuedLeaseStartedAt === null && receipt.queuedLeaseExpiresAt === null
    && Number.isSafeInteger(receipt.queuedLeaseVersion) && receipt.queuedLeaseVersion < 2_147_483_647
    && receipt.queuedLeaseVersion + 1 === lease.leaseVersion
    && Number.isSafeInteger(receipt.queuedRevision) && receipt.queuedRevision < 2_147_483_647
    && receipt.effectiveRootLeaseExpiresAt === receipt.rootLeaseExpiresAt
    && receipt.rootLeaseOwnerId === receipt.turnOwnerId && receipt.turnLeaseVersion < 2_147_483_647
    && lease.leaseStartedAt <= now && lease.leaseExpiresAt > now
}

function validLease(lease: TurnLease, now: Date): boolean {
  return [lease.userId, lease.sessionId, lease.turnId, lease.ownerId].every(validId)
    && validDate(now) && validDate(lease.leaseStartedAt) && validDate(lease.leaseExpiresAt)
    && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 1 && lease.leaseVersion <= 2_147_483_647
    && lease.leaseExpiresAt > lease.leaseStartedAt
    && lease.leaseExpiresAt.getTime() - lease.leaseStartedAt.getTime() <= TURN_MAX_LEASE_MS
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime())
}
