import type pg from "pg"
import type { TurnLease } from "../turns/lease.js"
import type { PgSubagentPool } from "./types.js"

type Client = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
type CurrentLease = Readonly<{ rootTaskId: string | null; leaseStartedAt: Date; leaseExpiresAt: Date }>

export function parseRootTaskDate(value: unknown): Date | null {
  if (!value) return null
  const parsed = value instanceof Date ? new Date(value) : new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** Locks the exact current Turn, then checks lease liveness in a separate statement. */
export async function lockAndReadCurrentRootTaskTurnLease(input: Readonly<{
  client: Client; lease: TurnLease; now: Date
}>): Promise<CurrentLease | null> {
  const { client, lease, now } = input
  const claimedStart = parseRootTaskDate(lease.leaseStartedAt)
  if (!Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !claimedStart || !Number.isFinite(now.getTime())) return null
  const values = [lease.turnId, lease.sessionId, lease.userId, lease.ownerId, lease.leaseVersion, now, claimedStart]
  const locked = await client.query<Row>(`SELECT "rootTaskId", "leaseStartedAt" FROM "agent_turns"
    WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
      AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseExpiresAt" > $6
      AND "leaseStartedAt" = $7 AND "status" = 'in_progress'
    FOR UPDATE`, values)
  if (locked.rows.length !== 1) return null
  const lockedRow = locked.rows[0]
  const lockedRootTaskId = lockedRow?.rootTaskId
  const lockedStart = parseRootTaskDate(lockedRow?.leaseStartedAt)
  if (lockedRootTaskId !== null && (typeof lockedRootTaskId !== "string" || !lockedRootTaskId.trim())) return null
  if (!lockedRow || !lockedStart || lockedStart.getTime() !== claimedStart.getTime()) return null
  const current = await client.query<Row>(`SELECT "rootTaskId", "leaseStartedAt", "leaseExpiresAt",
      "leaseExpiresAt" > GREATEST($6::timestamptz, clock_timestamp()) AS "leaseLive"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3
      AND "leaseOwnerId" = $4 AND "leaseVersion" = $5 AND "leaseStartedAt" = $7 AND "status" = 'in_progress'`, values)
  const row = current.rows[0], leaseStartedAt = parseRootTaskDate(row?.leaseStartedAt), leaseExpiresAt = parseRootTaskDate(row?.leaseExpiresAt)
  if (current.rows.length !== 1 || !row || row.rootTaskId !== lockedRootTaskId
    || row.leaseLive !== true || !leaseStartedAt || leaseStartedAt.getTime() !== claimedStart.getTime() || !leaseExpiresAt) return null
  return { rootTaskId: lockedRootTaskId, leaseStartedAt, leaseExpiresAt }
}

export async function rootTaskTransaction<T>(pool: PgSubagentPool, userId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect(); let committed = false
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const result = await work(client); await client.query("COMMIT"); committed = true; return result
  } catch (error: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

export async function lockOpenRootTaskSession(client: pg.PoolClient, lease: TurnLease): Promise<void> {
  const result = await client.query(`SELECT "id" FROM "agent_sessions"
    WHERE "id" = $1 AND "userId" = $2 AND "status" NOT IN ('aborted', 'archived') FOR UPDATE`, [lease.sessionId, lease.userId])
  if (!result.rows[0] && result.rowCount !== 1) throw new Error("root_session_fenced")
}
