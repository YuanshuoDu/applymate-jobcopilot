import type pg from "pg"
import { randomUUID } from "node:crypto"

import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import { payloadIdentity, TURN_DLQ_TOPIC } from "./dlq.js"
import { classifyActiveReviewedFillDispatch, hasActiveReviewedFillOrigin, type ActiveDeliveryTurn } from "./active-reviewed-fill-dispatch-delivery.js"
import { isActiveReviewedFillRecoveryOwner } from "./active-reviewed-fill-dispatch-link.js"
import { RUNNABLE_SESSION } from "../session-gate.js"
import {
  TURN_DISPATCH_LINEAGE_ERROR,
  TURN_DISPATCH_MAX_BATCH,
  TURN_DISPATCH_TOPIC,
  turnJobId,
  withTransaction,
  type TurnDispatchQueue,
} from "./recovery-scanner-common.js"

type OutboxRow = { id: string; aggregateId: string; payload: unknown; attemptCount: number; idempotencyKey: string; lastError: string | null; publishedAt: Date | null }
type DispatchOutcome = "skipped" | "published" | "poisoned"

export async function dispatchPendingTurnOutbox(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  limit = TURN_DISPATCH_MAX_BATCH,
  options?: Readonly<{ activeReviewedFill?: boolean }>,
): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Turn dispatch limit must be positive")
  const rows = await withTransaction(pool, async (client) => {
    const result = await client.query<OutboxRow>(
      `SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount", dispatch."idempotencyKey", dispatch."lastError", dispatch."publishedAt"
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
  let deferredUncertain: Error | undefined
  for (const row of rows) {
    const payload = parseTurnJobPayload(row.payload)
    if (!payload) {
      await quarantineMalformedDispatch(pool, row)
      continue
    }
    const sessionId = row.aggregateId ?? payload.sessionId
    let queueAddStarted = false
    let queueAddFailed = false
    let queueAddFailure: unknown
    let activePrivate = false
    try {
      const outcome = await withDeliveryTransaction<DispatchOutcome>(pool, async (client) => {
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
             AND dispatch."attemptCount" = $5 AND dispatch."payload" = $6::jsonb AND dispatch."lastError" IS NOT DISTINCT FROM $7
           FOR UPDATE`,
          [row.id, sessionId, TURN_DISPATCH_TOPIC, row.idempotencyKey, row.attemptCount, JSON.stringify(row.payload), row.lastError],
        )
        if (!pending.rows[0]) return "skipped"
        const keyTurn = dispatchTurnId(row.idempotencyKey)
        if (keyTurn && keyTurn !== payload.turnId && (isActiveReviewedFillRecoveryOwner(payload.ownerId)
          || await hasActiveReviewedFillOrigin(client, sessionId, keyTurn, row))) return "skipped"
        const lineageMismatch = (row.aggregateId !== undefined && row.aggregateId !== payload.sessionId) || sessionId !== payload.sessionId
        if (lineageMismatch) {
          if (isActiveReviewedFillRecoveryOwner(payload.ownerId) || await hasActiveReviewedFillOrigin(client, sessionId, payload.turnId, row)) return "skipped"
          await quarantineTurnDispatch(client, row.id)
          return "poisoned"
        }
        const lineage = await client.query<ActiveDeliveryTurn>(
          `SELECT turn."id", turn."sessionId", turn."userId", turn."rootTaskId", turn."status", turn."source", turn."executionMode",
             turn."leaseOwnerId", turn."leaseStartedAt", turn."leaseExpiresAt", turn."leaseVersion", turn."revision", turn."completedAt", turn."error"
           FROM "agent_turns" AS turn
           JOIN "agent_sessions" AS turnSession
             ON turnSession."id" = turn."sessionId"
            AND turnSession."userId" = turn."userId"
           WHERE turn."id" = $1 AND turn."sessionId" = $2
           FOR UPDATE OF turn, turnSession`,
          [payload.turnId, sessionId],
        )
        if (!lineage.rows[0]) {
          if (isActiveReviewedFillRecoveryOwner(payload.ownerId) || await hasActiveReviewedFillOrigin(client, sessionId, payload.turnId, row)) return "skipped"
          await quarantineTurnDispatch(client, row.id)
          return "poisoned"
        }
        if (lineage.rows[0].source === "automation"
          && lineage.rows[0].executionMode !== "canonical_task_graph") return "skipped"
        const route = await classifyActiveReviewedFillDispatch(client, { row, payload, turn: lineage.rows[0], enabled: options?.activeReviewedFill === true })
        if (route === "blocked") return "skipped"
        activePrivate = route === "private"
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
      if (activePrivate && queueAddStarted) {
        deferredUncertain ??= new Error("turn_dispatch_delivery_uncertain", { cause: error })
        continue
      }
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
  if (deferredUncertain) throw deferredUncertain
  return dispatched
}

async function withDeliveryTransaction<T>(pool: LeasePool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let begun = false, commitStarted = false, destroy = false
  try {
    await client.query("BEGIN")
    begun = true
    const value = await work(client)
    commitStarted = true
    const committed = await client.query("COMMIT")
    if (committed.command !== "COMMIT") throw new Error("turn_dispatch_commit_unconfirmed")
    begun = false
    return value
  } catch (error: unknown) {
    if (commitStarted || !begun) destroy = true
    if (begun) {
      try {
        if ((await client.query("ROLLBACK")).command !== "ROLLBACK") destroy = true
      }
      catch { destroy = true }
    }
    throw error
  } finally { client.release(destroy) }
}

async function quarantineMalformedDispatch(pool: LeasePool, row: OutboxRow): Promise<void> {
  const identity = payloadIdentity(row.payload)
  const keyTurn = dispatchTurnId(row.idempotencyKey)
  const raw = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload as Record<string, unknown> : null
  if (typeof raw?.ownerId === "string" && isActiveReviewedFillRecoveryOwner(raw.ownerId)) return
  const rawTurn = typeof raw?.turnId === "string" && raw.turnId.length <= 512 ? raw.turnId : ""
  const turns = [...new Set([keyTurn, rawTurn].filter(Boolean))]
  await withTransaction(pool, async client => {
    const session = await client.query<{ id: string }>(`SELECT session."id" FROM "agent_sessions" AS session WHERE session."id"=$1 FOR UPDATE`, [row.aggregateId])
    if (!session.rows[0]) return
    for (const turn of turns.length ? turns : [""]) if (await hasActiveReviewedFillOrigin(client, row.aggregateId, turn, row)) return
    const changed = await client.query<{ id: string }>(`UPDATE "agent_outbox" AS dispatch
      SET "attemptCount"="attemptCount"+1,"lastError"='schema_invalid_payload',"publishedAt"=CURRENT_TIMESTAMP
      WHERE dispatch."id"=$1 AND dispatch."aggregateId"=$2 AND dispatch."topic"=$3 AND dispatch."idempotencyKey"=$4
        AND dispatch."attemptCount"=$5 AND dispatch."payload"=$6::jsonb AND dispatch."publishedAt" IS NULL
        AND dispatch."lastError" IS NOT DISTINCT FROM $7 AND NOT EXISTS (SELECT 1 FROM "agent_outbox" AS private_receipt
          WHERE private_receipt."idempotencyKey" IN ('reviewed-fill-terminal-only:' || $8, 'reviewed-fill-terminal-only-recovery:' || $8,
            'reviewed-fill-terminal-only:' || $9, 'reviewed-fill-terminal-only-recovery:' || $9))
      RETURNING dispatch."id"`, [row.id, row.aggregateId, TURN_DISPATCH_TOPIC, row.idempotencyKey, row.attemptCount,
      JSON.stringify(row.payload), row.lastError, keyTurn, rawTurn])
    if (changed.rowCount !== 1 || changed.rows[0]?.id !== row.id) return
    await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
    [randomUUID(), TURN_DLQ_TOPIC, identity.turnId ?? "unknown-turn", `turn-dlq:${identity.turnId ?? "unknown"}:1:schema_invalid_payload`,
      JSON.stringify({ ...identity, attemptsMade: 1, reason_code: "schema_invalid_payload", error_code: "turn_execution_error" })])
  })
}

function dispatchTurnId(key: string): string {
  const prefix = "turn-dispatch:"
  return key?.startsWith(prefix) ? key.slice(prefix.length) : ""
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
  await withTransaction(pool, async client => {
    const session = await client.query<{ id: string }>(`SELECT session."id" FROM "agent_sessions" AS session WHERE session."id"=$1 FOR UPDATE`, [row.aggregateId])
    if (!session.rows[0] || (privateTurnId && await hasActiveReviewedFillOrigin(client, row.aggregateId, privateTurnId, row))) return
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
  })
}
