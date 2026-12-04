import type pg from "pg"

import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import { recordTurnDlq } from "./dlq.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import {
  TURN_DISPATCH_LINEAGE_ERROR,
  TURN_DISPATCH_MAX_BATCH,
  TURN_DISPATCH_TOPIC,
  turnJobId,
  withTransaction,
  type TurnDispatchQueue,
} from "./recovery-scanner-common.js"

type OutboxRow = { id: string; aggregateId: string; payload: unknown; attemptCount: number; idempotencyKey: string }
type DispatchOutcome = "skipped" | "published" | "poisoned"

export async function dispatchPendingTurnOutbox(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  limit = TURN_DISPATCH_MAX_BATCH,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Turn dispatch limit must be positive")
  const rows = await withTransaction(pool, async (client) => {
    const result = await client.query<OutboxRow>(
      `SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount", dispatch."idempotencyKey"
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
      [TURN_DISPATCH_TOPIC, limit],
    )
    return result.rows
  })
  let dispatched = 0
  for (const row of rows) {
    const payload = parseTurnJobPayload(row.payload)
    if (!payload) {
      await recordTurnDlq(pool, row.payload, 1, "schema_invalid_payload", new Error("Turn dispatch outbox payload is invalid"))
      await markDispatchError(pool, row, "schema_invalid_payload", true)
      continue
    }
    const sessionId = row.aggregateId ?? payload.sessionId
    let queueAddStarted = false
    let queueAddFailed = false
    let queueAddFailure: unknown
    try {
      const outcome = await withTransaction<DispatchOutcome>(pool, async (client) => {
        // Keep the session fence held across queue.add and the publish mark. A
        // close racing this transaction either waits for delivery to commit
        // or wins first and makes the row ineligible without queueing.
        const session = await client.query<{ id: string }>(
          `SELECT session."id" FROM "agent_sessions" AS session
           WHERE session."id" = $1
             AND ${RUNNABLE_SESSION}
           FOR UPDATE`,
          [sessionId],
        )
        if (!session.rows[0]) return "skipped"
        const pending = await client.query<{ id: string }>(
          `SELECT dispatch."id" FROM "agent_outbox" AS dispatch
           WHERE dispatch."id" = $1 AND dispatch."aggregateId" = $2
             AND dispatch."topic" = $3 AND dispatch."idempotencyKey" = $4 AND dispatch."publishedAt" IS NULL
             AND dispatch."attemptCount" = $5 AND dispatch."payload" = $6::jsonb
           FOR UPDATE`,
          [row.id, sessionId, TURN_DISPATCH_TOPIC, row.idempotencyKey, row.attemptCount, JSON.stringify(row.payload)],
        )
        if (!pending.rows[0]) return "skipped"
        const lineageMismatch = (row.aggregateId !== undefined && row.aggregateId !== payload.sessionId) || sessionId !== payload.sessionId
        if (lineageMismatch) {
          await quarantineTurnDispatch(client, row.id)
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
          await quarantineTurnDispatch(client, row.id)
          return "poisoned"
        }
        if (lineage.rows[0].source === "automation"
          && lineage.rows[0].executionMode !== "canonical_task_graph") return "skipped"
        queueAddStarted = true
        try {
          await queue.add("turn", payload, { jobId: turnJobId(payload.turnId, row.attemptCount ?? 0), attempts: 5 })
        } catch (error: unknown) {
          queueAddFailed = true
          queueAddFailure = error
          throw error
        }
        const published = await client.query<{ id: string }>(
          `UPDATE "agent_outbox"
           SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = NULL
           WHERE "id" = $1 AND "aggregateId" = $2 AND "topic" = $3 AND "idempotencyKey" = $4
             AND "publishedAt" IS NULL AND "attemptCount" = $5 AND "payload" = $6::jsonb
           RETURNING "id"`,
          [row.id, sessionId, TURN_DISPATCH_TOPIC, row.idempotencyKey, row.attemptCount, JSON.stringify(row.payload)],
        )
        if (published.rowCount !== 1 || published.rows[0]?.id !== row.id) throw new Error("turn_dispatch_publish_unconfirmed")
        return "published"
      })
      if (outcome === "skipped") continue
      if (outcome === "poisoned") {
        console.error("[turn-dispatch] quarantined outbox row with invalid session/Turn lineage:", row.id)
        continue
      }
    } catch (error: unknown) {
      if (queueAddFailed) {
        await markDispatchError(pool, row, "queue_add_failed", false, payload.turnId)
        throw queueAddFailure ?? error
      }
      // The BullMQ job may already exist. Keep the row unpublished and reuse
      // the same generation/job ID on the next scan instead of inventing a new
      // delivery attempt for an uncertain enqueue.
      if (queueAddStarted) throw new Error("turn_dispatch_delivery_uncertain", { cause: error })
      throw error
    }
    dispatched += 1
  }
  return dispatched
}

async function quarantineTurnDispatch(client: pg.PoolClient, outboxId: string): Promise<void> {
  await client.query(
    `UPDATE "agent_outbox"
     SET "attemptCount" = "attemptCount" + 1, "lastError" = $2,
         "publishedAt" = CURRENT_TIMESTAMP
     WHERE "id" = $1 AND "publishedAt" IS NULL`,
    [outboxId, TURN_DISPATCH_LINEAGE_ERROR],
  )
}

async function markDispatchError(pool: LeasePool, row: OutboxRow, code: string, terminal = false, privateTurnId?: string): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query(
      `UPDATE "agent_outbox" AS dispatch
       SET "attemptCount" = "attemptCount" + 1, "lastError" = $2,
           "publishedAt" = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE "publishedAt" END
       WHERE dispatch."id" = $1 AND dispatch."aggregateId" = $4 AND dispatch."topic" = $5
         AND dispatch."idempotencyKey" = $6 AND dispatch."attemptCount" = $7 AND dispatch."payload" = $8::jsonb
         AND dispatch."publishedAt" IS NULL
         AND ($9::text IS NULL OR NOT EXISTS (SELECT 1 FROM "agent_outbox" AS private_receipt
           WHERE private_receipt."idempotencyKey" IN ('reviewed-fill-terminal-only:' || $9,
             'reviewed-fill-terminal-only-recovery:' || $9)))`,
      [row.id, code, terminal, row.aggregateId, TURN_DISPATCH_TOPIC, row.idempotencyKey, row.attemptCount,
        JSON.stringify(row.payload), privateTurnId ?? null],
    )
  } finally {
    client.release()
  }
}
