import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { redactAgentEvent } from "@jobcopilot/shared"
import type { PoolClient } from "pg"
import { recordReviewedApplicationSubmitStop, settleReviewedApplicationSubmitStop } from "./reviewed-application-submit-stop.js"

const settlementMocks = vi.hoisted(() => ({
  fence: vi.fn(), sourceFence: vi.fn(), selection: vi.fn(), evidence: vi.fn(), material: vi.fn(),
}))
vi.mock("../queue/application-submit-fence.js", () => ({ withExactAttemptFence: settlementMocks.fence }))
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence: settlementMocks.sourceFence }))
vi.mock("./reviewed-application-submit-material.js", () => ({
  readReviewedApplicationSubmitSelection: settlementMocks.selection,
  hasReviewedSubmissionEvidence: settlementMocks.evidence,
  readReviewedApplicationSubmitMaterial: settlementMocks.material,
}))

const scope = {
  userId: "user_1", sessionId: "session_1", turnId: "turn_1", fillTurnId: "turn_1", applicationTaskId: "task_1",
  jobId: "job_1", approvalId: "approval_1", constraintHash: "a".repeat(64), workerTaskId: "worker_1", executionId: "execution_1",
}
const itemId = "12345678-1234-4234-8234-123456789abc"
const inputId = "abcdef12-1234-4234-8234-123456789abc"
const routing = { sessionId: scope.sessionId, turnId: scope.turnId, itemId, taskId: null, actor: "user",
  correlationId: scope.turnId, causationId: null, outboxTopic: "agent.session.event" }
function witness() {
  const eventPayload = redactAgentEvent({ type: "input.accepted", body: "", routing, data: {
    inputId, clientMessageId: "contact@example.test", delivery: "steer", source: "user", disposition: "interrupted",
  } }).data
  const interruptedPayload = redactAgentEvent({ type: "turn.interrupted", body: "",
    routing: { ...routing, itemId: null, actor: "orchestrator" }, data: { turnId: scope.turnId, reason: "command_interrupt" } }).data
  return {
    inputId, inputUserId: scope.userId, inputSessionId: scope.sessionId, inputTurnId: scope.turnId,
    clientMessageId: "contact@example.test", delivery: "steer", acceptedSequence: "12", eventId: "event_accepted",
    eventItemId: itemId, eventSequence: "12", eventActor: "user", eventTaskId: null, eventCorrelationId: scope.turnId,
    eventCausationId: null, eventKey: "agent-command:contact@example.test", eventPayload,
    interruptedId: "event_stopped", interruptedSequence: "13", interruptedActor: "orchestrator", interruptedItemId: null,
    interruptedTaskId: null, interruptedCorrelationId: scope.turnId, interruptedCausationId: null,
    interruptedKey: "agent-command:contact@example.test:turn-interrupted", interruptedPayload,
  }
}
function fixture(rows: unknown[] = [witness()], rowCount = 1) {
  const query = vi.fn().mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: [{ id: "attempt_1" }] })
    .mockResolvedValueOnce({ rows: rowCount ? [{ id: "event" }] : [], rowCount })
  return { query, client: { query } as unknown as PoolClient }
}

describe("reviewed submission stop proof", () => {
  it("records the exact user Stop with production-redacted payloads, once", async () => {
    const test = fixture()
    expect(witness().eventPayload).toMatchObject({ clientMessageId: "[REDACTED_EMAIL]", inputId, source: "user" })
    expect(witness().interruptedPayload).toEqual({ turnId: "[REDACTED]", reason: "command_interrupt" })
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(true)
    const [readSql, readParams] = test.query.mock.calls[0]!
    expect(readSql).toContain(`turn."status"='interrupted'`)
    expect(readParams).toEqual([scope.userId, scope.sessionId, scope.fillTurnId])
    const [insertSql, values] = test.query.mock.calls[2]!
    expect(insertSql).toContain("submission_execution_settled")
    expect(insertSql).toContain("submission_evidence_recorded")
    expect(insertSql).toContain(`"data"->>'approvalId' IS NULL`)
    expect(values.slice(3)).toEqual([scope.approvalId, scope.workerTaskId, scope.executionId])
    expect(JSON.parse(values[2])).toEqual({ schemaVersion: "agent-harness.reviewed-submission-stop.v1", outcome: "never_granted",
      userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
      jobId: scope.jobId, approvalId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
      executionId: scope.executionId, sourceTurnId: "source_1", attemptId: "attempt_1", stopInputId: inputId,
      stopAcceptedEventId: "event_accepted", stopInterruptedEventId: "event_stopped" })
  })
  it.each([
    ["foreign owner", { inputUserId: "other" }], ["foreign Session", { inputSessionId: "other" }],
    ["foreign Turn", { inputTurnId: "other" }], ["automation", { eventActor: "system" }],
    ["wrong accepted sequence", { acceptedSequence: "11" }], ["wrong Stop sequence", { interruptedSequence: "12" }],
    ["wrong command", { interruptedKey: "other" }], ["wrong event task", { eventTaskId: "other" }],
    ["additional payload", { interruptedPayload: { turnId: "[REDACTED]", reason: "command_interrupt", extra: true } }],
    ["unredacted false identity", { interruptedPayload: { turnId: "other", reason: "command_interrupt" } }],
  ])("fails closed for %s", async (_name, change) => {
    const test = fixture([{ ...witness(), ...change }])
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledOnce()
  })
  it.each([["missing", []], ["ambiguous", [witness(), witness()]]] as const)("refuses %s Stop witnesses", async (_name, rows) => {
    const test = fixture([...rows])
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledOnce()
  })
  it("rejects an existing receipt or conflicting terminal result", async () => {
    const test = fixture([witness()], 0)
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
  })
  it.each([{ attempts: [] }, { attempts: [{ id: "attempt_1" }, { id: "attempt_2" }] }])("does not write without one exact reservation", async ({ attempts }) => {
    const test = fixture(); test.query.mockReset().mockResolvedValueOnce({ rows: [witness()] }).mockResolvedValueOnce({ rows: attempts })
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).resolves.toBe(false)
    expect(test.query).toHaveBeenCalledTimes(2)
  })
  it("propagates database failures and rejects a foreign Fill before reading", async () => {
    const test = fixture()
    await expect(recordReviewedApplicationSubmitStop(test.client, { ...scope, fillTurnId: "foreign" }, "source_1")).resolves.toBe(false)
    expect(test.query).not.toHaveBeenCalled()
    test.query.mockReset().mockRejectedValueOnce(new Error("unavailable"))
    await expect(recordReviewedApplicationSubmitStop(test.client, scope, "source_1")).rejects.toThrow("unavailable")
  })
})

function settlementFixture() {
  const identity = { userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId,
    applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, approvalId: scope.approvalId, constraintHash: scope.constraintHash }
  const start = { ...identity, workerTaskId: scope.workerTaskId, executionId: scope.executionId }
  const stop = { ...start, schemaVersion: "agent-harness.reviewed-submission-stop.v1", outcome: "never_granted",
    sourceTurnId: "source_1", attemptId: "attempt_1", stopInputId: inputId, stopAcceptedEventId: "event_accepted", stopInterruptedEventId: "event_stopped" }
  const data = {
    tasks: [{ status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId,
      jobStatus: "saved", jobAppliedAt: null, workflowState: "submitting" }],
    facts: [{ id: "start_event", type: "submission_execution_started", actor: "worker", data: start },
      { id: "stop_event", type: "reviewed_submission_stopped_before_release", actor: "worker", data: stop }],
    saved: [] as Array<{ id: string; type: string; actor: string; data: Record<string, unknown> }>, stopCandidates: [] as unknown[],
    witnesses: [witness()],
    reservations: [{ attemptId: "attempt_1", state: "reserved", errorCode: null, responseRef: null, artifactHash: "hash_1", resourceHash: "hash_1",
      materialHash: "material_1", answersHash: "answers_1", payload: {}, decidedAt: new Date("2999-01-01T00:00:00Z"),
      consumedAt: new Date("2999-01-01T00:01:00Z"), expiresAt: new Date("2999-01-01T00:02:00Z") }],
    commit: "COMMIT", updateRows: 1,
  }
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (sql === "BEGIN" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { rows: [] }
    if (sql === "COMMIT") return { command: data.commit, rows: [] }
    if (sql.includes('FROM "application_tasks" app')) return { rows: data.tasks }
    if (sql.includes(`"type"='reviewed_submission_stop_settled'`)) return { rows: data.saved }
    if (sql.startsWith('SELECT 1 FROM "application_task_events"')) return { rows: data.stopCandidates }
    if (sql.includes('FROM "application_task_events"')) return { rows: data.facts }
    if (sql.includes('FROM "agent_inputs" input')) return { rows: data.witnesses }
    if (sql.includes('FROM "submission_attempt" attempt')) return { rows: data.reservations }
    if (sql.startsWith("UPDATE ")) return { rows: data.updateRows ? [{ id: "updated" }] : [], rowCount: data.updateRows }
    if (sql.startsWith('INSERT INTO "application_task_events"')) return { rows: [{ id: "settled_event" }], rowCount: 1 }
    throw new Error("unexpected SQL")
  })
  const release = vi.fn(), client = { query, release }, pool = { connect: vi.fn(async () => client) }
  return { identity, start, stop, data, query, release, client, pool }
}

function setTimelyExpiredApproval(test: ReturnType<typeof settlementFixture>): void {
  const expiresAt = Date.now() - 1_000
  const consumedAt = expiresAt - 1_000
  test.data.reservations[0] = { ...test.data.reservations[0]!,
    decidedAt: new Date(consumedAt - 1_000), consumedAt: new Date(consumedAt), expiresAt: new Date(expiresAt) } as never
}
function setConsumedAtExpiredDeadline(test: ReturnType<typeof settlementFixture>): void {
  const expiresAt = Date.now() - 1_000
  test.data.reservations[0] = { ...test.data.reservations[0]!,
    decidedAt: new Date(expiresAt - 1_000), consumedAt: new Date(expiresAt), expiresAt: new Date(expiresAt) } as never
}

describe("reviewed Stop settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    settlementMocks.fence.mockImplementation(async (_client, _identity, run) => ({ kind: "current", value: await run() }))
    settlementMocks.sourceFence.mockResolvedValue(undefined)
    settlementMocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source_1" })
    settlementMocks.evidence.mockResolvedValue(false)
    settlementMocks.material.mockResolvedValue({ artifactHash: "hash_1" })
  })
  it("settles exact owned Stop under both fences and commits all three CAS writes", async () => {
    const test = settlementFixture(), verifyDelivery = vi.fn(async () => true)
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId,
      { executionId: scope.executionId, verifyDelivery })).resolves.toBe("stopped")
    expect(settlementMocks.sourceFence).toHaveBeenCalledWith(test.client, [scope.userId])
    expect(settlementMocks.fence).toHaveBeenCalledWith(test.client, test.identity, expect.any(Function))
    expect(settlementMocks.material).toHaveBeenCalledWith(expect.objectContaining({ client: test.client, identity: test.identity,
      sourceTurnId: "source_1", currentSource: true }))
    expect(verifyDelivery).toHaveBeenCalledWith(test.client)
    const sql = test.query.mock.calls.map(([text]) => text)
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining('FROM "application_tasks" app'),
      [scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId])
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining('FROM "submission_attempt" attempt'),
      [scope.approvalId, scope.userId, scope.jobId, scope.constraintHash, scope.sessionId, scope.fillTurnId, scope.applicationTaskId])
    const reservationSql = sql.find(text => text.includes('FROM "submission_attempt" attempt'))
    expect(reservationSql).toContain(`approval."status"='consumed'`)
    expect(reservationSql).toContain('approval."decidedAt" <= approval."consumedAt"')
    expect(reservationSql).toContain('approval."consumedAt" <= approval."expiresAt"')
    expect(reservationSql).toContain('approval."expiresAt"')
    expect(reservationSql).not.toContain('expiresAt" > clock_timestamp()')
    expect(reservationSql).toContain('FOR UPDATE OF attempt, approval')
    expect(sql.filter(text => text.startsWith("UPDATE "))).toHaveLength(3)
    expect(sql.at(-1)).toBe("COMMIT")
    expect(test.release).toHaveBeenCalledWith(false)
  })
  it("reads an exact cancelled replay without further writes", async () => {
    const test = settlementFixture()
    test.data.tasks[0] = { ...test.data.tasks[0]!, status: "cancelled", checkpoint: "turn_stopped_before_submit", workflowState: "ready_to_apply" }
    test.data.reservations[0] = { ...test.data.reservations[0]!, state: "failed", errorCode: "user_stopped_before_release" } as never
    setTimelyExpiredApproval(test)
    test.data.saved = [{ id: "settled_event", type: "reviewed_submission_stop_settled", actor: "worker", data: { ...test.stop,
      schemaVersion: "agent-harness.reviewed-submission-stop-settlement.v1", stopReceiptId: "stop_event",
      attemptErrorHash: createHash("sha256").update("user_stopped_before_release").digest("hex") } }]
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("stopped")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE "))).toBe(false)
  })
  it("settles an exact never-granted Stop after its timely consumed approval naturally expires", async () => {
    const test = settlementFixture()
    setTimelyExpiredApproval(test)
    expect((test.data.reservations[0]!.expiresAt as Date).getTime()).toBeLessThan(Date.now())
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("stopped")
    const sql = test.query.mock.calls.map(([text]) => text)
    expect(sql.filter(text => text.startsWith("UPDATE "))).toHaveLength(3)
    expect(sql.some(text => text.startsWith('INSERT INTO "application_task_events"'))).toBe(true)
    expect(sql.find(text => text.startsWith('UPDATE "submission_attempt"'))).toContain("'failed'")
    expect(sql.some(text => text.startsWith('UPDATE "agent_approvals"'))).toBe(false)
    expect(sql.some(text => text.startsWith('INSERT INTO "submission_attempt"'))).toBe(false)
    expect(test.data.saved).toHaveLength(0)
  })
  it("reads at the inclusive consumed-at deadline only with the exact never-granted Stop witness", async () => {
    const exact = settlementFixture()
    setConsumedAtExpiredDeadline(exact)
    await expect(settleReviewedApplicationSubmitStop(exact.pool as never, exact.identity, scope.workerTaskId, {})).resolves.toBe("stopped")
    const unproved = settlementFixture()
    setConsumedAtExpiredDeadline(unproved)
    unproved.data.witnesses = []
    await expect(settleReviewedApplicationSubmitStop(unproved.pool as never, unproved.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    expect(unproved.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE "))).toBe(false)
  })
  it("preserves a prior failed attempt code while recording only its digest", async () => {
    const test = settlementFixture()
    test.data.reservations[0] = { ...test.data.reservations[0]!, state: "failed", errorCode: "provider_error" } as never
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("stopped")
    const insert = test.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO "application_task_events"'))
    const stored = JSON.parse((insert?.[1] as string[])[2]!)
    expect(stored.attemptErrorHash).toBe(createHash("sha256").update("provider_error").digest("hex"))
    expect(JSON.stringify(stored)).not.toContain("provider_error")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "submission_attempt"'))).toBe(false)
  })
  it("rejects replay when the prior failure code drifts", async () => {
    const test = settlementFixture()
    test.data.tasks[0] = { ...test.data.tasks[0]!, status: "cancelled", checkpoint: "turn_stopped_before_submit", workflowState: "ready_to_apply" }
    test.data.reservations[0] = { ...test.data.reservations[0]!, state: "failed", errorCode: "other_failure" } as never
    test.data.saved = [{ id: "settled_event", type: "reviewed_submission_stop_settled", actor: "worker", data: { ...test.stop,
      schemaVersion: "agent-harness.reviewed-submission-stop-settlement.v1", stopReceiptId: "stop_event",
      attemptErrorHash: createHash("sha256").update("provider_error").digest("hex") } }]
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
  })
  it.each<[string, (test: ReturnType<typeof settlementFixture>) => void]>([
    ["missing task", t => { t.data.tasks = [] }],
    ["multiple tasks", t => { t.data.tasks.push({ ...t.data.tasks[0]! }) }],
    ["wrong worker", t => { t.data.tasks[0]!.workerTaskId = "other" }],
    ["already applied", t => { t.data.tasks[0]!.jobAppliedAt = new Date() as never }],
    ["missing start", t => { t.data.facts = [t.data.facts[1]!] }],
    ["extra event", t => { t.data.facts.push({ ...t.data.facts[0]! }) }],
    ["extra start field", t => { Object.assign(t.start, { extra: true }) }],
    ["extra stop field", t => { Object.assign(t.stop, { extra: true }) }],
    ["foreign execution", t => { t.stop.executionId = "other" }],
    ["foreign source", t => { t.stop.sourceTurnId = "other" }],
    ["old receipt without attempt identity", t => { delete (t.stop as Partial<typeof t.stop>).attemptId }],
    ["foreign actor", t => { t.data.facts[1]!.actor = "user" }],
    ["missing user Stop witness", t => { t.data.witnesses = [] }],
    ["multiple user Stop witnesses", t => { t.data.witnesses.push(witness()) }],
    ["wrong receipt witness", t => { t.stop.stopAcceptedEventId = "other" }],
    ["missing consumed reservation", t => { t.data.reservations = [] }],
    ["replaced reservation", t => { t.data.reservations[0]!.attemptId = "other_attempt" }],
    ["ambiguous reservation", t => { t.data.reservations.push({ ...t.data.reservations[0]! }) }],
    ["response already exists", t => { t.data.reservations[0]!.responseRef = "response" as never }],
    ["artifact drift", t => { t.data.reservations[0]!.artifactHash = "other" }],
    ["missing approval decision time", t => { t.data.reservations[0]!.decidedAt = null as never }],
    ["missing approval consumption time", t => { t.data.reservations[0]!.consumedAt = null as never }],
    ["missing approval expiry time", t => { t.data.reservations[0]!.expiresAt = null as never }],
    ["approval decision after consumption", t => { t.data.reservations[0]!.decidedAt = new Date("2999-01-01T00:03:00Z") as never }],
    ["approval consumed after expiry", t => { t.data.reservations[0]!.expiresAt = new Date("2999-01-01T00:00:30Z") as never }],
  ])("fails closed for %s", async (_label, arrange) => {
    const test = settlementFixture(); arrange(test)
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE "))).toBe(false)
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
  })
  it("rejects failed delivery proof and an execution mismatch before any write", async () => {
    const test = settlementFixture()
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId,
      { verifyDelivery: async () => false })).resolves.toBe("uncertain")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE "))).toBe(false)
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId,
      { executionId: "other" })).resolves.toBe("uncertain")
  })
  it("keeps legacy and superseded outcomes separate", async () => {
    const test = settlementFixture()
    settlementMocks.selection.mockResolvedValueOnce({ kind: "absent" })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("legacy")
    settlementMocks.selection.mockResolvedValueOnce({ kind: "absent" }); settlementMocks.evidence.mockResolvedValueOnce(true)
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    settlementMocks.fence.mockResolvedValueOnce({ kind: "superseded" })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("superseded")
  })
  it("does not downgrade a missing selector while an exact Stop receipt remains", async () => {
    const test = settlementFixture(); test.data.stopCandidates = [{ exists: true }]
    settlementMocks.selection.mockResolvedValueOnce({ kind: "absent" })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
  })
  it("reports a rollback commit response as unknown and discards the connection", async () => {
    const test = settlementFixture(); test.data.commit = "ROLLBACK"
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("commit_unknown")
    expect(test.release).toHaveBeenCalledWith(true)
  })
  it("preserves a confirmed or unknown commit outcome if client release fails", async () => {
    const confirmed = settlementFixture(); confirmed.release.mockImplementation(() => { throw new Error("release") })
    await expect(settleReviewedApplicationSubmitStop(confirmed.pool as never, confirmed.identity, scope.workerTaskId, {})).resolves.toBe("stopped")
    const unknown = settlementFixture(); unknown.data.commit = "ROLLBACK"; unknown.release.mockImplementation(() => { throw new Error("release") })
    await expect(settleReviewedApplicationSubmitStop(unknown.pool as never, unknown.identity, scope.workerTaskId, {})).resolves.toBe("commit_unknown")
  })
  it("rolls back a failed CAS and never reports settlement", async () => {
    const test = settlementFixture(); test.data.updateRows = 0
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(test.release).toHaveBeenCalledWith(true)
  })
  it.each([2, 3])("rolls back earlier writes when CAS %i loses its fence", async failedWrite => {
    const test = settlementFixture(), query = test.query.getMockImplementation()!; let updates = 0
    test.query.mockImplementation(async sql => {
      if (sql.startsWith("UPDATE ") && ++updates === failedWrite) return { rows: [], rowCount: 0 }
      return query(sql)
    })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(test.query).not.toHaveBeenCalledWith("COMMIT")
  })
  it("fails closed and rolls back a database read exception", async () => {
    const test = settlementFixture(), query = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => {
      if (sql.includes('FROM "application_task_events"')) throw new Error("offline")
      return query(sql)
    })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("uncertain")
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(test.release).toHaveBeenCalledWith(true)
  })
  it("keeps a commit exception unknown", async () => {
    const test = settlementFixture(), query = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => { if (sql === "COMMIT") throw new Error("offline"); return query(sql) })
    await expect(settleReviewedApplicationSubmitStop(test.pool as never, test.identity, scope.workerTaskId, {})).resolves.toBe("commit_unknown")
    expect(test.release).toHaveBeenCalledWith(true)
  })
})
