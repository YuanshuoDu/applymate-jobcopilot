import { beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import type { Pool } from "pg"
import { ActiveReviewedFillQueueUnavailableError, processTurnQueueJob, routeActiveReviewedFillQueueJob } from "./active-reviewed-fill-terminal-queue-job.js"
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
const signer = { keyId: "fixture-key", privateKey: generateKeyPairSync("ed25519").privateKey }
const input = { pool, terminalPool: pool, payload, jobId, now, leaseMs: 60_000, accountingSigner: signer }

describe("private active reviewed Fill queue routing", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.consume.mockReset() })
  it("leaves ordinary jobs untouched even when a private pool is configured", async () => {
    await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId: "ordinary-owner" } })).resolves.toBeUndefined()
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it.each([undefined, otherPool])("denies reserved jobs unless the same trusted pool is present", async terminalPool => {
    await expect(routeActiveReviewedFillQueueJob({ ...input, terminalPool })).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it("keeps reserved jobs unavailable when the process-local signer is absent", async () => {
    await expect(routeActiveReviewedFillQueueJob({ pool, terminalPool: pool, payload, jobId, now, leaseMs: 60_000 }))
      .rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it.each([
    { turnId: "turn-1", ownerId: payload.ownerId },
    { ...payload, extra: true },
  ])("rejects malformed reserved payload before private claim", async malformed => {
    await expect(routeActiveReviewedFillQueueJob({ ...input, payload: malformed })).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
    expect(now).not.toHaveBeenCalled()
  })
  it.each(["active-reviewed-fill-recovery:", "active-reviewed-fill-recovery: ", "active-reviewed-fill-recovery:bad:suffix"])(
    "keeps malformed reserved suffix %s in the private path", async ownerId => {
      mocks.consume.mockResolvedValueOnce(null)
      await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId } }))
        .rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
      expect(mocks.consume).toHaveBeenCalledOnce()
    },
  )
  it("passes the actual Bull job ID, same pool and lease clock to the consumer", async () => {
    mocks.consume.mockResolvedValueOnce({ status: "completed", finalItemId: "final-1", events: [] })
    await expect(routeActiveReviewedFillQueueJob(input)).resolves.toEqual({ status: "completed" })
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith({ pool, payload, jobId, now: nowValue, leaseMs: 60_000, accountingSigner: signer })
  })
  it("passes the process-local signer only for a reserved owner and exact pool", async () => {
    mocks.consume.mockResolvedValueOnce({ status: "interrupted" })
    await expect(routeActiveReviewedFillQueueJob({ ...input, accountingSigner: signer })).resolves.toEqual({ status: "completed" })
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith({ pool, payload, jobId, now: nowValue, leaseMs: 60_000, accountingSigner: signer })
    mocks.consume.mockClear()
    await expect(routeActiveReviewedFillQueueJob({ ...input, terminalPool: otherPool, accountingSigner: signer }))
      .rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    await expect(routeActiveReviewedFillQueueJob({ ...input, payload: { ...payload, ownerId: "ordinary-owner" }, accountingSigner: signer })).resolves.toBeUndefined()
    expect(mocks.consume).not.toHaveBeenCalled()
  })
  it.each([undefined, "wrong-generation", turnJobId(payload.turnId, 16)])("passes an uncertain job ID through for claim validation", async id => {
    mocks.consume.mockResolvedValueOnce(null)
    await expect(routeActiveReviewedFillQueueJob({ ...input, jobId: id })).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).toHaveBeenCalledWith(expect.objectContaining({ jobId: id }))
  })
  it("keeps replay or unavailable claims retryable instead of completing the Bull delivery", async () => {
    mocks.consume.mockResolvedValue(null)
    await expect(routeActiveReviewedFillQueueJob(input)).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    await expect(routeActiveReviewedFillQueueJob(input)).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).toHaveBeenCalledTimes(2)
  })
  it("sanitizes an uncertain private transaction and leaves it for Bull retry", async () => {
    const unknown = new Error("sensitive transaction detail")
    mocks.consume.mockRejectedValueOnce(unknown).mockResolvedValueOnce(null)
    const rejection = routeActiveReviewedFillQueueJob(input)
    await expect(rejection).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    await expect(rejection).rejects.not.toThrow("sensitive transaction detail")
    await expect(routeActiveReviewedFillQueueJob(input)).rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(mocks.consume).toHaveBeenCalledTimes(2)
  })
  it("uses the ordinary processor only for unreserved payloads", async () => {
    const ordinary = vi.fn().mockResolvedValue({ status: "waiting" })
    await expect(processTurnQueueJob({ ...input, payload: { ...payload, ownerId: "ordinary-owner" } }, ordinary))
      .resolves.toEqual({ status: "waiting" })
    const forbiddenFallback = vi.fn()
    await expect(processTurnQueueJob({ ...input, accountingSigner: undefined }, forbiddenFallback))
      .rejects.toBeInstanceOf(ActiveReviewedFillQueueUnavailableError)
    expect(ordinary).toHaveBeenCalledOnce()
    expect(forbiddenFallback).not.toHaveBeenCalled()
  })
})
