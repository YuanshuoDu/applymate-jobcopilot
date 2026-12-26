import type pg from "pg"
import type { ActiveReviewedFillReclaimCas } from "./active-reviewed-fill-reclaim-receipt.js"
import { isActiveReviewedFillReclaimReceiptWriteError, recordActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import type { ReclaimedTurn } from "./recovery-scanner-common.js"

export type StaleTurnReclaimRow = Omit<ActiveReviewedFillReclaimCas, "queuedLeaseVersion" | "queuedRevision"> & Readonly<{
  updatedAt: Date | string
  hasReviewedGenerationCandidate: boolean
  ordinaryTurnId: string | null
  ordinarySessionId: string | null
  queuedLeaseVersion: number | null
  queuedRevision: number | null
}>

const REVIEWED_RECLAIM_SAVEPOINT = "active_reviewed_fill_reclaim_candidate"

export async function reclaimReviewedCandidateWithReceipt(
  client: pg.PoolClient, row: StaleTurnReclaimRow, now: Date,
): Promise<ReclaimedTurn | null> {
  await client.query(`SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
  const updated = await client.query<{ id: string; sessionId: string; queuedLeaseVersion: number; queuedRevision: number }>(
    `UPDATE "agent_turns" AS turn
     SET "status"='queued',"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,
         "leaseVersion"=turn."leaseVersion"+1,"revision"=turn."revision"+1,"completedAt"=NULL,"updatedAt"=$9
     WHERE turn."id"=$1 AND turn."userId"=$2 AND turn."rootTaskId" IS NOT DISTINCT FROM $3
       AND turn."status"='in_progress' AND turn."leaseOwnerId" IS NOT DISTINCT FROM $4
       AND turn."leaseStartedAt" IS NOT DISTINCT FROM $5 AND turn."leaseExpiresAt" IS NOT DISTINCT FROM $6
       AND turn."leaseVersion"=$7 AND turn."revision"=$8
       AND (turn."source"<>'automation' OR turn."executionMode"='canonical_task_graph')
       AND EXISTS (SELECT 1 FROM "agent_sessions" AS session
         WHERE session."id"=turn."sessionId" AND session."userId"=turn."userId" AND ${RUNNABLE_SESSION})
     RETURNING turn."id",turn."sessionId",turn."leaseVersion" AS "queuedLeaseVersion",turn."revision" AS "queuedRevision"`,
    [row.id, row.userId, row.rootTaskId, row.leaseOwnerId, row.leaseStartedAt, row.leaseExpiresAt,
      row.leaseVersion, row.revision, now],
  )
  const queued = updated.rows[0]
  if (updated.rowCount !== 1 || updated.rows.length !== 1 || !queued || queued.id !== row.id || queued.sessionId !== row.sessionId
    || queued.queuedLeaseVersion !== row.leaseVersion + 1 || queued.queuedRevision !== row.revision + 1) {
    await client.query(`RELEASE SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
    throw new Error("active_reviewed_fill_reclaim_cas_unavailable")
  }
  const receiptRow: ActiveReviewedFillReclaimCas = {
    ...row, queuedLeaseVersion: queued.queuedLeaseVersion, queuedRevision: queued.queuedRevision,
  }
  try {
    const recorded = await recordActiveReviewedFillReclaimReceipt(client, receiptRow, now)
    if (!recorded) {
      await client.query(`ROLLBACK TO SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
      await client.query(`RELEASE SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
      return null
    }
  } catch (error) {
    if (!isActiveReviewedFillReclaimReceiptWriteError(error)) throw error
    await client.query(`ROLLBACK TO SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
    await client.query(`RELEASE SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
    return null
  }
  await client.query(`RELEASE SAVEPOINT ${REVIEWED_RECLAIM_SAVEPOINT}`)
  return { turnId: queued.id, sessionId: queued.sessionId, previousLeaseVersion: row.leaseVersion, dispatchLane: "active_reviewed_fill" }
}
