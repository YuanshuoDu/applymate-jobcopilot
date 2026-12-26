import { beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import type { Pool } from "pg"
import { routeActiveReviewedFillQueueJob } from "./active-reviewed-fill-terminal-queue-job.js"
import { turnJobId } from "./recovery-scanner-common.js"
import "./active-reviewed-fill-dispatch-link.js"

const mocks = vi.hoisted(() => ({ consume: vi.fn() }))
vi.mock("./active-reviewed-fill-terminal-consumer.js", () => ({ consumeActiveReviewedFillTerminal: mocks.consume }))

const pool = { connect: vi.fn() } as unknown as Pool
const otherPool = { connect: vi.fn() } as unknown as Pool
const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "active-reviewed-fill-recovery:receipt-1" }
const nowValue = new Date("2026-12-01T10:00:00.000Z")
const now = vi.fn(() => nowValue)
const jobId = turnJobId(payload.turnId, 17)
const input = { pool, terminalPool: pool, payload, jobId, now, leaseMs: 60_000 }
const signer = { keyId: "fixture-key", privateKey: generateKeyPairSync("ed25519").privateKey }

describe("private active reviewed Fill queue routing", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.consume.mockReset() })
  it("leaves ordinary jobs untouched even when a private pool is configured", async () => {
    await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId: "ordinary-owner" } })).resolves.toBeUndefined()
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it.each([undefined, otherPool])("denies reserved jobs unless the same trusted pool is present", async terminalPool => {
    await expect(routeActiveReviewedFillQueueJob({ ...input, terminalPool })).resolves.toEqual({ status: "skipped",
      reasonCode: "active_reviewed_fill_unavailable", terminalStage: "worker_capability" })
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it.each(["active-reviewed-fill-recovery:", "active-reviewed-fill-recovery: ", "active-reviewed-fill-recovery:bad:suffix"])(
    "keeps malformed reserved suffix %s in the private path", async ownerId => {
      mocks.consume.mockResolvedValueOnce(null)
      await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId } }))
        .resolves.toEqual({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "input" })
      expect(mocks.consume).toHaveBeenCalledOnce()
    },
  )
  it("passes the actual Bull job ID, same pool and lease clock to the consumer", async () => {
    mocks.consume.mockResolvedValueOnce({ status: "completed", finalItemId: "final-1", events: [] })
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "completed" })
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pool, payload, jobId, now: nowValue, leaseMs: 60_000,
      onStage: expect.any(Function) }))
  })
  it("passes the process-local signer only for a reserved owner and exact pool", async () => {
    mocks.consume.mockResolvedValueOnce({ status: "interrupted" })
    await expect(routeActiveReviewedFillQueueJob({ ...input, accountingSigner: signer })).resolves.toEqual({ status: "completed" })
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pool, payload, jobId, now: nowValue, leaseMs: 60_000,
      accountingSigner: signer, onStage: expect.any(Function) }))
    mocks.consume.mockClear()
    await expect(routeActiveReviewedFillQueueJob({ ...input, terminalPool: otherPool, accountingSigner: signer })).resolves.toMatchObject({ status: "skipped" })
    await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId: "ordinary-owner" }, accountingSigner: signer })).resolves.toBeUndefined()
    expect(mocks.consume).not.toHaveBeenCalled()
  })
  it.each([undefined, "wrong-generation", turnJobId(payload.turnId, 16)])("passes an uncertain job ID through for claim validation", async id => {
    mocks.consume.mockResolvedValueOnce(null)
    await expect(routeActiveReviewedFillQueueJob({ ...input, jobId: id })).resolves.toEqual({ status: "skipped",
      reasonCode: "active_reviewed_fill_unavailable", terminalStage: "input" })
    expect(mocks.consume).toHaveBeenCalledWith(expect.objectContaining({ jobId: id }))
  })
  it("does not turn a replay or unavailable claim into a successful completion", async () => {
    mocks.consume.mockResolvedValue(null)
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "input" })
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "input" })
    expect(mocks.consume).toHaveBeenCalledTimes(2)
  })
  it("returns only the terminal consumer fixed stage on an unavailable claim", async () => {
    mocks.consume.mockImplementationOnce(async ({ onStage }: { onStage?: (stage: "settled_proof") => void }) => {
      onStage?.("settled_proof")
      return null
    })
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "skipped",
      reasonCode: "active_reviewed_fill_unavailable", terminalStage: "settled_proof" })
  })
  it("propagates unknown commit and routes a retry through the same private consumer", async () => {
    const unknown = new Error("commit acknowledgement unknown")
    mocks.consume.mockRejectedValueOnce(unknown).mockResolvedValueOnce(null)
    await expect(routeActiveReviewedFillQueueJob(input)).rejects.toBe(unknown)
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "input" })
    expect(mocks.consume).toHaveBeenCalledTimes(2)
  })
})
