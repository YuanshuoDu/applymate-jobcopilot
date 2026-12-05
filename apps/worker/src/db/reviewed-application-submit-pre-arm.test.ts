import { createHash } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"

const mocks = vi.hoisted(() => ({
  selection: vi.fn(), material: vi.fn(), approval: vi.fn(), normallyCompleted: vi.fn(),
}))
vi.mock("./reviewed-application-submit-material.js", async () => {
  const actual = await vi.importActual<typeof import("./reviewed-application-submit-material.js")>("./reviewed-application-submit-material.js")
  return { ...actual, readReviewedApplicationSubmitSelection: mocks.selection, readReviewedApplicationSubmitMaterial: mocks.material }
})
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: () => ({ inspectSubmissionInTransaction: mocks.approval }),
}))
vi.mock("./reviewed-application-submit-turn-state.js", async () => {
  const actual = await vi.importActual<typeof import("./reviewed-application-submit-turn-state.js")>("./reviewed-application-submit-turn-state.js")
  return { ...actual, hasNormallyCompletedApplicationSubmissionTurnWithClient: mocks.normallyCompleted }
})

import { buildAgentSourceMaterialFenceKey } from "@jobcopilot/shared"
import { inspectApprovedReviewedSubmissionStart, inspectQueuedReviewedSubmissionReadiness } from "./reviewed-application-submit-pre-arm.js"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"

const ids = { userId: "user", sessionId: "session", fillTurnId: "fill-turn", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "c".repeat(64), executionId: "execution" }
const digest = createHash("sha256").update(JSON.stringify([ids.applicationTaskId, ids.fillTurnId, ids.approvalId])).digest("hex")
const scope: ApplicationSubmissionStartScope = { ...ids, turnId: ids.fillTurnId, workerTaskId: `apply-submit-${digest}` }
const sourceInput = { reviewedApplicationMaterialSource: {
  schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source-turn",
} }

type Options = {
  sessionStatus?: string; turnStatus?: string; completedAt?: Date | null; normalCompletion?: boolean
  taskStatus?: string; checkpoint?: string; workerTaskId?: string; jobWorkflow?: string
  attempt?: boolean; event?: "missing" | "mismatched"; outbox?: "missing" | "mismatched"
  privateOutbox?: boolean; currentJobUrl?: string
  expired?: boolean; consumed?: boolean; staleSelection?: boolean; staleMaterial?: boolean
  startMarker?: boolean; stopStage?: boolean; interruption?: boolean; terminalEvidence?: boolean; turnId?: string
}

async function fixture(options: Options = {}) {
  let selectionReads = 0
  mocks.selection.mockImplementation(async (client: PoolClient) => {
    await client.query('SELECT "input" FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3',
      [ids.fillTurnId, ids.sessionId, ids.userId])
    selectionReads++
    return { kind: "selected", sourceTurnId: options.staleSelection && selectionReads > 1 ? "changed-source" : "source-turn" }
  })
  const approval = {
    status: options.consumed ? "consumed" : "approved", consumedAt: null, type: "submit_application",
    scope: { toolCallId: `application-submit:${ids.applicationTaskId}`, resourceHash: "a".repeat(64),
      expiresAt: options.expired ? new Date("2000-01-01T00:00:00Z").toISOString() : new Date("2099-01-01T00:00:00Z").toISOString() },
    decidedAt: new Date("2000-01-01T00:00:00Z").toISOString(), payload: { applicationTaskId: ids.applicationTaskId, jobId: ids.jobId },
  }
  mocks.approval.mockResolvedValue(approval)
  mocks.material.mockResolvedValue(options.staleMaterial ? null : { reviewedCoverLetter: "private cover letter", artifactHash: approval.scope.resourceHash })
  mocks.normallyCompleted.mockResolvedValue(options.normalCompletion ?? true)
  const outboxPayload = {
    applicationTaskId: ids.applicationTaskId, userId: ids.userId, jobId: ids.jobId, sessionId: ids.sessionId,
    fillTurnId: ids.fillTurnId, receiptId: ids.approvalId, constraintHash: ids.constraintHash, workerTaskId: scope.workerTaskId,
    submitPayload: { applicationTaskId: ids.applicationTaskId, jobId: ids.jobId, userId: ids.userId,
      applyUrl: "https://example.test/apply", personaId: "server-side", resumePath: "", operation: "submit",
      sessionId: ids.sessionId, fillTurnId: ids.fillTurnId, receiptId: ids.approvalId, constraintHash: ids.constraintHash },
  }
  const outboxRow = {
    id: `application-submit-outbox-${digest}`, topic: options.privateOutbox ? "application.completed-fill.dispatch.v1" : "application.submit.dispatch", aggregateId: ids.sessionId,
    idempotencyKey: `application-submit:${digest}`, payload: options.outbox === "mismatched"
      ? { ...outboxPayload, workerTaskId: "rotated-worker" } : outboxPayload,
  }
  const privateSourceRow = {
    id: `application-submit-outbox-${digest}`, topic: "application.completed-fill.dispatch.v1", aggregateId: ids.sessionId,
    idempotencyKey: `application-submit:${digest}`, userId: ids.userId, sessionId: ids.sessionId,
    fillTurnId: ids.fillTurnId, applicationTaskId: ids.applicationTaskId, jobId: ids.jobId, receiptId: ids.approvalId,
    constraintHash: ids.constraintHash, workerTaskId: scope.workerTaskId,
    publishedAt: new Date("2026-01-01T00:00:00Z"), attemptCount: 1,
  }
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (sql.includes("pg_current_xact_id")) return result([{ transaction_id: "77" }])
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return result([{ id: ids.sessionId }])
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return result([{ id: ids.fillTurnId }])
    if (sql.includes('FROM "sub_agent_tasks" AS filler')) return result([{ id: "filler" }])
    if (sql.includes('FROM "application_tasks"') && sql.includes("FOR UPDATE")) return result([{
      sessionId: ids.sessionId, fillTurnId: ids.fillTurnId, fillTurnSessionId: ids.sessionId, fillTurnUserId: ids.userId,
    }])
    if (sql.includes('FROM "Job"') && sql.includes("FOR UPDATE")) return result([{ id: ids.jobId }])
    if (sql.startsWith('SELECT "url" FROM "Job"')) return result([{ url: options.currentJobUrl ?? "https://example.test/apply" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) return result([{ input: sourceInput }])
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: options.sessionStatus ?? "running" }])
    if (sql.startsWith('SELECT "status" FROM "agent_turns"')) return result([{ status: options.turnStatus ?? "waiting_for_approval" }])
    if (sql.includes('AS "stopped"')) return result([{ stopped: options.interruption ?? false }])
    if (sql.includes('FROM "application_tasks"')) return result([{
      status: options.taskStatus ?? "filling", checkpoint: options.checkpoint ?? "submission_authorized",
      workerTaskId: options.workerTaskId ?? scope.workerTaskId,
    }])
    if (sql.includes('FROM "Job"')) return result([{ status: "saved", workflowState: options.jobWorkflow ?? "queued" }])
    if (sql.includes('AS "sessionStatus"')) return result([{
      sessionStatus: options.sessionStatus ?? "waiting_for_user", turnStatus: options.turnStatus ?? "completed",
      completedAt: options.completedAt === undefined ? new Date("2000-01-01T00:02:00Z") : options.completedAt,
    }])
    if (sql.includes('FROM "submission_attempt"')) return result(options.attempt ? [{ id: "existing-attempt" }] : [])
    if (sql.includes('AS "uniqueIntent"')) {
      expect(args.slice(0, 3)).toEqual([ids.applicationTaskId, ids.approvalId, scope.workerTaskId])
      return result([{ uniqueIntent: options.event !== "missing", exactIntent: options.event !== "mismatched" }])
    }
    if (sql.includes("completed_fill_execution_private_source_lock_v1")) {
      if (options.outbox === "missing" || options.currentJobUrl === "https://example.test/other") return result([])
      return result([options.outbox === "mismatched" ? { ...privateSourceRow, workerTaskId: "rotated-worker" } : privateSourceRow])
    }
    if (sql.includes('FROM "agent_outbox"')) return result(options.outbox === "missing" ? [] : [outboxRow])
    if (sql.includes("ANY($1::text[])")) return result(options.stopStage ? [{ id: (args[0] as string[])[0] }] : [])
    if (sql.includes("submission_execution_started")) return result(options.startMarker ? [{ id: "started", actor: "worker", exact: true }] : [])
    if (sql.includes('WHERE "id" = $1') && sql.includes('FROM "application_task_events"')) {
      return result(options.startMarker ? [{ id: `evt_${scope.executionId}` }] : [])
    }
    if (sql.includes("turn.interrupt.requested") || sql.includes("'turn.failed'")) {
      return result(options.interruption || options.terminalEvidence ? [{ id: "terminal" }] : [])
    }
    throw new Error(`Unexpected queued-readiness query: ${sql}`)
  })
  const client = { query } as unknown as PoolClient
  const connect = vi.fn()
  const pool = { connect } as unknown as Pool
  const currentScope = { ...scope, turnId: options.turnId ?? scope.turnId }
  return { client, connect, pool, query, currentScope, outboxPayload }
}

afterEach(() => {
  mocks.selection.mockReset(); mocks.material.mockReset(); mocks.approval.mockReset(); mocks.normallyCompleted.mockReset()
})

describe("private reviewed submit queued readiness", () => {
  it("admits only an exact normally completed Fill with a derived approval wait", async () => {
    const test = await fixture({ sessionStatus: "waiting_for_user", turnStatus: "completed", normalCompletion: true })
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)).resolves.toEqual({ kind: "ready" })
    expect(mocks.normallyCompleted).toHaveBeenCalledWith(test.client, test.currentScope)
    expect(mocks.material).toHaveBeenCalledWith(expect.objectContaining({ client: test.client, sourceTurnId: "source-turn", currentSource: true }))
    expect(mocks.approval).toHaveBeenCalledWith(test.client, ids.approvalId, test.currentScope)
    expect(test.connect).not.toHaveBeenCalled()
    expect(test.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false)
  })

  it("admits a private dispatch only through the bounded locked source identity", async () => {
    const test = await fixture({ privateOutbox: true, sessionStatus: "waiting_for_user", turnStatus: "completed", normalCompletion: true })
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope, { privateDispatch: true }))
      .resolves.toEqual({ kind: "ready" })
    const calls = test.query.mock.calls.map(([sql]) => sql)
    const sourceLock = calls.findIndex(sql => sql.includes("completed_fill_execution_private_source_lock_v1"))
    expect(sourceLock).toBeGreaterThanOrEqual(0)
    expect(calls.some(sql => sql.includes('FROM "agent_outbox"'))).toBe(false)
    expect(calls[sourceLock]).not.toMatch(/FROM\s+"agent_outbox"/i)
  })

  it("rejects a private source whose current Job URL no longer matches its payload", async () => {
    const test = await fixture({ privateOutbox: true, currentJobUrl: "https://example.test/other",
      sessionStatus: "waiting_for_user", turnStatus: "completed", normalCompletion: true })
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope, { privateDispatch: true }))
      .resolves.toEqual({ kind: "unavailable" })
  })

  it.each([{ outbox: "missing" }, { outbox: "mismatched" }] satisfies Options[])(
    "fails closed when the private source reader cannot prove the exact row %#", async options => {
      const test = await fixture({ ...options, privateOutbox: true, sessionStatus: "waiting_for_user", turnStatus: "completed" })
      await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope, { privateDispatch: true }))
        .resolves.toEqual({ kind: "unavailable" })
      expect(test.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_outbox"'))).toBe(false)
    },
  )

  it("does not let the ordinary lane reinterpret a private source as legacy dispatch", async () => {
    const test = await fixture({ privateOutbox: true, sessionStatus: "waiting_for_user", turnStatus: "completed" })
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)).resolves.toEqual({ kind: "unavailable" })
  })

  it.each([
    ["running/in-progress", { sessionStatus: "running", turnStatus: "in_progress", completedAt: null }],
    ["waiting-for-user/approval", { sessionStatus: "waiting_for_user", turnStatus: "waiting_for_approval", completedAt: null }],
  ] as const)("reports the exact queued Fill as not ready while it remains %s", async (_label, options) => {
    const test = await fixture(options)
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)).resolves.toEqual({ kind: "not_ready" })
    expect(mocks.normallyCompleted).not.toHaveBeenCalled()
  })

  it.each([
    ["normal terminal proof", { turnStatus: "completed", normalCompletion: false }],
    ["current source", { staleMaterial: true }],
    ["source selector", { staleSelection: true }],
    ["queued event", { event: "missing" }],
    ["queue event identity", { event: "mismatched" }],
    ["outbox row", { outbox: "missing" }],
    ["outbox identity", { outbox: "mismatched" }],
    ["unreserved receipt", { consumed: true }],
    ["fresh receipt", { expired: true }],
    ["reservation", { attempt: true }],
    ["execution marker", { startMarker: true }],
    ["application Stop stage", { stopStage: true }],
    ["native interruption", { sessionStatus: "running", turnStatus: "interrupted", completedAt: null, interruption: true }],
    ["opposing terminal receipt", { sessionStatus: "running", turnStatus: "in_progress", completedAt: null, terminalEvidence: true }],
    ["failed Turn", { sessionStatus: "running", turnStatus: "failed", completedAt: null }],
    ["rotated Worker attempt", { workerTaskId: "other-worker" }],
  ] satisfies Array<[string, Options]>)("fails closed on %s mismatch", async (_label, options) => {
    const test = await fixture(options)
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)).resolves.toEqual({ kind: "unavailable" })
  })

  it("returns unavailable for stale scope before it can read or reinterpret a terminal Turn", async () => {
    const test = await fixture({ turnId: "different-turn", sessionStatus: "completed", turnStatus: "completed" })
    await expect(inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)).resolves.toEqual({ kind: "unavailable" })
    expect(test.query).not.toHaveBeenCalled()
  })

  it("uses one client and acquires the source fence before the established exact attempt locks", async () => {
    const test = await fixture({ sessionStatus: "completed", turnStatus: "completed" })
    await inspectQueuedReviewedSubmissionReadiness(test.pool, test.client, test.currentScope)
    const calls = test.query.mock.calls
    const inputRead = calls.findIndex(([sql]) => sql.startsWith('SELECT "input" FROM "agent_turns"'))
    const sourceFence = calls.findIndex(([sql]) => sql.includes("pg_advisory_xact_lock"))
    const sessionLock = calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const turnLock = calls.findIndex(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const fillerLock = calls.findIndex(([sql]) => sql.includes('FROM "sub_agent_tasks" AS filler'))
    const taskLock = calls.findIndex(([sql]) => sql.includes('FROM "application_tasks"') && sql.includes("FOR UPDATE"))
    const jobLock = calls.findIndex(([sql]) => sql.includes('FROM "Job"') && sql.includes("FOR UPDATE"))
    expect(inputRead).toBeGreaterThanOrEqual(0)
    expect(sourceFence).toBeGreaterThan(inputRead)
    expect(sourceFence).toBeLessThan(sessionLock)
    expect(sessionLock).toBeLessThan(turnLock)
    expect(turnLock).toBeLessThan(fillerLock)
    expect(fillerLock).toBeLessThan(taskLock)
    expect(taskLock).toBeLessThan(jobLock)
    expect(calls.some(([sql]) => sql.includes('FROM "agent_outbox"'))).toBe(true)
    expect(test.connect).not.toHaveBeenCalled()
    expect(mocks.material).toHaveBeenCalledWith(expect.objectContaining({ client: test.client }))
    expect(test.query).toHaveBeenCalledWith(expect.stringContaining("pg_advisory_xact_lock"), [buildAgentSourceMaterialFenceKey(ids.userId)])
  })

  it("keeps the existing post-claim unreserved observation contract", async () => {
    const test = await fixture({ sessionStatus: "running", turnStatus: "in_progress", completedAt: null,
      checkpoint: "browser_active", jobWorkflow: "submitting" })
    await expect(inspectApprovedReviewedSubmissionStart(test.pool, test.client, test.currentScope))
      .resolves.toEqual({ kind: "approved_reviewed_unreserved" })
    expect(test.query.mock.calls.some(([sql]) => sql.includes("\"checkpoint\" = 'submission_authorized'"))).toBe(false)
    expect(test.query.mock.calls.some(([sql]) => sql.includes('AS "uniqueIntent"'))).toBe(true)
    expect(test.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_outbox"'))).toBe(false)
  })
})

describe("private completed Fill post-claim observation", () => {
  const claimed = {
    sessionStatus: "waiting_for_user", turnStatus: "completed", checkpoint: "browser_active", jobWorkflow: "submitting",
  }
  const exactBinding = createCompletedFillSubmitReservationBinding(scope)

  it("uses the completed Fill proof and reads the current unreserved material on the caller's locked client", async () => {
    const test = await fixture(claimed)
    await expect(inspectApprovedReviewedSubmissionStart(test.pool, test.client, test.currentScope)).resolves.toBeNull()
    expect(mocks.normallyCompleted).not.toHaveBeenCalled()

    test.query.mockClear()
    await expect(inspectApprovedReviewedSubmissionStart(test.pool, test.client, test.currentScope, exactBinding))
      .resolves.toEqual({ kind: "approved_reviewed_unreserved" })
    expect(mocks.normallyCompleted).toHaveBeenCalledExactlyOnceWith(test.client, test.currentScope)
    expect(mocks.approval).toHaveBeenCalledExactlyOnceWith(test.client, ids.approvalId, test.currentScope)
    expect(mocks.material).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client: test.client, currentSource: true }))
    expect(test.query.mock.calls.filter(([sql]) => sql.includes('FROM "submission_attempt"'))).toHaveLength(1)
    expect(test.query.mock.calls.filter(([sql]) => sql.includes('FROM "agent_outbox"'))).toHaveLength(1)
    expect(test.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false)
    expect(test.connect).not.toHaveBeenCalled()
  })

  it.each([
    { normalCompletion: false }, { checkpoint: "submission_authorized" }, { jobWorkflow: "queued" },
    { workerTaskId: "successor-worker" }, { attempt: true }, { consumed: true }, { expired: true }, { staleMaterial: true },
    { event: "mismatched" }, { outbox: "missing" }, { stopStage: true }, { startMarker: true }, { staleSelection: true },
  ] satisfies Options[])("closes a changed post-claim proof %#", async overrides => {
    const test = await fixture({ ...claimed, ...overrides })
    await expect(inspectApprovedReviewedSubmissionStart(test.pool, test.client, test.currentScope, exactBinding)).resolves.toBeNull()
    expect(test.connect).not.toHaveBeenCalled()
  })

  it.each([{ workerTaskId: "other-worker" }, { executionId: "other-execution" }])(
    "requires the same full invocation scope even when the approval identity matches %#", async overrides => {
      const test = await fixture(claimed)
      const otherBinding = createCompletedFillSubmitReservationBinding({ ...scope, ...overrides })
      await expect(inspectApprovedReviewedSubmissionStart(test.pool, test.client, test.currentScope, otherBinding)).resolves.toBeNull()
      expect(test.query).not.toHaveBeenCalled()
    },
  )
})
