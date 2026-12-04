import { afterEach, describe, expect, it, vi } from "vitest"

import { assertSessionTerminalAdmission, assertSessionWorkAdmission, OPEN_SESSION, RUNNABLE_SESSION, SESSION_WORK_ADMISSION, SessionPauseRequestedError, isSessionPauseRequestedError, rebindSettledApprovedFillRootForTerminalAdmission, revokeSessionTerminalAdmissionsForClient, sessionTerminalAdmissionKindFor } from "./session-gate.js"

const activeAdmission = vi.hoisted(() => ({ has: vi.fn(), check: vi.fn(), data: vi.fn() }))
vi.mock("./turns/active-reviewed-fill-terminal-admission.js", () => ({
  hasActiveReviewedFillTerminalAdmission: activeAdmission.has,
  assertActiveReviewedFillTerminalAdmission: activeAdmission.check,
}))
vi.mock("./turns/settled-approved-fill-terminal-admission.js", () => ({
  settledApprovedFillTerminalAdmissionData: activeAdmission.data,
  matchesSettledApprovedFillTerminalNomination: vi.fn(),
}))

describe("Worker session gates", () => {
  it("keeps runnable work fenced to open sessions", () => {
    expect(OPEN_SESSION).toBe(`session."status" NOT IN ('aborted', 'archived')`)
    expect(RUNNABLE_SESSION).toBe(OPEN_SESSION)
    expect(RUNNABLE_SESSION).toContain(OPEN_SESSION)
  })

  it("keeps admission separate and fences only an unresumed pause request", () => {
    expect(SESSION_WORK_ADMISSION).toContain(OPEN_SESSION)
    expect(SESSION_WORK_ADMISSION).toContain(`session."status" = 'running'`)
    expect(SESSION_WORK_ADMISSION).not.toContain("'completed'")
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

describe("settled Fill active terminal admission", () => {
  const started = new Date("2026-01-01T00:00:00.000Z"), expires = new Date("2026-01-01T00:01:00.000Z")
  const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "owner-1", leaseVersion: 4,
    leaseStartedAt: started, leaseExpiresAt: expires }
  const owner = { kind: "turn" as const, ...lease, taskId: "root-1", rootTaskId: "root-1" }
  const lock = { userId: "user-1", xid8: "123" } as never
  const descriptor = {} as never

  afterEach(() => { vi.restoreAllMocks(); activeAdmission.has.mockReset(); activeAdmission.check.mockReset(); activeAdmission.data.mockReset() })

  function fakeDescriptor() {
    activeAdmission.data.mockReturnValue({
      nomination: {}, lease, rootTaskId: "root-1",
    })
  }

  it("returns the original transaction-bound admission only after active revalidation", async () => {
    fakeDescriptor()
    activeAdmission.has.mockReturnValue(true)
    activeAdmission.check.mockImplementation(async (_client, _owner, _descriptor, _lock, mint: () => unknown) => mint())
    const query = vi.fn(async () => ({ rows: [{ xid8: "123", userId: "user-1" }] }))
    const client = { query } as never
    const admission = await rebindSettledApprovedFillRootForTerminalAdmission(client, owner, descriptor, lock)
    expect(activeAdmission.check).toHaveBeenCalledOnce()
    expect(activeAdmission.check).toHaveBeenCalledWith(client, owner, descriptor, lock, expect.any(Function))
    expect(query).not.toHaveBeenCalled()
    await expect(sessionTerminalAdmissionKindFor(admission, client, owner)).resolves.toBe("approved_fill")
    await expect(sessionTerminalAdmissionKindFor(admission, { query } as never, owner)).rejects.toThrow("session_terminal_admission_mismatch")
    query.mockResolvedValueOnce({ rows: [{ xid8: "124", userId: "user-1" }] })
    await expect(sessionTerminalAdmissionKindFor(admission, client, owner)).rejects.toThrow("session_terminal_admission_mismatch")
    revokeSessionTerminalAdmissionsForClient(client)
    await expect(sessionTerminalAdmissionKindFor(admission, client, owner)).rejects.toThrow("session_terminal_admission_mismatch")
  })

  it("does not fall back to parked admission when an attached active proof is revoked", async () => {
    fakeDescriptor()
    activeAdmission.has.mockReturnValue(true)
    activeAdmission.check.mockRejectedValue(new Error("active_admission_unavailable"))
    const query = vi.fn(async () => ({ rows: [] }))
    await expect(rebindSettledApprovedFillRootForTerminalAdmission({ query } as never, owner, descriptor, lock))
      .rejects.toThrow("active_admission_unavailable")
    expect(query).not.toHaveBeenCalled()
  })

  it("continues through the original parked gate when no active proof was attached", async () => {
    fakeDescriptor()
    activeAdmission.has.mockReturnValue(false)
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [] }))
    await expect(rebindSettledApprovedFillRootForTerminalAdmission({ query } as never, owner, descriptor, lock))
      .rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(activeAdmission.check).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledOnce()
    expect(query.mock.calls[0]?.[0]).toContain(`root."status" IN ('waiting','waiting_for_user')`)
  })
})
