import { beforeEach, describe, expect, it, vi } from "vitest"
import { claimCanonicalTurnQueueLease, protectedApprovedFillTerminalAdmission } from "./turn-queue-admission.js"
import { TurnActiveReviewedFillClaimRequiredError, TurnLeaseError, TurnPrivateCompletionPendingError,
  type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"
import type { ApplicationFillTerminalOnlyWake } from "../wakeup/types.js"

const { claimOrdinary, claimApproved, readTerminalOnlyScope } = vi.hoisted(() => ({
  claimOrdinary: vi.fn(), claimApproved: vi.fn(), readTerminalOnlyScope: vi.fn(),
}))
vi.mock("./lease.js", async importOriginal => ({
  ...await importOriginal<typeof import("./lease.js")>(), claimTurnLease: claimOrdinary,
}))
vi.mock("./approved-fill-terminal-claim.js", () => ({ claimApprovedFillTerminalLease: claimApproved, getApprovedFillTerminalClaim: vi.fn() }))
vi.mock("../wakeup/application-fill-terminal-only-wake.js", () => ({ readApplicationFillTerminalOnlyWakeScope: readTerminalOnlyScope }))

const payload: TurnJobPayload = { turnId: "canonical-fill/turn-1", sessionId: "session-1", ownerId: "worker-1" }
const startedAt = new Date("2026-11-22T10:00:00Z")
const approvedAt = new Date(startedAt.getTime() + 100)
const leaseMs = 60_000
const lease: TurnLease = Object.freeze({ ...payload, userId: "user-1", leaseVersion: 3,
  leaseStartedAt: approvedAt, leaseExpiresAt: new Date(approvedAt.getTime() + leaseMs) })
const pool = { connect: vi.fn() } as unknown as LeasePool
const currentJobId = turnJobId(payload.turnId, 17)
const claim = (jobId = currentJobId) => claimCanonicalTurnQueueLease({ pool, payload, jobId, leaseMs,
  now: vi.fn().mockReturnValueOnce(startedAt).mockReturnValue(approvedAt), approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission })

beforeEach(() => {
  claimOrdinary.mockReset().mockRejectedValue(new TurnLeaseError("lease_not_available", "fixture lease unavailable"))
  claimApproved.mockReset().mockResolvedValue(null)
  readTerminalOnlyScope.mockReset()
})

describe("canonical Turn queue admission", () => {
  it("keeps ordinary admission unchanged when the receipt marker is absent", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs })).resolves.toBe(lease)
    expect(claimApproved).not.toHaveBeenCalled()
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, payload, startedAt, leaseMs)
  })

  it("uses the durable receipt claim after the ordinary transaction finds the exact private marker", async () => {
    claimOrdinary.mockRejectedValueOnce(new TurnPrivateCompletionPendingError())
    claimApproved.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs })).resolves.toBe(lease)
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17, requireReceipt: true })
    expect(claimOrdinary).toHaveBeenCalledOnce()
    expect(claimOrdinary.mock.invocationCallOrder[0]).toBeLessThan(claimApproved.mock.invocationCallOrder[0]!)
  })

  it.each([
    { label: "current queue job", jobId: currentJobId, ownerId: payload.ownerId },
    { label: "old queue job", jobId: turnJobId(payload.turnId, 16), ownerId: payload.ownerId },
    { label: "changed payload owner", jobId: currentJobId, ownerId: "stale-owner" },
  ])("does not route an active reclaim reservation through terminal-only fallback for a $label", async ({ jobId, ownerId }) => {
    claimOrdinary.mockRejectedValueOnce(new TurnActiveReviewedFillClaimRequiredError())
    const stalePayload = { ...payload, ownerId }

    await expect(claimCanonicalTurnQueueLease({ pool, payload: stalePayload, jobId, now: () => startedAt, leaseMs })).resolves.toBeNull()

    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, stalePayload, startedAt, leaseMs)
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("does not route a captured reviewed-submit origin reservation through terminal-only fallback", async () => {
    claimOrdinary.mockRejectedValueOnce(new TurnActiveReviewedFillClaimRequiredError())

    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs })).resolves.toBeNull()

    expect(claimOrdinary).toHaveBeenCalledOnce()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it.each([0, 17])("claims verified generation %i before ordinary admission can take ownership", async generation => {
    claimOrdinary.mockResolvedValueOnce({ ...lease })
    claimApproved.mockResolvedValueOnce(lease)

    await expect(claim(turnJobId(payload.turnId, generation))).resolves.toBe(lease)
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: generation })
    expect(claimOrdinary).not.toHaveBeenCalled()
  })

  it("tries ordinary admission after an exact job is declined by the private claim", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)

    await expect(claim()).resolves.toBe(lease)
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17 })
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, payload, approvedAt, leaseMs)
    expect(claimApproved.mock.invocationCallOrder[0]).toBeLessThan(claimOrdinary.mock.invocationCallOrder[0]!)
  })

  it.each([
    turnJobId("another-fill-turn", 17),
    `${turnJobId(payload.turnId, 1)}.5`,
    currentJobId.replace(/17$/, "017"),
    currentJobId.replace(/17$/, "9007199254740992"),
    `${currentJobId}\n`,
    "",
  ])("rejects a foreign or noncanonical dispatch ID before checking any approval (%j)", async jobId => {
    await expect(claim(jobId)).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("requires a job ID for completion-only admission", async () => {
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: undefined, now: () => startedAt, leaseMs,
      approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("does not treat a lookalike process-local symbol as the legacy admission token", async () => {
    const options = { pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs }
    claimOrdinary.mockRejectedValueOnce(new TurnPrivateCompletionPendingError())
    await expect(claimCanonicalTurnQueueLease({ ...options,
      approvedFillTerminalAdmission: Symbol(protectedApprovedFillTerminalAdmission.description) as never })).resolves.toBeNull()
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17, requireReceipt: true })
    expect(claimOrdinary).toHaveBeenCalledOnce()
  })

  it("returns no lease when the verified and ordinary claims both decline", async () => {
    await expect(claim()).resolves.toBeNull()
    expect(claimOrdinary).toHaveBeenCalledOnce()
    expect(claimApproved).toHaveBeenCalledOnce()
  })

  it.each([new Error("lease store failed"), new TurnLeaseError("lease_lost", "existing lease lost")])(
    "propagates ordinary errors outside the exact unavailability case (%j)", async error => {
      claimOrdinary.mockRejectedValueOnce(error)
      await expect(claim()).rejects.toBe(error)
      expect(claimApproved).toHaveBeenCalledOnce()
    },
  )

  it("preserves a storage failure from the private claim for caller recovery", async () => {
    const error = new Error("approved claim transaction failed")
    claimApproved.mockRejectedValueOnce(error)
    await expect(claim()).rejects.toBe(error)
    expect(claimApproved).toHaveBeenCalledOnce()
    expect(claimOrdinary).not.toHaveBeenCalled()
  })
})

describe("nominated pre-intent Fill dispatch", () => {
  const approvalId = `application-fill:app:${payload.turnId}`
  const scope = { userId: lease.userId, sessionId: payload.sessionId, fillTurnId: payload.turnId, rootTaskId: "root",
    applicationTaskId: "app", jobId: "job", approvalId, fillerTaskId: "filler", fillerAttemptCount: 1, priorLeaseVersion: 2 }
  const admission = {} as ApplicationFillTerminalOnlyWake
  const options = { pool, payload, jobId: currentJobId, leaseMs, now: () => startedAt, approvedFillTerminalAdmission: admission }

  it("uses only the trusted owner scope to select the durable receipt claim", async () => {
    readTerminalOnlyScope.mockReturnValue(scope)
    claimApproved.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease(options)).resolves.toBe(lease)
    expect(readTerminalOnlyScope).toHaveBeenCalledWith(pool, admission)
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17, requireReceipt: true })
    expect(claimOrdinary).not.toHaveBeenCalled()
  })

  it("does not fall back when a nominated exact Fill has no valid receipt", async () => {
    readTerminalOnlyScope.mockReturnValue(scope)
    await expect(claimCanonicalTurnQueueLease(options)).resolves.toBeNull()
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17, requireReceipt: true })
    expect(claimOrdinary).not.toHaveBeenCalled()
  })

  it("declines a mismatched nominated Session or missing exact queue generation", async () => {
    readTerminalOnlyScope.mockReturnValue(scope)
    await expect(claimCanonicalTurnQueueLease({ ...options, payload: { ...payload, sessionId: "foreign-session" } })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
    await expect(claimCanonicalTurnQueueLease({ ...options, jobId: undefined })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("keeps unrelated Turn work on ordinary admission", async () => {
    readTerminalOnlyScope.mockReturnValue(scope)
    claimOrdinary.mockResolvedValueOnce(lease)
    const otherPayload = { ...payload, turnId: "other-turn" }
    await expect(claimCanonicalTurnQueueLease({ ...options, payload: otherPayload })).resolves.toBe(lease)
    expect(claimApproved).not.toHaveBeenCalled()
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, otherPayload, startedAt, leaseMs)
  })
})
