import type pg from "pg"

import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import { recordTurnDlqInTransaction } from "./dlq.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import {
  TURN_DISPATCH_LINEAGE_ERROR,
  TURN_DISPATCH_MAX_BATCH,
  TURN_DISPATCH_TOPIC,
  turnJobId,
  withTransaction,
  type TurnDispatchQueue,
} from "./recovery-scanner-common.js"

type OutboxIdentity = { id: string; aggregateId: string; userId: string }
type OutboxRow = OutboxIdentity & { payload: unknown; attemptCount: number }
type DispatchOutcome = "skipped" | "published" | "poisoned"

const PRIVATE_PAGE_FUNCTION = "public.agent_turn_dispatch_private_source_page_v1(integer)"

export async function dispatchPendingTurnOutbox(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  limit = TURN_DISPATCH_MAX_BATCH,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Turn dispatch limit must be positive")
  const pageLimit = Math.min(limit, TURN_DISPATCH_MAX_BATCH)
  const rows = await withTransaction(pool, async (client) => {
    const capability = await client.query<{ enabled: boolean }>(
      `SELECT pg_catalog.to_regprocedure($1) IS NOT NULL
        AND pg_catalog.has_function_privilege(current_user, pg_catalog.to_regprocedure($1)::oid, 'EXECUTE') AS "enabled"`,
      [PRIVATE_PAGE_FUNCTION],
    )
    if (capability.rows[0]?.enabled === true) {
      const page = await client.query<OutboxIdentity>(
        `SELECT * FROM public.agent_turn_dispatch_private_source_page_v1($1)`,
        [pageLimit],
      )
      return page.rows
    }
    const result = await client.query<OutboxIdentity>(
      `SELECT dispatch."id", dispatch."aggregateId", session."userId"
       FROM "agent_outbox" AS dispatch
       JOIN "agent_sessions" AS session
         ON session."id" = dispatch."aggregateId"
        AND ${RUNNABLE_SESSION}
       WHERE dispatch."topic" = $1 AND dispatch."publishedAt" IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM "agent_turns" AS heldTurn
           JOIN "agent_sessions" AS heldSession
             ON heldSession."id" = heldTurn."sessionId"
            AND heldSession."userId" = heldTurn."userId"
           WHERE heldTurn."id" = dispatch."payload"->>'turnId'
             AND heldTurn."sessionId" = dispatch."payload"->>'sessionId'
             AND heldSession."id" = dispatch."aggregateId"
             AND heldTurn."source" = 'automation'
             AND (heldTurn."executionMode" IS NULL
               OR heldTurn."executionMode" = 'legacy_pipeline_adapter')
         )
       ORDER BY dispatch."createdAt" ASC, dispatch."id" ASC
       LIMIT $2 FOR UPDATE OF dispatch, session SKIP LOCKED`,
      [TURN_DISPATCH_TOPIC, pageLimit],
    )
    return result.rows
  })
  let dispatched = 0
  for (const identity of rows) {
    let queueAddStarted = false
    let queueAddFailed = false
    let queueAddFailure: unknown
    try {
      const outcome = await withTransaction<DispatchOutcome>(pool, async (client) => {
        await client.query("SELECT set_config('app.user_id', $1, true)", [identity.userId])
        // Lock order stays Session then exact dispatch, as in the existing publish path.
        const session = await client.query<{ id: string }>(
          `SELECT session."id" FROM "agent_sessions" AS session
           WHERE session."id" = $1 AND session."userId" = $2
             AND ${RUNNABLE_SESSION}
           FOR UPDATE`,
          [identity.aggregateId, identity.userId],
        )
        if (!session.rows[0]) return "skipped"
        const pending = await client.query<OutboxRow>(
          `SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount", session."userId"
           FROM "agent_outbox" AS dispatch
           JOIN "agent_sessions" AS session ON session."id" = dispatch."aggregateId" AND session."userId" = $4
           WHERE dispatch."id" = $1 AND dispatch."aggregateId" = $2
             AND dispatch."topic" = $3 AND dispatch."publishedAt" IS NULL
           FOR UPDATE OF dispatch`,
          [identity.id, identity.aggregateId, TURN_DISPATCH_TOPIC, identity.userId],
        )
        const row = pending.rows[0]
        if (!row || row.id !== identity.id || row.aggregateId !== identity.aggregateId || row.userId !== identity.userId) return "skipped"
        const payload = parseTurnJobPayload(row.payload)
        if (!payload) {
          await recordTurnDlqInTransaction(client, row.payload, 1, "schema_invalid_payload", new Error("Turn dispatch outbox payload is invalid"), identity.aggregateId)
          await updateDispatchError(client, identity, "schema_invalid_payload", true)
          return "poisoned"
        }
        const sessionId = identity.aggregateId
        if (row.aggregateId !== payload.sessionId || sessionId !== payload.sessionId) {
          await quarantineTurnDispatch(client, identity, TURN_DISPATCH_LINEAGE_ERROR)
          return "poisoned"
        }
        const lineage = await client.query<{ id: string; source: string; executionMode: string | null }>(
          `SELECT turn."id", turn."source", turn."executionMode"
           FROM "agent_turns" AS turn
           JOIN "agent_sessions" AS turnSession
             ON turnSession."id" = turn."sessionId"
            AND turnSession."userId" = turn."userId"
           WHERE turn."id" = $1 AND turn."sessionId" = $2
           FOR UPDATE OF turn, turnSession`,
          [payload.turnId, sessionId],
        )
        if (!lineage.rows[0]) {
          await quarantineTurnDispatch(client, identity, TURN_DISPATCH_LINEAGE_ERROR)
          return "poisoned"
        }
        if (lineage.rows[0].source === "automation"
          && lineage.rows[0].executionMode !== "canonical_task_graph") return "skipped"
        queueAddStarted = true
        try {
          await queue.add("turn", payload, { jobId: turnJobId(payload.turnId, row.attemptCount), attempts: 5 })
        } catch (error: unknown) {
          queueAddFailed = true
          queueAddFailure = error
          throw error
        }
        const published = await client.query(
          `UPDATE "agent_outbox"
           SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = NULL
           WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 AND "publishedAt" IS NULL`,
          [identity.id, identity.aggregateId, TURN_DISPATCH_TOPIC],
        )
        if (published.rowCount !== 1) throw new Error("turn_dispatch_publish_ack_conflict")
        return "published"
      })
      if (outcome === "skipped") continue
      if (outcome === "poisoned") {
        console.error("[turn-dispatch] quarantined outbox row with invalid session/Turn lineage:", identity.id)
        continue
      }
    } catch (error: unknown) {
      if (queueAddFailed) {
        await markDispatchError(pool, identity, "queue_add_failed")
        throw queueAddFailure ?? error
      }
      // The BullMQ job may already exist. Reuse its same generation/job ID after exact reconciliation.
      if (queueAddStarted) throw new Error("turn_dispatch_delivery_uncertain", { cause: error })
      throw error
    }
    dispatched += 1
  }
  return dispatched
}

async function quarantineTurnDispatch(client: pg.PoolClient, identity: OutboxIdentity, code: string): Promise<void> {
  const result = await client.query(
    `UPDATE "agent_outbox"
     SET "attemptCount" = "attemptCount" + 1, "lastError" = $2,
         "publishedAt" = CURRENT_TIMESTAMP
     WHERE "id" = $1 AND "aggregateId" = $3 AND "topic" = $4 AND "publishedAt" IS NULL`,
    [identity.id, code, identity.aggregateId, TURN_DISPATCH_TOPIC],
  )
  if (result.rowCount !== 1) throw new Error("turn_dispatch_quarantine_conflict")
}

async function updateDispatchError(client: pg.PoolClient, identity: OutboxIdentity, code: string, terminal = false): Promise<void> {
  const result = await client.query(
    `UPDATE "agent_outbox"
     SET "attemptCount" = "attemptCount" + 1, "lastError" = $2,
         "publishedAt" = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE "publishedAt" END
     WHERE "id" = $1 AND "aggregateId" = $4 AND "topic" = $5 AND "publishedAt" IS NULL`,
    [identity.id, code, terminal, identity.aggregateId, TURN_DISPATCH_TOPIC],
  )
  if (result.rowCount !== 1) throw new Error("turn_dispatch_error_update_conflict")
}

async function markDispatchError(pool: LeasePool, identity: OutboxIdentity, code: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.user_id', $1, true)", [identity.userId])
    const session = await client.query<{ id: string }>(
      `SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`,
      [identity.aggregateId, identity.userId],
    )
    if (!session.rows[0]) return
    await updateDispatchError(client, identity, code)
  })
}
