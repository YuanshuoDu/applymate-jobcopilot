import type pg from "pg"

import type { TurnJobPayload } from "./lease.js"
import { TURN_DISPATCH_TOPIC, turnDispatchKey, turnJobId } from "./recovery-scanner-common.js"

export type LockedTurnDispatch = {
  id: string
  aggregateId: string
  payload: unknown
  attemptCount: number
  publishedAt: Date | string | null
  lastError: string | null
}

/** Reads the Bull delivery generation without treating it as authorization. */
export function parseTurnDispatchGeneration(jobId: unknown, turnId: string): number | null {
  if (typeof jobId !== "string") return null
  const prefix = `agent-turn-${Buffer.from(turnId, "utf8").toString("base64url")}-`
  if (!jobId.startsWith(prefix)) return null
  const encoded = jobId.slice(prefix.length)
  if (!/^(0|[1-9][0-9]*)$/.test(encoded)) return null
  const generation = Number(encoded)
  if (!Number.isSafeInteger(generation) || turnJobId(turnId, generation) !== jobId) return null
  return generation
}

/** Locks and proves the exact current outbox row after the Session lock. */
export async function lockCurrentTurnDispatch(
  client: Pick<pg.PoolClient, "query">,
  payload: TurnJobPayload,
  generation: number,
): Promise<LockedTurnDispatch | null> {
  const result = await client.query<LockedTurnDispatch>(
    `SELECT dispatch."id", dispatch."aggregateId", dispatch."payload", dispatch."attemptCount",
            dispatch."publishedAt", dispatch."lastError"
     FROM "agent_outbox" AS dispatch
     WHERE dispatch."topic" = $1 AND dispatch."idempotencyKey" = $2 AND dispatch."aggregateId" = $3
       AND dispatch."payload" = $4::jsonb
     FOR UPDATE`,
    [TURN_DISPATCH_TOPIC, turnDispatchKey(payload.turnId), payload.sessionId, JSON.stringify(payload)],
  )
  const row = result.rows[0]
  if (!row || result.rows.length !== 1 || row.aggregateId !== payload.sessionId || !storedPayloadMatches(row.payload, payload)
    || !Number.isSafeInteger(row.attemptCount) || row.attemptCount < 0) {
    return null
  }
  // A published row with an error is terminal quarantine, not a successful publish.
  if (row.publishedAt !== null && row.lastError !== null) return null
  const currentGeneration = row.publishedAt === null ? row.attemptCount : Math.max(0, row.attemptCount - 1)
  if (generation !== currentGeneration) return null
  return row
}

/** Confirms direct/unpublished enqueue only after the Turn lease update succeeded. */
export async function acknowledgePendingTurnDispatch(
  client: Pick<pg.PoolClient, "query">,
  payload: TurnJobPayload,
  dispatch: LockedTurnDispatch,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE "agent_outbox"
     SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = NULL
     WHERE "id" = $1 AND "topic" = $2 AND "idempotencyKey" = $3 AND "aggregateId" = $4
       AND "publishedAt" IS NULL AND "attemptCount" = $5 AND "payload" = $6::jsonb`,
    [dispatch.id, TURN_DISPATCH_TOPIC, turnDispatchKey(payload.turnId), payload.sessionId,
      dispatch.attemptCount, JSON.stringify(payload)],
  )
  return result.rowCount === 1
}

function storedPayloadMatches(value: unknown, expected: TurnJobPayload): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const stored = value as Record<string, unknown>
  const keys = Object.keys(stored).sort().join(",")
  const expectedKeys = expected.webOwnerAuthority === undefined
    ? "ownerId,sessionId,turnId"
    : "ownerId,sessionId,turnId,webOwnerAuthority"
  return keys === expectedKeys && stored.turnId === expected.turnId && stored.sessionId === expected.sessionId
    && stored.ownerId === expected.ownerId && stored.webOwnerAuthority === expected.webOwnerAuthority
}
