import { linkAbortSignals } from "../interrupt/bridge.js"
import { RootAbortController } from "../interrupt/registry.js"
import { isSessionPauseRequestedError } from "../session-gate.js"
import type { ApplicationFillTerminalOnlyWake } from "../wakeup/types.js"
import { claimApprovedFillTerminalLease, getApprovedFillTerminalClaim } from "./approved-fill-terminal-claim.js"
import { claimTurnLease, expireTurnLease, releaseTurnLease, TurnLeaseError, TurnPrivateCompletionPendingError,
  type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"
import { safePersistedInterrupt, startInterruptProbe } from "./turn-interrupt-probe.js"
import type { RunTurnJobOptions, TurnExecutionResult } from "./turn-queue.js"

/** Process-local opt-in supplied by the guarded constructor. Queue data cannot carry it. */
export const protectedApprovedFillTerminalAdmission = Symbol("protectedApprovedFillTerminalAdmission")
export type ApprovedFillTerminalAdmission = typeof protectedApprovedFillTerminalAdmission | ApplicationFillTerminalOnlyWake

/** Use the existing job identity to recover a generation for the durable dispatch check. */
function dispatchGeneration(turnId: string, jobId: string | undefined): number | undefined {
  if (typeof jobId !== "string") return undefined
  const generation = Number(jobId.slice(jobId.lastIndexOf("-") + 1))
  return Number.isSafeInteger(generation) && generation >= 0 && turnJobId(turnId, generation) === jobId ? generation : undefined
}

/** Give an exact approved Fill the completion-only lease before ordinary execution can claim it. */
export async function claimCanonicalTurnQueueLease(input: Readonly<{
  pool: LeasePool
  payload: TurnJobPayload
  jobId: string | undefined
  now: () => Date
  leaseMs: number
  approvedFillTerminalAdmission?: ApprovedFillTerminalAdmission
}>): Promise<TurnLease | null> {
  const { pool, payload, jobId, now, leaseMs } = input
  const admission = input.approvedFillTerminalAdmission
  const generation = dispatchGeneration(payload.turnId, jobId)
  if (admission && typeof admission === "object") {
    const { readApplicationFillTerminalOnlyWakeScope } = await import("../wakeup/application-fill-terminal-only-wake.js")
    const scope = readApplicationFillTerminalOnlyWakeScope(pool, admission)
    if (scope?.fillTurnId === payload.turnId) {
      if (payload.sessionId !== scope.sessionId || generation === undefined) return null
      return claimApprovedFillTerminalLease({ pool, payload, now: now(), leaseMs, dispatchGeneration: generation, requireReceipt: true })
    }
  }
  if (admission === protectedApprovedFillTerminalAdmission && generation !== undefined) {
    const lease = await claimApprovedFillTerminalLease({ pool, payload, now: now(), leaseMs, dispatchGeneration: generation })
    if (lease) return lease
  }
  try {
    return await claimTurnLease(pool, payload, now(), leaseMs)
  } catch (error: unknown) {
    if (error instanceof TurnPrivateCompletionPendingError && generation !== undefined && admission !== protectedApprovedFillTerminalAdmission) {
      return claimApprovedFillTerminalLease({ pool, payload, now: now(), leaseMs, dispatchGeneration: generation, requireReceipt: true })
    }
    if (!(error instanceof TurnLeaseError) || error.code !== "lease_not_available") throw error
    return null
  }
}

export async function markTurnDispatchClaimed(pool: LeasePool, payload: TurnJobPayload): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query(
      `UPDATE "agent_outbox"
       SET "publishedAt" = CURRENT_TIMESTAMP, "attemptCount" = "attemptCount" + 1, "lastError" = NULL
       WHERE "topic" = 'agent.turn.dispatch' AND "idempotencyKey" = $1
         AND "aggregateId" = $2 AND "publishedAt" IS NULL`,
      [`turn-dispatch:${payload.turnId}`, payload.sessionId],
    )
  } finally {
    client.release()
  }
}

/** The private Fill keeps one claim window. Settlement and shutdown join the writer before releasing ownership. */
export function runClaimedApprovedFillTerminalQueueJob(
  lease: TurnLease,
  options: RunTurnJobOptions,
  pollIntervalMs: number,
): Promise<TurnExecutionResult | { status: "requeued"; reasonCode: string }> | undefined {
  if (!getApprovedFillTerminalClaim(lease)) return undefined
  const now = options.now ?? (() => new Date())
  const controller = new AbortController()
  const target = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId }
  const root = options.interrupts?.getOrCreate(target) ?? (options.isInterrupted ? new RootAbortController(target) : undefined)
  const linked = root ? linkAbortSignals([controller.signal, root.signal]) : { signal: controller.signal, dispose: () => undefined }
  const stopInterruptProbe = root ? startInterruptProbe(options, lease, root, pollIntervalMs) : () => undefined
  const expireSignal = () => controller.abort(new TurnLeaseError("lease_lost", "Approved Fill completion lease expired"))
  const remainingMs = lease.leaseExpiresAt.getTime() - Math.max(now().getTime(), lease.leaseStartedAt.getTime())
  const deadline = remainingMs > 0 ? setTimeout(expireSignal, remainingMs) : undefined
  if (deadline === undefined) expireSignal()
  else deadline.unref?.()

  const finished = Promise.resolve().then(async (): Promise<TurnExecutionResult | { status: "requeued"; reasonCode: string }> => {
    try {
      linked.signal.throwIfAborted()
      const result = await options.execute({ lease, signal: linked.signal })
      if (result.status !== "completed") throw new Error("approved_fill_terminal_completion_missing")
      return result
    } catch (error: unknown) {
      // Stop owns its durable terminalization. The completion-only claim can release only its Turn lease.
      if (root?.stopped || await safePersistedInterrupt(options.pool, lease, options.isInterrupted)) {
        return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
      }
      if (!linked.signal.aborted && !isSessionPauseRequestedError(error)) {
        const released = await releaseTurnLease(options.pool, lease, "queued", now()).catch(() => false)
        if (released) throw error
      }
      // The expiry scanner republishes the Turn even while its Session and original Root are waiting.
      await expireTurnLease(options.pool, lease, now()).catch(() => undefined)
      return { status: "requeued", reasonCode: linked.signal.aborted ? "lease_lost" : "approved_fill_completion_fenced" }
    }
  }).finally(() => {
    if (deadline !== undefined) clearTimeout(deadline)
    stopInterruptProbe()
    linked.dispose()
    if (root) options.interrupts?.release(root.target)
    options.active?.remove(lease.turnId)
  })
  options.active?.add({ lease, abort: async () => {
    controller.abort(new TurnLeaseError("lease_lost", "Turn interrupted by Worker shutdown"))
    await finished.catch(() => undefined)
  } })
  return finished
}
