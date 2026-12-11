import type { Pool, PoolClient } from "pg"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, applicationSubmissionStopEventId, type ApplicationSubmissionStopStage,
} from "@jobcopilot/shared/application-submission-stop-protocol"
import { recordApplicationSubmissionEvidence } from "../queue/application-submission-evidence.js"
import { completedFillQueueClaimIdentities } from "../queue/application-completed-fill-outbox.js"
import type { CompletedFillBrowserResult } from "../queue/application-completed-fill-browser.js"
import type { CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { settleCompletedFillSubmissionOutcome } from "./application-completed-fill-submit-outcome.js"
import { createCompletedFillSubmitReservationBinding, readReviewedApplicationSubmitSelection } from "./reviewed-application-submit-material.js"
import { STOPPED_BEFORE_SUBMISSION_MESSAGE } from "./reviewed-application-submit-stop.js"
import { hasNormallyCompletedApplicationSubmissionTurnWithClient } from "./reviewed-application-submit-turn-state.js"
import { UNCONFIRMED_SUBMISSION_MESSAGE } from "./submission-guard.js"

const approvalStore = vi.hoisted(() => ({ inspectSubmissionInTransaction: vi.fn() }))
vi.mock("../runtime/approval/pg-store.js", () => ({ createPgApprovalStore: vi.fn(() => approvalStore) }))
vi.mock("../queue/application-submission-evidence.js", () => ({ recordApplicationSubmissionEvidence: vi.fn() }))
vi.mock("./reviewed-application-submit-material.js", async importOriginal => ({
  ...await importOriginal<typeof import("./reviewed-application-submit-material.js")>(),
  readReviewedApplicationSubmitSelection: vi.fn(),
}))
vi.mock("./reviewed-application-submit-turn-state.js", async importOriginal => ({
  ...await importOriginal<typeof import("./reviewed-application-submit-turn-state.js")>(),
  hasNormallyCompletedApplicationSubmissionTurnWithClient: vi.fn(),
}))

const applicationTaskId = "task", fillTurnId = "fill", approvalId = "receipt"
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify([applicationTaskId, fillTurnId, approvalId])).digest("hex")}`
const scope: ApplicationSubmissionStartScope = Object.freeze({
  applicationTaskId, userId: "owner", jobId: "job", sessionId: "session", fillTurnId, turnId: fillTurnId,
  workerTaskId, executionId: "execution", approvalId, constraintHash: "a".repeat(64),
})
const { turnId: _, ...execution } = scope
const stopAttempt = { ...execution, receiptId: scope.approvalId }
const artifactHash = "b".repeat(64)
const privateLedger = completedFillQueueClaimIdentities(scope, "source", artifactHash, "fixture-lock")!.ledger
const confirmed = { state: "acknowledged_and_received" } as const
const uncertain = { state: "uncertain", dispatchAcknowledged: false, receiptVerified: false } as const
const unavailable = { state: "unavailable" } as const
type SuccessEvent = {
  taskId: string; type: "submitted" | "submission_evidence_recorded"
  data?: { approvalId: string; workerTaskId: string; executionId: string; attemptId: string }
}
type FixtureOptions = {
  successEvents?: SuccessEvent[]
  owners?: Partial<{
    status: string; checkpoint: string; workerTaskId: string; error: string | null; completed: boolean
    jobStatus: string; workflowState: string; applied: boolean
  }>
  attempt?: Partial<{ state: string; responseRef: string | null; errorCode: string | null; receiptId: string; artifactHash: string }> | null
  marker?: "exact" | "none" | "wrong" | "duplicate" | "foreign-id"
  stages?: ApplicationSubmissionStopStage[]
  settlement?: "none" | "exact" | "wrong" | "duplicate"
  malformedStop?: boolean
  failure?: "job" | "task" | "settlement" | "commit" | "rolled-back-commit" | "source" | "read" | "ledger unknown"
  fillerDrift?: boolean
}
type QueryReply = { rows: Record<string, unknown>[]; rowCount: number; command: string }
type StopRow = { id: string; actor: string; taskId: string; type: string; body: string; data: unknown }

function reply(rows: Record<string, unknown>[] = [], rowCount = rows.length, command = "SELECT"): QueryReply {
  return { rows, rowCount, command }
}

function fixture(options: FixtureOptions = {}) {
  const marker = options.marker ?? "exact"
  const owners = {
    status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId, error: null, completed: false,
    jobStatus: "saved", workflowState: "submitting", applied: false, ...options.owners,
  }
  const attempt = options.attempt === null ? null : {
    id: "attempt", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash,
    artifactHash, state: "submitted", responseRef: "application:task", errorCode: null, ...options.attempt,
  }
  const stopRows: StopRow[] = (options.stages ?? ["armed", "dispatch_granted"]).map(stage => ({
    id: applicationSubmissionStopEventId(stopAttempt, stage),
    actor: stage === "stop_requested" ? options.malformedStop ? "system" : "user" : "worker",
    taskId: scope.applicationTaskId, type: "submission_stop_protocol", body: "Application submission Stop protocol state recorded.",
    data: { ...stopAttempt, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage },
  }))
  const approval = {
    id: scope.approvalId, type: "submit_application", status: attempt ? "consumed" : "approved",
    consumedAt: attempt ? "2026-12-01T10:01:00Z" : null, decidedAt: "2026-12-01T10:00:00Z",
    scope: { expiresAt: "2026-12-01T12:00:00Z", toolCallId: "application-submit:task", resourceHash: artifactHash },
    payload: { applicationTaskId: scope.applicationTaskId, jobId: scope.jobId },
  }
  const trace: string[] = []
  const pendingWrites: string[] = []
  const committedWrites: string[] = []
  const writes: string[] = []
  const write = (target: string, rows: Record<string, unknown>[] = []) => {
    trace.push(target)
    writes.push(target)
    if (options.failure === target) return reply([], 0)
    pendingWrites.push(target)
    return reply(rows, 1)
  }

  const query = vi.fn<(sql: string, values?: readonly unknown[]) => Promise<QueryReply>>(async (sql, values) => {
    const statement = sql.trim()
    if (statement === "BEGIN") { trace.push("BEGIN"); return reply([], 0, "BEGIN") }
    if (statement === "COMMIT") {
      trace.push("COMMIT")
      if (options.failure === "rolled-back-commit") return reply([], 0, "ROLLBACK")
      committedWrites.push(...pendingWrites)
      if (options.failure === "commit") throw new Error("Connection lost after COMMIT")
      return reply([], 0, "COMMIT")
    }
    if (statement === "ROLLBACK") {
      trace.push("ROLLBACK")
      pendingWrites.length = 0
      return reply([], 0, "ROLLBACK")
    }
    if (statement.startsWith("SELECT set_config")) { trace.push("tenant"); return reply([{}]) }
    if (statement.includes("pg_advisory_xact_lock")) {
      trace.push("source")
      if (options.failure === "source") throw new Error("Source fence unavailable")
      return reply([{ transaction_id: "73" }])
    }
    if (statement.startsWith("SELECT pg_current_xact_id")) { trace.push("source confirmation"); return reply([{ transaction_id: "73" }]) }
    if (statement.startsWith('SELECT "id" FROM "agent_sessions"')) { trace.push("session lock"); return reply([{ id: scope.sessionId }]) }
    if (statement.startsWith('SELECT "id" FROM "agent_turns"')) { trace.push("fill lock"); return reply([{ id: scope.fillTurnId }]) }
    if (statement.includes('FROM "sub_agent_tasks" AS filler')) { trace.push("filler lock"); return reply([{ id: "filler" }]) }
    if (statement.startsWith('SELECT "sessionId", "fillTurnId", "fillTurnSessionId", "fillTurnUserId"')) {
      trace.push("task lock")
      return reply([{ ...execution, fillTurnSessionId: scope.sessionId, fillTurnUserId: options.fillerDrift ? "another-owner" : scope.userId }])
    }
    if (statement.startsWith('SELECT "id" FROM "Job"')) { trace.push("job lock"); return reply([{ id: scope.jobId }]) }
    if (statement.includes('FROM "application_tasks" task JOIN "Job"')) {
      trace.push("owners")
      if (options.failure === "read") throw new Error("Owner state unavailable")
      return reply([owners])
    }
    if (statement.includes('FROM "submission_attempt"') && statement.includes("FOR UPDATE")) {
      trace.push("attempt lock")
      return reply(attempt ? [attempt] : [])
    }
    if (statement.includes('("data" = $4::jsonb) AS "exact"')) {
      trace.push("marker")
      if (marker === "none" || marker === "foreign-id") return reply([])
      const row = { id: marker === "wrong" ? "evt_other_execution" : "evt_execution", actor: "worker", exact: marker !== "wrong" }
      return reply(marker === "duplicate" ? [row, { ...row, id: "evt_extra" }] : [row])
    }
    if (statement === 'SELECT "id" FROM "application_task_events" WHERE "id" = $1') {
      return reply(marker === "foreign-id" ? [{ id: "evt_execution" }] : [])
    }
    if (statement.includes('WHERE "id" = ANY($1::text[])')) {
      trace.push("stages read")
      return reply(stopRows.filter(row => (values?.[0] as string[]).includes(row.id)))
    }
    if (statement.includes('"type" = \'submission_execution_settled\'') && statement.startsWith("SELECT")) {
      trace.push("settlement read")
      if (!options.settlement || options.settlement === "none") return reply([])
      const row = { exact: options.settlement !== "wrong" && isDeepStrictEqual(JSON.parse(String(values?.[4])), execution) }
      return reply(options.settlement === "duplicate" ? [row, row] : [row])
    }
    if (statement.includes("'submission_evidence_recorded'") && statement.startsWith("SELECT")) {
      trace.push("success evidence read")
      const [taskId, approvalId, workerTaskId, executionId, attemptId] = values ?? []
      const exists = options.successEvents?.some(event => event.taskId === taskId && (event.type === "submitted"
        || (event.type === "submission_evidence_recorded" && event.data !== undefined && (event.data.approvalId === approvalId
          || event.data.workerTaskId === workerTaskId || event.data.executionId === executionId || event.data.attemptId === attemptId))))
      return reply(exists ? [{ id: "stored-success" }] : [])
    }
    if (statement.startsWith('UPDATE "Job" SET status =')) return write("job")
    if (statement.startsWith("UPDATE application_tasks") && statement.includes('SET status = $2, "checkpoint"')) {
      return write("task", [{ sessionId: scope.sessionId }])
    }
    if (statement.startsWith("INSERT INTO application_task_events")) return write("task event")
    if (statement.startsWith('SELECT status FROM application_tasks')) return reply([{ status: "submitted" }])
    if (statement.startsWith("UPDATE agent_sessions")) return write("session summary")
    if (statement.startsWith("WITH starts AS") && statement.includes("'submission_execution_settled'")) return write("settlement", [{ id: "settled" }])
    if (statement.includes("completed_fill_execution_unknown_v1")) return write("ledger unknown", [{ applied: true }])
    throw new Error("Unexpected settlement SQL: " + sql)
  })
  const client = { query, release: vi.fn<(destroy?: boolean) => void>(() => { trace.push("release") }) }
  const tenant = client as unknown as PoolClient
  const pool = { connect: vi.fn(async () => tenant) } as unknown as Pool
  approvalStore.inspectSubmissionInTransaction.mockImplementation(async () => { trace.push("approval lock"); return approval })
  vi.mocked(recordApplicationSubmissionEvidence).mockImplementation(async () => { trace.push("projection"); return true })
  const binding = createCompletedFillSubmitReservationBinding(scope)
  return {
    pool, query, client, tenant, trace, writes, pendingWrites, committedWrites, approval, binding,
    run: (result: CompletedFillBrowserResult = confirmed, ledger?: CompletedFillLedgerIdentity) =>
      settleCompletedFillSubmissionOutcome(pool, scope, binding, result, ledger),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(hasNormallyCompletedApplicationSubmissionTurnWithClient).mockResolvedValue(true)
  vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValue({ kind: "selected", sourceTurnId: "source" })
})

describe("acknowledged completed Fill settlement", () => {
  it("writes the exact Job, Task and execution receipt under one tenant transaction before projecting", async () => {
    const test = fixture()
    await expect(test.run()).resolves.toEqual({ state: "submitted", written: true })
    expect(test.trace).toEqual([
      "BEGIN", "tenant", "source", "source confirmation", "session lock", "fill lock", "filler lock", "task lock",
      "job lock", "owners", "attempt lock", "approval lock", "marker", "stages read", "settlement read", "success evidence read",
      "job", "task", "task event", "session summary", "settlement", "COMMIT", "release", "projection",
    ])
    expect(test.committedWrites).toEqual(["job", "task", "task event", "session summary", "settlement"])
    expect(test.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    expect(approvalStore.inspectSubmissionInTransaction).toHaveBeenCalledExactlyOnceWith(test.tenant, scope.approvalId, scope)
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE "Job" SET status'), [
      "applied", "submitted", true, scope.jobId, scope.userId, ["submitting"],
    ])
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining('SET status = $2, "checkpoint"'), [
      scope.applicationTaskId, "submitted", "submission_verified", null, "submit", scope.sessionId, scope.fillTurnId,
    ])
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining("'submission_execution_settled', 'worker'"), [
      scope.applicationTaskId, scope.workerTaskId, scope.executionId, scope.userId, scope.jobId, scope.sessionId,
      scope.fillTurnId, scope.approvalId, scope.constraintHash, expect.stringMatching(/^evt_/),
    ])
    expect(recordApplicationSubmissionEvidence).toHaveBeenCalledExactlyOnceWith(test.pool, scope)
  })

  it("treats a failed local evidence projection as best effort after confirmed commit", async () => {
    const test = fixture()
    vi.mocked(recordApplicationSubmissionEvidence).mockRejectedValueOnce(new Error("Projection unavailable"))
    await expect(test.run()).resolves.toEqual({ state: "submitted", written: true })
    expect(test.trace).toContain("COMMIT")
    expect(test.query.mock.calls.filter(([sql]) => sql === "BEGIN")).toHaveLength(1)
  })

  it.each(["job", "task", "settlement"] as const)("rolls back when the canonical %s write does not affect one row", async failure => {
    const test = fixture({ failure })
    await expect(test.run()).resolves.toEqual(unavailable)
    expect(test.writes).toContain(failure)
    expect(test.trace.slice(-2)).toEqual(["ROLLBACK", "release"])
    expect(test.committedWrites).toEqual([])
    expect(test.pendingWrites).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it.each(["commit", "rolled-back-commit"] as const)("returns no write or projection authority after %s ambiguity", async failure => {
    const test = fixture({ failure })
    await expect(test.run()).resolves.toEqual({ state: "commit_uncertain" })
    await expect(test.run()).resolves.toEqual({ state: "commit_uncertain" })
    await expect(test.run(uncertain)).resolves.toEqual({ state: "commit_uncertain" })
    expect(test.pool.connect).toHaveBeenCalledOnce()
    expect(test.trace.slice(-2)).toEqual(["COMMIT", "release"])
    expect(test.trace.filter(step => step === "BEGIN")).toHaveLength(1)
    expect(test.client.release).toHaveBeenCalledExactlyOnceWith(true)
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it.each([
    { attempt: { responseRef: "application:foreign" } }, { attempt: { receiptId: "different-receipt" } },
    { attempt: { artifactHash: "c".repeat(64) } },
    { marker: "wrong" }, { marker: "duplicate" }, { stages: ["armed"] },
    { owners: { workerTaskId: "successor" } }, { owners: { jobStatus: "applied", applied: true } },
    { settlement: "wrong" }, { settlement: "duplicate" },
  ] satisfies FixtureOptions[])("fails closed on conflicting stored proof %#", async options => {
    const test = fixture(options)
    await expect(test.run()).resolves.toEqual(unavailable)
    expect(test.writes).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it("rejects foreign, forged, and reused execution identities before taking a DB connection", async () => {
    const test = fixture()
    const forged = { ...test.binding }
    await expect(settleCompletedFillSubmissionOutcome(test.pool, scope, forged, confirmed)).resolves.toEqual(unavailable)
    for (const drift of [{ executionId: "other" }, { workerTaskId: "other" }, { userId: "other" }, { approvalId: "other" }]) {
      await expect(settleCompletedFillSubmissionOutcome(test.pool, { ...scope, ...drift }, test.binding, confirmed)).resolves.toEqual(unavailable)
    }
    await expect(test.run({ state: "stopped" })).resolves.toEqual(unavailable)
    await expect(test.run({ state: "uncertain" } as CompletedFillBrowserResult)).resolves.toEqual(unavailable)
    expect(test.pool.connect).not.toHaveBeenCalled()
  })
})

describe("uncertain completed Fill settlement", () => {
  it("records the exact private execution as unknown in the same commit as the uncertain Task", async () => {
    const test = fixture({ attempt: { state: "reserved", responseRef: null, errorCode: null } })
    await expect(test.run(uncertain, privateLedger)).resolves.toEqual({ state: "submission_uncertain", written: true })
    expect(test.committedWrites).toEqual(["task", "task event", "session summary", "ledger unknown"])
    expect(test.trace.indexOf("ledger unknown")).toBeLessThan(test.trace.indexOf("COMMIT"))
  })

  it("rolls back the Task when the exact private ledger cannot record uncertainty", async () => {
    const test = fixture({ attempt: { state: "reserved", responseRef: null, errorCode: null }, failure: "ledger unknown" })
    await expect(test.run(uncertain, privateLedger)).resolves.toEqual(unavailable)
    expect(test.committedWrites).toEqual([])
    expect(test.trace).toContain("ROLLBACK")
  })

  it.each([
    { marker: "none", stages: [], attempt: null, owners: { checkpoint: "browser_active" } },
    { stages: ["armed"], attempt: { state: "failed", responseRef: null, errorCode: "browser_manual" } },
    { stages: ["armed", "dispatch_granted"], attempt: { state: "reserved", responseRef: null } },
  ] satisfies FixtureOptions[])("marks only the exact current Task uncertain %#", async options => {
    const test = fixture(options)
    await expect(test.run(uncertain)).resolves.toEqual({ state: "submission_uncertain", written: true })
    expect(test.committedWrites).toEqual(["task", "task event", "session summary"])
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining('SET status = $2, "checkpoint"'), [
      scope.applicationTaskId, "waiting_for_user", "submission_uncertain", UNCONFIRMED_SUBMISSION_MESSAGE, "submit", scope.sessionId, scope.fillTurnId,
    ])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it("does not rewrite an already uncertain exact Worker task", async () => {
    const test = fixture({
      marker: "none", stages: [], attempt: null,
      owners: { status: "waiting_for_user", checkpoint: "submission_uncertain", error: UNCONFIRMED_SUBMISSION_MESSAGE },
    })
    await expect(test.run(uncertain)).resolves.toEqual({ state: "submission_uncertain", written: false })
    expect(test.writes).toEqual([])
    expect(test.trace).toContain("ROLLBACK")
  })

  it("observes a terminal submitted pair and its exact settlement without rewriting or projecting", async () => {
    const test = fixture({
      settlement: "exact",
      owners: { status: "submitted", checkpoint: "submission_verified", completed: true, jobStatus: "applied", workflowState: "submitted", applied: true },
    })
    await expect(test.run(uncertain)).resolves.toEqual({ state: "submitted", written: false })
    expect(test.writes).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it.each([false, true])("protects a durable Stop from an uncertainty callback (terminal=%s)", async terminal => {
    const test = fixture({
      stages: ["armed", "stop_requested"], attempt: { state: "failed", responseRef: null, errorCode: "browser_manual" },
      owners: terminal ? {
        status: "failed", checkpoint: "turn_stopped_before_submit", error: STOPPED_BEFORE_SUBMISSION_MESSAGE,
        completed: true, workflowState: "ready_to_apply",
      } : undefined,
    })
    await expect(test.run(uncertain)).resolves.toEqual(
      terminal ? { state: "stopped", written: false } : { state: "unchanged", reason: "stop_recorded" },
    )
    expect(test.writes).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it("leaves a persisted submitted attempt unchanged without projecting a lost browser outcome", async () => {
    const test = fixture()
    await expect(test.run(uncertain)).resolves.toEqual({ state: "unchanged", reason: "submitted_attempt" })
    expect(test.writes).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it.each([confirmed, { ...uncertain, dispatchAcknowledged: true, receiptVerified: true }])(
    "records uncertainty for $state when the still-current granted attempt has no durable submitted write", async result => {
      const test = fixture({ attempt: { state: "reserved", responseRef: null } })
      await expect(test.run(result)).resolves.toEqual({ state: "submission_uncertain", written: true })
      expect(test.committedWrites).toEqual(["task", "task event", "session summary"])
      expect(test.query).toHaveBeenCalledWith(expect.stringContaining('SET status = $2, "checkpoint"'), [
        scope.applicationTaskId, "waiting_for_user", "submission_uncertain", UNCONFIRMED_SUBMISSION_MESSAGE, "submit", scope.sessionId, scope.fillTurnId,
      ])
      expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
    },
  )

  it.each(["projection", "durable task event"] as const)("preserves prior %s even when the current task and attempt have drifted", async kind => {
    const success: SuccessEvent = kind === "projection"
      ? { taskId: scope.applicationTaskId, type: "submission_evidence_recorded", data: { ...execution, attemptId: "attempt" } }
      : { taskId: scope.applicationTaskId, type: "submitted" }
    const test = fixture({ attempt: { state: "failed", errorCode: "browser_manual", responseRef: null }, successEvents: [success] })
    await expect(test.run({ ...uncertain, dispatchAcknowledged: true, receiptVerified: true }))
      .resolves.toEqual({ state: "unchanged", reason: "submission_evidence" })
    expect(test.writes).toEqual([])
    expect(test.query).toHaveBeenCalledWith(expect.stringMatching(/"taskId" = \$1[\s\S]*'submitted'[\s\S]*'submission_evidence_recorded'[\s\S]*LIMIT 1/),
      [scope.applicationTaskId, scope.approvalId, scope.workerTaskId, scope.executionId, "attempt"])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it("does not mistake unrelated projections for success on the current attempt", async () => {
    const test = fixture({
      attempt: { state: "reserved", responseRef: null },
      successEvents: [
        { taskId: "another-task", type: "submitted" },
        { taskId: "another-task", type: "submission_evidence_recorded", data: { ...execution, attemptId: "attempt" } },
        { taskId: scope.applicationTaskId, type: "submission_evidence_recorded", data: {
          approvalId: "different-receipt", workerTaskId: "different-worker", executionId: "different-execution", attemptId: "different-attempt",
        } },
      ],
    })
    await expect(test.run(uncertain)).resolves.toEqual({ state: "submission_uncertain", written: true })
    expect(test.committedWrites).toEqual(["task", "task event", "session summary"])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it.each([
    [confirmed, { stages: ["armed"], attempt: { state: "reserved", responseRef: null } }],
    [{ ...uncertain, receiptVerified: true }, { attempt: { state: "reserved", responseRef: null } }],
    [{ ...uncertain, dispatchAcknowledged: true, receiptVerified: true }, {
      marker: "none", stages: [], attempt: null, owners: { checkpoint: "browser_active" },
    }],
  ] satisfies [CompletedFillBrowserResult, FixtureOptions][])("requires a real marker and grant for observed ACK/receipt %#", async (result, options) => {
    const test = fixture(options)
    await expect(test.run(result)).resolves.toEqual(unavailable)
    expect(test.writes).toEqual([])
  })

  it.each([
    { marker: "wrong", attempt: { state: "reserved", responseRef: null } },
    { marker: "foreign-id", stages: [], attempt: null, owners: { checkpoint: "browser_active" } },
    { marker: "none", stages: ["armed"], attempt: null, owners: { checkpoint: "browser_active" } },
    { stages: ["armed", "stop_requested"], malformedStop: true, attempt: { state: "failed", responseRef: null } },
    { stages: ["armed", "stop_requested", "dispatch_granted"], attempt: { state: "reserved", responseRef: null } },
    { stages: ["armed", "dispatch_granted"], attempt: { state: "failed", responseRef: "application:task" } },
    { attempt: { state: "failed", responseRef: null }, owners: { status: "cancelled", checkpoint: "turn_stopped_before_submit" } },
    { failure: "source" }, { failure: "read" }, { fillerDrift: true },
  ] satisfies FixtureOptions[])("returns unavailable and preserves conflicting or unavailable proof %#", async options => {
    const test = fixture(options)
    await expect(test.run(uncertain)).resolves.toEqual(unavailable)
    expect(test.writes).toEqual([])
    expect(recordApplicationSubmissionEvidence).not.toHaveBeenCalled()
  })

  it("requires the normal completed Fill and a reviewed source for uncertainty", async () => {
    const test = fixture({ attempt: { state: "reserved", responseRef: null } })
    vi.mocked(hasNormallyCompletedApplicationSubmissionTurnWithClient).mockResolvedValueOnce(false)
    await expect(test.run(uncertain)).resolves.toEqual(unavailable)
    vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValueOnce({ kind: "absent" })
    await expect(test.run(uncertain)).resolves.toEqual(unavailable)
    expect(test.writes).toEqual([])
  })
})
