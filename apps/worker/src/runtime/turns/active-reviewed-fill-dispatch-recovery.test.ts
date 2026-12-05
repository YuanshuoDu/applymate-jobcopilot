import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT } from "../../db/active-reviewed-fill-submit-generation.js"
const mocks = vi.hoisted(() => ({
  sourceFence: vi.fn(), generation: vi.fn(), submitted: vi.fn(), record: vi.fn(), readReclaim: vi.fn(), arm: vi.fn(), approvalStore: vi.fn(),
  order: [] as string[],
}))
vi.mock("../../db/source-material-fence.js", () => ({ acquireSourceMaterialFence: mocks.sourceFence }))
vi.mock("../../db/active-reviewed-fill-submit-generation.js", () => ({
  ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT: "reviewed_fill_submit_generation_captured",
  ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA: "agent-harness.v2.active-reviewed-fill-submit-generation.v1",
  readActiveReviewedFillSubmitGenerationReceipt: mocks.generation,
}))
vi.mock("./approved-fill-settled-terminal-proof.js", () => ({ readExpiredActiveReviewedFillSubmittedProof: mocks.submitted }))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({
  recordActiveReviewedFillReclaimReceipt: mocks.record, readActiveReviewedFillReclaimReceipt: mocks.readReclaim,
}))
vi.mock("./active-reviewed-fill-dispatch-link.js", () => ({ armActiveReviewedFillDispatchLink: mocks.arm }))
vi.mock("../approval/pg-store.js", () => ({ createPgApprovalStore: mocks.approvalStore }))
import { hasActiveReviewedFillSubmitGenerationCapture, reclaimExpiredActiveReviewedFillTurn } from "./active-reviewed-fill-dispatch-recovery.js"

const owner = { userId: "user-a", sessionId: "session-a", turnId: "turn-a" }
const startedAt = new Date("2026-12-01T11:00:00.000Z")
const expiredAt = new Date("2026-12-01T12:00:00.000Z")
const checkedAt = new Date("2026-12-01T12:05:00.000Z")
const generation = {
  schemaVersion: "agent-harness.v2.active-reviewed-fill-submit-generation.v1", ...owner, fillTurnId: owner.turnId,
  rootTaskId: "root-a", turnOwnerId: "worker-a", turnLeaseVersion: 4, turnLeaseStartedAt: startedAt.toISOString(),
  turnLeaseExpiresAt: expiredAt.toISOString(), turnRevision: 12, rootAttemptCount: 1, rootLeaseOwnerId: "worker-a",
  rootLeaseExpiresAt: expiredAt.toISOString(), fillerTaskId: "filler-a", fillerAttemptCount: 2,
  applicationTaskId: "application-a", jobId: "job-a", workerTaskId: "worker-task-a", approvalId: "approval-a",
  constraintHash: "c".repeat(64), reservationId: "attempt-a", artifactHash: "a".repeat(64), consumedAt: "2026-12-01T10:00:00.000Z",
  executionId: "execution-a", startEventId: "evt_execution-a", sourceTurnId: "source-a",
}
const generationData = { ...generation }
const submitted = {
  userId: owner.userId, sessionId: owner.sessionId, fillTurnId: owner.turnId, rootTaskId: generation.rootTaskId,
  applicationTaskId: generation.applicationTaskId, jobId: generation.jobId, workerTaskId: generation.workerTaskId,
  rootAttemptCount: generation.rootAttemptCount, fillerTaskId: generation.fillerTaskId, fillerAttemptCount: generation.fillerAttemptCount,
  sourceTurnId: generation.sourceTurnId,
  turnOwnerId: generation.turnOwnerId, turnLeaseVersion: generation.turnLeaseVersion,
  turnLeaseStartedAt: generation.turnLeaseStartedAt, turnLeaseExpiresAt: generation.turnLeaseExpiresAt,
  approvalId: generation.approvalId, approvalScopeHash: generation.constraintHash, approvalConsumedAt: generation.consumedAt,
  submissionAttemptId: generation.reservationId, artifactHash: generation.artifactHash, executionId: generation.executionId,
  startedEventId: generation.startEventId,
}
const reclaim = { outboxId: "reclaim-a", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn-a:4:execution-a",
  receipt: { queuedLeaseVersion: 5, queuedRevision: 13 } }
const link = { queuedLeaseVersion: 5, queuedRevision: 13 }

function recoveryPool(captured: boolean, captureError?: Error) {
  const calls: Array<[string, unknown[]?]> = []
  const turn = { ...owner, id: owner.turnId, rootTaskId: generation.rootTaskId, source: "user", executionMode: "canonical_task_graph",
    leaseOwnerId: generation.turnOwnerId, leaseVersion: 4, leaseStartedAt: startedAt, leaseExpiresAt: expiredAt,
    revision: 12, sessionUserId: owner.userId, sessionStatus: "running", queuedLeaseVersion: 5, queuedRevision: 13, checkedAt }
  const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push([sql, params])
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] }
    if (sql.startsWith('SELECT "id","userId","status" FROM "agent_sessions"')) { mocks.order.push("session"); return { rows: [{ id: owner.sessionId, userId: owner.userId, status: "running" }] } }
    if (sql.includes("WITH wall_clock")) { mocks.order.push("turn"); return { rows: [turn] } }
    if (sql.includes("current_setting")) return { rows: [{ value: owner.userId }] }
    if (sql.includes("set_config")) return { rows: [] }
    if (sql.includes("SELECT EXISTS") && sql.includes("application_task_events")) {
      mocks.order.push("capture")
      if (captureError) throw captureError
      return { rows: [{ found: captured }] }
    }
    if (sql.includes("JOIN \"application_task_events\" event")) { mocks.order.push("generation"); return { rows: [{ ...generation,
      id: generation.applicationTaskId, fillTurnSessionId: owner.sessionId, fillTurnUserId: owner.userId, data: generationData }] } }
    if (sql.startsWith("UPDATE \"agent_turns\"")) { mocks.order.push("update"); return { rows: [{ id: owner.turnId, sessionId: owner.sessionId,
      userId: owner.userId, leaseVersion: 5, revision: 13 }], rowCount: 1 } }
    throw new Error("unexpected recovery SQL")
  }), release: vi.fn() }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, client, calls }
}

beforeEach(() => { vi.resetAllMocks(); mocks.order.length = 0 })

describe("active reviewed Fill captured-origin routing", () => {
  it("keeps ordinary opt-in recovery on the generic path when no capture exists", async () => {
    mocks.sourceFence.mockImplementation(async () => { mocks.order.push("source") })
    const fake = recoveryPool(false)
    const result = await reclaimExpiredActiveReviewedFillTurn(fake.pool as never, owner, checkedAt)
    expect(mocks.order).toEqual(["source", "session", "turn", "capture", "update"])
    await expect(Promise.resolve(result)).resolves.toEqual({
      turnId: owner.turnId, sessionId: owner.sessionId, previousLeaseVersion: 4,
    })
    expect(fake.calls.findIndex(([sql]) => sql.includes("application_task_events")))
      .toBeLessThan(fake.calls.findIndex(([sql]) => sql.startsWith('UPDATE "agent_turns"')))
    expect(mocks.order).toEqual(["source", "session", "turn", "capture", "update"])
    expect(mocks.submitted).not.toHaveBeenCalled()
    expect(mocks.record).not.toHaveBeenCalled()
  })

  it("does not reclaim a captured Turn before exact submitted-state proof", async () => {
    mocks.sourceFence.mockImplementation(async () => { mocks.order.push("source") })
    mocks.generation.mockImplementation(async () => { mocks.order.push("generation-proof"); return generation })
    mocks.submitted.mockImplementation(async () => { mocks.order.push("proof"); return null })
    const fake = recoveryPool(true)
    await expect(reclaimExpiredActiveReviewedFillTurn(fake.pool as never, owner, checkedAt)).resolves.toBeNull()
    expect(mocks.order).toEqual(["source", "session", "turn", "capture", "generation", "generation-proof", "proof"])
    expect(mocks.submitted).toHaveBeenCalledOnce()
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    expect(mocks.record).not.toHaveBeenCalled()
    expect(mocks.arm).not.toHaveBeenCalled()
    expect(mocks.order).toEqual(["source", "session", "turn", "capture", "generation", "generation-proof", "proof"])
  })

  it("rolls back the proof transaction when the capture read is uncertain", async () => {
    const error = new Error("capture read unavailable")
    mocks.sourceFence.mockImplementation(async () => { mocks.order.push("source") })
    const fake = recoveryPool(true, error)
    await expect(reclaimExpiredActiveReviewedFillTurn(fake.pool as never, owner, checkedAt)).rejects.toBe(error)
    expect(fake.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(([sql]) => sql.startsWith('UPDATE "agent_turns"'))).toBe(false)
    expect(mocks.record).not.toHaveBeenCalled()
    expect(mocks.arm).not.toHaveBeenCalled()
  })

  it("records reclaim and dispatch link only after exact submitted proof in the locked transaction", async () => {
    mocks.sourceFence.mockImplementation(async () => { mocks.order.push("source") })
    mocks.generation.mockImplementation(async () => { mocks.order.push("generation-proof"); return generation })
    mocks.submitted.mockImplementation(async () => { mocks.order.push("proof"); return submitted })
    mocks.record.mockImplementation(async () => { mocks.order.push("record"); return true })
    mocks.readReclaim.mockResolvedValue(reclaim)
    mocks.arm.mockImplementation(async () => { mocks.order.push("arm"); return link })
    mocks.approvalStore.mockReturnValue({ inspectSubmissionInTransaction: vi.fn() })
    const fake = recoveryPool(true)
    const result = await reclaimExpiredActiveReviewedFillTurn(fake.pool as never, owner, checkedAt)
    expect(mocks.order).toEqual(["source", "session", "turn", "capture", "generation", "generation-proof", "proof", "record", "update", "arm"])
    await expect(Promise.resolve(result)).resolves.toMatchObject({
      turnId: owner.turnId, sessionId: owner.sessionId, previousLeaseVersion: 4, activeReviewedFillCaptured: true,
    })
    expect(mocks.submitted).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ expectedTurnRevision: 12 }))
  })

  it("recognizes only an event attached to the exact owned Fill Turn", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("current_setting")) return { rows: [{ value: "previous-user" }] }
      if (sql.includes("set_config")) return { rows: [] }
      return { rows: [{ found: true }] }
    })
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, owner)).resolves.toBe(true)

    expect(query).toHaveBeenCalledTimes(4)
    expect(query.mock.calls[1]?.[1]).toEqual([owner.userId])
    expect(query.mock.calls[3]?.[1]).toEqual(["previous-user"])
    expect(query.mock.calls[2]?.[1]).toEqual([owner.turnId, owner.sessionId, owner.userId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT])
    const sql = String(query.mock.calls[2]?.[0])
    expect(sql).toContain('app."fillTurnId"=$1')
    expect(sql).toContain('app."fillTurnSessionId"=$2')
    expect(sql).toContain('app."fillTurnUserId"=$3')
    expect(sql).toContain('event."taskId"=app."id"')
    expect(sql).not.toContain('"data"')
    expect(sql).not.toContain('"body"')
  })

  it("treats a missing marker as no capture and malformed scope as unavailable", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("current_setting")) return { rows: [{ value: null }] }
      if (sql.includes("set_config")) return { rows: [] }
      return { rows: [{ found: false }] }
    })
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, owner)).resolves.toBe(false)
    const calls = query.mock.calls.length
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, { ...owner, userId: " user-a" })).resolves.toBe(false)
    expect(query).toHaveBeenCalledTimes(calls)
  })
})
