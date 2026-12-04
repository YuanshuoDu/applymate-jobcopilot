import type { Pool, PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => ({ queued: vi.fn(), post: vi.fn(), claim: vi.fn(), fence: vi.fn(), bind: vi.fn() }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({
  inspectQueuedReviewedSubmissionReadiness: mocks.queued, inspectApprovedReviewedSubmissionStart: mocks.post,
}))
vi.mock("../db/reviewed-application-submit-material.js", () => ({ createCompletedFillSubmitReservationBinding: mocks.bind }))
vi.mock("../db/submission-guard.js", () => ({
  claimUnattendedSubmissionWithClient: mocks.claim, withExactSubmissionClientWrite: mocks.fence,
}))
import { claimCompletedFillSubmission } from "./application-completed-fill-claim.js"

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "task",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution",
}
const target: SubmitOutboxIntent = {
  userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
  jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
  submitPayload: { userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
    jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash, operation: "submit",
    applyUrl: "https://boards.greenhouse.io/example/jobs/1", personaId: "persona", resumePath: "" },
}
const binding = Object.freeze({})
function fixture() {
  const query = vi.fn(async (sql: string) => ({ command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }))
  const release = vi.fn()
  const client = { query, release } as unknown as PoolClient
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool
  return { pool, client, query, release }
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.queued.mockResolvedValue({ kind: "ready" })
  mocks.post.mockResolvedValue({ kind: "approved_reviewed_unreserved" })
  mocks.claim.mockResolvedValue("claimed")
  mocks.bind.mockReturnValue(binding)
  mocks.fence.mockImplementation(async (_client, _scope, _phase, write) => ({ kind: "current", value: await write() }))
})

describe("completed Fill atomic claim", () => {
  it("reuses one client for queued proof, canonical claim and post-claim proof before returning its binding", async () => {
    const f = fixture()
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).resolves.toBe(binding)
    expect(mocks.queued).toHaveBeenCalledExactlyOnceWith(f.pool, f.client, scope)
    expect(mocks.claim).toHaveBeenCalledExactlyOnceWith(f.client, scope, scope.workerTaskId)
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith(f.pool, f.client, scope, binding)
    expect(mocks.queued.mock.invocationCallOrder[0]).toBeLessThan(mocks.claim.mock.invocationCallOrder[0]!)
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.post.mock.invocationCallOrder[0]!)
    expect(mocks.post.mock.invocationCallOrder[0]).toBeLessThan(f.query.mock.invocationCallOrder.at(-1)!)
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })
  it.each(["not_ready", "unavailable"])("does not claim when queued proof is %s", async kind => {
    const f = fixture(); mocks.queued.mockResolvedValue({ kind })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
  it("rejects a foreign scope before the claim", async () => {
    const f = fixture()
    await expect(claimCompletedFillSubmission(f.pool, { ...scope, approvalId: "other" }, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
  it("rolls back both claim writes when the post-claim proof fails", async () => {
    const f = fixture(); mocks.post.mockResolvedValue(null)
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).toHaveBeenCalledOnce(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
    expect(f.query).not.toHaveBeenCalledWith("COMMIT")
  })
  it.each(["throw", "rollback"])("never hands off and discards a connection after uncertain commit: %s", async mode => {
    const f = fixture()
    f.query.mockImplementation(async sql => {
      if (sql === "COMMIT" && mode === "throw") throw new Error("connection lost")
      return { command: sql === "COMMIT" ? "ROLLBACK" : sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(f.release).toHaveBeenCalledWith(true)
  })
  it("rolls back if the binding is revoked after the claim", async () => {
    const f = fixture(); let current = true
    mocks.claim.mockImplementation(async () => { current = false; return "claimed" })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => current)).rejects.toThrow()
    expect(mocks.post).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
})
