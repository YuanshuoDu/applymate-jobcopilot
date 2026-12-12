import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { TurnLease } from "../turns/lease.js"
import { canResumeApprovedDependencyWake, matchesPendingApprovedDependencyWake, matchesResumedApprovalOwner, type ResumedApprovalOwner } from "./resumed-reviewed-fill-approval.js"
import type { AgentTurnWakeupPayload } from "./types.js"

const lease: TurnLease = { userId: "owner", sessionId: "session", turnId: "turn", ownerId: "worker", leaseVersion: 4,
  leaseStartedAt: new Date("2026-01-01T00:00:00Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00Z") }
const resumed: ResumedApprovalOwner = { lease, approvalRevision: 3, turnRevision: 7 }
const root = { status: "running", leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt,
  turnStatus: "in_progress", turnSource: "user", turnExecutionMode: "canonical_task_graph", turnRevision: 7,
  turnLeaseOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion,
  turnLeaseStartedAt: lease.leaseStartedAt, turnLeaseExpiresAt: lease.leaseExpiresAt }
const identity = { userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId }
const pendingIdentity = { ...identity, approvalId: "application-fill:application:turn",
  itemId: "agent-wait:approval:application-fill:application:turn", toolCallId: "application-submit:application" }
const pendingRoot = { status: "waiting", leaseOwner: null, leaseExpiresAt: null, turnStatus: "waiting_for_approval",
  turnSource: "user", turnExecutionMode: "canonical_task_graph", turnRevision: 9,
  turnLeaseOwnerId: null, turnLeaseStartedAt: null, turnLeaseExpiresAt: null }
const pendingWake: AgentTurnWakeupPayload = { eventId: "wake-1", sessionId: lease.sessionId, turnId: lease.turnId,
  itemId: pendingIdentity.itemId, waitKind: "approval", waitId: pendingIdentity.approvalId,
  toolCallId: pendingIdentity.toolCallId, status: "approved", nextTurnRevision: 9 }

describe("resumed reviewed Fill approval owner", () => {
  it("allows wake resume only from the same owner's no-Stop/no-active-Pause read", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ allowed: true }], rowCount: 1 }))
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(canResumeApprovedDependencyWake(client, identity)).resolves.toBe(true)
    expect(query).toHaveBeenCalledOnce()
    expect(query.mock.calls[0]?.[1]).toEqual([identity.sessionId, identity.fillTurnId, identity.userId,
      `agent-task-graph-stop:${identity.sessionId}:${identity.fillTurnId}`])
    const sql = query.mock.calls[0]?.[0] as string
    expect(sql).toContain("turn.interrupted")
    expect(sql).toContain("turn.interrupt.requested")
    expect(sql).toContain("agent_outbox")
    expect(sql).toContain("session.pause_requested")
    expect(sql).toContain("session.resume_requested")
    expect(sql).toContain('resumed."sequence">pause."sequence"')
    expect(sql).toContain("current_setting('app.user_id',true)=$3")
  })

  it.each([
    { rows: [{ allowed: false }] }, { rows: [] }, { rows: [{ allowed: true }, { allowed: true }] }, { rows: [{ allowed: 1 }] },
  ])("fails closed when the owner Stop/Pause fence is unavailable or active: %j", async ({ rows }) => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows, rowCount: rows.length }))
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(canResumeApprovedDependencyWake(client, identity)).resolves.toBe(false)
  })

  it("matches only the exact current approval wake for a lease-free canonical Root", () => {
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, pendingWake)).toBe(true)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, undefined)).toBe(false)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, { ...pendingWake, nextTurnRevision: 10 })).toBe(false)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, { ...pendingWake, itemId: "other-item" })).toBe(false)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, { ...pendingWake, status: "rejected" })).toBe(false)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, { ...pendingWake, turnId: "other-turn" })).toBe(false)
    expect(matchesPendingApprovedDependencyWake(pendingRoot, pendingIdentity, { ...pendingWake, toolCallId: "other-call" })).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, leaseOwner: "old-worker" }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, turnLeaseOwnerId: "worker" }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, turnLeaseStartedAt: new Date() }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, turnLeaseExpiresAt: new Date() }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, turnSource: "automation" }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, turnStatus: "waiting_for_user" }, pendingIdentity, pendingWake)).toBe(false)
    expect(matchesPendingApprovedDependencyWake({ ...pendingRoot, status: "running" }, pendingIdentity, pendingWake)).toBe(false)
  })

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
