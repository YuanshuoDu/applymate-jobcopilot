import type pg from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LeasePool, TurnJobPayload } from "./lease.js"

const m = vi.hoisted(() => ({ proof: vi.fn(), fence: vi.fn(), approvals: vi.fn() }))
vi.mock("../../db/source-material-fence.js", () => ({ acquireSourceMaterialFence: m.fence }))
vi.mock("../approval/pg-store.js", () => ({ createPgApprovalStore: m.approvals }))
vi.mock("./approved-fill-settled-terminal-proof.js", () => ({ readApprovedFillSettledTerminalProof: m.proof }))

import { claimApprovedFillSettledTerminalLease, getApprovedFillSettledTerminalClaim, hasSettledApprovedFillCandidate } from "./approved-fill-settled-terminal-claim.js"
import type { ApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import { turnDispatchKey } from "./recovery-scanner-common.js"

type Row = Record<string, unknown>
const now = new Date("2026-12-22T11:00:00Z"), payload: TurnJobPayload = { turnId: "fill-turn", sessionId: "session", ownerId: "wakeup:event-1" }
const app = { id: "application", status: "submitted", checkpoint: "submission_verified", workerTaskId: "apply-submit-task" }
const proof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: "user", sessionId: payload.sessionId,
  fillTurnId: payload.turnId, rootTaskId: "root", applicationTaskId: app.id, jobId: "job", turnOwnerId: payload.ownerId,
  turnLeaseVersion: 5, approvalId: "application-fill:application:fill-turn", approvalRevision: 8, approvalScopeHash: "a".repeat(64),
  approvalConsumedAt: now.toISOString() } as unknown as ApprovedFillSettledTerminalProof
const itemId = `agent-wait:approval:${proof.approvalId}`
const wait = { waitKind: "approval", waitId: proof.approvalId, itemId, turnId: payload.turnId,
  toolCallId: `application-submit:${proof.applicationTaskId}`, status: "approved" }
const approved = { ...wait, nextTurnRevision: proof.approvalRevision + 2, answerAvailable: false }
const resolved = { id: "resolved", sessionId: payload.sessionId, turnId: payload.turnId, itemId, taskId: app.id,
  sequence: "3", type: "approval.resolved", actor: "user", correlationId: proof.approvalId, causationId: itemId,
  idempotencyKey: "agent-wait-command:command-1", payload: approved }
const wake = { id: "wake", sessionId: payload.sessionId, turnId: payload.turnId, itemId, taskId: null, sequence: "4",
  type: "turn.wakeup", actor: "user", correlationId: payload.turnId, causationId: resolved.id,
  idempotencyKey: `${resolved.idempotencyKey}:wakeup`, payload: approved }
const resumed = { id: "resumed", sessionId: payload.sessionId, turnId: payload.turnId, itemId, taskId: null, sequence: "5",
  type: "turn.resumed", actor: "system", correlationId: payload.turnId, causationId: wake.id,
  idempotencyKey: `agent-wakeup:${wake.id}:resumed`, payload: { ...wait, resumedFromEventId: wake.id } }

function fixture(options: { stop?: boolean; proofMissing?: boolean; candidate?: Row | Row[]; sessionStatus?: string; lockedSessionStatus?: string } = {}) {
  const calls: Array<{ sql: string; args: readonly unknown[] }> = []
  const sessionStatus = options.sessionStatus ?? "waiting_for_user"
  const lockedSessionStatus = options.lockedSessionStatus ?? sessionStatus
  const admittedStatuses = ["running", "waiting_for_user", "completed"]
  const dispatch = { id: "dispatch", topic: "agent.turn.dispatch", aggregateId: payload.sessionId, idempotencyKey: turnDispatchKey(payload.turnId),
    payload, publishedAt: null, attemptCount: 6 }
  const query = vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.includes("WHERE session.\"id\"=$1 AND turn.\"id\"=$2")) return admittedStatuses.includes(sessionStatus)
      ? { rows: [{ userId: "user", rootTaskId: "root" }], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.includes('FROM "application_tasks"') && sql.includes('"fillTurnId"=$1')) {
      const candidates = options.candidate === undefined ? [app] : Array.isArray(options.candidate) ? options.candidate : [options.candidate]
      return { rows: candidates, rowCount: candidates.length }
    }
    if (sql.includes('FROM "agent_sessions"') && sql.includes('FOR UPDATE')) return admittedStatuses.includes(lockedSessionStatus)
      ? { rows: [{ id: payload.sessionId, userId: "user", status: lockedSessionStatus }], rowCount: 1 } : { rows: [], rowCount: 0 }
    if (sql.startsWith('UPDATE "agent_turns"')) return options.stop
      ? { rows: [], rowCount: 0 }
      : { rows: [{ id: payload.turnId, sessionId: payload.sessionId, userId: "user", rootTaskId: "root", leaseOwnerId: payload.ownerId,
        leaseVersion: proof.turnLeaseVersion, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000), revision: 12 }], rowCount: 1 }
    if (sql.startsWith('UPDATE "sub_agent_tasks"')) return { rows: [{ id: "root" }], rowCount: 1 }
    if (sql.includes('FROM "agent_items"')) return { rows: [{ id: itemId, type: "approval_request", status: "completed", revision: 1,
      content: { approvalId: proof.approvalId, decision: "approved", scopeHash: proof.approvalScopeHash,
        toolCallId: `application-submit:${proof.applicationTaskId}` } }], rowCount: 1 }
    if (sql.includes('FROM "agent_events"')) return { rows: [resolved, wake, resumed], rowCount: 3 }
    if (sql.includes('FROM "agent_outbox" AS dispatch')) return { rows: [dispatch], rowCount: 1 }
    if (sql.startsWith('UPDATE "agent_outbox"')) return { rows: options.stop ? [] : [{ id: dispatch.id }], rowCount: options.stop ? 0 : 1 }
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql === "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
      || sql.includes("set_config")) return { rows: [], rowCount: 0 }
    throw new Error("unexpected SQL")
  })
  const client = { query, release: vi.fn() } as unknown as pg.PoolClient
  const pool = { connect: vi.fn(async () => client) } as unknown as LeasePool
  const inspector = { inspectSubmissionInTransaction: vi.fn() }
  m.approvals.mockReturnValue(inspector)
  m.fence.mockResolvedValue(undefined)
  m.proof.mockImplementation(async () => options.proofMissing ? null : proof)
  return { pool, client, query, calls, inspector }
}

beforeEach(() => { vi.clearAllMocks() })

describe("settled approved Fill claim", () => {
  it("claims only the exact approval-woken generation after the submission proof is durable", async () => {
    const f = fixture()
    const lease = await claimApprovedFillSettledTerminalLease({ pool: f.pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })
    expect(lease).toMatchObject({ turnId: payload.turnId, sessionId: payload.sessionId, userId: "user", ownerId: payload.ownerId, leaseVersion: 5 })
    expect(lease && getApprovedFillSettledTerminalClaim(lease)).toEqual(proof)
    expect(f.calls.find(row => row.sql.startsWith("UPDATE \"agent_turns\""))?.args.at(-1)).toBe(`agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`)
    expect(m.proof).toHaveBeenCalledWith(f.client, expect.objectContaining({ lease, rootTaskId: "root", applicationTaskId: app.id, approvalId: proof.approvalId, approvals: f.inspector }))
    expect(f.calls.find(row => row.sql.includes('FROM "agent_outbox" AS dispatch'))?.args.at(-1)).toBe(proof.approvalScopeHash)
    expect(f.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("admits a completed Session only through the exact settled-proof claim", async () => {
    const f = fixture({ sessionStatus: "completed" })
    const lease = await claimApprovedFillSettledTerminalLease({ pool: f.pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })
    expect(lease && getApprovedFillSettledTerminalClaim(lease)).toEqual(proof)
    expect(f.calls.find(row => row.sql.includes('WHERE session."id"=$1 AND turn."id"=$2'))?.sql)
      .toContain(`session."status" IN ('running','waiting_for_user','completed')`)
    expect(f.calls.find(row => row.sql.includes('FROM "agent_sessions"') && row.sql.includes("FOR UPDATE"))?.sql)
      .toContain(`"status" IN ('running','waiting_for_user','completed')`)
    expect(m.proof).toHaveBeenCalledOnce()
  })

  it.each(["paused", "aborted", "archived", "failed"])("rejects completed-claim admission for Session status %s", async sessionStatus => {
    const f = fixture({ sessionStatus })
    await expect(claimApprovedFillSettledTerminalLease({ pool: f.pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })).resolves.toBeNull()
    expect(m.proof).not.toHaveBeenCalled()
    expect(f.calls.some(row => row.sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
  })

  it("rechecks the Session status under lock before settled proof or lease writes", async () => {
    const f = fixture({ sessionStatus: "completed", lockedSessionStatus: "paused" })
    await expect(claimApprovedFillSettledTerminalLease({ pool: f.pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })).resolves.toBeNull()
    expect(m.proof).not.toHaveBeenCalled()
    expect(f.calls.some(row => row.sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    expect(f.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each([{ stop: true }, { proofMissing: true }, { stop: true, sessionStatus: "completed" }, { proofMissing: true, sessionStatus: "completed" }])
  ("rolls back without a private claim on Stop or missing settlement", async options => {
    const f = fixture(options)
    await expect(claimApprovedFillSettledTerminalLease({ pool: f.pool, payload, now, leaseMs: 60_000, dispatchGeneration: 6 })).resolves.toBeNull()
    expect(f.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each([
    { ...app, status: "waiting_for_user", checkpoint: "submission_authorized" },
    { ...app, status: "submitted", checkpoint: "submission_uncertain" },
    { ...app, status: "submitted", checkpoint: "submission_verified", workerTaskId: null },
    { ...app, status: "failed", checkpoint: "unknown" },
  ])("blocks ordinary fallback for any linked but nonauthorizing Fill state", async candidate => {
    const f = fixture({ candidate })
    await expect(hasSettledApprovedFillCandidate(f.pool, payload)).resolves.toBe(true)
  })

  it("does not block an ordinary Turn with no ApplicationTask linked to its Fill Turn", async () => {
    const f = fixture({ candidate: [] })
    await expect(hasSettledApprovedFillCandidate(f.pool, payload)).resolves.toBe(false)
  })
})
