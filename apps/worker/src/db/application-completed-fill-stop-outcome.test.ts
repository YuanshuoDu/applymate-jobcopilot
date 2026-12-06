import type { Pool, PoolClient } from "pg"
import { createHash } from "node:crypto"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA,
  applicationSubmissionStopEventId,
  type ApplicationSubmissionStopStage,
} from "@jobcopilot/shared/application-submission-stop-protocol"
import { describe, expect, it, vi } from "vitest"
import { completedFillQueueClaimIdentities } from "../queue/application-completed-fill-outbox.js"
import { protocolScope } from "../runtime/approval/types.js"
import { settleCompletedFillSubmissionStop } from "./application-completed-fill-stop-outcome.js"
import type { CompletedFillLedgerIdentity } from "./application-completed-fill-execution-ledger.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"
import { createCompletedFillSubmitReservationBinding } from "./reviewed-application-submit-material.js"
import { STOPPED_BEFORE_SUBMISSION_MESSAGE } from "./reviewed-application-submit-stop.js"

const readMaterial = vi.hoisted(() => vi.fn())
vi.mock("./reviewed-application-submit-material.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./reviewed-application-submit-material.js")>(),
  readReviewedApplicationSubmitMaterial: readMaterial,
}))

const applicationTaskId = "application", fillTurnId = "fill", approvalId = "approval"
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify([applicationTaskId, fillTurnId, approvalId])).digest("hex")}`
const fill = {
  userId: "owner", sessionId: "session", turnId: fillTurnId, fillTurnId, applicationTaskId,
  jobId: "job", approvalId, workerTaskId, executionId: "execution",
}
const artifactHash = "a".repeat(64)
const approvalScope = protocolScope({
  ...fill, toolCallId: "application-submit:application", action: "submit_application",
  resourceHash: artifactHash, materialHash: "b".repeat(64), answersHash: "c".repeat(64),
  revision: 1, expiresAt: new Date("2099-01-02T00:00:00Z"),
}, "d".repeat(64))
const consumedApproval = {
  ...approvalScope, taskId: fill.applicationTaskId, id: fill.approvalId, type: "submit_application",
  status: "consumed", title: "Test approval", body: "Test approval", payload: {},
  createdAt: new Date("2026-01-02T00:00:00Z"), decidedAt: new Date("2026-01-02T00:01:00Z"),
  consumedAt: new Date("2026-01-02T00:02:00Z"),
}
const completedAt = new Date("2026-01-02T00:01:30Z")
const completionId = "turn:fill:event:turn-completed"
const completion = {
  id: completionId, type: "turn.completed", actor: "orchestrator", taskId: "root", itemId: "final-item",
  correlationId: "final-step", idempotencyKey: completionId,
  payload: { turnId: fill.fillTurnId, taskId: "root", finalItemId: "final-item",
    usage: { inputTokens: 10, outputTokens: 20, estimatedCostUsd: 0.01 } },
}

type Options = {
  attempt?: Record<string, unknown>
  approval?: Record<string, unknown>
  target?: Record<string, unknown>
  stages?: ApplicationSubmissionStopStage[]
  staleOwner?: boolean
  badCompletion?: boolean
  badMarker?: boolean
  successEvidence?: boolean
  failJobWrite?: boolean
  rollbackCommand?: string
  commitRolledBack?: boolean
  lostCommitResponse?: boolean
  failLedgerStop?: boolean
}

async function fixture(options: Options = {}) {
  const constraintHash = await hashApprovalScope(approvalScope)
  const scope: ApplicationSubmissionStartScope = { ...fill, constraintHash }
  const binding = createCompletedFillSubmitReservationBinding(scope)
  const ledger = completedFillQueueClaimIdentities(scope, "source-turn", artifactHash, "fixture-lock")!.ledger
  const { turnId: _turnId, executionId, ...attemptKey } = scope
  const stopKey = { ...attemptKey, receiptId: scope.approvalId }
  const stageRows = (options.stages ?? ["armed", "stop_requested"]).map(stage => ({
    id: applicationSubmissionStopEventId(stopKey, stage), taskId: scope.applicationTaskId,
    type: "submission_stop_protocol", actor: stage === "stop_requested" ? "user" : "worker",
    body: "Application submission Stop protocol state recorded.",
    data: { ...stopKey, executionId, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage },
  }))
  const attempt = {
    id: "attempt", userId: scope.userId, jobId: scope.jobId, receiptId: scope.approvalId, constraintHash,
    artifactHash, state: "reserved", responseRef: null, errorCode: null, ...options.attempt,
  }
  let durableAttempt = { ...attempt }
  let pendingAttempt: typeof attempt | undefined
  let durable = {
    status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId,
    completedAt: null, error: null, jobStatus: "saved", workflowState: "submitting", appliedAt: null, ...options.target,
  } as Record<string, unknown>
  let pending: typeof durable | undefined
  let lostCommitResponse = options.lostCommitResponse
  const result = (rows: readonly unknown[] = [], command?: string) => ({ rows, rowCount: rows.length, command })
  const approvalRow = { ...consumedApproval, scopeHash: constraintHash, ...options.approval }

  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql === "BEGIN") {
      pending = { ...durable }
      pendingAttempt = { ...durableAttempt }
      return result()
    }
    if (sql === "ROLLBACK") {
      pending = undefined
      pendingAttempt = undefined
      return result([], options.rollbackCommand ?? "ROLLBACK")
    }
    if (!pending) throw new Error("Missing test transaction")
    if (sql === "COMMIT") {
      if (options.commitRolledBack) {
        pending = undefined
        return result([], "ROLLBACK")
      }
      durable = pending
      durableAttempt = pendingAttempt ?? durableAttempt
      pending = undefined
      pendingAttempt = undefined
      if (lostCommitResponse) {
        lostCommitResponse = false
        throw new Error("Test connection failed after commit")
      }
      return result([], "COMMIT")
    }

    if (sql.startsWith("SELECT set_config")) return result()
    if (sql.includes("pg_current_xact_id()")) return result([{ transaction_id: "321" }])
    if (sql.startsWith('SELECT "id" FROM "agent_sessions"')) return result([{ id: scope.sessionId }])
    if (sql.startsWith('SELECT "id" FROM "agent_turns"')) return result([{ id: scope.fillTurnId }])
    if (sql.startsWith('SELECT filler."id"')) return result([{ id: "filler" }])
    if (sql.startsWith('SELECT "sessionId", "fillTurnId"')) return result([{
      sessionId: scope.sessionId, fillTurnId: options.staleOwner ? "later-fill" : scope.fillTurnId,
      fillTurnSessionId: scope.sessionId, fillTurnUserId: scope.userId,
    }])
    if (sql.startsWith('SELECT "id" FROM "Job"')) return result([{ id: scope.jobId }])
    if (sql.startsWith('SELECT "status" FROM "agent_sessions"')) return result([{ status: "completed" }])
    if (sql.startsWith('SELECT "status", "rootTaskId"')) return result([{
      status: "completed", rootTaskId: "root", leaseOwnerId: null, leaseStartedAt: null, leaseExpiresAt: null,
      leaseVersion: 3, revision: 9, completedAt,
    }])
    if (sql.includes("'turn.completed', 'turn.failed', 'turn.interrupted'")) {
      return result(options.badCompletion ? [completion, { ...completion, type: "turn.interrupted" }] : [completion])
    }
    if (sql.includes('FROM "agent_items"')) return result([{ id: "final-item", stepId: "final-step" }])
    if (sql.startsWith('SELECT "input" FROM "agent_turns"')) return result([{
      input: { reviewedApplicationMaterialSource: {
        schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: "source-turn",
      } },
    }])
    if (sql.includes('job."appliedAt"')) return result([pending])
    if (sql.includes('FROM "submission_attempt"')) {
      expect(values).toEqual([scope.approvalId, scope.userId, scope.jobId])
      return result(pendingAttempt ? [pendingAttempt] : [])
    }
    if (sql.includes('FROM "agent_approvals"')) {
      expect(values).toEqual([scope.approvalId, scope.userId])
      return result([approvalRow])
    }
    if (sql.includes('AS "hasRequest"')) return result([{ hasRequest: true, hasGoalRevision: false }])
    if (sql.includes('AS "exact"')) {
      expect(values).toEqual([scope.applicationTaskId, scope.approvalId, "evt_execution", expect.any(String), scope.workerTaskId])
      expect(JSON.parse(String(values[3]))).toEqual({ ...attemptKey, executionId })
      return result([{ id: "evt_execution", actor: "worker", exact: !options.badMarker }])
    }
    if (sql.includes('WHERE "id" = ANY($1::text[])')) {
      const stages = ["armed", "stop_requested", "dispatch_granted"] as const
      expect(values).toEqual([stages.map(stage => applicationSubmissionStopEventId(stopKey, stage))])
      return result(stageRows)
    }
    if (sql.includes("'submission_evidence_recorded'")) {
      expect(values).toEqual([scope.applicationTaskId, scope.approvalId, scope.workerTaskId, executionId, attempt.id])
      return result(options.successEvidence ? [{ id: "success-proof" }] : [])
    }
    if (sql.includes("completed_fill_execution_stop_v1")) return result([{ applied: !options.failLedgerStop }])
    if (sql.startsWith('UPDATE "submission_attempt"')) {
      expect(values).toEqual(["user_stopped_before_release", attempt.id, scope.userId, scope.jobId,
        scope.approvalId, scope.constraintHash, artifactHash])
      if (!pendingAttempt) return result()
      Object.assign(pendingAttempt, { state: "failed", errorCode: "user_stopped_before_release" })
      return result([{ id: attempt.id }])
    }
    if (sql.startsWith('UPDATE "application_tasks"')) {
      expect(values).toEqual([
        scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId,
        scope.workerTaskId, STOPPED_BEFORE_SUBMISSION_MESSAGE,
      ])
      Object.assign(pending, { status: "failed", checkpoint: "turn_stopped_before_submit",
        error: STOPPED_BEFORE_SUBMISSION_MESSAGE, completedAt: new Date("2026-01-02T00:04:00Z") })
      return result([{ id: scope.applicationTaskId }])
    }
    if (sql.startsWith('UPDATE "Job"')) {
      expect(values).toEqual([scope.jobId, scope.userId])
      if (options.failJobWrite) return result()
      Object.assign(pending, { jobStatus: "saved", workflowState: "ready_to_apply" })
      return result([{ id: scope.jobId }])
    }
    throw new Error("Unexpected settlement fixture query")
  })

  readMaterial.mockClear().mockResolvedValue({ artifactHash })
  const release = vi.fn()
  const client = { query, release } as unknown as PoolClient
  const connect = vi.fn(async () => client)
  const pool = { connect } as unknown as Pool
  return {
    pool, scope, binding, ledger, query, release, connect, client,
    settle: (identity?: CompletedFillLedgerIdentity) => settleCompletedFillSubmissionStop(pool, scope, binding, identity),
    state: () => ({ ...durable, attempt: durableAttempt }),
    mutations: () => query.mock.calls.filter(([sql]) => /^\s*(INSERT|UPDATE|DELETE)\s/.test(sql)),
  }
}

describe("completed Fill Stop-first settlement", () => {
  it("fails the exact attempt and closes its private ledger with the same Stop transaction", async () => {
    const test = await fixture()
    await expect(test.settle(test.ledger)).resolves.toBe("settled")
    expect(test.state()).toMatchObject({ status: "failed", workflowState: "ready_to_apply",
      attempt: { state: "failed", errorCode: "user_stopped_before_release" } })
    const statements = test.query.mock.calls.map(([sql]) => sql)
    expect(statements.findIndex(sql => sql.startsWith('UPDATE "submission_attempt"')))
      .toBeLessThan(statements.findIndex(sql => sql.startsWith('UPDATE "application_tasks"')))
    expect(statements.indexOf("COMMIT")).toBeGreaterThan(statements.findIndex(sql => sql.includes("completed_fill_execution_stop_v1")))
  })

  it("rolls back both Stop writes when the private ledger refuses the exact transition", async () => {
    const test = await fixture({ failLedgerStop: true })
    await expect(test.settle(test.ledger)).resolves.toBe("unavailable")
    expect(test.state()).toMatchObject({ status: "filling", workflowState: "submitting",
      attempt: { state: "reserved", errorCode: null } })
    expect(test.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK")
  })

  it("uses the owner lock order and atomically settles only the exact Task and Job", async () => {
    const test = await fixture()
    await expect(test.settle()).resolves.toBe("settled")
    expect(test.state()).toMatchObject({
      status: "failed", checkpoint: "turn_stopped_before_submit", workerTaskId: test.scope.workerTaskId,
      jobStatus: "saved", workflowState: "ready_to_apply", appliedAt: null,
    })
    expect(test.mutations()).toEqual([
      [expect.stringContaining('UPDATE "application_tasks"'), expect.any(Array)],
      [expect.stringContaining('UPDATE "Job"'), expect.any(Array)],
    ])
    const statements = test.query.mock.calls.map(([sql]) => sql)
    expect(statements.slice(0, 9)).toEqual([
      "BEGIN", expect.stringContaining("set_config"), expect.stringContaining("pg_advisory_xact_lock"),
      expect.stringContaining("pg_current_xact_id"), expect.stringContaining('FROM "agent_sessions"'),
      expect.stringContaining('FROM "agent_turns"'), expect.stringContaining('FROM "sub_agent_tasks"'),
      expect.stringContaining('FROM "application_tasks"'), expect.stringContaining('FROM "Job"'),
    ])
    expect(test.query.mock.calls[1]?.[1]).toEqual(["app.user_id", test.scope.userId])
    expect(statements.slice(4, 9).every(sql => sql.includes("FOR UPDATE"))).toBe(true)
    const reservation = statements.findIndex(sql => sql.includes('FROM "submission_attempt"'))
    const approval = statements.findIndex(sql => sql.includes('FROM "agent_approvals"'))
    expect(reservation).toBeGreaterThan(8)
    expect(approval).toBeGreaterThan(reservation)
    expect(statements[reservation]).toContain("FOR UPDATE")
    expect(statements[approval]).toContain("FOR UPDATE")
    expect(statements.at(-1)).toBe("COMMIT")
    expect(test.release).toHaveBeenCalledOnce()
    expect(readMaterial).toHaveBeenCalledWith(expect.objectContaining({
      client: test.client, identity: test.scope, sourceTurnId: "source-turn", currentSource: false,
      approval: expect.objectContaining({ resourceHash: artifactHash }),
    }))

    const firstSettle = test.state()
    test.query.mockClear()
    await expect(test.settle()).resolves.toBe("duplicate")
    expect(test.mutations()).toEqual([])
    expect(test.state()).toEqual(firstSettle)
    expect(test.query.mock.calls.some(([sql]) => sql.includes('AS "exact"'))).toBe(true)
    expect(test.query.mock.calls.some(([sql]) => sql.includes('WHERE "id" = ANY'))).toBe(true)
  })

  it("can settle after the exact typed attempt records a failure without a successful response", async () => {
    const test = await fixture({ attempt: { state: "failed", errorCode: "provider_error" } })
    await expect(test.settle()).resolves.toBe("settled")
    await expect(test.settle()).resolves.toBe("duplicate")
    expect(test.mutations()).toHaveLength(2)
  })

  it("rejects a copied binding or a changed execution, worker, or Turn before opening a transaction", async () => {
    const test = await fixture()
    await expect(settleCompletedFillSubmissionStop(test.pool, test.scope, { ...test.binding })).resolves.toBe("unavailable")
    for (const key of ["executionId", "workerTaskId", "turnId"] as const) {
      await expect(settleCompletedFillSubmissionStop(test.pool, { ...test.scope, [key]: "different" }, test.binding))
        .resolves.toBe("unavailable")
    }
    expect(test.connect).not.toHaveBeenCalled()
  })

  it.each([
    ["grant first", { stages: ["armed", "dispatch_granted"] }],
    ["mixed grant and Stop", { stages: ["armed", "dispatch_granted", "stop_requested"] }],
    ["stale Fill owner", { staleOwner: true }],
    ["stale worker", { target: { workerTaskId: "different" } }],
    ["interrupted Fill evidence", { badCompletion: true }],
    ["non-exact durable marker", { badMarker: true }],
    ["reservation for another approval", { attempt: { receiptId: "different" } }],
    ["reservation for different material", { attempt: { artifactHash: "e".repeat(64) } }],
    ["unconsumed approval", { approval: { status: "approved", consumedAt: null } }],
    ["mismatched approval hash", { approval: { scopeHash: "e".repeat(64) } }],
    ["already submitted", { attempt: { state: "submitted" } }],
    ["failure with a response reference", { attempt: { state: "failed", errorCode: "failed", responseRef: "result" } }],
    ["conflicting verified outcome", { successEvidence: true }],
    ["already applied Job", { target: { appliedAt: completedAt } }],
    ["incomplete terminal pair", { target: { workflowState: "ready_to_apply" } }],
  ] satisfies Array<[string, Options]>)("declines %s without writing an outcome", async (_label, options) => {
    const test = await fixture(options)
    await expect(test.settle()).resolves.toBe("unavailable")
    expect(test.mutations()).toEqual([])
    expect(test.release).toHaveBeenCalledOnce()
  })

  it("rolls back the Task update if the Job update cannot settle", async () => {
    const test = await fixture({ failJobWrite: true })
    const before = test.state()
    await expect(test.settle()).resolves.toBe("unavailable")
    expect(test.mutations()).toHaveLength(2)
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(test.state()).toEqual(before)
    expect(test.release).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it("discards the connection when rollback is not confirmed", async () => {
    const test = await fixture({ failJobWrite: true, rollbackCommand: "unexpected" })
    await expect(test.settle()).resolves.toBe("unavailable")
    expect(test.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(test.release).toHaveBeenCalledExactlyOnceWith(true)
  })

  it.each([
    { name: "new settlement", target: undefined, writes: 2 },
    { name: "exact duplicate", target: {
      status: "failed", checkpoint: "turn_stopped_before_submit", error: STOPPED_BEFORE_SUBMISSION_MESSAGE,
      completedAt, workflowState: "ready_to_apply",
    }, writes: 0 },
  ])("returns unavailable for a $name when COMMIT reports ROLLBACK", async ({ target, writes }) => {
    const test = await fixture({ target, commitRolledBack: true })
    const before = test.state()
    await expect(test.settle()).resolves.toBe("unavailable")
    expect(test.mutations()).toHaveLength(writes)
    expect(test.state()).toEqual(before)
    expect(test.query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual(["COMMIT", "ROLLBACK"])
    expect(test.release).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("returns unavailable on an unconfirmed commit and verifies the exact durable duplicate on a later call", async () => {
    const test = await fixture({ lostCommitResponse: true })
    await expect(test.settle()).resolves.toBe("unavailable")
    expect(test.mutations()).toHaveLength(2)
    expect(test.query.mock.calls.slice(-2).map(([sql]) => sql)).toEqual(["COMMIT", "ROLLBACK"])
    expect(test.release).toHaveBeenCalledExactlyOnceWith(true)
    test.query.mockClear()
    await expect(test.settle()).resolves.toBe("duplicate")
    expect(test.mutations()).toEqual([])
    expect(test.release.mock.calls).toEqual([[true], [undefined]])
  })
})
