import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { lockReviewedResumeRoot } from "./resume-projection.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", waitId: "wait" }
const expiry = new Date("2026-01-01T10:00:00.123Z")
const settled = { id: "root", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: null,
  role: "orchestrator", taskType: "root", depth: 0, attemptCount: 1, status: "waiting_for_user",
  result: { status: "waiting_for_approval", waitId: "wait" }, leaseOwner: null, leaseExpiresAt: null,
  interruptRequestedAt: null, failureReason: null, completedAt: null, closedAt: null, nextAttemptAt: null,
  leaseOwnerId: null, turnLeaseExpiresAt: null, turnLeaseExpired: false }
const expired = { ...settled, status: "running", result: null, leaseOwner: "worker", leaseOwnerId: "worker",
  leaseExpiresAt: expiry, turnLeaseExpiresAt: expiry, turnLeaseExpired: true }

async function check(row: Record<string, unknown>, rows = [row]) {
  const query = vi.fn(async () => ({ rows }))
  const allowed = await lockReviewedResumeRoot({ query } as unknown as Pick<PoolClient, "query">, scope)
  expect(query).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE OF root"), ["user", "session", "turn", "root"])
  return allowed
}

describe("reviewed approval Root requeue evidence", () => {
  it("accepts the exact parked wait after release", async () => { expect(await check(settled)).toBe(true) })
  it("accepts the exact parked wait after the issuing Turn lease expires", async () => {
    expect(await check({ ...settled, leaseOwnerId: "worker", turnLeaseExpiresAt: expiry, turnLeaseExpired: true })).toBe(true)
  })
  it("accepts a crashed issuer only when the exact Turn and Root leases expired together", async () => {
    expect(await check(expired)).toBe(true)
  })
  it.each([
    ["foreign Root", { ...settled, id: "other" }],
    ["foreign Session", { ...settled, sessionId: "other" }],
    ["foreign Turn", { ...settled, turnId: "other" }],
    ["wrong waiter", { ...settled, result: { status: "waiting_for_approval", waitId: "other" } }],
    ["wrong outcome", { ...settled, result: { status: "waiting_for_user", waitId: "wait" } }],
    ["pending Stop", { ...settled, interruptRequestedAt: expiry }],
    ["owner without expiry", { ...settled, leaseOwnerId: "worker" }],
    ["expiry without owner", { ...settled, turnLeaseExpiresAt: expiry }],
    ["malformed expiry", { ...settled, leaseOwnerId: "worker", turnLeaseExpiresAt: "bad", turnLeaseExpired: true }],
    ["still live Turn lease", { ...settled, leaseOwnerId: "worker", turnLeaseExpiresAt: expiry, turnLeaseExpired: false }],
    ["different owner", { ...expired, leaseOwner: "other" }],
    ["different expiry", { ...expired, turnLeaseExpiresAt: new Date(expiry.getTime() + 1) }],
    ["not expired", { ...expired, turnLeaseExpired: false }],
    ["foreign attempt", { ...expired, attemptCount: 2 }],
    ["failed Root", { ...expired, failureReason: "failure" }],
  ])("rejects %s", async (_label, row) => { expect(await check(row)).toBe(false) })
  it("rejects ambiguous Root rows", async () => { expect(await check(settled, [settled, settled])).toBe(false) })
})
