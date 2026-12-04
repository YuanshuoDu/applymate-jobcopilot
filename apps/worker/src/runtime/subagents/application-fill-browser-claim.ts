import type { Pool, PoolClient } from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import {
  insertReviewedFillBrowserStartBinding,
  readCurrentReviewedFillMaterial,
  reviewedApplicationFillSelector,
  type BrowserStartClaim,
  type ReviewedApplicationFillSelector,
} from "../reviewed-application-fill-binding.js"
import type { SubagentLease } from "./types.js"

type BrowserStartInput = {
  pool: Pool
  lease: SubagentLease
  expectedSelector: ReviewedApplicationFillSelector
  applicationTaskId: string
  jobId: string
}

type LockedTurn = { status: string; input: unknown }
type LockedApplicationTask = { id: string; status: string; checkpoint: string | null }
const MAX_REVIEWED_COVER_LETTER_LENGTH = 2_000

const SCOPED_LIVE_FILLER = `FROM sub_agent_tasks sub
  JOIN agent_sessions s ON s."id"=sub."sessionId" AND s."userId"=$7
  JOIN agent_turns t ON t."id"=sub."turnId" AND t."sessionId"=sub."sessionId" AND t."userId"=$7
  WHERE sub."id"=$1 AND sub."sessionId"=$2 AND sub."turnId"=$3
  AND sub."role"='application_filler' AND sub."taskType"='application_fill_for_review'
  AND sub.status='running' AND sub."leaseOwner"=$4 AND sub."attemptCount"=$5
  AND date_trunc('milliseconds',sub."leaseExpiresAt")=date_trunc('milliseconds',$6::timestamptz)
  AND sub."leaseExpiresAt">clock_timestamp() AND sub."interruptRequestedAt" IS NULL`

/** Claims a single browser start under the current filler lease and committed material proof. */
export async function claimApplicationFillBrowserStart(input: BrowserStartInput): Promise<BrowserStartClaim> {
  const { pool, lease, expectedSelector, applicationTaskId, jobId } = input
  if (expectedSelector.kind === "invalid" || !applicationTaskId || !jobId
    || lease.role !== "application_filler" || lease.taskType !== "application_fill_for_review") {
    return { status: "conflict" }
  }
  const client = await pool.connect()
  let open = false
  try {
    await client.query("BEGIN")
    open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", lease.userId])
    if (expectedSelector.kind === "selected") await acquireSourceMaterialFence(client, [lease.userId])

    const session = await client.query<{ status: string }>(
      'SELECT status FROM agent_sessions WHERE id=$1 AND "userId"=$2 FOR UPDATE',
      [lease.sessionId, lease.userId],
    )
    if (!session.rows[0] || !["running", "waiting_for_user"].includes(session.rows[0].status)) {
      return await rollback(client, "stale")
    }
    const turn = await client.query<LockedTurn>(
      'SELECT status, "input" FROM agent_turns WHERE id=$1 AND "sessionId"=$2 AND "userId"=$3 FOR UPDATE',
      [lease.turnId, lease.sessionId, lease.userId],
    )
    const lockedTurn = turn.rows[0]
    if (!lockedTurn || !["in_progress", "waiting_for_user", "waiting_for_dependency"].includes(lockedTurn.status)) {
      return await rollback(client, "stale")
    }
    const leaseParams = [
      lease.id, lease.sessionId, lease.turnId, lease.ownerId, lease.attemptCount, lease.leaseExpiresAt, lease.userId,
    ]
    const filler = await client.query(
      `SELECT sub."id" ${SCOPED_LIVE_FILLER} FOR UPDATE OF sub`,
      leaseParams,
    )
    if (filler.rowCount !== 1) return await rollback(client, "stale")

    const app = await client.query<LockedApplicationTask>(
      `SELECT "id", "status", "checkpoint" FROM application_tasks
       WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4 AND "fillTurnId"=$5
         AND "fillTurnSessionId"=$4 AND "fillTurnUserId"=$2 FOR UPDATE`,
      [applicationTaskId, lease.userId, jobId, lease.sessionId, lease.turnId],
    )
    const lockedApp = app.rows[0]
    if (app.rows.length !== 1 || !lockedApp || lockedApp.status !== "filling") return await rollback(client, "conflict")
    if (lockedApp.checkpoint === "browser_active") {
      await client.query("COMMIT")
      open = false
      return { status: "already_started" }
    }
    if (lockedApp.checkpoint !== "taskgraph_fill_queued") return await rollback(client, "conflict")
    const storedSelector = reviewedApplicationFillSelector(lockedTurn.input)
    if (expectedSelector.kind !== storedSelector.kind || (
      expectedSelector.kind === "selected" &&
      (storedSelector.kind !== "selected" || expectedSelector.sourceTurnId !== storedSelector.sourceTurnId)
    )) {
      return await rollback(client, "conflict")
    }

    const prior = await client.query(
      `SELECT "id" FROM "application_task_events" WHERE "taskId"=$1
       AND "type"='reviewed_application_fill_browser_started' AND "data"->>'fillTurnId'=$2 LIMIT 2`,
      [lockedApp.id, lease.turnId],
    )
    if (prior.rows.length !== 0) return await rollback(client, "conflict")

    const reviewedMaterial = expectedSelector.kind === "selected"
      ? await readCurrentReviewedFillMaterial(client, {
        userId: lease.userId, sessionId: lease.sessionId, jobId, sourceTurnId: expectedSelector.sourceTurnId,
      })
      : null
    if (expectedSelector.kind === "selected" && !reviewedMaterial) return await rollback(client, "conflict")
    if (reviewedMaterial && (!reviewedMaterial.content.trim() || reviewedMaterial.content.length > MAX_REVIEWED_COVER_LETTER_LENGTH
      || reviewedMaterial.content !== reviewedMaterial.content.replace(/\r\n?/g, "\n"))) return await rollback(client, "conflict")
    if (reviewedMaterial && !await insertReviewedFillBrowserStartBinding(client, lease, lockedApp.id, reviewedMaterial)) {
      return await rollback(client, "conflict")
    }

    const updated = await client.query(
      `UPDATE application_tasks AS app SET "checkpoint"='browser_active', "updatedAt"=NOW()
       WHERE app."id"=$8 AND app."userId"=$7 AND app."jobId"=$9 AND app."sessionId"=$2 AND app."fillTurnId"=$3
         AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$7 AND app."status"='filling'
         AND app."checkpoint"='taskgraph_fill_queued' AND EXISTS (SELECT 1 ${SCOPED_LIVE_FILLER})
       RETURNING app."id"`,
      [...leaseParams, lockedApp.id, jobId],
    )
    if (updated.rowCount !== 1) return await rollback(client, "conflict")
    await client.query("COMMIT")
    open = false
    return { status: "claimed", ...(reviewedMaterial ? { reviewedMaterial } : {}) }
  } catch (error) {
    if (open) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

async function rollback(client: PoolClient, status: "stale" | "conflict"): Promise<BrowserStartClaim> {
  await client.query("ROLLBACK")
  return { status }
}
