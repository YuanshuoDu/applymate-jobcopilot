import type pg from "pg"

import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import { recordTurnDlq } from "./dlq.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import {
  TURN_DISPATCH_LINEAGE_ERROR,
  TURN_DISPATCH_MAX_BATCH,
  TURN_DISPATCH_TOPIC,
  turnDispatchKey,
  turnJobId,
  withTransaction,
  type TurnDispatchQueue,
} from "./recovery-scanner-common.js"

type OutboxRow = {
  id: string
  aggregateId: string
  topic: string
  idempotencyKey: string
  payload: unknown
  attemptCount: number
  publishedAt: Date | string | null
}
type DispatchOutcome = "skipped" | "published" | "poisoned" | "invalid_payload"

export async function dispatchPendingTurnOutbox(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  limit = TURN_DISPATCH_MAX_BATCH,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Turn dispatch limit must be positive")
  const rows = await withTransaction(pool, async (client) => {
    const result = await client.query<OutboxRow>(
      `SELECT dispatch."id", dispatch."aggregateId", dispatch."topic", dispatch."idempotencyKey",
              dispatch."payload", dispatch."attemptCount", dispatch."publishedAt"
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
    const sessionId = row.aggregateId
    let queueAddStarted = false
    let queueAddFailed = false
    let queueAddFailure: unknown
    let invalidPayload: unknown
    let deliveryRow: OutboxRow | undefined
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
        const pending = await client.query<OutboxRow>(
          `SELECT dispatch."id", dispatch."aggregateId", dispatch."topic", dispatch."idempotencyKey",
                  dispatch."payload", dispatch."attemptCount", dispatch."publishedAt"
           FROM "agent_outbox" AS dispatch
           WHERE dispatch."id" = $1 FOR UPDATE`,
          [row.id],
        )
        const current = pending.rows[0]
        if (!current || pending.rows.length !== 1 || current.aggregateId !== sessionId
          || current.topic !== TURN_DISPATCH_TOPIC || current.publishedAt !== null) return "skipped"
        const payload = parseTurnJobPayload(current.payload)
        if (!payload) {
          invalidPayload = current.payload
          await quarantineTurnDispatch(client, current, "schema_invalid_payload")
          return "invalid_payload"
        }
        if (payload.sessionId !== current.aggregateId || current.idempotencyKey !== turnDispatchKey(payload.turnId)
          || !Number.isSafeInteger(current.attemptCount) || current.attemptCount < 0) {
          await quarantineTurnDispatch(client, current, TURN_DISPATCH_LINEAGE_ERROR)
          return "poisoned"
        }
        deliveryRow = current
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
          await quarantineTurnDispatch(client, current, TURN_DISPATCH_LINEAGE_ERROR)
          return "poisoned"
        }
        if (lineage.rows[0].source === "automation"
          && lineage.rows[0].executionMode !== "canonical_task_graph") return "skipped"
        queueAddStarted = true
        try {
          await queue.add("turn", payload, { jobId: turnJobId(payload.turnId, current.attemptCount), attempts: 5 })
        } catch (error: unknown) {
          queueAddFailed = true
          queueAddFailure = error
          throw error
        }
        const published = await client.query(
          `UPDATE "agent_outbox"
           SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = NULL
           WHERE "id" = $1 AND "topic" = $2 AND "idempotencyKey" = $3 AND "aggregateId" = $4
             AND "publishedAt" IS NULL AND "attemptCount" = $5 AND "payload" = $6::jsonb
           RETURNING "id"`,
          [current.id, current.topic, current.idempotencyKey, current.aggregateId, current.attemptCount, JSON.stringify(payload)],
        )
        if (published.rowCount !== 1) throw new Error("turn_dispatch_publish_fence_lost")
        return "published"
      })
      if (outcome === "skipped") continue
      if (outcome === "invalid_payload") {
        await recordTurnDlq(pool, invalidPayload, 1, "schema_invalid_payload", new Error("Turn dispatch outbox payload is invalid"))
        continue
      }
      if (outcome === "poisoned") {
        console.error("[turn-dispatch] quarantined outbox row with invalid session/Turn lineage:", row.id)
        continue
      }
    } catch (error: unknown) {
      if (queueAddFailed) {
        if (deliveryRow) await markDispatchError(pool, deliveryRow, "queue_add_failed")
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

async function quarantineTurnDispatch(client: pg.PoolClient, row: OutboxRow, code: string): Promise<void> {
  const result = await client.query(
    `UPDATE "agent_outbox"
     SET "attemptCount" = "attemptCount" + 1, "lastError" = $7,
         "publishedAt" = CURRENT_TIMESTAMP
     WHERE "id" = $1 AND "topic" = $2 AND "idempotencyKey" = $3 AND "aggregateId" = $4
       AND "publishedAt" IS NULL AND "attemptCount" = $5 AND "payload" = $6::jsonb
     RETURNING "id"`,
    [row.id, row.topic, row.idempotencyKey, row.aggregateId, row.attemptCount, JSON.stringify(row.payload), code],
  )
  if (result.rowCount !== 1) throw new Error("turn_dispatch_quarantine_fence_lost")
}

async function markDispatchError(pool: LeasePool, row: OutboxRow, code: string, terminal = false): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query(
      `UPDATE "agent_outbox"
       SET "attemptCount" = "attemptCount" + 1, "lastError" = $2,
           "publishedAt" = CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE "publishedAt" END
       WHERE "id" = $1 AND "topic" = $4 AND "idempotencyKey" = $5 AND "aggregateId" = $6
         AND "publishedAt" IS NULL AND "attemptCount" = $7 AND "payload" = $8::jsonb`,
      [row.id, code, terminal, row.topic, row.idempotencyKey, row.aggregateId, row.attemptCount, JSON.stringify(row.payload)],
    )
  } finally {
    client.release()
  }
}
