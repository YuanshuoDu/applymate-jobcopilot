import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { PersistedToolCallRecovery } from "./turns/turn-engine-types.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "./canonical-approved-application-submit-resume-proof.js"

const { readProof, readQuestion, readDisposition, hasExactWake } = vi.hoisted(() => ({
  readProof: vi.fn(), readQuestion: vi.fn(), readDisposition: vi.fn(), hasExactWake: vi.fn(),
}))
vi.mock("./canonical-approved-application-submit-resume-proof.js", () => ({
  readCanonicalApprovedApplicationSubmitResumeProof: readProof,
}))
vi.mock("./turns/turn-question-store-recovery.js", () => ({ readPendingQuestion: readQuestion }))
vi.mock("./wakeup/reviewed-fill-wake-disposition.js", () => ({ readReviewedFillWakeDisposition: readDisposition }))
vi.mock("./wakeup/application-fill-terminal-only-receipt.js", () => ({ hasExactApprovedFillWake: hasExactWake }))

import {
  APPLICATION_FILL_RESUME_ONLY, APPROVED_FILL_RESUME_MODEL_GUIDANCE, APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID,
  applicationFillResumeRuntime, projectApprovedFillResumeModelSnapshot, readApplicationFillResumeAdmission,
} from "./application-fill-resume-admission.js"

const now = new Date("2026-12-01T12:00:00.000Z")
const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-01T11:59:00.000Z"), leaseExpiresAt: new Date("2026-12-01T12:01:00.000Z") }
const rootTaskId = "root-1"
const proof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId, turnOwnerId: lease.ownerId,
  turnLeaseVersion: lease.leaseVersion, turnRevision: 15, applicationTaskId: "application-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 8, graphFingerprint: "a".repeat(64),
  approvalId: "application-fill:application-1:turn-1", waitItemId: "agent-wait:approval:application-fill:application-1:turn-1",
  approvalRevision: 3, resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: "c".repeat(64),
  approvalScopeHash: "d".repeat(64), state: "submission_authorized", workerTaskId: "submit-worker-1", outboxId: "submit-outbox-1",
}

function stopClient(rows: Array<{ stopped: boolean }> = [{ stopped: false }]) {
  const query = vi.fn(async (sql: string) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 }
    if (sql.includes("set_config")) return { rows: [{ set_config: lease.userId }], rowCount: 1 }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: lease.sessionId }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: lease.turnId, status: "in_progress", revision: 15 }], rowCount: 1 }
    if (sql.includes('SELECT EXISTS')) return { rows, rowCount: rows.length }
    throw new Error("unexpected owner-fenced question query")
  })
  const client = { query, release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) } as never
  return { client, pool, query }
}

beforeAll(async () => {
  await Promise.all([
    import("./turns/turn-question-store-guards.js"),
    import("./turns/turn-question-store-recovery.js"),
    import("./turns/turn-question-contract.js"),
    import("./canonical-approved-application-submit-resume-proof.js"),
  ])
}, 30_000)

beforeEach(() => {
  readProof.mockReset().mockResolvedValue(proof)
  readQuestion.mockReset().mockResolvedValue({ status: "none" })
  readDisposition.mockReset().mockResolvedValue("ordinary")
  hasExactWake.mockReset().mockResolvedValue(false)
})

describe("active approved Fill resume admission", () => {
  it("exports fixed guidance for the model-visible resume context", () => {
    expect(APPROVED_FILL_RESUME_MODEL_GUIDANCE).toBe(
      "Original Fill completed for user review, and its exact matching submit approval was recorded. Do not create a new plan or issue a fresh wait. Claim that submission succeeded only when an independent delivered receipt confirms it.",
    )
  })

  it("replaces only the private guidance seed and removes it when resume admission is absent", () => {
    const snapshot = { system: [{ id: "ordinary", content: "Keep" },
      { id: APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID, content: "stale" }] }
    expect(projectApprovedFillResumeModelSnapshot(snapshot, true).system).toEqual([
      { id: "ordinary", content: "Keep" },
      { id: APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID, content: APPROVED_FILL_RESUME_MODEL_GUIDANCE },
    ])
    expect(projectApprovedFillResumeModelSnapshot(snapshot, false).system).toEqual([{ id: "ordinary", content: "Keep" }])
  })

  it("admits the exact current owner only when its pure question read is empty", async () => {
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now }))
      .resolves.toBe(APPLICATION_FILL_RESUME_ONLY)
    const stopRead = test.query.mock.calls.find(([sql]) => sql.includes("SELECT EXISTS"))?.[0]
    expect(stopRead).toContain("turn.interrupted")
    expect(stopRead).toContain("session.pause_requested")
    expect(readProof).toHaveBeenCalledWith(test.client, { lease, rootTaskId, now })
    expect(readQuestion).toHaveBeenCalledWith(test.client, expect.objectContaining({
      kind: "turn", userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId,
      taskId: rootTaskId, rootTaskId, ownerId: lease.ownerId, leaseVersion: lease.leaseVersion,
    }), "in_progress", now)
    expect(readDisposition).toHaveBeenCalledWith(test.client, {
      userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId,
      applicationTaskId: proof.applicationTaskId, approvalId: proof.approvalId, itemId: proof.waitItemId,
      toolCallId: "application-submit:application-1",
    })
    expect(test.client.release).toHaveBeenCalledOnce()
  })

  it("admits the exact settled dependency after its approval wake is durably resumed", async () => {
    readDisposition.mockResolvedValueOnce("parked").mockResolvedValueOnce("ordinary")
    hasExactWake.mockResolvedValue(true)
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now }))
      .resolves.toBe(APPLICATION_FILL_RESUME_ONLY)
    expect(hasExactWake).toHaveBeenCalledWith(test.client, lease, proof)
    expect(readDisposition).toHaveBeenNthCalledWith(2, test.client, expect.objectContaining({
      userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId,
      applicationTaskId: proof.applicationTaskId, approvalId: proof.approvalId,
    }), undefined, { lease, approvalRevision: proof.approvalRevision, turnRevision: proof.turnRevision })
    expect(test.query.mock.calls.map(([sql]) => sql)).toContain("COMMIT")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE ") || sql.startsWith("INSERT "))).toBe(false)
  })

  it("requires the exact persisted approval-resolve, wake, and resume event chain", async () => {
    const { hasExactApprovedFillWake } = await vi.importActual<typeof import("./wakeup/application-fill-terminal-only-receipt.js")>(
      "./wakeup/application-fill-terminal-only-receipt.js")
    const resolvedKey = "agent-wait-command:decision-1:approved"
    const wait = { waitKind: "approval", waitId: proof.approvalId, itemId: proof.waitItemId, turnId: proof.turnId,
      toolCallId: "application-submit:" + proof.applicationTaskId, status: "approved" }
    const approved = { ...wait, nextTurnRevision: proof.approvalRevision + 2, answerAvailable: false }
    const chain = [
      { id: "resolved-1", sessionId: proof.sessionId, turnId: proof.turnId, itemId: proof.waitItemId, taskId: proof.applicationTaskId,
        sequence: "1", type: "approval.resolved", actor: "user", correlationId: proof.approvalId, causationId: proof.waitItemId,
        idempotencyKey: resolvedKey, payload: approved },
      { id: "wake-1", sessionId: proof.sessionId, turnId: proof.turnId, itemId: proof.waitItemId, taskId: null,
        sequence: "2", type: "turn.wakeup", actor: "user", correlationId: proof.turnId, causationId: "resolved-1",
        idempotencyKey: resolvedKey + ":wakeup", payload: approved },
      { id: "resumed-1", sessionId: proof.sessionId, turnId: proof.turnId, itemId: proof.waitItemId, taskId: null,
        sequence: "3", type: "turn.resumed", actor: "system", correlationId: proof.turnId, causationId: "wake-1",
        idempotencyKey: "agent-wakeup:wake-1:resumed", payload: { ...wait, resumedFromEventId: "wake-1" } },
    ]
    const query = vi.fn(async () => ({ rows: chain }))
    const client = { query } as unknown as Parameters<typeof hasExactApprovedFillWake>[0]
    await expect(hasExactApprovedFillWake(client, lease, proof)).resolves.toBe(true)
    query.mockResolvedValueOnce({ rows: chain.slice(0, 2) })
    await expect(hasExactApprovedFillWake(client, lease, proof)).resolves.toBe(false)
    query.mockResolvedValueOnce({ rows: [chain[0], { ...chain[1], causationId: "other-decision" }, chain[2]] })
    await expect(hasExactApprovedFillWake(client, lease, proof)).resolves.toBe(false)
    query.mockResolvedValueOnce({ rows: [chain[0], { ...chain[1]!, sequence: "3" }, { ...chain[2]!, sequence: "2" }] })
    await expect(hasExactApprovedFillWake(client, lease, proof)).resolves.toBe(false)
  })

  it.each([
    ["wake has not resumed", false, "parked"],
    ["settled dependency proof is absent", false, "blocked"],
    ["active lease no longer matches", true, "parked"],
  ])("does not re-admit a parked approval when %s", async (_label, exactWake, secondDisposition) => {
    readDisposition.mockResolvedValueOnce("parked").mockResolvedValueOnce(secondDisposition)
    hasExactWake.mockResolvedValue(exactWake)
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now })).resolves.toBeNull()
    expect(readDisposition).toHaveBeenCalledTimes(exactWake ? 2 : 1)
    expect(test.query.mock.calls.map(([sql]) => sql)).toContain("COMMIT")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE ") || sql.startsWith("INSERT INTO"))).toBe(false)
  })

  it.each(["parked", "handoff_pending", "blocked"] as const)("refuses a %s Fill Root before model admission", async disposition => {
    readDisposition.mockResolvedValue(disposition)
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now })).resolves.toBeNull()
    expect(readDisposition).toHaveBeenCalledOnce()
    expect(test.query.mock.calls.map(([sql]) => sql)).toContain("COMMIT")
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE ") || sql.startsWith("INSERT "))).toBe(false)
  })

  it.each([
    ["Stop is present", { stopped: true }],
    ["Stop state is ambiguous", undefined],
  ])("rejects when %s", async (_label, row) => {
    const test = stopClient(row ? [row] : [])
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now })).resolves.toBeNull()
    expect(readProof).not.toHaveBeenCalled()
  })

  it.each(["replayable", "prepared", "waiting", "answered", "closed", "not_current"] as const)(
    "rejects a persisted native question in %s state without running the mutating reader", async status => {
      readQuestion.mockResolvedValue({ status })
      const test = stopClient()
      await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now })).rejects.toMatchObject({
        code: "question_not_current", message: "application_fill_resume_question_conflict",
      })
      expect(readQuestion).toHaveBeenCalledOnce()
      expect(test.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK")
      expect(test.query.mock.calls.map(([sql]) => sql)).not.toContain("COMMIT")
    },
  )

  it("fails closed and rolls back when the pure question reader finds incomplete persisted state", async () => {
    readQuestion.mockRejectedValue(new Error("question_receipt_missing"))
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now }))
      .rejects.toThrow("question_receipt_missing")
    expect(test.query.mock.calls.map(([sql]) => sql)).toContain("ROLLBACK")
  })

  it.each([
    ["not yet authorized", { ...proof, state: "form_filled" as const }],
    ["different owner", { ...proof, turnOwnerId: "other-worker" }],
    ["different Root", { ...proof, rootTaskId: "other-root" }],
    ["missing dispatch", { ...proof, outboxId: null }],
  ])("rejects an incomplete or mismatched proof: %s", async (_label, value) => {
    readProof.mockResolvedValue(value)
    const test = stopClient()
    await expect(readApplicationFillResumeAdmission({ pool: test.pool, lease, rootTaskId, now })).resolves.toBeNull()
    expect(readQuestion).not.toHaveBeenCalled()
  })

  it("blocks replacement actions while preserving only exact persisted read and wait replay", async () => {
    const pending: PersistedToolCallRecovery[] = [
      { call: { id: "safe-read", name: "jobs.get", arguments: { jobId: "job-1" } }, stepId: "prior-read",
        toolVersion: "1", callItem: { id: "read-item", revision: 1 } },
      { call: { id: "wait-call", name: "agent.wait", arguments: { taskIds: ["filler-1"] } }, stepId: "prior-wait",
        toolVersion: "1", callItem: { id: "wait-item", revision: 1 } },
      { call: { id: "plan-call", name: "agent.plan", arguments: { nodes: [] } }, stepId: "prior-plan",
        toolVersion: "1", callItem: { id: "plan-item", revision: 1 } },
      { call: { id: "duplicate-read", name: "jobs.get", arguments: { jobId: "job-1" } }, stepId: "prior-duplicate",
        toolVersion: "1", callItem: { id: "duplicate-item-a", revision: 1 } },
      { call: { id: "duplicate-read", name: "jobs.get", arguments: { jobId: "job-1" } }, stepId: "prior-duplicate",
        toolVersion: "1", callItem: { id: "duplicate-item-b", revision: 1 } },
      { call: { id: "ambiguous-read", name: "jobs.get", arguments: { jobId: "job-1" } }, stepId: "prior-ambiguous",
        toolVersion: "1", callItem: { id: "ambiguous-item-a", revision: 1 } },
      { call: { id: "ambiguous-read", name: "jobs.get", arguments: { jobId: "job-2" } }, stepId: "prior-ambiguous",
        toolVersion: "1", callItem: { id: "ambiguous-item-b", revision: 1 } },
      { call: { id: "read-call", name: "agent.plan", arguments: { nodes: [] } }, stepId: "prior-read",
        toolVersion: "1", callItem: { id: "unsafe-duplicate", revision: 1 }, durableResult: { id: "read-call", toolName: "agent.plan", toolVersion: "1", status: "completed", errorCode: null } },
    ]
    const execute = vi.fn(async (_context, request) => ({
      id: request.id, toolName: request.toolName, toolVersion: request.toolVersion, status: "completed" as const, errorCode: null,
    }))
    const baseRouter = { execute }
    const runtime = applicationFillResumeRuntime({ definitions: [
      { name: "jobs.get" }, { name: "agent.wait" }, { name: "agent.plan" }, { name: "agent.ask_user" },
    ], router: baseRouter, pending, resolve: name => ({
      idempotency: name === "jobs.get" ? "read_only" : name === "agent.wait" ? "idempotent" : "requires_key",
    }) })
    const router = runtime.router
    expect(baseRouter.execute).toBe(execute)
    expect(runtime.rootTools.map(tool => tool.name)).toEqual(["jobs.get", "agent.wait"])
    const context = (stepId: string) => ({ scope: { userId: lease.userId }, sessionId: lease.sessionId, turnId: lease.turnId, stepId })
    const request = (toolName: string, id: string, input: unknown) => ({ id, toolName, toolVersion: "1", input })

    await expect(router.execute(context("prior-read"), request("jobs.get", "safe-read", { jobId: "job-1" })))
      .resolves.toMatchObject({ status: "completed" })
    await expect(router.execute(context("prior-wait"), request("agent.wait", "wait-call", { taskIds: ["filler-1"] })))
      .resolves.toMatchObject({ status: "completed" })
    await expect(router.execute(context("prior-read"), request("agent.plan", "read-call", { nodes: [] })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    await expect(router.execute(context("prior-duplicate"), request("jobs.get", "duplicate-read", { jobId: "job-1" })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    await expect(router.execute(context("prior-ambiguous"), request("jobs.get", "ambiguous-read", { jobId: "job-1" })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    await expect(router.execute(context("prior-read"), request("jobs.get", "read-call", { jobId: "job-1" })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    await expect(router.execute(context("new-step"), request("agent.ask_user", "fresh-question", { question: "Proceed?" })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    await expect(router.execute(context("new-step"), request("application.submit", "fresh-submit", { jobId: "job-1" })))
      .resolves.toMatchObject({ status: "failed", errorCode: "application_fill_resume_only" })
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
