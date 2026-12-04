/** Test-only bootstrap factories: the live consumer receives only this Worker's original Pool. */
export function createActiveReviewedFillRecoveryFactories({ pool, accountingSigner, createTurnQueue, startTurnRecoveryScanner }) {
  if (!pool || !accountingSigner || typeof createTurnQueue !== "function" || typeof startTurnRecoveryScanner !== "function") {
    throw new Error("reviewed_active_recovery_factory_unavailable")
  }
  return Object.freeze({
    turnQueueFactory(options) {
      if (options.pool !== pool) throw new Error("reviewed_active_recovery_pool_mismatch")
      return createTurnQueue({ ...options, activeReviewedFillTerminalPool: pool, activeReviewedFillAccountingSigner: accountingSigner,
        execute: async () => { throw new Error("reviewed_active_recovery_generic_execution_denied") } })
    },
    turnRecoveryFactory(scannerPool, queue, ownerId, intervalMs) {
      if (scannerPool !== pool) throw new Error("reviewed_active_recovery_pool_mismatch")
      return startTurnRecoveryScanner(pool, queue, ownerId, intervalMs, { activeReviewedFillDispatchRecovery: true })
    },
  })
}
