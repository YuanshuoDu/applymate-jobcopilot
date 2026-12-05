import { createHash } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, type CompletedFillDispatchTarget } from "../db/completed-fill-dispatch-intent.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => ({ queued: vi.fn(), post: vi.fn(), claim: vi.fn(), fence: vi.fn(), bind: vi.fn(), ledger: vi.fn(),
  dispatchState: vi.fn(), selection: vi.fn(), matchesLedgerScope: vi.fn(), readBinding: vi.fn() }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({
  inspectQueuedReviewedSubmissionReadiness: mocks.queued, inspectApprovedReviewedSubmissionStart: mocks.post,
}))
vi.mock("../db/reviewed-application-submit-material.js", () => ({ createCompletedFillSubmitReservationBinding: mocks.bind,
  readCompletedFillSubmitReservationScope: mocks.readBinding, readReviewedApplicationSubmitSelection: mocks.selection }))
vi.mock("../db/application-completed-fill-execution-ledger.js", () => ({ claimCompletedFillExecutionWithClient: mocks.ledger,
  readCompletedFillDispatchStateWithClient: mocks.dispatchState, matchesCompletedFillLedgerScope: mocks.matchesLedgerScope }))
vi.mock("../db/submission-guard.js", () => ({
  claimUnattendedSubmissionWithClient: mocks.claim, withExactSubmissionClientWrite: mocks.fence,
}))
import { claimCompletedFillSubmission, consumeCommittedCompletedFillTarget, consumeConfirmedCompletedFillClaimFailure,
  readCommittedCompletedFillLedgerIdentity } from "./application-completed-fill-claim.js"
import { completedFillQueueClaimIdentities } from "./application-completed-fill-outbox.js"

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "task",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64),
  workerTaskId: `apply-submit-${createHash("sha256").update(JSON.stringify(["task", "fill", "approval"])).digest("hex")}`, executionId: "execution",
}
const target: SubmitOutboxIntent = {
  userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
  jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
  submitPayload: { userId: scope.userId, sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
    jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash, operation: "submit",
    applyUrl: "https://boards.greenhouse.io/example/jobs/1", personaId: "persona", resumePath: "" },
}
let binding: Readonly<Record<string, never>>
function fixture() {
  const digest = scope.workerTaskId.slice("apply-submit-".length)
  const privateSource = { id: `application-submit-outbox-${digest}`, topic: COMPLETED_FILL_DISPATCH_TOPIC,
    aggregateId: scope.sessionId, idempotencyKey: `application-submit:${digest}`, userId: scope.userId,
    sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
    jobId: scope.jobId, receiptId: scope.approvalId, constraintHash: scope.constraintHash,
    workerTaskId: scope.workerTaskId, publishedAt: new Date("2026-01-01T00:00:00Z"), attemptCount: 1 }
  const query = vi.fn(async (sql: string, _values?: unknown[]): Promise<{ command: string; rows: Record<string, unknown>[]; rowCount?: number }> => {
    if (sql.includes("completed_fill_execution_private_source_lock_v1")) return { command: "SELECT", rows: [privateSource], rowCount: 1 }
    if (sql.startsWith('SELECT "url" FROM "Job"')) return { command: "SELECT", rows: [{ url: target.submitPayload.applyUrl }], rowCount: 1 }
    return { command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [], rowCount: sql.includes('outbox."payload"') ? 1 : 0 }
  })
  const release = vi.fn()
  const client = { query, release } as unknown as PoolClient
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool
  return { pool, client, query, release }
}
beforeEach(() => {
  vi.resetAllMocks()
  binding = Object.freeze({})
  mocks.queued.mockResolvedValue({ kind: "ready" })
  mocks.post.mockResolvedValue({ kind: "approved_reviewed_unreserved" })
  mocks.claim.mockResolvedValue("claimed")
  mocks.bind.mockReturnValue(binding)
  mocks.readBinding.mockImplementation((candidate, expected) => candidate === binding ? expected : null)
  mocks.ledger.mockResolvedValue(true)
  mocks.dispatchState.mockImplementation(async (_client, identity) => identity?.sourceTurnId === "source"
    ? { executionState: "queued", dispatchState: "published", sourcePublished: true } : null)
  mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "source" })
  mocks.matchesLedgerScope.mockImplementation((identity, expectedScope, source, artifact) => identity?.sourceTurnId === source
    && identity?.artifactHash === artifact && Object.keys(expectedScope).every(key => identity?.scope?.[key] === expectedScope[key]))
  mocks.fence.mockImplementation(async (_client, _scope, _phase, write) => ({ kind: "current", value: await write() }))
})

describe("completed Fill atomic claim", () => {
  const ledger = { scope, ledgerId: "ledger", sourceTurnId: "source", artifactHash: "b".repeat(64),
    generation: 1, dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64) }
  const privateTarget = (): CompletedFillDispatchTarget => ({
    ...target, dispatchTopic: COMPLETED_FILL_DISPATCH_TOPIC,
    submitPayload: { ...target.submitPayload, personaId: "server-side", resumePath: "" },
  })
  it("commits the exact execution ledger claim on the same client as the canonical claim", async () => {
    const f = fixture(); const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => sql.includes('"resourceHash"')
      ? { command: "SELECT", rows: [{ resourceHash: ledger.artifactHash }] } : original(sql))
    await expect(claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true, "bull-lock-token")).resolves.toBe(binding)
    expect(mocks.selection).toHaveBeenCalledWith(f.client, scope)
    expect(mocks.ledger).toHaveBeenCalledOnce()
    expect(mocks.ledger.mock.calls[0]?.[0]).toBe(f.client)
    expect(mocks.dispatchState.mock.calls[0]?.[0]).toBe(f.client)
    expect(mocks.queued).toHaveBeenCalledWith(f.pool, f.client, scope, { privateDispatch: true })
    expect(mocks.post).toHaveBeenCalledWith(f.pool, f.client, scope, binding, { privateDispatch: true })
    expect(mocks.post.mock.invocationCallOrder[0]).toBeLessThan(mocks.ledger.mock.invocationCallOrder[0]!)
    expect(mocks.ledger.mock.invocationCallOrder[0]).toBeLessThan(f.query.mock.invocationCallOrder.at(-1)!)
    expect(f.query.mock.calls.at(-1)?.[0]).toBe("COMMIT")
  })
  it.each(["ledger", "source", "approval"] as const)("rolls back both claims when %s proof is unavailable", async fault => {
    const f = fixture(); const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => sql.includes('"resourceHash"')
      ? { command: "SELECT", rows: fault === "approval" ? [] : [{ resourceHash: ledger.artifactHash }] } : original(sql))
    if (fault === "source") mocks.selection.mockResolvedValue({ kind: "selected", sourceTurnId: "other" })
    if (fault === "ledger") mocks.ledger.mockResolvedValue(false)
    await expect(claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true, "bull-lock-token")).rejects.toThrow("completed_fill_claim_unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it("rejects a foreign ledger scope before taking a connection", async () => {
    const f = fixture()
    await expect(claimCompletedFillSubmission(f.pool, { ...scope, userId: "foreign" }, privateTarget(), () => true, "bull-lock-token"))
      .rejects.toThrow("completed_fill_claim_unavailable")
    expect(f.pool.connect).not.toHaveBeenCalled(); expect(mocks.ledger).not.toHaveBeenCalled()
  })
  it("does not return a capability when the combined claim commit is unconfirmed", async () => {
    const f = fixture(); const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => sql === "COMMIT" ? { command: "ROLLBACK", rows: [] }
      : sql.includes('"resourceHash"') ? { command: "SELECT", rows: [{ resourceHash: ledger.artifactHash }] } : original(sql))
    await expect(claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true, "bull-lock-token")).rejects.toThrow("completed_fill_claim_unavailable")
    expect(mocks.ledger).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledWith(true)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it("rolls back before commit if the asynchronous lease check loses ownership", async () => {
    const f = fixture(); const current = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(claimCompletedFillSubmission(f.pool, scope, target, current)).rejects.toThrow("completed_fill_claim_unavailable")
    expect(f.query).toHaveBeenCalledWith("ROLLBACK")
    expect(f.query).not.toHaveBeenCalledWith("COMMIT")
  })
  it("does not return a browser binding if asynchronous lease renewal fails after commit", async () => {
    const f = fixture(); const current = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const error = await claimCompletedFillSubmission(f.pool, scope, target, current).catch(value => value)
    expect(f.query).toHaveBeenCalledWith("COMMIT")
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
    expect(consumeConfirmedCompletedFillClaimFailure(error)).toEqual({ scope, binding })
  })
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
  it("locks private source through its bounded reader and omits process metadata from stored JSON", async () => {
    const f = fixture()
    const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => sql.includes('"resourceHash"')
      ? { command: "SELECT", rows: [{ resourceHash: ledger.artifactHash }] } : original(sql))
    await expect(claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true, "bull-lock-token")).resolves.toBe(binding)
    const delivery = f.query.mock.calls.find(([sql]) => sql.includes("completed_fill_execution_private_source_lock_v1"))
    expect(delivery?.[1]).toEqual([`application-submit-outbox-${scope.workerTaskId.slice("apply-submit-".length)}`, scope.userId])
    expect(f.query.mock.calls.some(([sql]) => sql.includes('FROM "agent_outbox"'))).toBe(false)
    expect(mocks.dispatchState.mock.calls[0]?.[1]).toMatchObject({ scope: { userId: scope.userId, workerTaskId: scope.workerTaskId }, generation: 1 })
    expect(JSON.stringify(mocks.ledger.mock.calls[0]?.[1])).not.toContain("bull-lock-token")
    expect(mocks.ledger).toHaveBeenCalledOnce()
  })
  it("retains only the exact ledger identity committed with the private binding", async () => {
    const f = fixture(); const original = f.query.getMockImplementation()!
    f.query.mockImplementation(async sql => sql.includes('"resourceHash"')
      ? { command: "SELECT", rows: [{ resourceHash: ledger.artifactHash }] } : original(sql))
    expect(readCommittedCompletedFillLedgerIdentity(binding as never, scope)).toBeNull()
    await claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true, "bull-lock-token")
    const expected = completedFillQueueClaimIdentities(scope, "source", ledger.artifactHash, "bull-lock-token")?.ledger
    expect(readCommittedCompletedFillLedgerIdentity(binding as never, scope)).toEqual(expected)
    expect(readCommittedCompletedFillLedgerIdentity(binding as never, { ...scope, userId: "foreign" })).toBeNull()
    expect(readCommittedCompletedFillLedgerIdentity(binding as never, { ...scope, executionId: "other" })).toBeNull()
  })
  it("rejects private work without its published ledger identity before connecting", async () => {
    const f = fixture()
    await expect(claimCompletedFillSubmission(f.pool, scope, privateTarget(), () => true))
      .rejects.toThrow("completed_fill_claim_unavailable")
    expect(f.pool.connect).not.toHaveBeenCalled()
    expect(f.query).not.toHaveBeenCalled()
    expect(mocks.ledger).not.toHaveBeenCalled()
  })
  it("rejects an unknown dispatch marker before any claim or delivery read", async () => {
    const f = fixture()
    const invalid = { ...target, dispatchTopic: "application.completed-fill.dispatch.v2" } as unknown as CompletedFillDispatchTarget
    await expect(claimCompletedFillSubmission(f.pool, scope, invalid, () => true)).rejects.toThrow("completed_fill_claim_unavailable")
    expect(f.query.mock.calls.some(([sql]) => sql.includes('outbox."payload"'))).toBe(false)
    expect(mocks.claim).not.toHaveBeenCalled()
  })
  it("releases only the committed frozen target, once, for the exact binding", async () => {
    const f = fixture(); const mutable = { ...target, submitPayload: { ...target.submitPayload } }
    await claimCompletedFillSubmission(f.pool, scope, mutable, () => true)
    mutable.submitPayload.applyUrl = "https://boards.greenhouse.io/other"
    expect(consumeCommittedCompletedFillTarget(Object.freeze({}) as never)).toBeNull()
    const committed = consumeCommittedCompletedFillTarget(binding as never)
    expect(committed?.submitPayload.applyUrl).toBe(target.submitPayload.applyUrl)
    expect(Object.isFrozen(committed)).toBe(true); expect(Object.isFrozen(committed?.submitPayload)).toBe(true)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it.each(["not_ready", "unavailable"])("does not claim when queued proof is %s", async kind => {
    const f = fixture(); mocks.queued.mockResolvedValue({ kind })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
  it("rejects a foreign scope before the claim", async () => {
    const f = fixture()
    await expect(claimCompletedFillSubmission(f.pool, { ...scope, approvalId: "other" }, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.pool.connect).not.toHaveBeenCalled()
  })
  it("rejects a different queued payload before the claim", async () => {
    const f = fixture()
    const wrong = { ...target, submitPayload: { ...target.submitPayload, receiptId: "other" } }
    await expect(claimCompletedFillSubmission(f.pool, scope, wrong, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.pool.connect).not.toHaveBeenCalled()
  })
  it("rejects an outbox changed before the exact row lock is acquired", async () => {
    const f = fixture()
    f.query.mockImplementation(async sql => ({ command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: false }] : [] }))
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
    expect(f.query).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE OF outbox"), expect.any(Array))
  })
  it("rejects a superseded attempt without post-claim proof", async () => {
    const f = fixture(); mocks.fence.mockResolvedValue({ kind: "superseded" })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.post).not.toHaveBeenCalled()
    expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
  it("rolls back both claim writes when the post-claim proof fails", async () => {
    const f = fixture(); mocks.post.mockResolvedValue(null)
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.claim).toHaveBeenCalledOnce(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
    expect(f.query).not.toHaveBeenCalledWith("COMMIT")
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it.each([true, false])("runs the actual claim writer under the same transaction when post-proof is %s", async accepted => {
    const f = fixture()
    const real = await vi.importActual<typeof import("../db/submission-guard.js")>("../db/submission-guard.js")
    mocks.claim.mockImplementation(real.claimUnattendedSubmissionWithClient)
    mocks.post.mockResolvedValue(accepted ? { kind: "approved_reviewed_unreserved" } : null)
    let taskWrite = false, jobWrite = false
    f.query.mockImplementation(async sql => {
      if (sql.includes('UPDATE "application_tasks"')) taskWrite = true
      if (sql.includes('UPDATE "Job"')) jobWrite = true
      if (sql === "ROLLBACK") { taskWrite = false; jobWrite = false }
      return { command: sql, rowCount: 1, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    const operation = claimCompletedFillSubmission(f.pool, scope, target, () => true)
    if (accepted) await expect(operation).resolves.toBe(binding)
    else await expect(operation).rejects.toThrow()
    expect([taskWrite, jobWrite]).toEqual([accepted, accepted])
    expect(f.query).toHaveBeenCalledWith(accepted ? "COMMIT" : "ROLLBACK")
  })
  it.each(["throw", "rollback"])("never hands off and discards a connection after uncertain commit: %s", async mode => {
    const f = fixture()
    f.query.mockImplementation(async sql => {
      if (sql === "COMMIT" && mode === "throw") throw new Error("connection lost")
      return { command: sql === "COMMIT" ? "ROLLBACK" : sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    const error = await claimCompletedFillSubmission(f.pool, scope, target, () => true).catch(value => value)
    expect(error).toBeInstanceOf(Error); expect(consumeConfirmedCompletedFillClaimFailure(error)).toBeNull()
    expect(f.release).toHaveBeenCalledWith(true)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it("rolls back if the binding is revoked after the claim", async () => {
    const f = fixture(); let current = true
    mocks.claim.mockImplementation(async () => { current = false; return "claimed" })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => current)).rejects.toThrow()
    expect(mocks.post).not.toHaveBeenCalled(); expect(f.query).toHaveBeenCalledWith("ROLLBACK")
  })
  it("does not issue the target if ownership is lost while COMMIT is completing", async () => {
    const f = fixture(); let current = true
    f.query.mockImplementation(async sql => {
      if (sql === "COMMIT") current = false
      return { command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    const error = await claimCompletedFillSubmission(f.pool, scope, target, () => current).catch(value => value)
    expect(error).toBeInstanceOf(Error)
    const authority = consumeConfirmedCompletedFillClaimFailure(error)
    expect(authority?.scope).toEqual(scope); expect(authority?.binding).toBe(binding)
    expect(consumeConfirmedCompletedFillClaimFailure(error)).toBeNull(); expect(JSON.stringify(error)).not.toContain(scope.sessionId)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it("retains only confirmed claim authority when the post-commit currentness check throws", async () => {
    const f = fixture(); let committed = false
    f.query.mockImplementation(async sql => {
      if (sql === "COMMIT") committed = true
      return { command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    const error = await claimCompletedFillSubmission(f.pool, scope, target, () => { if (committed) throw new Error("private"); return true }).catch(value => value)
    expect(consumeConfirmedCompletedFillClaimFailure(error)?.binding).toBe(binding)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
    expect(error.message).toBe("completed_fill_claim_unavailable")
  })
  it("withholds the browser target but preserves a confirmed claim if connection release fails", async () => {
    const f = fixture(); f.release.mockImplementation(() => { throw new Error("private release detail") })
    const error = await claimCompletedFillSubmission(f.pool, scope, target, () => true).catch(value => value)
    expect(consumeConfirmedCompletedFillClaimFailure(error)?.binding).toBe(binding)
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
    expect(error.message).toBe("completed_fill_claim_unavailable")
  })
  it("does not report a confirmed claim if connection release fails before commit", async () => {
    const f = fixture(); mocks.post.mockResolvedValue(null)
    f.release.mockImplementation(() => { throw new Error("private release detail") })
    const error = await claimCompletedFillSubmission(f.pool, scope, target, () => true).catch(value => value)
    expect(consumeConfirmedCompletedFillClaimFailure(error)).toBeNull()
    expect(consumeCommittedCompletedFillTarget(binding as never)).toBeNull()
  })
  it("discards a connection if rollback cannot be confirmed", async () => {
    const f = fixture(); mocks.post.mockResolvedValue(null)
    f.query.mockImplementation(async sql => {
      if (sql === "ROLLBACK") throw new Error("connection lost")
      return { command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(f.release).toHaveBeenCalledWith(true)
  })
  it("discards a connection when BEGIN cannot be confirmed", async () => {
    const f = fixture()
    f.query.mockImplementation(async sql => {
      if (sql === "BEGIN") throw new Error("connection lost")
      return { command: sql, rows: [] }
    })
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.queued).not.toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledWith(true)
  })
  it("rejects an unexpected BEGIN command before any claim read", async () => {
    const f = fixture()
    f.query.mockImplementation(async sql => ({ command: sql === "BEGIN" ? "ROLLBACK" : sql, rows: [] }))
    await expect(claimCompletedFillSubmission(f.pool, scope, target, () => true)).rejects.toThrow()
    expect(mocks.queued).not.toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledWith(true)
  })
})
