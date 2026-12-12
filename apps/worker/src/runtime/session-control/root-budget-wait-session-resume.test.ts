import { beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"

const db = vi.hoisted(() => ({
  fail: vi.fn((code = "wait_scope_error"): never => { throw new Error(code) }),
  lock: vi.fn(), outcome: vi.fn(), date: vi.fn(), admitted: vi.fn(), anchor: vi.fn(), resume: vi.fn(),
}))
vi.mock("../subagents/root-budget-wait-db.js", () => ({
  failRootBudgetWait: db.fail,
  lockRootBudgetWaitScope: db.lock,
  outcomeFromRootBudgetWaitRow: db.outcome,
  resumeRootBudgetWaitTurn: db.resume,
  rootBudgetWaitDate: db.date,
  rootBudgetWaitWorkAdmitted: db.admitted,
  validateRootBudgetWaitAnchor: db.anchor,
}))
vi.mock("../subagents/root-budget-wait-handoff.js", () => ({ resumeRootBudgetWaitTurn: db.resume }))

import { resumeRootBudgetWaitSession } from "./root-budget-wait-session-resume.js"

const now = new Date("2026-10-06T10:00:00.000Z")
const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", now }
const wait = { id: "wait-1", userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
  stepId: "wait-step-1", status: "waiting", consumedAt: null, suspendedAt: now, result: null, resolvedAt: null, errorCode: null }
const session = { id: scope.sessionId, userId: scope.userId, status: "resuming" }
const turn = { id: scope.turnId, userId: scope.userId, sessionId: scope.sessionId, rootTaskId: scope.rootTaskId,
  status: "waiting_for_dependency", leaseOwnerId: null, leaseExpiresAt: null, leaseStartedAt: null }
const root = { id: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
  parentTaskId: null, role: "orchestrator", taskType: "root", attemptCount: 1, status: "waiting",
  leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null, closedAt: null }

function fixture(options: { status?: string; rows?: Record<string, unknown>[]; wait?: Record<string, unknown>; admitted?: boolean; otherWaits?: boolean } = {}) {
  const savedWait = { ...wait, ...(options.wait ?? {}), status: options.status ?? options.wait?.status ?? "waiting" }
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes('FROM "agent_root_budget_waits"')) return { rows: options.rows ?? [{ id: savedWait.id, rootTaskId: savedWait.rootTaskId, status: savedWait.status }], rowCount: 1 }
    if (sql.includes('AS "genericWait"')) return { rows: [{ genericWait: options.otherWaits ?? false, pendingApproval: false, pendingQuestion: false }], rowCount: 1 }
    if (sql.includes('UPDATE "agent_sessions" SET "status" = \'running\'')) return { rows: [], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  }) }
  db.lock.mockResolvedValue({ session, turn, root, wait: savedWait })
  db.date.mockImplementation((value: unknown) => value instanceof Date ? value : value == null ? null : new Date(String(value)))
  db.anchor.mockResolvedValue(true)
  db.admitted.mockResolvedValue(options.admitted ?? true)
  db.outcome.mockReturnValue({ protocol: "agent.root-budget-wait.v1", waitId: wait.id, status: options.status ?? "ready" })
  db.resume.mockResolvedValue("queued")
  return { client: client as unknown as pg.PoolClient, calls }
}

describe("Root budget Wait Session resume", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("keeps the Root Turn parked while reopening Session admission for children", async () => {
    const fake = fixture()
    await expect(resumeRootBudgetWaitSession(fake.client, scope)).resolves.toBe("waiting")
    expect(db.lock).toHaveBeenCalledWith(fake.client, { userId: scope.userId, sessionId: scope.sessionId, waitId: wait.id })
    expect(db.anchor).toHaveBeenCalledWith(fake.client, expect.objectContaining({ id: wait.id }))
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_sessions" SET "status" = \'running\''))).toBe(true)
    expect(db.resume).not.toHaveBeenCalled()
  })

  it.each(["ready", "timed_out", "scope_conflict"] as const)("requeues the exact persisted %s result", async status => {
    const fake = fixture({ status, wait: { status, result: { status, waitId: wait.id, protocol: "agent.root-budget-wait.v1" }, resolvedAt: now } })
    await expect(resumeRootBudgetWaitSession(fake.client, scope)).resolves.toBe("queued")
    expect(db.resume).toHaveBeenCalledWith(fake.client, { wait: expect.objectContaining({ id: wait.id, status }), turn, root,
      outcome: expect.objectContaining({ status }), now })
  })

  it("rejects mixed generic and server waits before reopening Session", async () => {
    const fake = fixture({ otherWaits: true })
    await expect(resumeRootBudgetWaitSession(fake.client, scope)).rejects.toThrow("wait_scope_error")
    expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_sessions" SET "status" = \'running\''))).toBe(false)
    expect(db.resume).not.toHaveBeenCalled()
  })

  it("does not resume interrupted or closed waits", async () => {
    for (const status of ["interrupted", "closed"]) {
      const fake = fixture({ status, wait: { status, result: { status, waitId: wait.id }, resolvedAt: now } })
      await expect(resumeRootBudgetWaitSession(fake.client, scope)).rejects.toThrow("wait_scope_error")
      expect(fake.calls.some(call => call.sql.includes('UPDATE "agent_sessions" SET "status" = \'running\''))).toBe(false)
      expect(db.resume).not.toHaveBeenCalled()
    }
  })

  it("does not reopen work when the durable Session admission fence rejects the resume", async () => {
    const fake = fixture({ admitted: false })
    await expect(resumeRootBudgetWaitSession(fake.client, scope)).rejects.toThrow("wait_scope_error")
    expect(db.resume).not.toHaveBeenCalled()
  })

  it("rejects duplicate active manifests and wrong Root scope", async () => {
    const duplicates = fixture({ rows: [
      { id: "wait-1", rootTaskId: scope.rootTaskId, status: "waiting" }, { id: "wait-2", rootTaskId: scope.rootTaskId, status: "waiting" },
    ] })
    await expect(resumeRootBudgetWaitSession(duplicates.client, scope)).rejects.toThrow("wait_scope_error")
    expect(db.lock).not.toHaveBeenCalled()
    const foreign = fixture({ rows: [{ id: wait.id, rootTaskId: "root-foreign", status: "waiting" }] })
    await expect(resumeRootBudgetWaitSession(foreign.client, scope)).rejects.toThrow("wait_scope_error")
    expect(db.lock).not.toHaveBeenCalled()
  })
})
