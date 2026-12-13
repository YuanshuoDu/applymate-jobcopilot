import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"

const receipt = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./active-reviewed-fill-reclaim-receipt.js")>()
  return { ...actual, recordActiveReviewedFillReclaimReceipt: receipt.write }
})

import { reclaimReviewedCandidateWithReceipt, type StaleTurnReclaimRow } from "./recovery-scanner-reclaim-candidate.js"

const now = new Date("2030-01-01T00:02:05.000Z")
const row = {
  id: "turn-reviewed", userId: "user-1", sessionId: "session-1", sessionUserId: "user-1", sessionStatus: "running",
  rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph", leaseOwnerId: "worker-1",
  leaseVersion: 4, leaseStartedAt: new Date("2030-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2030-01-01T00:02:00.000Z"),
  revision: 7, queuedLeaseVersion: null, queuedRevision: null, updatedAt: new Date("2030-01-01T00:00:00.000Z"),
  hasReviewedGenerationCandidate: true, ordinaryTurnId: null, ordinarySessionId: null,
} satisfies StaleTurnReclaimRow

function fixture(options: { casMatches?: boolean; releaseError?: Error } = {}) {
  const calls: string[] = []
  const query = vi.fn(async (sql: string) => {
    calls.push(sql)
    if (sql.startsWith('UPDATE "agent_turns"')) {
      return options.casMatches === false
        ? { rows: [], rowCount: 0 }
        : { rows: [{ id: row.id, sessionId: row.sessionId, queuedLeaseVersion: 5, queuedRevision: 8 }], rowCount: 1 }
    }
    if (sql.startsWith("RELEASE SAVEPOINT") && options.releaseError) throw options.releaseError
    return { rows: [], rowCount: 1 }
  })
  return { client: { query } as unknown as PoolClient, calls }
}

describe("reviewed reclaim savepoint", () => {
  beforeEach(() => receipt.write.mockReset())

  it("rolls back an ineligible reviewed candidate instead of exposing generic dispatch", async () => {
    receipt.write.mockResolvedValue(false)
    const fake = fixture()
    await expect(reclaimReviewedCandidateWithReceipt(fake.client, row, now)).resolves.toBeNull()
    expect(fake.calls).toEqual([
      "SAVEPOINT active_reviewed_fill_reclaim_candidate",
      expect.stringContaining('UPDATE "agent_turns"'),
      "ROLLBACK TO SAVEPOINT active_reviewed_fill_reclaim_candidate",
      "RELEASE SAVEPOINT active_reviewed_fill_reclaim_candidate",
    ])
    expect(receipt.write).toHaveBeenCalledWith(fake.client,
      expect.objectContaining({ id: row.id, queuedLeaseVersion: 5, queuedRevision: 8 }), now)
  })

  it("returns only a confirmed reviewed reclaim on its reserved dispatch lane", async () => {
    receipt.write.mockResolvedValue(true)
    const fake = fixture()
    await expect(reclaimReviewedCandidateWithReceipt(fake.client, row, now)).resolves.toEqual({
      turnId: row.id, sessionId: row.sessionId, previousLeaseVersion: 4, dispatchLane: "active_reviewed_fill",
    })
    expect(fake.calls.map(sql => sql.split(" ")[0])).toEqual(["SAVEPOINT", "UPDATE", "RELEASE"])
  })

  it("fails closed when the exact Turn CAS misses", async () => {
    const fake = fixture({ casMatches: false })
    await expect(reclaimReviewedCandidateWithReceipt(fake.client, row, now)).rejects.toThrow("active_reviewed_fill_reclaim_cas_unavailable")
    expect(fake.calls.at(-1)).toBe("RELEASE SAVEPOINT active_reviewed_fill_reclaim_candidate")
    expect(receipt.write).not.toHaveBeenCalled()
  })

  it("propagates savepoint release failure after a confirmed write", async () => {
    receipt.write.mockResolvedValue(true)
    const releaseError = new Error("savepoint release uncertain")
    const fake = fixture({ releaseError })
    await expect(reclaimReviewedCandidateWithReceipt(fake.client, row, now)).rejects.toBe(releaseError)
    expect(receipt.write).toHaveBeenCalledTimes(1)
  })
})
