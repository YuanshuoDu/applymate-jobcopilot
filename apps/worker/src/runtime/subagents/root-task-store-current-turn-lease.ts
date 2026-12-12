import type pg from "pg"
import type { TurnLease } from "../turns/lease.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>

function expiry(value: unknown): Date | null {
  if (!value) return null
  const parsed = value instanceof Date ? new Date(value) : new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** Locks the exact current Turn, then checks lease liveness in a separate statement. */
export async function lockAndReadCurrentRootTaskTurnLease(input: Readonly<{
  client: Client; lease: TurnLease; now: Date
}>): Promise<Readonly<{ rootTaskId: string | null; leaseExpiresAt: Date }> | null> {
  const { client, lease, now } = input
  if (!Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !Number.isFinite(now.getTime())) return null
  const values = [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, now]
  const locked = await client.query<Row>(`SELECT "rootTaskId" FROM "agent_turns"
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
      AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseExpiresAt" > $6 AND "status" = 'in_progress'
    FOR UPDATE`, values)
  if (locked.rows.length !== 1) return null
  const lockedRootTaskId = locked.rows[0]?.rootTaskId
  if (lockedRootTaskId !== null && (typeof lockedRootTaskId !== "string" || !lockedRootTaskId.trim())) return null
  const current = await client.query<Row>(`SELECT "rootTaskId", "leaseExpiresAt",
      "leaseExpiresAt" > GREATEST($6::timestamptz, clock_timestamp()) AS "leaseLive"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
      AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "status" = 'in_progress'`, values)
  const row = current.rows[0], leaseExpiresAt = expiry(row?.leaseExpiresAt)
  if (current.rows.length !== 1 || !row || row.rootTaskId !== lockedRootTaskId
    || row.leaseLive !== true || !leaseExpiresAt) return null
  return { rootTaskId: lockedRootTaskId, leaseExpiresAt }
}
