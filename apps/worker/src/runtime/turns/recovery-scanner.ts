import { randomUUID } from "node:crypto"

import { getPool } from "../../db/apply-results.js"
import type { LeasePool } from "./lease.js"
import { TURN_DISPATCH_MAX_BATCH, type TurnDispatchQueue } from "./recovery-scanner-common.js"
import { ensureQueuedTurnDispatches } from "./recovery-scanner-queue-repair.js"
import { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
import { redriveActiveReviewedFillPublishedDispatches } from "./active-reviewed-fill-published-redrive.js"
import { reconcilePendingSessionControls } from "../session-control/pause-recovery.js"
import {
  persistTurnDispatch,
  reclaimExpiredTurns,
  repairLegacyTurnDispatchAggregates,
} from "./recovery-scanner-storage.js"

export { TURN_DISPATCH_TOPIC, TURN_DISPATCH_MAX_BATCH, turnDispatchKey, turnJobId } from "./recovery-scanner-common.js"
export type { TurnDispatchQueue } from "./recovery-scanner-common.js"
export { dispatchPendingTurnOutbox } from "./recovery-scanner-delivery.js"
export {
  persistTurnDispatch,
  persistTurnDispatchInTransaction,
  persistWakeupTurnDispatchInTransaction,
  reclaimExpiredTurns,
  repairLegacyTurnDispatchAggregates,
} from "./recovery-scanner-storage.js"

export const TURN_DISPATCH_POLL_MS = 30_000

export interface RecoveryReport {
  reclaimed: number
  repaired: number
  dispatched: number
}

export type TurnRecoveryOptions = Readonly<{ activeReviewedFillDispatchRecovery?: boolean }>

export async function recoverTurnQueue(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  ownerId = `recovery-${randomUUID()}`,
  now = new Date(),
  options: TurnRecoveryOptions = {},
): Promise<RecoveryReport> {
  await reconcilePendingSessionControls(pool).catch((error: unknown) => {
    console.error("[turn-recovery] session control scan failed:", error)
  })
  const legacyRepaired = await repairLegacyTurnDispatchAggregates(pool, TURN_DISPATCH_MAX_BATCH)
  const activeRecovery = options.activeReviewedFillDispatchRecovery === true
  const reclaimed = await reclaimExpiredTurns(pool, now, TURN_DISPATCH_MAX_BATCH, activeRecovery)
  for (const turn of reclaimed) {
    if (turn.activeReviewedFillCaptured) continue
    await persistTurnDispatch(pool, { turnId: turn.turnId, sessionId: turn.sessionId, ownerId }, true)
  }
  const repaired = legacyRepaired + await ensureQueuedTurnDispatches(pool, queue, ownerId, TURN_DISPATCH_MAX_BATCH, activeRecovery)
  const dispatched = await dispatchPendingTurnOutbox(pool, queue, TURN_DISPATCH_MAX_BATCH, activeRecovery)
  const redriven = activeRecovery ? await redriveActiveReviewedFillPublishedDispatches(pool, queue, TURN_DISPATCH_MAX_BATCH) : 0
  return { reclaimed: reclaimed.length, repaired, dispatched: dispatched + redriven }
}

export function startTurnRecoveryScanner(
  pool: LeasePool = getPool(),
  queue: TurnDispatchQueue,
  ownerId = `recovery-${randomUUID()}`,
  intervalMs = TURN_DISPATCH_POLL_MS,
  options: TurnRecoveryOptions = {},
) {
  if (!Number.isInteger(intervalMs) || intervalMs < 1) throw new RangeError("Recovery interval must be positive")
  let closed = false
  let inFlight: Promise<unknown> | null = null
  const run = () => {
    if (closed || inFlight) return
    const current = recoverTurnQueue(pool, queue, ownerId, new Date(), options).catch((error) => {
      console.error("[turn-recovery] scan failed:", error)
    }).finally(() => { if (inFlight === current) inFlight = null })
    inFlight = current
  }
  const timer = setInterval(run, intervalMs)
  timer.unref?.()
  run()
  return {
    async close() {
      closed = true
      clearInterval(timer)
      await inFlight
    },
  }
}
