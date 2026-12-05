import { createPublicKey } from "node:crypto"
import { describe, expect, it, vi } from "vitest"

import { createRecoveryFactories, createRecoverySigner, createHeldWorkerTurnQueueFactory, holdFinalFillResponse, rejectModelExecution,
  reviewedFixtureBootstrapOptions } from "./application-task-full-loop.active-reviewed-fill-recovery.fixture-support.mjs"

describe("active reviewed Fill recovery fixture support", () => {
  it("holds only the final completed Fill response before the stream completes", async () => {
    const say = vi.fn(), model = { adapter: { async *stream() {
      yield { type: "text_delta", text: "The synthetic application fill reached its durable review boundary." }
      yield { type: "completed", finishReason: "stop" }
    } } }
    let release!: () => void
    const held = holdFinalFillResponse(model, say, () => new Promise<void>(resolve => { release = resolve }))
    const emitted: unknown[] = []
    const running = (async () => { for await (const event of held.adapter.stream({})) emitted.push(event) })()
    await vi.waitFor(() => expect(say).toHaveBeenCalledWith("ACTIVE_REVIEWED_FILL_FINAL_HELD"))
    expect(emitted).toEqual([{ type: "text_delta", text: "The synthetic application fill reached its durable review boundary." }])
    release()
    await running
    expect(emitted[1]).toEqual({ type: "completed", finishReason: "stop" })
  })

  it("does not hold a different model result", async () => {
    const say = vi.fn(), model = { adapter: { async *stream() {
      yield { type: "text_delta", text: "unrelated" }
      yield { type: "completed", finishReason: "stop" }
    } } }
    const emitted = []
    for await (const event of holdFinalFillResponse(model, say).adapter.stream({})) emitted.push(event)
    expect(emitted).toHaveLength(2)
    expect(say).not.toHaveBeenCalled()
  })

  it("marks an accidental ordinary model execution in the private recovery worker", async () => {
    const say = vi.fn(), model = { adapter: { async *stream() { yield { type: "completed", finishReason: "stop" } } } }
    const stream = rejectModelExecution(model, say).adapter.stream({})
    await expect(stream.next()).rejects.toThrow("active_reviewed_fill_recovery_model_invoked")
    expect(say).toHaveBeenCalledWith("ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED")
  })

  it("keeps the signer process local and passes recovery only through explicit factories", () => {
    const say = vi.fn(), signer = createRecoverySigner(say), marker = say.mock.calls[0]?.[0]
    expect(typeof signer.privateKey.export).toBe("function")
    expect(typeof marker).toBe("string")
    const match = /^ACTIVE_REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY ([A-Za-z0-9._-]+) ([A-Za-z0-9_-]+)$/.exec(marker as string)
    expect(match?.[1]).toBe(signer.keyId)
    const publicKey = createPublicKey(Buffer.from(match![2]!, "base64url").toString("utf8"))
    expect(publicKey.asymmetricKeyType).toBe("ed25519")
    expect(marker).not.toContain("PRIVATE KEY")

    const pool = {}, queue = {}, ownerId = "fixture-owner", intervalMs = 250
    const createTurnQueue = vi.fn(options => options), startTurnRecoveryScanner = vi.fn(() => "scanner")
    const factories = createRecoveryFactories({ pool, signer, createTurnQueue, startTurnRecoveryScanner })
    expect(factories.turnQueueFactory({ pool, execute: vi.fn() })).toMatchObject({ leaseMs: 15_000, heartbeatMs: 2_000,
      activeReviewedFillRecovery: { accountingSigner: signer } })
    expect(factories.turnRecoveryFactory(pool, queue, ownerId, intervalMs)).toBe("scanner")
    expect(startTurnRecoveryScanner).toHaveBeenCalledWith(pool, queue, ownerId, intervalMs,
      { activeReviewedFillDispatchRecovery: true })
  })

  it("preserves existing bootstrap options outside the private recovery fixture", () => {
    const subagents = { intervalMs: 10, queue: {} }, base = { waitResolver: { enabled: true }, subagents }
    const options = { bootstrapOptions: () => base }
    expect(reviewedFixtureBootstrapOptions(options, {}, { reviewedSource: false, recoveryOptions: undefined }))
      .toEqual({ ...base, subagents: { ...subagents, intervalMs: 250 } })
    expect(reviewedFixtureBootstrapOptions(options, {}, { reviewedSource: true, recoveryOptions: { turnQueueFactory: vi.fn() } }))
      .toMatchObject({ waitResolver: base.waitResolver, turnRecoveryIntervalMs: 250, subagents: { queue: subagents.queue, intervalMs: 250 } })
  })

  it("keeps the held predecessor queue on ordinary recovery without a private signer", async () => {
    const createTurnQueue = vi.fn(options => options), turnQueueFactory = createHeldWorkerTurnQueueFactory(createTurnQueue)
    const queueOptions = turnQueueFactory({ pool: {}, execute: vi.fn() })
    expect(queueOptions).toMatchObject({ leaseMs: 15_000, heartbeatMs: 2_000 })
    expect(queueOptions).not.toHaveProperty("activeReviewedFillRecovery")
    expect(createTurnQueue).toHaveBeenCalledOnce()
  })
})
