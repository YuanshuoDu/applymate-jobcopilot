import { beforeEach, describe, expect, it, vi } from "vitest"
import { claimCanonicalTurnQueueLease, protectedApprovedFillTerminalAdmission } from "./turn-queue-admission.js"
import { TurnLeaseError, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"

const { claimOrdinary, claimApproved } = vi.hoisted(() => ({ claimOrdinary: vi.fn(), claimApproved: vi.fn() }))
vi.mock("./lease.js", async importOriginal => ({
  ...await importOriginal<typeof import("./lease.js")>(), claimTurnLease: claimOrdinary,
}))
vi.mock("./approved-fill-terminal-claim.js", () => ({ claimApprovedFillTerminalLease: claimApproved, getApprovedFillTerminalClaim: vi.fn() }))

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
  claimApproved.mockReset().mockResolvedValue(lease)
})

describe("canonical Turn queue admission", () => {
  it("preserves the ordinary lease and does not consult the approved fallback", async () => {
    claimOrdinary.mockResolvedValueOnce(lease)
    await expect(claim("ordinary-job")).resolves.toBe(lease)
    expect(claimOrdinary).toHaveBeenCalledWith(pool, payload, startedAt, leaseMs)
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it.each([0, 17])("passes exact generation %i to the durable checker and retains the returned lease object", async generation => {
    await expect(claim(turnJobId(payload.turnId, generation))).resolves.toBe(lease)
    expect(claimOrdinary).toHaveBeenCalledWith(pool, payload, startedAt, leaseMs)
    expect(claimApproved).toHaveBeenCalledExactlyOnceWith({ pool, payload, now: approvedAt, leaseMs, dispatchGeneration: generation })
    expect(claimOrdinary.mock.invocationCallOrder[0]).toBeLessThan(claimApproved.mock.invocationCallOrder[0]!)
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

  it("requires a job ID when falling back to completion-only admission", async () => {
    await expect(claimCanonicalTurnQueueLease({ pool, payload, jobId: undefined, now: () => startedAt, leaseMs,
      approvedFillTerminalAdmission: protectedApprovedFillTerminalAdmission })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("keeps exact jobs disabled without the process-local opt-in", async () => {
    const options = { pool, payload, jobId: currentJobId, now: () => startedAt, leaseMs }
    await expect(claimCanonicalTurnQueueLease(options)).resolves.toBeNull()
    await expect(claimCanonicalTurnQueueLease({ ...options, approvedFillTerminalAdmission: Symbol(protectedApprovedFillTerminalAdmission.description) as never })).resolves.toBeNull()
    expect(claimApproved).not.toHaveBeenCalled()
  })

  it("honors a denied database proof without any additional claim", async () => {
    claimApproved.mockResolvedValueOnce(null)
    await expect(claim()).resolves.toBeNull()
    expect(claimOrdinary).toHaveBeenCalledOnce()
    expect(claimApproved).toHaveBeenCalledOnce()
  })

  it.each([new Error("lease store failed"), new TurnLeaseError("lease_lost", "existing lease lost")])(
    "propagates ordinary errors outside the exact unavailability case (%j)", async error => {
      claimOrdinary.mockRejectedValueOnce(error)
      await expect(claim()).rejects.toBe(error)
      expect(claimApproved).not.toHaveBeenCalled()
    },
  )

  it("preserves a storage failure from the private claim for caller recovery", async () => {
    const error = new Error("approved claim transaction failed")
    claimApproved.mockRejectedValueOnce(error)
    await expect(claim()).rejects.toBe(error)
    expect(claimApproved).toHaveBeenCalledOnce()
  })
})
