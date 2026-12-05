import type { Pool } from "pg"
import { APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, applicationSubmissionStopEventId } from "@jobcopilot/shared/application-submission-stop-protocol"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { settleCompletedFillSubmission } from "./application-completed-fill-submit-outcome.js"

const mocks = vi.hoisted(() => ({ fence: vi.fn(), source: vi.fn(), completed: vi.fn(), replayCompleted: vi.fn(), marker: vi.fn(), stages: vi.fn(), selection: vi.fn(), material: vi.fn(), approval: vi.fn(), consume: vi.fn(), consumePreparation: vi.fn(), taskWrite: vi.fn(), jobWrite: vi.fn(), settled: vi.fn(), evidence: vi.fn(), readLedger: vi.fn(), unknownLedger: vi.fn() }))
vi.mock("../queue/application-submit-fence.js", async original => ({ ...await original<typeof import("../queue/application-submit-fence.js")>(), withExactAttemptFence: mocks.fence, recordSubmissionExecutionSettledWithClient: mocks.settled }))
vi.mock("../queue/application-submission-evidence.js", () => ({ recordApplicationSubmissionEvidence: mocks.evidence }))
vi.mock("../queue/application-completed-fill-browser.js", () => ({ consumeCompletedFillBrowserResult: mocks.consume }))
vi.mock("../queue/application-completed-fill-runner.js", () => ({ consumeCompletedFillPreparationFailure: mocks.consumePreparation }))
vi.mock("./application-completed-fill-execution-ledger.js", async original => ({ ...await original<typeof import("./application-completed-fill-execution-ledger.js")>(),
  readCompletedFillExecutionForRecoveryWithClient: mocks.readLedger, markCompletedFillExecutionUnknownWithClient: mocks.unknownLedger }))
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.source }))
vi.mock("./reviewed-application-submit-turn-state.js", () => ({ hasNormallyCompletedApplicationSubmissionTurnWithClient: mocks.completed, hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient: mocks.replayCompleted, hasExpectedApplicationSubmissionStartMarkerWithClient: mocks.marker }))
vi.mock("./application-submission-stop-state.js", () => ({ hasExactApplicationSubmissionDispatchGrantWithClient: mocks.stages }))
vi.mock("./reviewed-application-submit-material.js", async original => ({ ...await original<typeof import("./reviewed-application-submit-material.js")>(), readReviewedApplicationSubmitSelection: mocks.selection, readReviewedApplicationSubmitMaterial: mocks.material }))
vi.mock("../runtime/approval/pg-store.js", () => ({ createPgApprovalStore: () => ({ inspectSubmissionInTransaction: mocks.approval }) }))
vi.mock("./application-task-state.js", async original => ({ ...await original<typeof import("./application-task-state.js")>(), finishApplicationTaskWithClient: mocks.taskWrite }))
vi.mock("./submission-guard.js", async original => ({ ...await original<typeof import("./submission-guard.js")>(), updateJobForSubmissionWithClient: mocks.jobWrite }))

const scope = { userId: "owner", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution" }
const resourceHash = "b".repeat(64), materialHash = "c".repeat(64), answersHash = "d".repeat(64)
const ledger = Object.freeze({ scope: Object.freeze({ ...scope }), ledgerId: "ledger", sourceTurnId: "source", artifactHash: resourceHash,
  generation: 1, dispatchKey: "dispatch", queueLeaseHash: "e".repeat(64) })
const approval = { id: scope.approvalId, type: "submit_application", status: "consumed", scopeHash: scope.constraintHash,
  decidedAt: "2026-01-01T00:00:00.000Z", consumedAt: "2026-01-01T00:00:01.000Z",
  scope: { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.fillTurnId, jobId: scope.jobId,
    toolCallId: `application-submit:${scope.applicationTaskId}`, action: "submit_application", resourceHash, materialHash, answersHash,
    expiresAt: "2099-01-01T00:00:00.000Z" }, payload: { applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, resumeId: "resume", coverLetterId: "letter" } }
const { turnId: _turnId, ...stopScope } = scope
const attemptKey = { ...stopScope, receiptId: scope.approvalId }
const event = (stage: "armed" | "dispatch_granted" | "stop_requested") => ({ id: applicationSubmissionStopEventId(attemptKey, stage),
  actor: stage === "stop_requested" ? "user" : "worker", body: "Application submission Stop protocol state recorded.",
  data: { schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage, ...attemptKey } })

function fixture(boundScope = scope) {
  const task = { status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId,
    error: null as string | null, completedAt: null as Date | null, jobStatus: "saved", workflowState: "submitting", jobAppliedAt: null as Date | null }
  const attempt = { id: "attempt", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash,
    state: "submitted", responseRef: `application:${scope.applicationTaskId}` as string | null, errorCode: null as string | null, artifactHash: resourceHash }
  const data = { tasks: [task], attempts: [attempt], conflict: false, commit: "COMMIT", commitThrows: false,
    extraStarts: [] as Array<{ id: string; data: Record<string, unknown> | null }>,
    protocol: [event("armed"), event("dispatch_granted")], started: true, stoppedEvidence: false, persisted: false, sessionStatus: "running" }
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (sql === "BEGIN" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { command: sql, rows: [] }
    if (sql === "COMMIT") { if (data.commitThrows) throw new Error("private"); return { command: data.commit, rows: [] } }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ status: data.sessionStatus }] }
    if (sql.includes('FROM "agent_turns"')) return { rows: [{ status: "completed", rootTaskId: "root", leaseOwnerId: null,
      leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 1, revision: 1, completedAt: new Date() }] }
    if (sql.includes('FROM "agent_events"')) return { rows: [{ id: `turn:${scope.turnId}:event:turn-completed`, type: "turn.completed",
      actor: "orchestrator", taskId: "root", itemId: "final-item", correlationId: "step", idempotencyKey: `turn:${scope.turnId}:event:turn-completed`,
      payload: { turnId: scope.turnId, taskId: "root", finalItemId: "final-item", usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0 } } }] }
    if (sql.includes('FROM "agent_items"')) return { rows: [{ id: "final-item", stepId: "step" }] }
    if (/SELECT\s+EXISTS/i.test(sql)) return { rows: [{ found: data.conflict }] }
    if (sql.includes('FROM "application_tasks"') && sql.includes('"Job"')) return { rows: data.tasks }
    if (sql.includes('FROM "submission_attempt"')) return { rows: data.attempts }
    if (sql.includes("type'='submission_stop_protocol") || sql.includes("type\"='submission_stop_protocol")) return { rows: data.protocol }
    if (sql.includes("'reviewed_submission_stopped_before_release'")) return { rows: data.stoppedEvidence ? [{ id: "stop" }] : [] }
    if (sql.includes("submission_execution_started") && sql.includes('"id" <> $2')) {
      const identity = ["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "constraintHash", "approvalId", "workerTaskId", "executionId"]
      const rows = data.extraStarts.filter(row => {
        const value = row.data
        return !value || identity.some(key => typeof value[key] !== "string" || !value[key] || String(value[key]).trim() !== value[key])
          || !/^[a-f0-9]{64}$/.test(String(value.constraintHash)) || value.applicationTaskId !== scope.applicationTaskId
          || value.userId !== scope.userId || value.jobId !== scope.jobId || value.approvalId === scope.approvalId
          || value.workerTaskId === scope.workerTaskId || value.executionId === scope.executionId
      })
      return { rows: rows.slice(0, 1) }
    }
    if (sql.includes("submission_execution_started")) return { rows: data.started ? [{ id: `evt_${scope.executionId}`, actor: "worker", body: "Submit execution started", exact: true }] : [] }
    if (sql.includes("submission_execution_settled")) return { rows: data.persisted ? [{ actor: "worker", body: "Submit execution settled", exact: true }] : [] }
    throw new Error("unexpected fixture query")
  })
  const release = vi.fn(), client = { query, release }, connect = vi.fn(async () => client), pool = { connect } as unknown as Pool
  const result = Object.freeze({ state: "acknowledged_and_received" })
  return { data, query, release, client, connect, pool, result, binding: createCompletedFillSubmitReservationBinding(boundScope) }
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.fence.mockImplementation(async (_client, _scope, work) => ({ kind: "current", value: await work() }))
  mocks.source.mockResolvedValue(undefined); mocks.completed.mockResolvedValue(true); mocks.replayCompleted.mockResolvedValue(true); mocks.marker.mockResolvedValue(true)
  mocks.stages.mockResolvedValue(true); mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source" })
  mocks.approval.mockResolvedValue(approval); mocks.material.mockResolvedValue({ artifactHash: resourceHash, reviewedCoverLetter: "approved" })
  mocks.taskWrite.mockResolvedValue(true); mocks.jobWrite.mockResolvedValue(true); mocks.settled.mockResolvedValue(true)
  mocks.readLedger.mockResolvedValue({ state: "granted", identity: ledger, attemptId: "attempt", claimedAtMs: 1, deadlineAtMs: 3_600_001 })
  mocks.unknownLedger.mockResolvedValue(true)
})

function verified(f: ReturnType<typeof fixture>) {
  mocks.consume.mockImplementation((value, binding) => value === f.result && binding === f.binding ? f.result : null)
  return { kind: "browser" as const, result: f.result }
}
describe("completed Fill submission settlement", () => {
  it("rejects an unbranded success without touching the database", async () => {
    const f = fixture(); mocks.consume.mockReturnValue(null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result: { state: "acknowledged_and_received" } })).resolves.toBe("unavailable")
    expect(f.connect).not.toHaveBeenCalled(); expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
  it("requires exact typed submitted response before atomically settling", async () => {
    const f = fixture(); const input = verified(f)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("submitted")
    expect(mocks.consume).toHaveBeenCalledWith(f.result, f.binding, scope)
    expect(mocks.source).toHaveBeenCalledWith(f.client, [scope.userId]); expect(mocks.fence).toHaveBeenCalledWith(f.client, scope, expect.any(Function))
    expect(mocks.source.mock.invocationCallOrder[0]).toBeLessThan(mocks.fence.mock.invocationCallOrder[0]!)
    expect(mocks.completed).toHaveBeenCalledWith(f.client, scope); expect(mocks.replayCompleted).not.toHaveBeenCalled()
    expect(mocks.taskWrite).toHaveBeenCalledOnce(); expect(mocks.jobWrite).toHaveBeenCalledOnce(); expect(mocks.settled).toHaveBeenCalledOnce()
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })
  it("requires the exact committed private grant and attempt before submitting", async () => {
    const f = fixture(); const input = verified(f)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input, ledger)).resolves.toBe("submitted")
    expect(mocks.readLedger).toHaveBeenCalledWith(f.client, expect.objectContaining({ ledgerId: ledger.ledgerId, scope: expect.not.objectContaining({ executionId: scope.executionId }) }))
    expect(mocks.readLedger.mock.invocationCallOrder[0]).toBeLessThan(mocks.jobWrite.mock.invocationCallOrder[0]!)
    expect(mocks.unknownLedger).not.toHaveBeenCalled()
  })
  it.each([
    { state: "unknown", attemptId: "attempt" }, { state: "granted", attemptId: "other-attempt" },
    { state: "granted", attemptId: "attempt", wrongExecution: true }, { state: "granted", attemptId: "attempt", wrongLease: true },
  ] as const)("refuses private success without an exact granted attempt", async fault => {
    const f = fixture(); const input = verified(f)
    mocks.readLedger.mockResolvedValue({ state: fault.state, identity: { ...ledger,
      ...(fault.wrongExecution ? { scope: { ...scope, executionId: "other" } } : {}), ...(fault.wrongLease ? { queueLeaseHash: "f".repeat(64) } : {}) },
      attemptId: fault.attemptId, claimedAtMs: 1, deadlineAtMs: 3_600_001 })
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input, ledger)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
  })
  it("records private uncertainty in the same transaction before changing Task state", async () => {
    const f = fixture(); f.data.attempts[0]!.state = "failed"; f.data.attempts[0]!.responseRef = null
    f.data.attempts[0]!.errorCode = "provider_unavailable"
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result }, ledger)).resolves.toBe("uncertain")
    expect(mocks.unknownLedger).toHaveBeenCalledWith(f.client, ledger)
    expect(mocks.unknownLedger.mock.invocationCallOrder[0]).toBeLessThan(mocks.taskWrite.mock.invocationCallOrder[0]!)
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })
  it("rolls back private Task settlement when the exact ledger refuses unknown", async () => {
    const f = fixture(); f.data.attempts[0]!.state = "failed"; f.data.attempts[0]!.responseRef = null
    f.data.attempts[0]!.errorCode = "provider_unavailable"
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    mocks.unknownLedger.mockResolvedValue(false)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result }, ledger)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
  it("does not report submitted if the original scope drifts during optional evidence projection", async () => {
    const requested = { ...scope }; const f = fixture(requested); const input = verified(f)
    mocks.evidence.mockImplementation(async () => { requested.jobId = "other" })
    await expect(settleCompletedFillSubmission(f.pool, requested, f.binding, input)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("COMMIT")
    expect(mocks.evidence).toHaveBeenCalledOnce()
  })
  it("reports submitted after optional evidence projection when the original scope remains exact", async () => {
    const requested = { ...scope }; const f = fixture(requested); const input = verified(f)
    mocks.evidence.mockResolvedValue(undefined)
    await expect(settleCompletedFillSubmission(f.pool, requested, f.binding, input)).resolves.toBe("submitted")
    expect(mocks.evidence).toHaveBeenCalledOnce()
  })
  it("refuses replay without this process's confirmed settlement", async () => {
    const f = fixture()
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("unavailable")
    expect(f.connect).not.toHaveBeenCalled()
  })
  it("replays a previously confirmed success only after rereading the exact durable settlement", async () => {
    const f = fixture(); const input = verified(f)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("submitted")
    Object.assign(f.data.tasks[0]!, { status: "submitted", checkpoint: "submission_verified", error: null, completedAt: new Date(),
      jobStatus: "applied", workflowState: "submitted", jobAppliedAt: new Date() })
    f.data.persisted = true; f.query.mockClear(); mocks.taskWrite.mockClear(); mocks.jobWrite.mockClear(); mocks.settled.mockClear(); mocks.completed.mockClear()
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("submitted")
    expect(mocks.replayCompleted).toHaveBeenCalledWith(f.client, scope); expect(mocks.completed).not.toHaveBeenCalled()
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
    mocks.replayCompleted.mockResolvedValueOnce(false)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
    f.data.persisted = false
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("unavailable")
  })
  it("replays with the real historical turn reader after the session enters waiting_for_user without a derived wait", async () => {
    const f = fixture(); f.data.attempts[0]!.state = "failed"; f.data.attempts[0]!.responseRef = null; f.data.attempts[0]!.errorCode = "provider_unavailable"
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: true, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    const actual = await vi.importActual<typeof import("./reviewed-application-submit-turn-state.js")>("./reviewed-application-submit-turn-state.js")
    mocks.replayCompleted.mockImplementation(actual.hasNormallyCompletedApplicationSubmissionTurnForReplayWithClient)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("uncertain")
    Object.assign(f.data.tasks[0]!, { status: "waiting_for_user", checkpoint: "submission_uncertain", error: mocks.taskWrite.mock.calls[0]![4] })
    f.data.persisted = true; f.data.sessionStatus = "waiting_for_user"
    f.query.mockClear(); mocks.taskWrite.mockClear(); mocks.jobWrite.mockClear(); mocks.settled.mockClear(); mocks.completed.mockClear()
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("uncertain")
    expect(mocks.completed).not.toHaveBeenCalled(); expect(mocks.taskWrite).not.toHaveBeenCalled()
    expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
    expect(f.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_sessions"'))?.[1]).toEqual([scope.sessionId, scope.userId])
    expect(f.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_turns"'))?.[1]).toEqual([scope.turnId, scope.sessionId, scope.userId])
    expect(f.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_events"'))?.[1]).toEqual([scope.sessionId, scope.turnId])
    expect(f.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_items"'))?.[1]).toEqual(["final-item", scope.sessionId, scope.turnId, "root"])
  })
  it.each(["wrong response", "wrong worker", "missing marker", "stop or grant conflict", "foreign approval", "material mismatch", "duplicate attempt"] as const)("does not report submission for %s", async fault => {
    const f = fixture(); const input = verified(f)
    if (fault === "wrong response") f.data.attempts[0]!.responseRef = "application:other"
    if (fault === "wrong worker") f.data.tasks[0]!.workerTaskId = "other"
    if (fault === "missing marker") mocks.marker.mockResolvedValue(false)
    if (fault === "stop or grant conflict") f.data.protocol.push(event("stop_requested"))
    if (fault === "foreign approval") mocks.approval.mockResolvedValue({ ...approval, id: "other" })
    if (fault === "material mismatch") mocks.material.mockResolvedValue({ artifactHash: "wrong", reviewedCoverLetter: "approved" })
    if (fault === "duplicate attempt") f.data.attempts.push({ ...f.data.attempts[0]! })
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
  })
  it.each(["malformed", "same approval", "same worker", "same execution"] as const)("rejects an extra %s start record", async fault => {
    const f = fixture(); const input = verified(f)
    const other = { ...stopScope, approvalId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" }
    if (fault === "same approval") other.approvalId = scope.approvalId
    if (fault === "same worker") other.workerTaskId = scope.workerTaskId
    if (fault === "same execution") other.executionId = scope.executionId
    f.data.extraStarts.push({ id: "old-start", data: fault === "malformed" ? null : other })
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
  it("ignores a fully identified unrelated earlier start while retaining the scoped conflict predicate", async () => {
    const f = fixture(); const input = verified(f)
    f.data.extraStarts.push({ id: "old-start", data: { ...stopScope, approvalId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" } })
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("submitted")
    const call = f.query.mock.calls.find(([sql]) => sql.includes("submission_execution_started") && sql.includes('"id" <> $2'))
    expect(call?.[0]).toContain('"data"->>\'approvalId\'=$3 OR "data"->>\'workerTaskId\'=$4 OR "data"->>\'executionId\'=$5')
    expect(call?.[1]).toEqual([scope.applicationTaskId, `evt_${scope.executionId}`, scope.approvalId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId])
  })
  it.each(["task", "job", "settlement"] as const)("rolls back if %s cannot be persisted", async fault => {
    const f = fixture(); const input = verified(f)
    if (fault === "task") mocks.taskWrite.mockResolvedValue(false)
    if (fault === "job") mocks.jobWrite.mockResolvedValue(false)
    if (fault === "settlement") mocks.settled.mockResolvedValue(false)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
  })
  it.each(["wrong command", "throw"] as const)("never reports success for unconfirmed COMMIT: %s", async fault => {
    const f = fixture(); const input = verified(f)
    if (fault === "throw") f.data.commitThrows = true; else f.data.commit = "ROLLBACK"
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, input)).resolves.toBe("commit_unknown")
    expect(f.release).toHaveBeenCalledWith(true); expect(mocks.evidence).not.toHaveBeenCalled()
  })
  it("keeps an uncertain result in manual review without marking or resetting the Job", async () => {
    const f = fixture(); f.data.attempts[0]!.state = "failed"; f.data.attempts[0]!.responseRef = null; f.data.attempts[0]!.errorCode = "provider_unavailable"
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("uncertain")
    expect(mocks.taskWrite).toHaveBeenCalledOnce(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
  it("settles a proven post-claim preparation failure as uncertain without browser or submission writes", async () => {
    const f = fixture(); f.data.tasks[0]!.checkpoint = "browser_active"; f.data.attempts = []; f.data.protocol = []; f.data.started = false
    mocks.approval.mockResolvedValue({ ...approval, status: "approved", consumedAt: null })
    const preparation = Object.freeze({ state: "post_claim_unavailable" })
    mocks.consumePreparation.mockImplementation((value, binding) => value === preparation && binding === f.binding)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "preparation", result: preparation })).resolves.toBe("uncertain")
    expect(mocks.consumePreparation).toHaveBeenCalledWith(preparation, f.binding, scope)
    expect(mocks.consume).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
    expect(mocks.taskWrite).toHaveBeenCalledWith(f.client, scope.applicationTaskId, "waiting_for_user", "submission_uncertain", expect.any(String), "submit", scope)
  })
  it("rejects an unproven preparation failure before database access", async () => {
    const f = fixture(); mocks.consumePreparation.mockReturnValue(false)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "preparation", result: { state: "post_claim_unavailable" } })).resolves.toBe("unavailable")
    expect(f.connect).not.toHaveBeenCalled(); expect(mocks.taskWrite).not.toHaveBeenCalled()
  })
  it("records uncertainty before a start marker without creating a Job or settlement write, then replays without writes", async () => {
    const f = fixture(); f.data.tasks[0]!.checkpoint = "browser_active"; f.data.attempts = []; f.data.protocol = []; f.data.started = false
    mocks.approval.mockResolvedValue({ ...approval, status: "approved", consumedAt: null })
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("uncertain")
    expect(mocks.marker).toHaveBeenCalledWith(f.client, scope, "marker")
    expect(mocks.taskWrite).toHaveBeenCalledWith(f.client, scope.applicationTaskId, "waiting_for_user", "submission_uncertain", expect.any(String), "submit", scope)
    expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
    Object.assign(f.data.tasks[0]!, { status: "waiting_for_user", checkpoint: "submission_uncertain", error: mocks.taskWrite.mock.calls[0]![4] })
    mocks.taskWrite.mockClear(); f.query.mockClear()
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "replay" })).resolves.toBe("uncertain")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
  })
  it.each(["unexpected marker", "attempt exists", "stop record", "already stopped"] as const)("fails closed on pre-marker uncertainty with %s", async fault => {
    const f = fixture(); f.data.tasks[0]!.checkpoint = "browser_active"; f.data.attempts = []; f.data.protocol = []; f.data.started = false
    mocks.approval.mockResolvedValue({ ...approval, status: "approved", consumedAt: null })
    if (fault === "unexpected marker") mocks.marker.mockResolvedValue(false)
    if (fault === "attempt exists") f.data.attempts.push({ id: "other", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId,
      constraintHash: scope.constraintHash, artifactHash: resourceHash, state: "reserved", responseRef: null, errorCode: null })
    if (fault === "stop record") f.data.protocol.push(event("stop_requested"))
    if (fault === "already stopped") f.data.tasks[0]!.status = "cancelled"
    const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled(); expect(mocks.settled).not.toHaveBeenCalled()
  })
  it("does not reinterpret a stopped result as uncertain or submitted", async () => {
    const f = fixture(); const result = Object.freeze({ state: "stopped" })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
  it("does not downgrade an already submitted attempt on an uncertain result", async () => {
    const f = fixture(); const result = Object.freeze({ state: "uncertain", dispatchAcknowledged: true, receiptVerified: false })
    mocks.consume.mockImplementation((value, binding) => value === result && binding === f.binding ? result : null)
    await expect(settleCompletedFillSubmission(f.pool, scope, f.binding, { kind: "browser", result })).resolves.toBe("unavailable")
    expect(mocks.taskWrite).not.toHaveBeenCalled(); expect(mocks.jobWrite).not.toHaveBeenCalled()
  })
})
