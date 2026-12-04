// Use the real queue's lease option only in the synthetic process that is killed.
export const REVIEWED_TERMINAL_ONLY_CRASH_LEASE_MS = 20_000

/** Holds the first durable claim before its runtime can start, with no release to execution. */
export function createReviewedTerminalOnlyClaimGate(userId, readClaim, report) {
  let held = false
  return async ({ lease, signal }) => {
    if (held || signal.aborted || lease.userId !== userId) throw claimNotExact()
    const claim = readClaim(lease)
    const receipt = claim?.receipt
    const expiry = lease.leaseExpiresAt.getTime()
    if (!receipt || receipt.userId !== userId || receipt.sessionId !== lease.sessionId || receipt.fillTurnId !== lease.turnId
      || lease.ownerId !== `wakeup:${receipt.wakeEventId}` || lease.leaseVersion !== receipt.priorLeaseVersion + 1
      || claim.dispatchGeneration !== receipt.dispatchGeneration || !Number.isFinite(expiry) || expiry <= Date.now()) {
      throw claimNotExact()
    }

    held = true
    return new Promise((_, reject) => {
      const abort = () => reject(new Error("reviewed_terminal_only_claim_hold_aborted"))
      signal.addEventListener("abort", abort, { once: true })
      try {
        report("REVIEWED_TERMINAL_ONLY_CLAIM_HELD")
      } catch {
        signal.removeEventListener("abort", abort)
        reject(new Error("reviewed_terminal_only_claim_hold_report_failed"))
      }
    })
  }
}

function claimNotExact() {
  return new Error("reviewed_terminal_only_claim_hold_not_exact")
}
