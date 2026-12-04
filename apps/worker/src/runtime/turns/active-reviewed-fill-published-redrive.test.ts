import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LeasePool } from "./lease.js"
import { turnJobId } from "./recovery-scanner-common.js"

const deps = vi.hoisted(() => ({ fence: vi.fn(), lock: vi.fn(), reclaim: vi.fn(), link: vi.fn(), verified: vi.fn(), approval: vi.fn(), generation: vi.fn() }))
vi.mock("../../db/source-material-fence.js", () => ({ acquireSourceMaterialFence: deps.fence }))
vi.mock("../../db/active-reviewed-fill-submit-generation.js", () => ({ readActiveReviewedFillSubmitGenerationReceipt: deps.generation }))
vi.mock("../../queue/application-submit-fence.js", () => ({ lockApplicationSubmitFence: deps.lock }))
vi.mock("../approval/pg-store.js", () => ({ createPgApprovalStore: () => ({ inspectSubmissionInTransaction: deps.approval }) }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({ readActiveReviewedFillReclaimReceipt: deps.reclaim }))
vi.mock("./active-reviewed-fill-dispatch-link.js", () => ({
  activeReviewedFillRecoveryOwner: (id: string) => `active-reviewed-fill-recovery:${id}`,
  readActiveReviewedFillDispatchLinkForClaim: deps.link,
}))
vi.mock("./active-reviewed-fill-dispatch-recovery.js", () => ({ hasVerifiedActiveReviewedFillSubmission: deps.verified }))

import { redrivePublishedActiveReviewedFillDispatches } from "./active-reviewed-fill-published-redrive.js"

function item(turnId: string) {
  const receipt = { userId: "user", sessionId: "session", turnId, fillTurnId: turnId, rootTaskId: `root-${turnId}`,
    applicationTaskId: `app-${turnId}`, jobId: `job-${turnId}`, workerTaskId: `worker-${turnId}`,
    approvalId: `approval-${turnId}`, constraintHash: "a".repeat(64), artifactHash: "b".repeat(64),
    consumedAt: "2030-01-01T00:00:00.000Z", priorDispatchAttemptCount: 4, queuedLeaseVersion: 3, queuedRevision: 5,
    sourceTurnId: `source-${turnId}`, reservationId: `reservation-${turnId}`, executionId: `execution-${turnId}`,
    startEventId: `evt_execution-${turnId}`, generationEventId: `evt_reviewed_submit_generation_execution-${turnId}`,
    turnOwnerId: "old-worker", turnLeaseVersion: 2, turnLeaseStartedAt: "2030-01-01T00:00:00.000Z",
    generationLeaseExpiresAt: "2030-01-01T00:00:30.000Z", turnRevision: 4, rootAttemptCount: 1,
    fillerTaskId: `filler-${turnId}`, fillerAttemptCount: 1 }
  const reclaim = { outboxId: `reclaim-${turnId}`, idempotencyKey: `reclaim-key-${turnId}`, receipt }
  const link = { userId: "user", sessionId: "session", turnId, rootTaskId: receipt.rootTaskId,
    dispatchId: `dispatch-${turnId}`, dispatchKey: `turn-dispatch:${turnId}`, dispatchGeneration: 5,
    dispatchOwnerId: `active-reviewed-fill-recovery:${reclaim.outboxId}` }
  return { receipt, reclaim, link }
}

function harness(turnIds = ["turn-1"]) {
  const entries = new Map(turnIds.map(id => [id, item(id)]))
  const query = vi.fn(async (sql: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number; command?: string }> => {
    if (sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0, command: sql }
    if (sql === "BEGIN" || sql.startsWith("SELECT set_config")) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_outbox" AS link JOIN')) return { rows: turnIds.map(turnId => ({ sessionId: "session", turnId, linkId: `link-${turnId}` })), rowCount: turnIds.length }
    if (sql.includes('SELECT turn."id",turn."sessionId",turn."userId"')) return { rows: [{ id: values[0], sessionId: "session", userId: "user" }], rowCount: 1 }
    if (sql.includes('SELECT "id","userId","status" FROM "agent_sessions"')) return { rows: [{ id: "session", userId: "user", status: "running" }], rowCount: 1 }
    if (sql.startsWith('SELECT "id","error" FROM "agent_turns"')) return { rows: [{ id: values[0], error: null }], rowCount: 1 }
    if (sql.startsWith('SELECT "id" FROM "submission_attempt"')) {
      const current = [...entries.values()].find(x => x.receipt.approvalId === values[0])!
      return { rows: [{ id: current.receipt.reservationId }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT "id" FROM "application_task_events"')) return { rows: [{ id: values[0] }], rowCount: 1 }
    if (sql.includes('clock_timestamp() AS "checkedAt"') && sql.includes("submission_terminal_observed")) {
      const at = new Date("2030-01-01T00:00:00Z")
      return { rows: [{ id: "terminal-event", createdAt: at, checkedAt: at }], rowCount: 1 }
    }
    if (sql.includes('FROM "application_task_events"') && sql.includes("submission_execution_settled")) {
      const r = [...entries.values()].find(x => x.receipt.applicationTaskId === values[0])!.receipt
      const data = { executionId: r.executionId, workerTaskId: r.workerTaskId, applicationTaskId: r.applicationTaskId,
        userId: r.userId, jobId: r.jobId, sessionId: r.sessionId, fillTurnId: r.fillTurnId, approvalId: r.approvalId, constraintHash: r.constraintHash }
      const at = new Date("2030-01-01T00:00:00Z")
      return { rows: [{ id: r.startEventId, type: "submission_execution_started", actor: "worker", body: "Submit execution started", data, createdAt: at },
        { id: "settled-event", type: "submission_execution_settled", actor: "worker", body: "Submit execution settled", data, createdAt: at }], rowCount: 2 }
    }
    if (sql.includes('FROM "agent_outbox" WHERE "id"=$1 AND "idempotencyKey"=$2')) {
      const current = [...entries.values()].find(x => x.reclaim.outboxId === values[0] || x.link.dispatchId === values[0])
      if (!current) return { rows: [], rowCount: 0 }
      const { reclaim, receipt, link } = current
      if (values[0] === reclaim.outboxId) return { rows: [{ id: reclaim.outboxId, topic: "agent.reviewed-fill.active-reclaim.v1",
        aggregateId: "session", idempotencyKey: reclaim.idempotencyKey, payload: receipt, publishedAt: null, attemptCount: 0, lastError: null }], rowCount: 1 }
      return { rows: [{ id: link.dispatchId, topic: "agent.turn.dispatch", aggregateId: "session", idempotencyKey: link.dispatchKey,
        payload: { turnId: link.turnId, sessionId: "session", ownerId: link.dispatchOwnerId },
        publishedAt: new Date("2030-01-01T00:00:00Z"), attemptCount: 6, lastError: null }], rowCount: 1 }
    }
    throw new Error("unexpected query")
  })
  const client = { query, release: vi.fn() }
  const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as LeasePool
  deps.reclaim.mockImplementation(async (_client, scope: { turnId: string }) => entries.get(scope.turnId)?.reclaim ?? null)
  deps.link.mockImplementation(async (_client, basis: { receipt: { turnId: string } }) => entries.get(basis.receipt.turnId)?.link ?? null)
  deps.generation.mockImplementation(async (_client, scope: { turnId: string }) => {
    const r = entries.get(scope.turnId)?.receipt
    return r ? { ...r, turnLeaseExpiresAt: r.generationLeaseExpiresAt } : null
  })
  deps.approval.mockImplementation(async (_client, _id, identity: { fillTurnId: string }) => {
    const data = entries.get(identity.fillTurnId)!
    return { status: "consumed", consumedAt: data.receipt.consumedAt, decidedAt: data.receipt.consumedAt,
      scopeHash: data.receipt.constraintHash, scope: { resourceHash: data.receipt.artifactHash, toolCallId: `application-submit:${data.receipt.applicationTaskId}` } }
  })
  const queue = { getJobPresence: vi.fn().mockResolvedValue("missing"),
    add: vi.fn(async (_name: string, _payload: unknown, options?: { jobId?: string }) => ({ id: options?.jobId })) }
  return { pool, client, queue, entries }
}

describe("published active reviewed Fill redrive", () => {
  beforeEach(() => { vi.clearAllMocks(); deps.fence.mockResolvedValue(undefined); deps.lock.mockResolvedValue("current"); deps.verified.mockResolvedValue(true) })

  it("re-adds only the acknowledged same job after exact approval and source checks without database writes", async () => {
    const h = harness()
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(1)
    const data = h.entries.get("turn-1")!
    expect(h.queue.add).toHaveBeenCalledWith("turn", { turnId: "turn-1", sessionId: "session", ownerId: data.link.dispatchOwnerId },
      { jobId: turnJobId("turn-1", 5), attempts: 5 })
    expect(deps.lock.mock.invocationCallOrder[0]).toBeLessThan(deps.verified.mock.invocationCallOrder[0]!)
    expect(deps.approval).toHaveBeenCalledWith(expect.anything(), data.receipt.approvalId, expect.objectContaining({
      userId: "user", sessionId: "session", fillTurnId: "turn-1", applicationTaskId: data.receipt.applicationTaskId,
      constraintHash: data.receipt.constraintHash }))
    expect(h.client.query.mock.calls.some(([sql]) => /^(UPDATE|INSERT|DELETE)/.test(sql))).toBe(false)
  })

  it.each(["present", "unavailable", "opaque"])("does not add for %s lookup", async presence => {
    const h = harness(); h.queue.getJobPresence.mockResolvedValue(presence)
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it("does not nominate without the explicit presence capability", async () => {
    const h = harness(); const queue = { add: h.queue.add }
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, queue, 10)).resolves.toBe(0)
    expect(h.pool.connect).not.toHaveBeenCalled()
  })

  it("rejects an unbounded page before touching the database", async () => {
    const h = harness()
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 51)).rejects.toThrow(RangeError)
    expect(h.pool.connect).not.toHaveBeenCalled()
  })

  it("skips a second scanner when the first exact job is now present", async () => {
    const first = harness(), second = harness()
    const shared = { getJobPresence: vi.fn().mockResolvedValueOnce("missing").mockResolvedValueOnce("present"), add: first.queue.add }
    await expect(redrivePublishedActiveReviewedFillDispatches(first.pool, shared, 10)).resolves.toBe(1)
    await expect(redrivePublishedActiveReviewedFillDispatches(second.pool, shared, 10)).resolves.toBe(0)
    expect(shared.add).toHaveBeenCalledOnce()
  })

  it("advances its bounded cursor so an existing earlier job cannot starve a later missing job", async () => {
    const h = harness(["turn-1", "turn-2"]), query = h.client.query.getMockImplementation()!
    h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('FROM "agent_outbox" AS link JOIN')) {
        const turnId = values[2] === null ? "turn-1" : values[2] === "link-turn-1" ? "turn-2" : null
        return { rows: turnId ? [{ sessionId: "session", turnId, linkId: `link-${turnId}` }] : [], rowCount: turnId ? 1 : 0 }
      }
      return query(sql, values)
    })
    h.queue.getJobPresence.mockResolvedValueOnce("present").mockResolvedValueOnce("missing")
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 1)).resolves.toBe(0)
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 1)).resolves.toBe(1)
    expect(h.queue.add).toHaveBeenCalledWith("turn", expect.objectContaining({ turnId: "turn-2" }),
      { jobId: turnJobId("turn-2", 5), attempts: 5 })
  })

  it.each(["missing approval", "wrong status", "wrong consumed time", "wrong artifact", "wrong tool"])("rejects %s", async variant => {
    const h = harness(), data = h.entries.get("turn-1")!
    const approval = { status: "consumed", consumedAt: data.receipt.consumedAt, decidedAt: data.receipt.consumedAt,
      scopeHash: data.receipt.constraintHash, scope: { resourceHash: data.receipt.artifactHash, toolCallId: `application-submit:${data.receipt.applicationTaskId}` } }
    if (variant === "wrong status") approval.status = "approved"
    if (variant === "wrong consumed time") approval.consumedAt = "2031-01-01T00:00:00.000Z"
    if (variant === "wrong artifact") approval.scope.resourceHash = "c".repeat(64)
    if (variant === "wrong tool") approval.scope.toolCallId = "other"
    deps.approval.mockResolvedValueOnce(variant === "missing approval" ? null : approval)
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it.each(["superseded", "unverified", "missing reclaim", "missing link", "wrong generation", "wrong owner"])("rejects %s", async variant => {
    const h = harness(), data = h.entries.get("turn-1")!
    if (variant === "superseded") deps.lock.mockResolvedValueOnce("superseded")
    if (variant === "unverified") deps.verified.mockResolvedValueOnce(false)
    if (variant === "missing reclaim") deps.reclaim.mockResolvedValueOnce(null)
    if (variant === "missing link") deps.link.mockResolvedValueOnce(null)
    if (variant === "wrong generation") deps.link.mockResolvedValueOnce({ ...data.link, dispatchGeneration: 9 })
    if (variant === "wrong owner") deps.link.mockResolvedValueOnce({ ...data.link, userId: "foreign" })
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it.each(["missing generation", "unlocked generation", "wrong lease", "wrong reservation", "wrong start", "wrong settled", "wrong timeline"])("rejects %s in the original execution", async variant => {
    const h = harness(), query = h.client.query.getMockImplementation()!
    if (variant === "missing generation") deps.generation.mockResolvedValueOnce(null)
    if (variant === "wrong lease") deps.generation.mockImplementationOnce(async (_client, scope: { turnId: string }) => {
      const r = h.entries.get(scope.turnId)!.receipt
      return { ...r, turnLeaseVersion: r.turnLeaseVersion + 1, turnLeaseExpiresAt: r.generationLeaseExpiresAt }
    })
    h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const result = await query(sql, values)
      if (variant === "unlocked generation" && sql.startsWith('SELECT "id" FROM "application_task_events"')) return { rows: [], rowCount: 0 }
      if (variant === "wrong reservation" && sql.startsWith('SELECT "id" FROM "submission_attempt"')) return { rows: [{ id: "foreign" }], rowCount: 1 }
      if (variant === "wrong timeline" && sql.includes('clock_timestamp() AS "checkedAt"') && sql.includes("submission_terminal_observed")) {
        return { rows: [{ id: "terminal-event", createdAt: new Date("2029-01-01T00:00:00Z"), checkedAt: new Date("2030-01-01T00:00:00Z") }], rowCount: 1 }
      }
      if (sql.includes('FROM "application_task_events"') && sql.includes("submission_execution_settled")) {
        if (variant === "wrong start") return { ...result, rows: result.rows.map(value => ({ ...value, id: "other" })) }
        if (variant === "wrong settled") return { ...result, rows: result.rows.map(value => ({ ...value, body: "other" })) }
      }
      return result
    })
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it.each(["paused", "waiting_for_user", "completed"])("does not enqueue while the Session is %s", async status => {
    const h = harness(), query = h.client.query.getMockImplementation()!
    h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('SELECT "id","userId","status" FROM "agent_sessions"')) {
        return { rows: [{ id: "session", userId: "user", status }], rowCount: 1 }
      }
      return query(sql, values)
    })
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.getJobPresence).not.toHaveBeenCalled()
    expect(h.queue.add).not.toHaveBeenCalled()
  })

  it.each([{ attemptCount: 7 }, { publishedAt: null }, { lastError: "failure" }, { aggregateId: "foreign" }, { payload: {} }])
    ("rejects a drifted published dispatch %#", async override => {
      const h = harness(), query = h.client.query.getMockImplementation()!
      h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
        const result = await query(sql, values)
        if (sql.includes('FROM "agent_outbox" WHERE "id"=$1 AND "idempotencyKey"=$2') && sql.includes("FOR UPDATE")) {
          return { ...result, rows: result.rows.map(value => ({ ...value, ...override })) }
        }
        return result
      })
      await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
      expect(h.queue.add).not.toHaveBeenCalled()
    })

  it.each([{ status: "completed" }, { revision: 6 }, { leaseOwnerId: "another-worker" }])
    ("uses the real queued-Turn verifier to reject drift %#", async override => {
      const actual = await vi.importActual<typeof import("./active-reviewed-fill-dispatch-recovery.js")>("./active-reviewed-fill-dispatch-recovery.js")
      const h = harness(), query = h.client.query.getMockImplementation()!
      h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
        if (sql.includes('SELECT session."id",session."userId"')) return { rows: [{ id: "session", userId: "user" }], rowCount: 1 }
        if (sql.includes('turn."status",turn."source"')) return { rows: [{ id: "turn-1", status: "queued", source: "user",
          executionMode: "canonical_task_graph", rootTaskId: "root-turn-1", leaseOwnerId: null, leaseStartedAt: null,
          leaseExpiresAt: null, leaseVersion: 3, revision: 5, completedAt: null, notStopped: true, notPaused: true,
          notStoppedByReceipt: true, ...override }], rowCount: 1 }
        return query(sql, values)
      })
      deps.verified.mockImplementation(actual.hasVerifiedActiveReviewedFillSubmission)
      await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
      expect(h.queue.add).not.toHaveBeenCalled()
    })

  it("does not report success for a failed or opaque add and continues another candidate", async () => {
    const h = harness(["turn-1", "turn-2"])
    h.queue.add.mockRejectedValueOnce(new Error("unavailable"))
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(1)
    expect(h.queue.add).toHaveBeenCalledTimes(2)
    const opaque = harness(); opaque.queue.add.mockResolvedValueOnce({ id: undefined })
    await expect(redrivePublishedActiveReviewedFillDispatches(opaque.pool, opaque.queue, 10)).resolves.toBe(0)
  })

  it("continues another candidate when the first presence lookup fails", async () => {
    const h = harness(["turn-1", "turn-2"])
    h.queue.getJobPresence.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce("missing")
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(1)
    expect(h.queue.add).toHaveBeenCalledOnce()
    expect(h.queue.add).toHaveBeenCalledWith("turn", expect.objectContaining({ turnId: "turn-2" }),
      { jobId: turnJobId("turn-2", 5), attempts: 5 })
  })

  it("does not report a definite redrive when the read transaction commit is unconfirmed", async () => {
    const h = harness(), query = h.client.query.getMockImplementation()!
    let commits = 0
    h.client.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      if (sql === "COMMIT" && ++commits === 2) return { rows: [], rowCount: 0, command: "ROLLBACK" }
      return query(sql, values)
    })
    await expect(redrivePublishedActiveReviewedFillDispatches(h.pool, h.queue, 10)).resolves.toBe(0)
    expect(h.queue.add).toHaveBeenCalledOnce()
    expect(h.client.release).toHaveBeenCalledWith(true)
  })
})
