import { beforeEach, describe, expect, it, vi } from "vitest"
import { claimCanonicalTurnQueueLease, protectedApprovedFillTerminalAdmission } from "./turn-queue-admission.js"
import { protectedApprovedFillSettledTerminalAdmission } from "./approved-fill-settled-terminal-claim.js"
import { TurnLeaseError, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"

const { claimOrdinary, claimApproved, hasCandidate, claimSettled, hasSettledCandidate } = vi.hoisted(() => ({
  claimOrdinary: vi.fn(), claimApproved: vi.fn(), hasCandidate: vi.fn(), claimSettled: vi.fn(), hasSettledCandidate: vi.fn(),
}))
vi.mock("./lease.js", async importOriginal => ({
  ...await importOriginal<typeof import("./lease.js")>(), claimTurnLease: claimOrdinary,
}))
vi.mock("./approved-fill-terminal-claim.js", () => ({ claimApprovedFillTerminalLease: claimApproved,
  getApprovedFillTerminalClaim: vi.fn(), hasApprovedFillTerminalCandidateState: hasCandidate }))
vi.mock("./approved-fill-settled-terminal-claim.js", () => ({
  claimApprovedFillSettledTerminalLease: claimSettled, hasSettledApprovedFillCandidate: hasSettledCandidate,
  protectedApprovedFillSettledTerminalAdmission: Symbol("protectedApprovedFillSettledTerminalAdmission"),
}))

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
const claimWithSettled = (jobId = currentJobId) => claimCanonicalTurnQueueLease({ pool, payload, jobId, leaseMs,
  now: vi.fn().mockReturnValueOnce(startedAt).mockReturnValue(approvedAt), approvedFillTerminalAdmission: protectedApprovedFillSettledTerminalAdmission })

beforeEach(() => {
  claimOrdinary.mockReset().mockRejectedValue(new TurnLeaseError("lease_not_available", "fixture lease unavailable"))
  claimApproved.mockReset().mockResolvedValue(null)
  claimSettled.mockReset().mockResolvedValue(null)
  hasSettledCandidate.mockReset().mockResolvedValue(false)
  hasCandidate.mockReset().mockResolvedValue(false)
})

describe("canonical Turn queue admission", () => {
  it("preserves ordinary admission for an exact job without the process-local opt-in", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs })).resolves.toBe(lease)
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, payload, startedAt, leaseMs)
    expect(claimApproved).not.toHaveBeenCalled()
    expect(hasCandidate).not.toHaveBeenCalled()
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

  it("routes an exact settled-only token through its own claim and never the pre-submit claim", async () => {
    claimSettled.mockResolvedValueOnce(lease)
    await expect(claimWithSettled()).resolves.toBe(lease)
    expect(claimSettled).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: startedAt, leaseMs, dispatchGeneration: 17 })
    expect(claimApproved).not.toHaveBeenCalled()
    expect(claimOrdinary).not.toHaveBeenCalled()
    expect(hasSettledCandidate).not.toHaveBeenCalled()
  })

  it("does not fall through to ordinary fresh-fill admission while a settled Fill candidate is fenced", async () => {
    hasSettledCandidate.mockResolvedValueOnce(true)
    await expect(claimWithSettled()).resolves.toBeNull()
    expect(claimSettled).toHaveBeenCalledOnce()
    expect(hasSettledCandidate).toHaveBeenCalledExactlyOnceWith(pool, payload)
    expect(claimOrdinary).not.toHaveBeenCalled()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("fails closed for a settled candidate when the exact queue generation is missing", async () => {
    hasSettledCandidate.mockResolvedValueOnce(true)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: undefined, leaseMs, now: () => startedAt,
      approvedFillTerminalAdmission: protectedApprovedFillSettledTerminalAdmission })).resolves.toBeNull()
    expect(claimSettled).not.toHaveBeenCalled()
    expect(hasSettledCandidate).toHaveBeenCalledExactlyOnceWith(pool, payload)
    expect(claimOrdinary).not.toHaveBeenCalled()
  })

  it("preserves ordinary admission when the settled-only token finds no Fill candidate", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claimWithSettled()).resolves.toBe(lease)
    expect(hasSettledCandidate).toHaveBeenCalledOnce()
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, payload, approvedAt, leaseMs)
  })

  it.each([
    turnJobId("another-fill-turn", 17),
    `${turnJobId(payload.turnId, 1)}.5`,
    currentJobId.replace(/17$/, "017"),
    currentJobId.replace(/17$/, "9007199254740992"),
    `${currentJobId}\n`,
    "",
  ])("skips full proof admission for a foreign or noncanonical dispatch ID (%j)", async jobId => {
    await expect(claim(jobId)).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
    expect(hasCandidate).toHaveBeenCalledExactlyOnceWith(pool, payload)
  })

  it("blocks ordinary admission when a protected Fill candidate lacks a dispatch generation", async () => {
    hasCandidate.mockResolvedValueOnce(true)
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: undefined, now: () => startedAt, leaseMs,
      approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
    expect(hasCandidate).toHaveBeenCalledExactlyOnceWith(pool, payload)
    expect(claimOrdinary).not.toHaveBeenCalled()
  })

  it("keeps ordinary admission when a missing generation has no protected Fill candidate", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: undefined, now: () => startedAt, leaseMs,
      approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission })).resolves.toBe(lease)
    expect(hasCandidate).toHaveBeenCalledExactlyOnceWith(pool, payload)
    expect(claimApproved).not.toHaveBeenCalled()
    expect(claimOrdinary).toHaveBeenCalledExactlyOnceWith(pool, payload, startedAt, leaseMs)
  })

  it("keeps exact jobs disabled without the process-local opt-in", async () => {
    const options = { pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs }
    await expect(claimCanonicalTurnQueueLease(options)).resolves.toBeNull()
    await expect(claimCanonicalTurnQueueLease({ ...options, approvedFillTerminalAdmission: Symbol(protectedApprovedFillTerminalAdmission.description) as never })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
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
