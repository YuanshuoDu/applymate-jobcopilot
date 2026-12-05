import type { LeasePool } from "./lease.js"
import { TURN_DISPATCH_MAX_BATCH, withTransaction } from "./recovery-scanner-common.js"

type Row = Record<string, unknown>
export type ExpiredActiveReviewedFillNomination = Readonly<{ userId: string; sessionId: string; turnId: string }>
export type PendingActiveReviewedFillNomination = ExpiredActiveReviewedFillNomination & Readonly<{ dispatchId: string }>
export type NominationPage<T> = Readonly<{ rows: readonly T[]; nextCursor: string | null }>

/** These fixed SQL functions only nominate bounded identity hints; caller transactions still prove every candidate. */
export function nominateExpiredActiveReviewedFillTurns(
  pool: LeasePool, now: Date, limit: number, afterTurnId: string | null,
): Promise<NominationPage<ExpiredActiveReviewedFillNomination>> {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new RangeError("Recovery cutoff must be valid")
  return readPage(pool,
    `SELECT user_id AS "userId",session_id AS "sessionId",turn_id AS "turnId"
     FROM public.nominate_active_reviewed_fill_expired_turn_candidates($1::text,$2::timestamptz,$3::integer)`,
    [afterTurnId, now, limit], limit, "turnId", row => {
      const { userId, sessionId, turnId } = row
      return validId(userId) && validId(sessionId) && validId(turnId) ? { userId, sessionId, turnId } : null
    })
}

export function nominatePendingActiveReviewedFillDispatches(
  pool: LeasePool, limit: number, afterDispatchId: string | null, scanStartedAt: Date,
): Promise<NominationPage<PendingActiveReviewedFillNomination>> {
  if (!(scanStartedAt instanceof Date) || !Number.isFinite(scanStartedAt.getTime())) {
    throw new RangeError("Recovery scan start must be valid")
  }
  return readPage(pool,
    `SELECT user_id AS "userId",session_id AS "sessionId",turn_id AS "turnId",dispatch_id AS "dispatchId"
     FROM public.nominate_active_reviewed_fill_pending_dispatch_candidates($1::text,$2::timestamptz,$3::integer)`,
    [afterDispatchId, scanStartedAt, limit], limit, "dispatchId", row => {
      const { userId, sessionId, turnId, dispatchId } = row
      return validId(userId) && validId(sessionId) && validId(turnId) && validId(dispatchId)
        ? { userId, sessionId, turnId, dispatchId } : null
    })
}

async function readPage<T>(
  pool: LeasePool, sql: string, values: readonly unknown[], limit: number, cursorColumn: string,
  parse: (row: Row) => T | null,
): Promise<NominationPage<T>> {
  if (!Number.isInteger(limit) || limit < 1 || limit > TURN_DISPATCH_MAX_BATCH) throw new RangeError("Recovery page must be bounded")
  const after = values[0]
  if (after !== null && !validId(after)) throw new RangeError("Recovery cursor is invalid")
  try {
    const result = await withTransaction(pool, client => client.query<Row>(sql, [...values]))
    if (result.rows.length > limit) return { rows: [], nextCursor: null }
    const last = result.rows.at(-1)?.[cursorColumn]
    return {
      rows: result.rows.map(parse).filter((row): row is T => row !== null),
      nextCursor: validId(last) ? last : null,
    }
  } catch {
    return { rows: [], nextCursor: null }
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}
