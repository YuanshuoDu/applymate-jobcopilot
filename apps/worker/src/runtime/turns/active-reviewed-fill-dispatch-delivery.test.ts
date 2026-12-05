import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  events: [] as string[], reclaim: null as unknown, link: null as unknown, capture: false,
}))
vi.mock("../../db/source-material-fence.js", () => ({
  acquireSourceMaterialFence: vi.fn(async (_client: unknown, userIds: string[]) => { state.events.push(`source:${userIds[0]}`) }),
}))
vi.mock("./active-reviewed-fill-dispatch-recovery.js", () => ({
  hasActiveReviewedFillSubmitGenerationCapture: vi.fn(async () => state.capture),
}))
vi.mock("./active-reviewed-fill-reclaim-receipt.js", () => ({
  readActiveReviewedFillReclaimReceipt: vi.fn(async () => state.reclaim),
}))
vi.mock("./active-reviewed-fill-dispatch-link.js", () => ({
  activeReviewedFillRecoveryOwner: (id: string) => `active-reviewed-fill-recovery:${id}`,
  readActiveReviewedFillDispatchLinkForClaim: vi.fn(async () => state.link),
}))

import { dispatchWithActiveReviewedFillFence } from "./active-reviewed-fill-dispatch-delivery.js"
import { turnJobId } from "./recovery-scanner-common.js"
import { readActiveReviewedFillDispatchLinkForClaim } from "./active-reviewed-fill-dispatch-link.js"
import { readActiveReviewedFillReclaimReceipt } from "./active-reviewed-fill-reclaim-receipt.js"

const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "active-reviewed-fill-recovery:reclaim-1" }
const candidate = {
  id: "dispatch-1", aggregateId: "session-1", topic: "agent.turn.dispatch", idempotencyKey: "turn-dispatch:turn-1",
  payload, attemptCount: 4, publishedAt: null, lastError: null,
} as const
const reclaim = {
  outboxId: "reclaim-1", idempotencyKey: "active-reviewed-fill-reclaim:v1:turn-1:3",
  receipt: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" },
}
const link = {
  dispatchId: candidate.id, dispatchKey: candidate.idempotencyKey, dispatchOwnerId: payload.ownerId, dispatchGeneration: 4,
  sessionId: "session-1", turnId: "turn-1", userId: "user-1", rootTaskId: "root-1",
  queuedLeaseVersion: 9, queuedRevision: 7,
}

function makeDb(ack = true, dispatchRow: Record<string, unknown> = candidate) {
  const events = state.events
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") { events.push(sql); return { rows: [], rowCount: 1 } }
      if (sql.includes("SELECT turn.\"userId\"")) { events.push("owner"); return { rows: [{ userId: "user-1" }], rowCount: 1 } }
      if (sql.includes("set_config")) { events.push("guc"); return { rows: [], rowCount: 1 } }
      if (sql.includes("FROM \"agent_sessions\"")) {
        events.push("session")
        return values?.[1] === "user-1" ? { rows: [{ id: "session-1", userId: "user-1" }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (sql.includes("FROM \"agent_turns\"")) {
        events.push("turn")
        return { rows: [{ id: "turn-1", sessionId: "session-1", userId: "user-1", rootTaskId: "root-1",
          source: "user", executionMode: "canonical_task_graph", status: "queued", leaseOwnerId: null,
          leaseStartedAt: null, leaseExpiresAt: null, leaseVersion: 9, revision: 7, completedAt: null }], rowCount: 1 }
      }
      if (sql.includes("FROM \"agent_outbox\" WHERE \"id\"=$1")) { events.push("outbox"); return { rows: [dispatchRow], rowCount: 1 } }
      if (sql.startsWith("UPDATE \"agent_outbox\"")) { events.push("ack"); return { rows: ack ? [{ id: candidate.id, attemptCount: 5, publishedAt: new Date() }] : [], rowCount: ack ? 1 : 0 } }
      if (sql.startsWith("UPDATE \"agent_outbox\" SET")) { events.push("quarantine"); return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    }),
    release: vi.fn(),
  }
  return { pool: { connect: vi.fn().mockResolvedValue(client) }, client }
}

function input(fake: ReturnType<typeof makeDb>, queue: { add: ReturnType<typeof vi.fn> }, reserved = true) {
  return { pool: fake.pool as never, queue: queue as never, candidate, payload, reserved, markGenericAddFailure: vi.fn(async () => undefined) }
}

describe("active reviewed Fill linked dispatch delivery", () => {
  beforeEach(() => { state.events.length = 0; state.reclaim = reclaim; state.link = link; state.capture = false })

  it("publishes only the exact linked generation under source, Session, Turn, outbox order", async () => {
    const fake = makeDb(), queue = { add: vi.fn().mockResolvedValue(undefined) }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).resolves.toBe("published")
    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId("turn-1", 4), attempts: 5 })
    expect(state.events.indexOf("source:user-1")).toBeLessThan(state.events.indexOf("session"))
    expect(state.events.indexOf("session")).toBeLessThan(state.events.indexOf("turn"))
    expect(state.events.indexOf("turn")).toBeLessThan(state.events.indexOf("outbox"))
    expect(state.events).toContain("COMMIT")
    expect(state.events).not.toContain("quarantine")
    expect(readActiveReviewedFillReclaimReceipt).toHaveBeenCalledWith(fake.client, { userId: "user-1", sessionId: "session-1", turnId: "turn-1" })
    expect(readActiveReviewedFillDispatchLinkForClaim).toHaveBeenCalledWith(fake.client, reclaim)
  })

  it("uses a bounded identity hint only to enter the tenant fence before rereading the reserved row", async () => {
    const fake = makeDb(), queue = { add: vi.fn().mockResolvedValue(undefined) }
    const nominated = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", dispatchId: candidate.id }
    await expect(dispatchWithActiveReviewedFillFence({ ...input(fake, queue), candidate: nominated, payload: undefined }))
      .resolves.toBe("published")

    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId("turn-1", 4), attempts: 5 })
    expect(state.events).not.toContain("owner")
    expect(state.events.indexOf("source:user-1")).toBeLessThan(state.events.indexOf("guc"))
    expect(state.events.indexOf("guc")).toBeLessThan(state.events.indexOf("session"))
    expect(state.events.indexOf("session")).toBeLessThan(state.events.indexOf("turn"))
    expect(state.events.indexOf("turn")).toBeLessThan(state.events.indexOf("outbox"))
  })

  it("does not queue a nominated row when the owner or dispatch identity fails locked reread", async () => {
    const queue = { add: vi.fn() }
    const foreign = makeDb()
    await expect(dispatchWithActiveReviewedFillFence({ ...input(foreign, queue),
      candidate: { userId: "user-2", sessionId: "session-1", turnId: "turn-1", dispatchId: candidate.id }, payload: undefined }))
      .resolves.toBe("skipped")
    const mismatch = makeDb()
    await expect(dispatchWithActiveReviewedFillFence({ ...input(mismatch, queue),
      candidate: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", dispatchId: "dispatch-other" }, payload: undefined }))
      .resolves.toBe("skipped")
    expect(queue.add).not.toHaveBeenCalled()
  })

  it("leaves missing or generation-mismatched links pending", async () => {
    state.link = { ...link, dispatchGeneration: 5 }
    const fake = makeDb(), queue = { add: vi.fn() }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).resolves.toBe("skipped")
    expect(queue.add).not.toHaveBeenCalled()
    expect(state.events).not.toContain("ack")
  })

  it("rejects a link whose owner scope differs from the locked Turn", async () => {
    state.link = { ...link, userId: "user-2" }
    const fake = makeDb(), queue = { add: vi.fn() }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).resolves.toBe("skipped")
    expect(queue.add).not.toHaveBeenCalled()
    expect(state.events).not.toContain("ack")
  })

  it("preserves reserved generation and payload when queue acknowledgement is uncertain", async () => {
    const fake = makeDb(), queue = { add: vi.fn().mockRejectedValue(new Error("redis")) }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).rejects.toThrow("active_reviewed_fill_dispatch_uncertain")
    expect(queue.add).toHaveBeenCalledWith("turn", payload, { jobId: turnJobId("turn-1", 4), attempts: 5 })
    expect(state.events).toContain("ROLLBACK")
    expect(state.events).not.toContain("ack")
    expect(state.events).not.toContain("quarantine")
  })

  it("retries uncertain enqueue with the same linked generation and Bull job id", async () => {
    const fake = makeDb(), queue = { add: vi.fn().mockRejectedValueOnce(new Error("ack lost")).mockResolvedValueOnce(undefined) }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).rejects.toThrow("active_reviewed_fill_dispatch_uncertain")
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).resolves.toBe("published")
    expect(queue.add.mock.calls.map(([, , options]) => options?.jobId)).toEqual([turnJobId("turn-1", 4), turnJobId("turn-1", 4)])
  })

  it("rolls back an unconfirmed publish mark without advancing the linked row", async () => {
    const fake = makeDb(false), queue = { add: vi.fn().mockResolvedValue(undefined) }
    await expect(dispatchWithActiveReviewedFillFence(input(fake, queue))).rejects.toThrow("active_reviewed_fill_dispatch_uncertain")
    expect(queue.add).toHaveBeenCalledOnce()
    expect(state.events).toContain("ROLLBACK")
    expect(state.events).not.toContain("COMMIT")
  })

  it("keeps an ordinary pending delivery held while an active submission capture exists", async () => {
    state.capture = true
    const ordinary = { ...candidate, payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1" } }
    const fake = makeDb(true, ordinary), queue = { add: vi.fn() }
    const inputValue = { ...input(fake, queue, false), candidate: ordinary, payload: ordinary.payload }
    await expect(dispatchWithActiveReviewedFillFence(inputValue)).resolves.toBe("skipped")
    expect(queue.add).not.toHaveBeenCalled()
    expect(state.events).not.toContain("ack")
  })

  it("keeps the existing ordinary add-failure writer under the opt-in fence", async () => {
    const ordinary = { ...candidate, payload: { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1" } }
    const fake = makeDb(true, ordinary), queue = { add: vi.fn().mockRejectedValue(new Error("redis")) }
    const delivery = { ...input(fake, queue, false), candidate: ordinary, payload: ordinary.payload }
    await expect(dispatchWithActiveReviewedFillFence(delivery)).rejects.toThrow("redis")
    expect(delivery.markGenericAddFailure).toHaveBeenCalledOnce()
    expect(state.events).toContain("ROLLBACK")
  })
})
