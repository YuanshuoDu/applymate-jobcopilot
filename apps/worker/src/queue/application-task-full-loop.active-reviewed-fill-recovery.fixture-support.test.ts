import { describe, expect, it, vi } from "vitest"

type FixtureModelEvent = { type: string; text?: string; finishReason?: string }
type FixtureModel = { adapter: { stream(request: unknown): AsyncIterable<FixtureModelEvent> } }
type QueueOptions = Record<string, unknown>
type FixtureSupport = {
  createActiveReviewedFillRecoveryFactories(input: {
    pool: object
    accountingSigner: { keyId: string; privateKey: object }
    createTurnQueue(options: QueueOptions): unknown
    startTurnRecoveryScanner(pool: object, queue: object, ownerId: string, intervalMs: number,
      options: { activeReviewedFillDispatchRecovery: true }): unknown
  }): {
    turnQueueFactory(options: QueueOptions): unknown
    turnRecoveryFactory(pool: object, queue: object, ownerId: string, intervalMs: number): unknown
  }
  createHeldWorkerTurnQueueFactory(createTurnQueue: (options: QueueOptions) => unknown): (options: QueueOptions) => unknown
  holdFinalFillResponse<T extends FixtureModel>(model: T, report: (marker: string) => void, hold?: () => Promise<void>): T
  rejectModelExecution<T extends FixtureModel>(model: T, report: (marker: string) => void): T
}

async function loadFixtureSupport(): Promise<FixtureSupport> {
  const value: unknown = await import(new URL("./application-task-full-loop.active-reviewed-fill-recovery.fixture-support.mjs", import.meta.url).href)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("active_reviewed_recovery_fixture_support_invalid")
  const exports = value as Record<string, unknown>
  const names = ["createActiveReviewedFillRecoveryFactories", "createHeldWorkerTurnQueueFactory", "holdFinalFillResponse", "rejectModelExecution"]
  if (!names.every(name => typeof exports[name] === "function")) throw new Error("active_reviewed_recovery_fixture_support_invalid")
  return value as unknown as FixtureSupport
}

describe("active reviewed Fill recovery fixture support", () => {
  it("holds only the final completed Fill response before the stream completes", async () => {
    const { holdFinalFillResponse } = await loadFixtureSupport()
    const report = vi.fn(), model = { adapter: { async *stream() {
      yield { type: "text_delta", text: "The synthetic application fill reached its durable review boundary." }
      yield { type: "completed", finishReason: "stop" }
    } } }
    let release!: () => void
    const held = holdFinalFillResponse(model, report, () => new Promise<void>(resolve => { release = resolve }))
    const emitted: unknown[] = []
    const running = (async () => { for await (const event of held.adapter.stream({})) emitted.push(event) })()
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith("ACTIVE_REVIEWED_FILL_FINAL_HELD"))
    expect(emitted).toEqual([{ type: "text_delta", text: "The synthetic application fill reached its durable review boundary." }])
    release()
    await running
    expect(emitted[1]).toEqual({ type: "completed", finishReason: "stop" })
  })

  it("does not hold a different model result", async () => {
    const { holdFinalFillResponse } = await loadFixtureSupport()
    const report = vi.fn(), model = { adapter: { async *stream() {
      yield { type: "text_delta", text: "unrelated" }
      yield { type: "completed", finishReason: "stop" }
    } } }
    const emitted = []
    for await (const event of holdFinalFillResponse(model, report).adapter.stream({})) emitted.push(event)
    expect(emitted).toHaveLength(2)
    expect(report).not.toHaveBeenCalled()
  })

  it("marks an accidental ordinary model execution in the private recovery worker", async () => {
    const { rejectModelExecution } = await loadFixtureSupport()
    const report = vi.fn(), model = { adapter: { async *stream() { yield { type: "completed", finishReason: "stop" } } } }
    const stream = rejectModelExecution(model, report).adapter.stream({})
    await expect(stream.next()).rejects.toThrow("active_reviewed_fill_recovery_model_invoked")
    expect(report).toHaveBeenCalledWith("ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED")
  })

  it("passes the exact pool and signer only through the private recovery factories", async () => {
    const { createActiveReviewedFillRecoveryFactories } = await loadFixtureSupport()
    const pool = {}, signer = { keyId: "fixture-key", privateKey: {} }, queue = {}, ownerId = "fixture-owner", intervalMs = 250
    const createTurnQueue = vi.fn(options => options), startTurnRecoveryScanner = vi.fn(() => "scanner")
    const factories = createActiveReviewedFillRecoveryFactories({ pool, accountingSigner: signer, createTurnQueue, startTurnRecoveryScanner })
    expect(factories.turnQueueFactory({ pool, execute: vi.fn() })).toMatchObject({
      activeReviewedFillTerminalPool: pool, activeReviewedFillAccountingSigner: signer,
    })
    expect(() => factories.turnQueueFactory({ pool: {}, execute: vi.fn() })).toThrow("reviewed_active_recovery_pool_mismatch")
    expect(factories.turnRecoveryFactory(pool, queue, ownerId, intervalMs)).toBe("scanner")
    expect(startTurnRecoveryScanner).toHaveBeenCalledWith(pool, queue, ownerId, intervalMs,
      { activeReviewedFillDispatchRecovery: true })
  })

  it("keeps the held predecessor queue on ordinary recovery without a private signer", async () => {
    const { createHeldWorkerTurnQueueFactory } = await loadFixtureSupport()
    const createTurnQueue = vi.fn(options => options), turnQueueFactory = createHeldWorkerTurnQueueFactory(createTurnQueue)
    const queueOptions = turnQueueFactory({ pool: {}, execute: vi.fn() })
    expect(queueOptions).toMatchObject({ leaseMs: 15_000, heartbeatMs: 2_000 })
    expect(queueOptions).not.toHaveProperty("activeReviewedFillAccountingSigner")
    expect(createTurnQueue).toHaveBeenCalledOnce()
  })
})
