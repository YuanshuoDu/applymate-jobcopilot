import type { Pool, PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"

import { createObjectiveSubmissionFenceAcquisition, OBJECTIVE_SUBMISSION_FENCE_ACQUISITION_TIMEOUT_MS } from "./objective-submission-fence-acquisition.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakeClient(query = vi.fn().mockResolvedValue({ rows: [] })) {
  return { query, release: vi.fn() } as unknown as PoolClient & { release: ReturnType<typeof vi.fn> }
}

describe("Objective submission fence acquisition", () => {
  it("removes a cancelled FIFO permit waiter so later callers can proceed", async () => {
    const owner = createObjectiveSubmissionFenceAcquisition({ timeoutMs: 1_000 })
    const ownerRelease = await owner.acquirePermit()
    const cancelledController = new AbortController()
    const waiting = createObjectiveSubmissionFenceAcquisition({ parentSignal: cancelledController.signal, timeoutMs: 1_000 })
    const waitingPermit = waiting.acquirePermit()

    cancelledController.abort()
    await expect(waitingPermit).resolves.toBeNull()
    ownerRelease?.()

    const next = createObjectiveSubmissionFenceAcquisition({ timeoutMs: 1_000 })
    const nextRelease = await next.acquirePermit()
    expect(nextRelease).toEqual(expect.any(Function))
    nextRelease?.()
    owner.dispose(); waiting.dispose(); next.dispose()
  })

  it("releases a pool client that arrives after checkout cancellation", async () => {
    const checkout = deferred<PoolClient>()
    const client = fakeClient()
    const controller = new AbortController()
    const acquisition = createObjectiveSubmissionFenceAcquisition({ parentSignal: controller.signal, timeoutMs: 1_000 })

    const connect = vi.fn(() => checkout.promise)
    const pending = acquisition.connect({ connect } as unknown as Pick<Pool, "connect">)
    await Promise.resolve()
    expect(connect).toHaveBeenCalledOnce()
    controller.abort()
    await expect(pending).resolves.toBeNull()
    checkout.resolve(client)
    await vi.waitFor(() => expect(client.release).toHaveBeenCalledOnce())

    expect(client.release).toHaveBeenCalledOnce()
    acquisition.dispose()
  })

  it("keeps only one outstanding late checkout per pool across cancelled acquisitions", async () => {
    const checkout = deferred<PoolClient>()
    const client = fakeClient()
    const connect = vi.fn(() => checkout.promise)
    const pool = { connect } as unknown as Pick<Pool, "connect">
    const firstController = new AbortController()
    const first = createObjectiveSubmissionFenceAcquisition({ parentSignal: firstController.signal, timeoutMs: 1_000 })
    const firstPending = first.connect(pool)
    firstController.abort()
    await expect(firstPending).resolves.toBeNull()

    const nextController = new AbortController()
    const next = createObjectiveSubmissionFenceAcquisition({ parentSignal: nextController.signal, timeoutMs: 1_000 })
    const nextPending = next.connect(pool)
    await Promise.resolve()
    expect(connect).toHaveBeenCalledOnce()
    nextController.abort()
    await expect(nextPending).resolves.toBeNull()

    checkout.resolve(client)
    await Promise.resolve()
    await Promise.resolve()
    expect(connect).toHaveBeenCalledOnce()
    expect(client.release).toHaveBeenCalledOnce()
    first.dispose(); next.dispose()
  })

  it("does not hold the shared permit behind an unresolved late checkout on the options-free path", async () => {
    const checkout = deferred<PoolClient>()
    const lateClient = fakeClient()
    const connect = vi.fn().mockImplementationOnce(() => checkout.promise).mockResolvedValueOnce(fakeClient())
    const pool = { connect } as unknown as Pick<Pool, "connect">
    const objectiveController = new AbortController()
    const objective = createObjectiveSubmissionFenceAcquisition({ parentSignal: objectiveController.signal, timeoutMs: 1_000 })
    const objectivePermit = await objective.acquirePermit()
    const objectivePending = objective.connect(pool)
    let ordinaryPermit: (() => void) | null = null
    let successorPermit: (() => void) | null = null
    const ordinary = createObjectiveSubmissionFenceAcquisition()
    const successor = createObjectiveSubmissionFenceAcquisition()

    try {
      await Promise.resolve()
      expect(connect).toHaveBeenCalledOnce()
      objectiveController.abort()
      await expect(objectivePending).resolves.toBeNull()
      objectivePermit?.()

      ordinaryPermit = await ordinary.acquirePermit()
      const ordinaryPending = ordinary.connect(pool)
      let settled = false
      void ordinaryPending.then(() => { settled = true })
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 100 })
      await expect(ordinaryPending).resolves.toBeNull()
      expect(ordinary.cancellation()).toBe("unavailable")
      expect(connect).toHaveBeenCalledOnce()
      ordinaryPermit?.()
      ordinaryPermit = null

      successorPermit = await successor.acquirePermit()
      expect(successorPermit).toEqual(expect.any(Function))
      successorPermit?.()
      successorPermit = null

      checkout.resolve(lateClient)
      await vi.waitFor(() => expect(lateClient.release).toHaveBeenCalledOnce())
      expect(lateClient.release).toHaveBeenCalledOnce()
      expect(connect).toHaveBeenCalledOnce()
    } finally {
      checkout.resolve(lateClient)
      objectivePermit?.()
      ordinaryPermit?.()
      successorPermit?.()
      objective.dispose()
      ordinary.dispose()
      successor.dispose()
    }
  })

  it("keeps an options-free acquisition successful when no late checkout is outstanding", async () => {
    const client = fakeClient()
    const connect = vi.fn().mockResolvedValue(client)
    const acquisition = createObjectiveSubmissionFenceAcquisition()
    const permit = await acquisition.acquirePermit()

    try {
      const tracked = await acquisition.connect({ connect } as unknown as Pick<Pool, "connect">)

      expect(tracked?.client).toBe(client)
      expect(acquisition.cancellation()).toBeNull()
      expect(connect).toHaveBeenCalledOnce()
      tracked?.release()
      expect(client.release).toHaveBeenCalledOnce()
    } finally {
      permit?.()
      acquisition.dispose()
    }
  })

  it("does not dispatch pool checkout or SQL after a synchronous abort", async () => {
    const checkoutController = new AbortController()
    const checkout = vi.fn().mockResolvedValue(fakeClient())
    const checkoutAcquisition = createObjectiveSubmissionFenceAcquisition({ parentSignal: checkoutController.signal })
    const pendingCheckout = checkoutAcquisition.connect({ connect: checkout } as unknown as Pick<Pool, "connect">)
    checkoutController.abort()
    await expect(pendingCheckout).resolves.toBeNull()
    expect(checkout).not.toHaveBeenCalled()
    checkoutAcquisition.dispose()

    const queryController = new AbortController()
    const query = vi.fn().mockResolvedValue({ rows: [] })
    const queryAcquisition = createObjectiveSubmissionFenceAcquisition({ parentSignal: queryController.signal })
    const tracked = await queryAcquisition.connect({ connect: vi.fn().mockResolvedValue(fakeClient(query)) } as unknown as Pick<Pool, "connect">)
    const pendingQuery = tracked!.queryClient.query("SELECT 1")
    queryController.abort()
    await expect(pendingQuery).rejects.toThrow("Objective submission fence acquisition ended")
    expect(query).not.toHaveBeenCalled()
    queryAcquisition.dispose()
  })

  it("keeps the prior no-deadline behavior when no Objective cancellation is supplied", async () => {
    vi.useFakeTimers()
    try {
      const acquisition = createObjectiveSubmissionFenceAcquisition()
      const release = await acquisition.acquirePermit()
      await vi.advanceTimersByTimeAsync(OBJECTIVE_SUBMISSION_FENCE_ACQUISITION_TIMEOUT_MS + 1)

      expect(acquisition.cancellation()).toBeNull()
      release?.()
      acquisition.dispose()
    } finally { vi.useRealTimers() }
  })

  it("destroys an active client and rejects its pending query when cancellation wins", async () => {
    const queryResult = deferred<{ rows: unknown[] }>()
    const client = fakeClient(vi.fn(() => queryResult.promise))
    const controller = new AbortController()
    const acquisition = createObjectiveSubmissionFenceAcquisition({ parentSignal: controller.signal, timeoutMs: 1_000 })
    const tracked = await acquisition.connect({ connect: vi.fn().mockResolvedValue(client) } as unknown as Pick<Pool, "connect">)

    const query = tracked!.queryClient.query("SELECT 1")
    controller.abort()
    await expect(query).rejects.toThrow("Objective submission fence acquisition ended")
    expect(tracked?.isReleased).toBe(true)
    expect(client.release).toHaveBeenCalledWith(expect.any(Error))

    queryResult.resolve({ rows: [] })
    acquisition.dispose()
  })

  it("enforces its deadline while an active transaction query is pending", async () => {
    const client = fakeClient(vi.fn(() => new Promise(() => undefined)))
    const acquisition = createObjectiveSubmissionFenceAcquisition({ timeoutMs: 5 })
    const tracked = await acquisition.connect({ connect: vi.fn().mockResolvedValue(client) } as unknown as Pick<Pool, "connect">)

    const query = tracked!.queryClient.query("SELECT pg_advisory_xact_lock(1)")
    const rejection = expect(query).rejects.toThrow("Objective submission fence acquisition ended")
    await new Promise(resolve => setTimeout(resolve, 10))

    await rejection
    expect(acquisition.cancellation()).toBe("timed_out")
    expect(client.release).toHaveBeenCalledWith(expect.any(Error))
    acquisition.dispose()
  })
})
