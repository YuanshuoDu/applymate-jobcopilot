import { describe, expect, it, vi } from "vitest"
import { createCompletedFillStopBarriers } from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"

const token = "fixture-attempt-token"
const request = Object.freeze({ fixtureRequest: true })

function transport(acknowledgement: unknown = Object.freeze({ status: "started", attemptToken: token })) {
  let resolve!: (value: unknown) => void
  const pending = new Promise<unknown>(done => { resolve = done })
  const proceed = vi.fn(() => pending)
  const close = vi.fn(async () => "closed" as const)
  const handle = Object.freeze({ request, attemptToken: token, continue: proceed, close })
  return { handle, acknowledgement, pending, resolve, proceed, close }
}

describe("completed Fill guarded Stop order barriers", () => {
  it("holds Stop-first only after the armed boundary and accepts one exact release", async () => {
    const barrier = createCompletedFillStopBarriers("stop-first")
    const arrival = barrier.afterArmed(new AbortController().signal)
    expect(() => barrier.afterArmed(new AbortController().signal)).toThrow("completed_fill_barrier_phase_unavailable")
    await expect(barrier.waitForPhase("armed_before_grant")).resolves.toBe("armed_before_grant")
    expect(barrier.release("ack_before_release")).toBe(false)
    expect(barrier.release("armed_before_grant")).toBe(true)
    expect(barrier.release("armed_before_grant")).toBe(false)
    await expect(arrival).resolves.toBeUndefined()
  })

  it("holds the original request's exact ACK before returning it to the gate", async () => {
    const barrier = createCompletedFillStopBarriers("grant-first")
    const source = transport()
    const wrapped = barrier.decorateTransport(source.handle)
    const controller = new AbortController()
    const continuation = wrapped.continue(controller.signal)
    expect(source.proceed).toHaveBeenCalledOnce()
    expect(barrier.release("ack_before_release")).toBe(false)
    source.resolve(source.acknowledgement)
    await expect(barrier.waitForPhase("ack_before_release")).resolves.toBe("ack_before_release")
    expect(barrier.release("armed_before_grant")).toBe(false)
    expect(barrier.release("ack_before_release")).toBe(true)
    expect(await continuation).toBe(source.acknowledgement)
    expect(wrapped.request).toBe(request)
    expect(wrapped.attemptToken).toBe(token)
    expect(source.proceed).toHaveBeenCalledOnce()
    expect(barrier.release("ack_before_release")).toBe(false)
    await expect(wrapped.close()).resolves.toBe("closed")
    expect(source.close).toHaveBeenCalledOnce()
  })

  it("does not return a held ACK after abort and joins the one original close", async () => {
    const barrier = createCompletedFillStopBarriers("grant-first")
    const source = transport()
    const wrapped = barrier.decorateTransport(source.handle)
    const controller = new AbortController()
    const continuation = wrapped.continue(controller.signal)
    source.resolve(source.acknowledgement)
    await barrier.waitForPhase("ack_before_release")
    controller.abort()
    await expect(continuation).rejects.toThrow("completed_fill_barrier_closed")
    await expect(wrapped.close()).resolves.toBe("closed")
    expect(barrier.release("ack_before_release")).toBe(false)
    expect(source.close).toHaveBeenCalledOnce()
  })

  it("unblocks a held continuation when teardown closes the exact transport", async () => {
    const barrier = createCompletedFillStopBarriers("grant-first")
    const source = transport()
    const wrapped = barrier.decorateTransport(source.handle)
    const continuation = wrapped.continue(new AbortController().signal)
    source.resolve(source.acknowledgement)
    await barrier.waitForPhase("ack_before_release")
    await expect(barrier.close()).resolves.toBe("closed")
    await expect(continuation).rejects.toThrow("completed_fill_barrier_closed")
    expect(source.close).toHaveBeenCalledOnce()
    expect(barrier.release("ack_before_release")).toBe(false)
  })

  it("rejects an unresolved real continuation when its transport closes", async () => {
    const barrier = createCompletedFillStopBarriers("grant-first")
    const source = transport()
    const wrapped = barrier.decorateTransport(source.handle)
    expect(() => barrier.decorateTransport(source.handle)).toThrow("completed_fill_barrier_transport_unavailable")
    const continuation = wrapped.continue(new AbortController().signal)
    await expect(barrier.close()).resolves.toBe("closed")
    await expect(barrier.waitForPhase("ack_before_release")).rejects.toThrow("completed_fill_barrier_closed")
    await expect(continuation).rejects.toThrow("completed_fill_barrier_closed")
    source.resolve(source.acknowledgement)
    expect(barrier.release("ack_before_release")).toBe(false)
    expect(source.close).toHaveBeenCalledOnce()
  })

  it("never reaches the ACK phase for a mismatched token or ambiguous result", async () => {
    const barrier = createCompletedFillStopBarriers("grant-first")
    const source = transport(Object.freeze({ status: "started", attemptToken: "different" }))
    const wrapped = barrier.decorateTransport(source.handle)
    const pending = wrapped.continue(new AbortController().signal)
    source.resolve(source.acknowledgement)
    await expect(pending).rejects.toThrow("completed_fill_barrier_ack_unverified")
    expect(barrier.release("ack_before_release")).toBe(false)
    await wrapped.close()
    expect(source.close).toHaveBeenCalledOnce()
  })

  it("rejects malformed, duplicate and wrong-order controls", async () => {
    expect(() => createCompletedFillStopBarriers("other")).toThrow("completed_fill_barrier_order_invalid")
    expect(() => createCompletedFillStopBarriers("constructor")).toThrow("completed_fill_barrier_order_invalid")
    expect(() => createCompletedFillStopBarriers("toString")).toThrow("completed_fill_barrier_order_invalid")
    const barrier = createCompletedFillStopBarriers("grant-first")
    expect(() => barrier.decorateTransport({ ...transport().handle, extra: true })).toThrow("completed_fill_barrier_transport_invalid")
    expect(barrier.release("ack_before_release")).toBe(false)
    const other = createCompletedFillStopBarriers("stop-first")
    await other.close()
    await expect(other.waitForPhase("armed_before_grant")).rejects.toThrow("completed_fill_barrier_closed")
  })
})
