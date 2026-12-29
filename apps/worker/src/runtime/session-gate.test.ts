import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import type { TurnLease } from "./turns/lease.js"

const approvedFillMocks = vi.hoisted(() => ({ stepData: vi.fn(), readSettled: vi.fn(), readLegacy: vi.fn() }))
vi.mock("./turns/approved-fill-resume-terminal-step.js", () => ({
  approvedFillResumeTerminalStepData: approvedFillMocks.stepData,
  sameApprovedFillTerminalProof: (left: unknown, right: unknown) => left === right,
}))
vi.mock("./turns/approved-fill-settled-terminal-proof.js", () => ({ readApprovedFillSettledTerminalProof: approvedFillMocks.readSettled }))
vi.mock("./canonical-approved-application-submit-resume-proof.js", () => ({ readCanonicalApprovedApplicationSubmitResumeProof: approvedFillMocks.readLegacy }))

import { assertSessionTerminalAdmission, assertSessionWorkAdmission, OPEN_SESSION, RUNNABLE_SESSION, SESSION_WORK_ADMISSION,
  SessionPauseRequestedError, isSessionPauseRequestedError, rebindApprovedFillRootForTerminalAdmission,
  revokeSessionTerminalAdmissionsForClient, sessionTerminalAdmissionKindFor } from "./session-gate.js"

beforeEach(() => vi.clearAllMocks())

describe("Worker session gates", () => {
  it("keeps runnable work fenced to open sessions", () => {
    expect(OPEN_SESSION).toBe(`session."status" NOT IN ('aborted', 'archived')`)
    expect(RUNNABLE_SESSION).toBe(OPEN_SESSION)
    expect(RUNNABLE_SESSION).toContain(OPEN_SESSION)
  })

  it("keeps admission separate and fences only an unresumed pause request", () => {
    expect(SESSION_WORK_ADMISSION).toContain(OPEN_SESSION)
    expect(SESSION_WORK_ADMISSION).toContain(`session."status" = 'running'`)
    expect(SESSION_WORK_ADMISSION).toContain(`pause_request."type" = 'session.pause_requested'`)
    expect(SESSION_WORK_ADMISSION).toContain(`pause_request."turnId" = $3`)
    expect(SESSION_WORK_ADMISSION).toContain(`resumed."type" = 'session.resume_requested'`)
    expect(SESSION_WORK_ADMISSION).toContain(`resumed."turnId" = pause_request."turnId"`)
    expect(SESSION_WORK_ADMISSION).toContain(`resumed."sequence" > pause_request."sequence"`)
  })

  it("recognizes only the typed pause-fence error", () => {
    const error = new SessionPauseRequestedError()
    expect(isSessionPauseRequestedError(error)).toBe(true)
    expect(isSessionPauseRequestedError(new Error("session_pause_requested"))).toBe(false)
  })

  it("checks fresh admission state only for the locked session owner", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: "session-1" }] }))
    await expect(assertSessionWorkAdmission({ query } as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })).resolves.toBeUndefined()
    expect(query.mock.calls[0]?.[0]).toContain(SESSION_WORK_ADMISSION)
    expect(query.mock.calls[0]?.[1]).toEqual(["session-1", "user-1", "turn-1"])
  })

  it("fails closed after a pause is durable", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))
    await expect(assertSessionWorkAdmission({ query } as never, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" }))
      .rejects.toBeInstanceOf(SessionPauseRequestedError)
  })

  it("admits only the exact owned canonical Fill terminal receipt for a submission uncertainty wait", async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
      rows: sql.includes('JOIN "application_tasks" AS fill_task') ? [{ id: "session-1" }] : [],
    }))
    const input = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph" }

    const client = { query } as never
    const admission = await assertSessionTerminalAdmission(client, input)
    await expect(sessionTerminalAdmissionKindFor(admission, client, input)).resolves.toBe("derived_fill")

    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[0]?.[0]).toContain(SESSION_WORK_ADMISSION)
    const terminal = query.mock.calls[1]?.[0] ?? ""
    expect(terminal).toContain(`session."status" = 'waiting_for_user'`)
    expect(terminal).toContain(`fill_task."fillTurnId" = $3`)
    expect(terminal).toContain(`fill_task."fillTurnSessionId" = $1`)
    expect(terminal).toContain(`fill_task."fillTurnUserId" = $2`)
    expect(terminal).toContain(`fill_task."status" = 'waiting_for_user' AND fill_task."checkpoint" = 'submission_uncertain'`)
    expect(terminal).toContain(`filler."turnId" = fill_task."fillTurnId"`)
    expect(terminal).toContain(`filler."rootTaskId" = $4 AND filler."parentTaskId" = $4`)
    expect(terminal).toContain(`filler."role" = 'application_filler'`)
    expect(terminal).toContain(`filler."taskType" = 'application_fill_for_review' AND filler."status" = 'completed'`)
    expect(terminal).toContain(`pause_request."type" = 'session.pause_requested'`)
    expect(query.mock.calls[1]?.[1]).toEqual(["session-1", "user-1", "turn-1", "root-1"])
  })

  it("revokes terminal admission receipts when their transaction client is released", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ id: "session-1" }] }))
    const client = { query } as never
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph" }
    const admission = await assertSessionTerminalAdmission(client, scope)
    revokeSessionTerminalAdmissionsForClient(client)
    await expect(sessionTerminalAdmissionKindFor(admission, client, scope)).rejects.toThrow("session_terminal_admission_mismatch")
  })

  it("admits the production null-mode Fill Turn only with the exact completed Fill child and wait", async () => {
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('JOIN "application_tasks" AS fill_task') ? [{ id: "session-1" }] : [] }))

    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: null,
    })).resolves.toBeDefined()
    expect(query.mock.calls[1]?.[0]).toContain(`filler."status" = 'completed'`)
  })

  it.each([
    ["foreign source", "automation", "canonical_task_graph"],
    ["noncanonical mode", "user", "legacy_pipeline_adapter"],
  ])("does not use the derived wait exception for a %s", async (_case, source, executionMode) => {
    const query = vi.fn(async () => ({ rows: [] }))
    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source, executionMode,
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("does not accept nullable mode without the exact Fill child receipt", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))

    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: null,
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1]?.[0]).toContain(`filler."rootTaskId" = $4 AND filler."parentTaskId" = $4`)
    expect(query.mock.calls[1]?.[1]).toEqual(["session-1", "user-1", "turn-1", "root-1"])
  })

  it("does not admit a Fill child rooted in a different Root", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))

    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: null,
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    const terminal = query.mock.calls[1]?.[0] ?? ""
    expect(terminal).toContain(`filler."turnId" = fill_task."fillTurnId"`)
    expect(terminal).toContain(`filler."rootTaskId" = $4 AND filler."parentTaskId" = $4`)
    expect(query.mock.calls[1]?.[1]).toEqual(["session-1", "user-1", "turn-1", "root-1"])
  })

  it("does not admit a same-Turn child with a noncanonical role or task type", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))

    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: null,
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    const terminal = query.mock.calls[1]?.[0] ?? ""
    expect(terminal).toContain(`filler."role" = 'application_filler'`)
    expect(terminal).toContain(`filler."taskType" = 'application_fill_for_review'`)
  })

  it("does not use a still-waiting filler as completed terminal evidence", async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))

    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: null,
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(query.mock.calls[1]?.[0]).toContain(`filler."status" = 'completed'`)
  })

  it.each([0, 2])("rejects a derived wait with %i eligible application bindings", async count => {
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes('JOIN "application_tasks" AS fill_task') ? Array.from({ length: count }, (_, index) => ({ id: `session-${index}` })) : [],
    }))
    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph",
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(query).toHaveBeenCalledTimes(2)
  })

  it("keeps an unresolved explicit pause outside terminal admission even with matching application evidence", async () => {
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes('JOIN "application_tasks" AS fill_task') && !sql.includes("pause_request") ? [{ id: "session-1" }] : [],
    }))
    await expect(assertSessionTerminalAdmission({ query } as never, {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph",
    })).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(query.mock.calls[1]?.[0]).toContain(`fill_task."checkpoint" = 'submission_uncertain'`)
    expect(query.mock.calls[1]?.[0]).toContain(`pause_request."type" = 'session.pause_requested'`)
    expect(query.mock.calls[1]?.[0]).toContain(`resumed."sequence" > pause_request."sequence"`)
  })
})

describe("settled approved Fill terminal admission", () => {
  const lease: TurnLease = { turnId: "turn-1", sessionId: "session-1", userId: "user-1", ownerId: "worker-1", leaseVersion: 4,
    leaseStartedAt: new Date("2026-12-22T10:00:00Z"), leaseExpiresAt: new Date("2026-12-22T10:01:00Z") }
  const proof = { schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1", userId: lease.userId,
    sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId: "root-1", applicationTaskId: "application-1",
    approvalId: "approval-1", turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion }
  const legacyProof = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1",
    turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion }
  const owner = { kind: "turn" as const, taskId: proof.rootTaskId, rootTaskId: proof.rootTaskId, userId: lease.userId,
    sessionId: lease.sessionId, turnId: lease.turnId, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion,
    leaseStartedAt: lease.leaseStartedAt, leaseExpiresAt: lease.leaseExpiresAt }

  function fixture(options: { pendingStop?: boolean; sessionStatus?: string; settled?: boolean } = {}) {
    const sessionStatus = options.sessionStatus ?? "running", descriptorProof = options.settled === false ? legacyProof : proof
    const calls: Array<{ sql: string; args: unknown[] }> = []
    const query = vi.fn(async (sql: string, args: unknown[] = []) => {
      calls.push({ sql, args })
      if (sql.includes("UPDATE \"sub_agent_tasks\"")) return { rows: [{ id: proof.rootTaskId, leaseOwner: lease.ownerId, attemptCount: 1 }], rowCount: 1 }
      if (sql.startsWith("SELECT pg_current_xact_id")) return { rows: [{ xid8: "xid-1", userId: lease.userId }], rowCount: 1 }
      if (options.pendingStop) return { rows: [] }
      const allowsSession = ["running", "waiting_for_user"].includes(sessionStatus)
        || options.settled !== false && sessionStatus === "completed"
      if (!allowsSession) return { rows: [] }
      return { rows: [{ id: proof.rootTaskId, checkedAt: new Date("2026-12-22T10:00:20Z"), turnRevision: 15,
        status: "running", leaseOwner: lease.ownerId, leaseExpiresAt: lease.leaseExpiresAt }], rowCount: 1 }
    })
    const client = { query } as unknown as PoolClient
    approvedFillMocks.stepData.mockReturnValue({ proof: descriptorProof, lease, rootTaskId: proof.rootTaskId, approvals: {} })
    approvedFillMocks.readSettled.mockResolvedValue(proof)
    approvedFillMocks.readLegacy.mockResolvedValue(legacyProof)
    return { client, query, calls,
      run: () => rebindApprovedFillRootForTerminalAdmission(client, owner, {} as never, { userId: lease.userId, xid8: "xid-1" } as never) }
  }

  it("revalidates settled proof and current Root lease before minting the transaction admission", async () => {
    const f = fixture()
    const admission = await f.run()
    await expect(sessionTerminalAdmissionKindFor(admission, f.client, owner)).resolves.toBe("approved_fill")
    expect(f.calls[0]?.args).toEqual([lease.sessionId, lease.userId, lease.turnId, proof.rootTaskId, lease.ownerId, lease.leaseVersion,
      "xid-1", `agent-task-graph-stop:${lease.sessionId}:${lease.turnId}`, true])
    expect(approvedFillMocks.readSettled).toHaveBeenCalledWith(f.client,
      expect.objectContaining({ lease, rootTaskId: proof.rootTaskId, applicationTaskId: proof.applicationTaskId, approvalId: proof.approvalId }))
    expect(f.calls[1]?.sql).toContain('turn."revision"=$12')
    expect(f.calls[1]?.args.at(-1)).toBe(true)
    expect(f.calls[0]?.sql).toContain(`($9::boolean AND session."status"='completed')`)
  })

  it("rejects a pending Stop outbox before reading or rebinding settled proof", async () => {
    const f = fixture({ pendingStop: true })
    await expect(f.run()).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(f.calls[0]?.sql).toContain('NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$8)')
    expect(f.calls[0]?.args.at(-2)).toBe(`agent-task-graph-stop:${lease.sessionId}:${lease.turnId}`)
    expect(approvedFillMocks.readSettled).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })

  it("keeps a completed Session behind the same pending Stop fence", async () => {
    const f = fixture({ pendingStop: true, sessionStatus: "completed" })
    await expect(f.run()).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(approvedFillMocks.readSettled).not.toHaveBeenCalled()
    expect(f.calls[0]?.args.at(-1)).toBe(true)
    expect(f.calls).toHaveLength(1)
  })

  it("allows completed Session only for the settled proof discriminator", async () => {
    const settled = fixture({ sessionStatus: "completed" })
    await expect(settled.run()).resolves.toBeDefined()
    expect(settled.calls[0]?.args.at(-1)).toBe(true)

    const preSubmit = fixture({ sessionStatus: "completed", settled: false })
    await expect(preSubmit.run()).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(preSubmit.calls[0]?.args.at(-1)).toBe(false)
    expect(approvedFillMocks.readLegacy).not.toHaveBeenCalled()
  })

  it.each(["paused", "aborted", "archived", "failed"])("keeps settled completion closed for Session status %s", async sessionStatus => {
    const f = fixture({ sessionStatus })
    await expect(f.run()).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(approvedFillMocks.readSettled).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1)
  })
})
