import { describe, expect, it, vi } from "vitest"
import type { TurnLease } from "../runtime/turns/lease.js"
import type { ApplicationFillTerminalOnlyClaim } from "../runtime/wakeup/application-fill-terminal-only-receipt.js"

type Claim = Pick<ApplicationFillTerminalOnlyClaim, "dispatchGeneration"> & {
  receipt: Pick<ApplicationFillTerminalOnlyClaim["receipt"], "userId" | "sessionId" | "fillTurnId" | "wakeEventId" | "priorLeaseVersion" | "dispatchGeneration">
}

const { createReviewedTerminalOnlyClaimGate } = await vi.importActual<{
  createReviewedTerminalOnlyClaimGate(userId: string, readClaim: (lease: TurnLease) => Claim | undefined,
    report: (marker: string) => void): (input: { lease: TurnLease; signal: AbortSignal }) => Promise<never>
}>("./application-task-full-loop.terminal-only-claim-gate.fixture.mjs")

function fixture() {
  const expiry = Date.now() + 20_000
  const lease: TurnLease = {
    userId: "full-loop-user-claim-crash", sessionId: "session", turnId: "turn", ownerId: "wakeup:wake",
    leaseVersion: 4, leaseStartedAt: new Date(expiry - 20_000), leaseExpiresAt: new Date(expiry),
  }
  const receipt = { userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId,
    wakeEventId: "wake", priorLeaseVersion: 3, dispatchGeneration: 7 }
  const readClaim = vi.fn<(value: TurnLease) => Claim | undefined>(() => ({ receipt, dispatchGeneration: 7 }))
  const report = vi.fn()
  const abort = new AbortController()
  const hold = createReviewedTerminalOnlyClaimGate(lease.userId, readClaim, report)
  return { lease, receipt, readClaim, report, abort, hold }
}

describe("reviewed Fill claim crash fixture gate", () => {
  it("reports the exact first claim once and never returns an execution result", async () => {
    const { lease, readClaim, report, abort, hold } = fixture()
    const execution = hold({ lease, signal: abort.signal })
    const joined = expect(execution).rejects.toThrow("reviewed_terminal_only_claim_hold_aborted")
    try {
      expect(readClaim).toHaveBeenCalledExactlyOnceWith(lease)
      expect(report).toHaveBeenCalledExactlyOnceWith("REVIEWED_TERMINAL_ONLY_CLAIM_HELD")
      await expect(hold({ lease, signal: abort.signal })).rejects.toThrow("reviewed_terminal_only_claim_hold_not_exact")
      expect(report).toHaveBeenCalledTimes(1)
    } finally { abort.abort() }
    await joined
  })

  it.each([
    { label: "ordinary without a private claim", change: { hasClaim: false } },
    { label: "foreign owner", change: { userId: "foreign" } },
    { label: "another Session", change: { sessionId: "different" } },
    { label: "another Turn", change: { turnId: "different" } },
    { label: "another wake", change: { ownerId: "wakeup:different" } },
    { label: "recovered lease", change: { leaseVersion: 6 } },
    { label: "recovered dispatch", change: { dispatchGeneration: 9 } },
    { label: "expired lease", change: { leaseExpiresAt: new Date(0) } },
    { label: "malformed lease deadline", change: { leaseExpiresAt: new Date(NaN) } },
  ])("rejects $label without a marker", async ({ change }) => {
    const { lease, receipt, readClaim, report, abort, hold } = fixture()
    const { hasClaim, dispatchGeneration, ...leaseChanges } = change
    if (hasClaim === false) readClaim.mockReturnValue(undefined)
    if (dispatchGeneration !== undefined) readClaim.mockReturnValue({ receipt, dispatchGeneration })
    await expect(hold({ lease: { ...lease, ...leaseChanges }, signal: abort.signal }))
      .rejects.toThrow("reviewed_terminal_only_claim_hold_not_exact")
    expect(report).not.toHaveBeenCalled()
  })

  it("does not arm when the observed lease was already stopped", async () => {
    const { lease, readClaim, report, abort, hold } = fixture()
    abort.abort()
    await expect(hold({ lease, signal: abort.signal })).rejects.toThrow("reviewed_terminal_only_claim_hold_not_exact")
    expect(readClaim).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })
})
