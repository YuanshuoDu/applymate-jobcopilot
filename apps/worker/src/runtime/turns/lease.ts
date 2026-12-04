import type pg from "pg"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"
import { applicationFillTerminalOnlyRecoveryKey } from "../wakeup/application-fill-terminal-only-recovery-schema.js"

import { RUNNABLE_SESSION, assertSessionWorkAdmission, isSessionPauseRequestedError } from "../session-gate.js"
import { ClaimSessionUnavailable, lockClaimSession } from "./lease-claim-session.js"
import { LeaseUnavailable, transaction, withOpenLease } from "./lease-transaction.js"
export { releaseTurnLease } from "./lease-release.js"

/** Normal owner window. A scanner reclaims the Turn after this expires. */
export const TURN_LEASE_WINDOW_MS = 60_000
/** Renew before the 60s window expires, while the owner is still healthy. */
export const TURN_HEARTBEAT_INTERVAL_MS = 20_000
/** Maximum continuous ownership; heartbeat renewal cannot extend beyond it. */
export const TURN_MAX_LEASE_MS = 5 * 60_000

export type TurnJobPayload = { turnId: string; sessionId: string; ownerId: string }
export function activeReviewedFillReclaimKeyPrefix(turnId: string): string {
  return `active-reviewed-fill-reclaim:v1:${turnId}:`
}

export function parseTurnJobPayload(value: unknown): TurnJobPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const keys = Object.keys(row).sort().join(",")
  if (keys !== "ownerId,sessionId,turnId") return null
  if (![row.turnId, row.sessionId, row.ownerId].every((entry) => typeof entry === "string" && entry.trim().length > 0)) return null
  return { turnId: row.turnId as string, sessionId: row.sessionId as string, ownerId: row.ownerId as string }
}

export type TurnLease = TurnJobPayload & { userId: string; leaseVersion: number; leaseStartedAt: Date; leaseExpiresAt: Date }

export type LeasePool = Pick<pg.Pool, "connect">
export type LeaseReleaseStatus = "queued" | "waiting_for_dependency" | "waiting_for_approval" | "waiting_for_user" | "interrupted" | "failed" | "completed"

export type LeaseErrorCode = "lease_not_available" | "lease_lost"

export class TurnLeaseError extends Error {
  readonly recoverable = true
  constructor(readonly code: LeaseErrorCode, message: string) { super(message); this.name = "TurnLeaseError" }
}

export class TurnPrivateCompletionPendingError extends TurnLeaseError {
  constructor() {
    super("lease_not_available", "Turn requires durable Fill completion admission")
    this.name = "TurnPrivateCompletionPendingError"
  }
}

export class TurnActiveReviewedFillClaimRequiredError extends TurnLeaseError {
  constructor() {
    super("lease_not_available", "Turn requires exact active reviewed Fill recovery admission")
    this.name = "TurnActiveReviewedFillClaimRequiredError"
  }
}

type LeaseRow = { id: string; sessionId: string; userId: string; leaseOwnerId: string; leaseVersion: number; leaseStartedAt: Date | string; leaseExpiresAt: Date | string; rootTaskId?: string | null }

function date(value: Date | string): Date { return value instanceof Date ? value : new Date(value) }

function lease(row: LeaseRow): TurnLease {
  return { turnId: row.id, sessionId: row.sessionId, ownerId: row.leaseOwnerId, userId: row.userId, leaseVersion: row.leaseVersion, leaseStartedAt: date(row.leaseStartedAt), leaseExpiresAt: date(row.leaseExpiresAt) }
}

function validateWindow(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > TURN_MAX_LEASE_MS) {
    throw new RangeError(`Turn lease window must be an integer between 1 and ${TURN_MAX_LEASE_MS}ms`)
  }
}

/** Claims with one conditional UPDATE. Never use a read-then-write claim. */
export async function claimTurnLease(
  pool: LeasePool,
  payload: TurnJobPayload,
  now = new Date(),
  leaseMs = TURN_LEASE_WINDOW_MS,
): Promise<TurnLease> {
  validateWindow(leaseMs)
  if (!parseTurnJobPayload(payload)) throw new TypeError("Invalid Turn lease payload")
  try {
    return await transaction(pool, null, async (client) => {
      const userId = await lockClaimSession(client, payload)
      const completionKey = applicationFillTerminalOnlyReceiptKey(payload.turnId)
      const recoveryKey = applicationFillTerminalOnlyRecoveryKey(payload.turnId)
      const activeReclaimPrefix = activeReviewedFillReclaimKeyPrefix(payload.turnId)
      if (userId) {
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
        const markers = await client.query<{ privateCompletion: boolean; activeReviewedFillReclaim: boolean; capturedReviewedFillGeneration: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" IN ($1, $2)) AS "privateCompletion",
             EXISTS (SELECT 1 FROM "agent_outbox" WHERE left("idempotencyKey", length($3)) = $3) AS "activeReviewedFillReclaim",
             EXISTS (SELECT 1 FROM "application_task_events" AS event
               JOIN "application_tasks" AS app ON app."id"=event."taskId"
               WHERE event."type"='reviewed_fill_submit_generation_captured'
                 AND app."userId"=$6 AND app."sessionId"=$5 AND app."fillTurnId"=$4
                 AND app."fillTurnSessionId"=$5 AND app."fillTurnUserId"=$6) AS "capturedReviewedFillGeneration"`,
          [completionKey, recoveryKey, activeReclaimPrefix, payload.turnId, payload.sessionId, userId],
        )
        const marker = markers.rows[0]
        if (marker?.activeReviewedFillReclaim === true || marker?.capturedReviewedFillGeneration === true) {
          throw new TurnActiveReviewedFillClaimRequiredError()
        }
        if (marker?.privateCompletion === true) throw new TurnPrivateCompletionPendingError()
        await assertSessionWorkAdmission(client, { userId, sessionId: payload.sessionId, turnId: payload.turnId })
      }
      const result = await client.query<LeaseRow>(
      `UPDATE "agent_turns"
       SET "status" = 'in_progress',
           "leaseOwnerId" = $3,
           "leaseStartedAt" = $4,
           "leaseExpiresAt" = $4 + ($5 * INTERVAL '1 millisecond'),
           "leaseVersion" = "leaseVersion" + 1,
           "revision" = "revision" + 1,
           "startedAt" = COALESCE("startedAt", $4),
           "updatedAt" = $4
       WHERE "id" = $1 AND "sessionId" = $2 AND "status" = 'queued'
         AND ("leaseOwnerId" IS NULL OR "leaseExpiresAt" <= $4)
         AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey" IN ($6, $7)
           OR left("idempotencyKey", length($8)) = $8)
         AND NOT EXISTS (SELECT 1 FROM "application_task_events" AS event
           JOIN "application_tasks" AS app ON app."id"=event."taskId"
           WHERE event."type"='reviewed_fill_submit_generation_captured'
             AND app."userId"="agent_turns"."userId" AND app."sessionId"="agent_turns"."sessionId"
             AND app."fillTurnId"="agent_turns"."id" AND app."fillTurnSessionId"="agent_turns"."sessionId"
             AND app."fillTurnUserId"="agent_turns"."userId")
         AND EXISTS (
           SELECT 1 FROM "agent_sessions" AS session
           WHERE session."id" = "agent_turns"."sessionId"
             AND session."id" = $2
             AND session."userId" = "agent_turns"."userId"
             AND ${RUNNABLE_SESSION}
         )
         RETURNING "id", "sessionId", "userId", "leaseOwnerId", "leaseVersion",
                 "leaseStartedAt", "leaseExpiresAt"`,
        [payload.turnId, payload.sessionId, payload.ownerId, now, leaseMs, completionKey, recoveryKey, activeReclaimPrefix],
      )
      const row = result.rows[0]
      if (!row) throw new TurnLeaseError("lease_not_available", "Turn is no longer available for execution")
      return lease(row)
    })
  } catch (error: unknown) {
    if (error instanceof LeaseUnavailable || error instanceof ClaimSessionUnavailable || isSessionPauseRequestedError(error)) throw new TurnLeaseError("lease_not_available", error.message)
    throw error
  }
}

export async function renewTurnLease(
  pool: LeasePool,
  current: TurnLease,
  now = new Date(),
  leaseMs = TURN_LEASE_WINDOW_MS,
): Promise<TurnLease | null> {
  validateWindow(leaseMs)
  return withOpenLease(pool, current, null, async client => {
    const result = await client.query<LeaseRow>(
      `UPDATE "agent_turns"
       SET "leaseExpiresAt" = LEAST(
             $6 + ($5 * INTERVAL '1 millisecond'),
             "leaseStartedAt" + ($7 * INTERVAL '1 millisecond')
           ),
           "updatedAt" = $6
       WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $3
         AND "leaseVersion" = $4 AND "status" = 'in_progress'
         AND "leaseExpiresAt" > $6
         AND "leaseStartedAt" + ($7 * INTERVAL '1 millisecond') > $6
       RETURNING "id", "sessionId", "userId", "leaseOwnerId", "leaseVersion",
                 "leaseStartedAt", "leaseExpiresAt", "rootTaskId"`,
      [current.turnId, current.sessionId, current.ownerId, current.leaseVersion, leaseMs, now, TURN_MAX_LEASE_MS],
    )
    const renewedRow = result.rows[0]
    if (!renewedRow) throw new LeaseUnavailable("Turn lease is no longer renewable")
    const renewed = lease(renewedRow)
    if (renewedRow.rootTaskId !== null && renewedRow.rootTaskId !== undefined) {
      const root = await client.query<{ id: string }>(
        `UPDATE "sub_agent_tasks" AS root
         SET "leaseExpiresAt" = turn."leaseExpiresAt", "updatedAt" = $7
         FROM "agent_turns" AS turn
         WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3
           AND turn."leaseOwnerId" = $4 AND turn."leaseVersion" = $5 AND turn."status" = 'in_progress'
           AND turn."rootTaskId" = $6
           AND root."id" = turn."rootTaskId" AND root."sessionId" = $2 AND root."turnId" = $1
           AND root."rootTaskId" = root."id" AND root."parentTaskId" IS NULL
           AND root."role" = 'orchestrator' AND root."taskType" = 'root' AND root."status" = 'running'
           AND root."leaseOwner" = $4 AND root."attemptCount" = 1 AND root."leaseExpiresAt" IS NOT NULL
           AND root."interruptRequestedAt" IS NULL AND root."failureReason" IS NULL
           AND root."completedAt" IS NULL AND root."closedAt" IS NULL AND root."nextAttemptAt" IS NULL
         RETURNING root."id"`,
        [current.turnId, current.sessionId, current.userId, current.ownerId, current.leaseVersion,
          renewedRow.rootTaskId, now],
      )
      if (root.rowCount !== 1) throw new LeaseUnavailable("Linked Root task lease is no longer renewable")
    }
    return renewed
  })
}

/** Leaves an in-progress Turn for the scanner after a lost heartbeat. */
export async function expireTurnLease(
  pool: LeasePool,
  current: TurnLease,
  now = new Date(),
): Promise<boolean> {
  return withOpenLease(pool, current, false, async client => {
    const result = await client.query(
      `UPDATE "agent_turns"
       SET "leaseOwnerId" = NULL, "leaseExpiresAt" = $5, "leaseStartedAt" = NULL,
           "revision" = "revision" + 1, "updatedAt" = $5
       WHERE "id" = $1 AND "sessionId" = $2 AND "leaseOwnerId" = $3
         AND "leaseVersion" = $4 AND "status" = 'in_progress'`,
      [current.turnId, current.sessionId, current.ownerId, current.leaseVersion, now],
    )
    if (result.rowCount !== 1) throw new LeaseUnavailable("Turn lease is no longer owned")
    return true
  })
}

/** Fallback for the shutdown race where heartbeat already cleared ownership. */
export async function interruptTurnLease(
  pool: LeasePool,
  current: TurnLease,
  now = new Date(),
): Promise<boolean> {
  return withOpenLease(pool, current, false, async client => {
    const result = await client.query(
      `UPDATE "agent_turns"
       SET "status" = 'interrupted', "leaseOwnerId" = NULL, "leaseExpiresAt" = NULL,
           "leaseStartedAt" = NULL, "revision" = "revision" + 1,
           "completedAt" = $5, "updatedAt" = $5
       WHERE "id" = $1 AND "sessionId" = $2 AND "leaseVersion" = $3
         AND "status" = 'in_progress'
       AND ("leaseOwnerId" = $4 OR ("leaseOwnerId" IS NULL AND "leaseExpiresAt" <= $5))`,
      [current.turnId, current.sessionId, current.leaseVersion, current.ownerId, now],
    )
    if (result.rowCount !== 1) throw new LeaseUnavailable("Turn lease is no longer owned")
    await client.query(`UPDATE "agent_inputs" SET "status" = 'cancelled', "cancelledAt" = $3
      WHERE "sessionId" = $1 AND "userId" = (SELECT "userId" FROM "agent_turns" WHERE "id" = $2 AND "sessionId" = $1)
        AND "targetTurnId" = $2 AND "delivery" = 'follow_up' AND "status" IN ('accepted', 'queued', 'consumed')
        AND "cancelledAt" IS NULL`,
    [current.sessionId, current.turnId, now])
    return true
  })
}
