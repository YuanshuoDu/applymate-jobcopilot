import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { settleCompletedFillStop } from "./application-completed-fill-stop-outcome.js"

const mocks = vi.hoisted(() => ({ fence: vi.fn(), source: vi.fn(), completed: vi.fn(), marker: vi.fn(), stages: vi.fn(), selection: vi.fn(), material: vi.fn(), approval: vi.fn(), ledgerStop: vi.fn() }))
vi.mock("../queue/application-submit-fence.js", () => ({ withExactAttemptFence: mocks.fence }))
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.source }))
vi.mock("./reviewed-application-submit-turn-state.js", () => ({ hasNormallyCompletedApplicationSubmissionTurnWithClient: mocks.completed, hasExpectedApplicationSubmissionStartMarkerWithClient: mocks.marker }))
vi.mock("./application-submission-stop-state.js", () => ({ hasExactApplicationSubmissionStopBeforeGrantWithClient: mocks.stages }))
vi.mock("./reviewed-application-submit-material.js", async original => ({ ...await original<typeof import("./reviewed-application-submit-material.js")>(), readReviewedApplicationSubmitSelection: mocks.selection, readReviewedApplicationSubmitMaterial: mocks.material }))
vi.mock("../runtime/approval/pg-store.js", () => ({ createPgApprovalStore: () => ({ inspectSubmissionInTransaction: mocks.approval }) }))
vi.mock("./application-completed-fill-execution-ledger.js", () => ({ markCompletedFillExecutionStoppedWithClient: mocks.ledgerStop }))

const scope = { userId: "owner", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution" }
const resourceHash = "b".repeat(64), materialHash = "c".repeat(64), answersHash = "d".repeat(64)
const approval = { id: scope.approvalId, type: "submit_application", status: "consumed", scopeHash: scope.constraintHash,
  decidedAt: "2026-01-01T00:00:00.000Z", consumedAt: "2026-01-01T00:00:01.000Z",
  scope: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId, jobId: scope.jobId,
    toolCallId: `application-submit:${scope.applicationTaskId}`, action: "submit_application", resourceHash, materialHash, answersHash,
    expiresAt: "2099-01-01T00:00:00.000Z" }, payload: { applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, resumeId: "resume", coverLetterId: "letter" } }

function fixture() {
  const task = { status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId,
    error: null as string | null, completedAt: null as Date | null, jobStatus: "saved", workflowState: "submitting", jobAppliedAt: null }
  const attempt = { id: "attempt", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash,
    state: "reserved", responseRef: null as string | null, errorCode: null as string | null, artifactHash: resourceHash }
  const data = { tasks: [task], attempts: [attempt], conflict: false, attemptRows: 1, taskRows: 1, jobRows: 1, commit: "COMMIT", commitThrows: false }
  let snapshot: { tasks: typeof data.tasks; attempts: typeof data.attempts } | undefined
  const rollback = () => { if (snapshot) { data.tasks = snapshot.tasks; data.attempts = snapshot.attempts; snapshot = undefined } }
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (sql === "BEGIN") { snapshot = structuredClone({ tasks: data.tasks, attempts: data.attempts }); return { command: sql, rows: [] } }
    if (sql === "ROLLBACK") { rollback(); return { command: sql, rows: [] } }
    if (sql.startsWith("SELECT set_config")) return { command: sql, rows: [] }
    if (sql === "COMMIT") { if (data.commitThrows) throw new Error("private"); if (data.commit === "ROLLBACK") rollback(); else snapshot = undefined; return { command: data.commit, rows: [] } }
    if (/SELECT\s+EXISTS/i.test(sql)) return { rows: [{ found: data.conflict }] }
    if (sql.includes('FROM "application_tasks"') && sql.includes('"Job"')) return { rows: data.tasks }
    if (sql.includes('FROM "submission_attempt"')) return { rows: data.attempts }
    if (/UPDATE\s+"?submission_attempt"?/i.test(sql)) {
      if (data.attemptRows) Object.assign(data.attempts[0]!, { state: "failed", errorCode: "user_stopped_before_release" })
      return { rowCount: data.attemptRows, rows: data.attemptRows ? [{ id: attempt.id }] : [] }
    }
    if (/UPDATE\s+"?application_tasks"?/i.test(sql)) {
      if (data.taskRows) Object.assign(data.tasks[0]!, { status: "failed", checkpoint: "turn_stopped_before_submit", error: "Application submission was stopped before the request was released.", completedAt: new Date() })
      return { rowCount: data.taskRows, rows: data.taskRows ? [{ id: scope.applicationTaskId }] : [] }
    }
    if (/UPDATE\s+"Job"/i.test(sql)) {
      if (data.jobRows) data.tasks[0]!.workflowState = "ready_to_apply"
      return { rowCount: data.jobRows, rows: data.jobRows ? [{ id: scope.jobId }] : [] }
    }
    throw new Error("unexpected fixture query")
  })
  const release = vi.fn(), client = { query, release }, connect = vi.fn(async () => client), pool = { connect } as unknown as Pool
  return { data, query, release, client, connect, pool, binding: createCompletedFillSubmitReservationBinding(scope) }
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.fence.mockImplementation(async (_client, _scope, work) => ({ kind: "current", value: await work() }))
  mocks.source.mockResolvedValue(undefined); mocks.completed.mockResolvedValue(true); mocks.marker.mockResolvedValue(true)
  mocks.stages.mockResolvedValue(true); mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source" })
  mocks.approval.mockResolvedValue(approval); mocks.material.mockResolvedValue({ artifactHash: resourceHash, reviewedCoverLetter: "approved" })
  mocks.ledgerStop.mockResolvedValue(true)
})

describe("completed Fill exact Stop settlement", () => {
  const ledger = { scope, ledgerId: "ledger", sourceTurnId: "source", artifactHash: resourceHash,
    generation: 1, dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64) }
  it("closes the reserved attempt and private ledger on the same client before Task and Job", async () => {
    const f = fixture()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding, ledger)).resolves.toBe("stopped")
    expect(mocks.ledgerStop).toHaveBeenCalledOnce()
    expect(mocks.ledgerStop.mock.calls[0]?.[0]).toBe(f.client)
    expect(mocks.ledgerStop.mock.calls[0]?.[2]).toBe("attempt")
    expect(mocks.ledgerStop.mock.calls[0]?.[3]).toBe("fresh")
    const attempt = f.query.mock.calls.findIndex(([sql]) => /UPDATE\s+"?submission_attempt"?/i.test(sql))
    const task = f.query.mock.calls.findIndex(([sql]) => /UPDATE\s+"?application_tasks"?/i.test(sql))
    expect(f.query.mock.invocationCallOrder[attempt]).toBeLessThan(mocks.ledgerStop.mock.invocationCallOrder[0]!)
    expect(mocks.ledgerStop.mock.invocationCallOrder[0]).toBeLessThan(f.query.mock.invocationCallOrder[task]!)
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })
  it("rolls back the attempt and does not change Task or Job if the private ledger refuses Stop", async () => {
    const f = fixture(); mocks.ledgerStop.mockResolvedValue(false)
    await expect(settleCompletedFillStop(f.pool, scope, f.binding, ledger)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(f.data.attempts[0]).toMatchObject({ state: "reserved", errorCode: null })
    expect(f.data.tasks[0]).toMatchObject({ status: "filling", workflowState: "submitting" })
  })
  it("checks the exact ledger again on Stop replay without mutating Task or attempt", async () => {
    const f = fixture()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding, ledger)).resolves.toBe("stopped")
    f.query.mockClear(); mocks.ledgerStop.mockClear()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding, ledger)).resolves.toBe("stopped")
    expect(mocks.ledgerStop).toHaveBeenCalledOnce()
    expect(mocks.ledgerStop.mock.calls[0]?.[3]).toBe("replay")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it("closes the reserved attempt and both original rows in the same transaction", async () => {
    const f = fixture()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("stopped")
    expect(mocks.source).toHaveBeenCalledWith(f.client, [scope.userId]); expect(mocks.fence).toHaveBeenCalledWith(f.client, scope, expect.any(Function))
    expect(mocks.source.mock.invocationCallOrder[0]).toBeLessThan(mocks.fence.mock.invocationCallOrder[0]!)
    expect(mocks.completed).toHaveBeenCalledWith(f.client, scope); expect(mocks.marker).toHaveBeenCalledWith(f.client, scope, "boundary")
    expect(mocks.stages).toHaveBeenCalledWith(f.client, scope)
    const sql = f.query.mock.calls.map(([text]) => text)
    const attemptRead = sql.findIndex(text => text.includes('FROM "submission_attempt"'))
    expect(attemptRead).toBeGreaterThan(-1)
    expect(f.query.mock.invocationCallOrder[attemptRead]).toBeLessThan(mocks.approval.mock.invocationCallOrder[0]!)
    expect(sql.filter(text => /^UPDATE/i.test(text))).toHaveLength(3)
    const attemptUpdate = sql.findIndex(text => /UPDATE\s+"?submission_attempt"?/i.test(text))
    expect(attemptUpdate).toBeGreaterThan(attemptRead)
    expect(f.query.mock.calls[attemptUpdate]?.[1]).toEqual(["attempt", scope.userId, scope.jobId, scope.approvalId, scope.constraintHash, resourceHash])
    expect(f.data.attempts[0]).toMatchObject({ state: "failed", errorCode: "user_stopped_before_release" })
    expect(sql.find(text => /UPDATE\s+"?application_tasks"?/i.test(text))).toContain("turn_stopped_before_submit")
    expect(sql.find(text => /UPDATE\s+"Job"/i.test(text))).toContain("ready_to_apply")
    expect(f.query.mock.calls.find(([text]) => /UPDATE\s+"?application_tasks"?/i.test(text))?.[1]).toEqual([
      scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId, scope.workerTaskId,
      "Application submission was stopped before the request was released.",
    ])
    expect(f.query.mock.calls.find(([text]) => /UPDATE\s+"Job"/i.test(text))?.[1]).toEqual([scope.jobId, scope.userId])
    expect(sql.at(-1)).toBe("COMMIT")
  })
  it("replays only the matching terminal pair and existing proof without writing", async () => {
    const f = fixture(); Object.assign(f.data.tasks[0]!, { status: "failed", checkpoint: "turn_stopped_before_submit", workflowState: "ready_to_apply", error: "Application submission was stopped before the request was released.", completedAt: new Date() })
    Object.assign(f.data.attempts[0]!, { state: "failed", errorCode: "user_stopped_before_release" })
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("stopped")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it("replays the exact result produced by the first settlement without another write", async () => {
    const f = fixture()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("stopped")
    f.query.mockClear()
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("stopped")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it("replays an already settled Stop after approval expiry without authorizing a fresh write", async () => {
    const expired = { ...approval, scope: { ...approval.scope, expiresAt: "2027-01-01T00:00:00.000Z" } }
    vi.useFakeTimers(); vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"))
    try {
      mocks.approval.mockResolvedValue(expired)
      const replay = fixture(); Object.assign(replay.data.tasks[0]!, { status: "failed", checkpoint: "turn_stopped_before_submit", workflowState: "ready_to_apply", error: "Application submission was stopped before the request was released.", completedAt: new Date("2026-01-02T00:00:00.000Z") })
      Object.assign(replay.data.attempts[0]!, { state: "failed", errorCode: "user_stopped_before_release" })
      await expect(settleCompletedFillStop(replay.pool, scope, replay.binding)).resolves.toBe("stopped")
      const fresh = fixture(); await expect(settleCompletedFillStop(fresh.pool, scope, fresh.binding)).resolves.toBe("unavailable")
      expect(fresh.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it.each(["userId", "sessionId", "fillTurnId", "turnId", "workerTaskId", "executionId"] as const)("rejects a foreign %s with no database access", async field => {
    const f = fixture()
    await expect(settleCompletedFillStop(f.pool, { ...scope, [field]: "foreign" }, f.binding)).resolves.toBe("unavailable")
    expect(f.query).not.toHaveBeenCalled()
  })
  it("rejects duplicate matching attempts and submitted responses", async () => {
    const f = fixture(); f.data.attempts.push({ ...f.data.attempts[0]! })
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("unavailable")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it("scopes conflicting evidence and treats malformed identities as ambiguous", async () => {
    const f = fixture(); await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("stopped")
    const query = f.query.mock.calls.find(([sql]) => sql.includes("submission_evidence_recorded"))!
    for (const key of ["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "constraintHash", "approvalId", "workerTaskId", "executionId"]) {
      expect(query[0]).toContain(`jsonb_typeof("data"->'${key}') IS DISTINCT FROM 'string'`)
      expect(query[0]).toContain(`"data"->>'${key}' ~ '^[[:space:]]|[[:space:]]$'`)
    }
    expect(query[1]).toEqual([scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  })
  it.each(["binding", "completion", "marker", "stages", "selection", "approval", "material", "attempt", "task", "conflict"] as const)("rejects missing or conflicting %s before either write", async fault => {
    const f = fixture(); let binding = f.binding
    if (fault === "binding") binding = {} as never
    if (fault === "completion") mocks.completed.mockResolvedValue(false)
    if (fault === "marker") mocks.marker.mockResolvedValue(false)
    if (fault === "stages") mocks.stages.mockResolvedValue(false)
    if (fault === "selection") mocks.selection.mockResolvedValue({ kind: "invalid" })
    if (fault === "approval") mocks.approval.mockResolvedValue({ ...approval, status: "approved" })
    if (fault === "material") mocks.material.mockResolvedValue({ artifactHash: "wrong" })
    if (fault === "attempt") f.data.attempts[0]!.responseRef = "submitted"
    if (fault === "task") f.data.tasks[0]!.workerTaskId = "other"
    if (fault === "conflict") f.data.conflict = true
    await expect(settleCompletedFillStop(f.pool, scope, binding)).resolves.toBe("unavailable")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it.each(["attempt", "task", "job"] as const)("rolls back when the %s CAS does not update exactly one row", async failed => {
    const f = fixture(); if (failed === "attempt") f.data.attemptRows = 0; else if (failed === "task") f.data.taskRows = 0; else f.data.jobRows = 0
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(f.data.attempts[0]).toMatchObject({ state: "reserved", errorCode: null })
    expect(f.data.tasks[0]).toMatchObject({ status: "filling", workflowState: "submitting" })
  })
  it.each(["reserved_replay", "different_failure", "already_failed_fresh"] as const)("rejects inconsistent attempt state: %s", async variant => {
    const f = fixture()
    if (variant !== "already_failed_fresh") Object.assign(f.data.tasks[0]!, { status: "failed", checkpoint: "turn_stopped_before_submit", workflowState: "ready_to_apply", error: "Application submission was stopped before the request was released.", completedAt: new Date() })
    if (variant !== "reserved_replay") Object.assign(f.data.attempts[0]!, { state: "failed", errorCode: "other_failure" })
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("unavailable")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false)
  })
  it("rejects scope drift while the database connection is pending", async () => {
    const f = fixture(); const requested = { ...scope }; let enter!: () => void; let release!: () => void
    const reached = new Promise<void>(resolve => { enter = resolve }); const pending = new Promise<void>(resolve => { release = resolve })
    f.connect.mockImplementationOnce(async () => { enter(); await pending; return f.client })
    const work = settleCompletedFillStop(f.pool, requested, f.binding); await reached; requested.executionId = "other"; release()
    await expect(work).resolves.toBe("unavailable")
    expect(f.query.mock.calls.some(([sql]) => /^UPDATE/i.test(sql))).toBe(false); expect(mocks.approval).not.toHaveBeenCalled()
  })
  it("rolls back if scope drifts after the task CAS and before the Job write", async () => {
    const f = fixture(); const requested = { ...scope }; const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => {
      const result = await original(sql)
      if (/UPDATE\s+"?application_tasks"?/i.test(sql)) requested.executionId = "other"
      return result
    })
    await expect(settleCompletedFillStop(f.pool, requested, f.binding)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK")
    expect(f.query.mock.calls.some(([sql]) => /UPDATE\s+"Job"/i.test(sql))).toBe(false)
  })
  it("does not report success for a changed caller scope after a confirmed commit", async () => {
    const f = fixture(); const requested = { ...scope }; const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => {
      const result = await original(sql)
      if (sql === "COMMIT") requested.executionId = "other"
      return result
    })
    await expect(settleCompletedFillStop(f.pool, requested, f.binding)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("COMMIT"); expect(f.release).not.toHaveBeenCalledWith(true)
  })
  it.each(["wrong command", "throw"] as const)("keeps commit outcome unknown and discards the connection on %s", async fault => {
    const f = fixture(); if (fault === "throw") f.data.commitThrows = true; else f.data.commit = "ROLLBACK"
    await expect(settleCompletedFillStop(f.pool, scope, f.binding)).resolves.toBe("commit_unknown")
    expect(f.release).toHaveBeenCalledWith(true)
  })
})
