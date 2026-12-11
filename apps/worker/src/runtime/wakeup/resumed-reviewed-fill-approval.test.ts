import { describe, expect, it } from "vitest"
import type { TurnLease } from "../turns/lease.js"
import { matchesResumedApprovalOwner, type ResumedApprovalOwner } from "./resumed-reviewed-fill-approval.js"

const lease: TurnLease = { userId: "owner", sessionId: "session", turnId: "turn", ownerId: "worker", leaseVersion: 4,
  leaseStartedAt: new Date("2026-01-01T00:00:00Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00Z") }
const resumed: ResumedApprovalOwner = { lease, approvalRevision: 3, turnRevision: 7 }
const root = { status: "running", leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt,
  turnStatus: "in_progress", turnSource: "user", turnExecutionMode: "canonical_task_graph", turnRevision: 7,
  turnLeaseOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
  turnLeaseStartedAt: lease.leaseStartedAt, turnLeaseExpiresAt: lease.leaseExpiresAt }
const identity = { userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId }

describe("resumed reviewed Fill approval owner", () => {
  it("matches the active Turn and linked Root lease at the post-wake revision", () => {
    expect(matchesResumedApprovalOwner(root, identity, resumed)).toBe(true)
  })

  it("matches the exact Turn lease while a resumed dependency Root awaits its normal rebind", () => {
    expect(matchesResumedApprovalOwner({ ...root, status: "waiting", leaseOwner: null, leaseExpiresAt: null }, identity, resumed)).toBe(true)
  })

  it.each([
    ["foreign owner", { ...root, leaseOwner: "other" }],
    ["different lease generation", { ...root, turnLeaseVersion: lease.leaseVersion + 1 }],
    ["different lease start", { ...root, turnLeaseStartedAt: new Date(lease.leaseStartedAt.getTime() + 1) }],
    ["different lease expiry", { ...root, leaseExpiresAt: new Date(lease.leaseExpiresAt.getTime() + 1) }],
    ["inactive Turn", { ...root, turnStatus: "waiting_for_approval" }],
    ["noncanonical Turn", { ...root, turnExecutionMode: "legacy" }],
    ["stale revision", { ...root, turnRevision: resumed.approvalRevision + 3 }],
    ["waiting-for-user Root", { ...root, status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null }],
    ["waiting Root with a stale lease", { ...root, status: "waiting", leaseOwner: "other", leaseExpiresAt: null }],
  ])("rejects %s", (_label, actual) => {
    expect(matchesResumedApprovalOwner(actual, identity, resumed)).toBe(false)
  })

  it("rejects a scope or lease token from another current Turn", () => {
    expect(matchesResumedApprovalOwner(root, { ...identity, sessionId: "other-session" }, resumed)).toBe(false)
    expect(matchesResumedApprovalOwner(root, identity, { ...resumed, lease: { ...lease, ownerId: " " } })).toBe(false)
  })
})
