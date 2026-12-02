import type { Page, Request } from "playwright-core"
import { describe, expect, it, vi } from "vitest"
import type { CompletedFillBrowserOptions } from "./application-completed-fill-browser.js"
import type { ReviewedSubmissionStartAck } from "./application-submission-route-gate.js"
// @ts-expect-error Fixture-only JavaScript module has no declaration; Vitest resolves it directly.
import { COMPLETED_FILL_GRANT_FIRST_ACK_HELD, COMPLETED_FILL_STOP_FIRST_ARMED, createCompletedFillStopOrderBarriers } from "./application-task-full-loop.completed-fill-barriers.fixture.mjs"

type Order = "stop-first" | "grant-first"
type Marker = "COMPLETED_FILL_STOP_FIRST_ARMED" | "COMPLETED_FILL_GRANT_FIRST_ACK_HELD"
type Prepare = CompletedFillBrowserOptions["prepareTransport"]
type Adapter = NonNullable<Awaited<ReturnType<Prepare>>>
type Handle = NonNullable<Awaited<ReturnType<Adapter["prepareHeld"]>>>
type CloseResult = Awaited<ReturnType<Handle["close"]>>
type Reporter = (phase: Marker) => void | Promise<void>

const createBarriers: (options: { order: Order; prepareTransport: Prepare; reportPhase: Reporter }) => {
  prepareTransport: Prepare
  afterArmed(signal: AbortSignal): Promise<void>
  release(marker: string): boolean
  close(): Promise<CloseResult>
} = createCompletedFillStopOrderBarriers

const attemptToken = "fixture-attempt"
const otherToken = "other-fixture-attempt"
const unavailable = "completed_fill_stop_barrier_unavailable"
const page = {} as Page
const request = {} as Request
const intent = { method: "POST", url: "https://fixture.invalid/review" }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function trackSettlement(promise: Promise<unknown>) {
  const settled = vi.fn()
  void promise.then(settled, settled)
  return settled
}

function fixture(order: Order, report?: Reporter) {
  const acknowledgement = deferred<ReviewedSubmissionStartAck>()
  const started = vi.fn<Handle["continue"]>(() => acknowledgement.promise)
  const close = vi.fn<Handle["close"]>().mockResolvedValue("closed")
  const original = Object.freeze({ attemptToken, continue: started, close })
  const receipt = deferred<Awaited<ReturnType<Adapter["observeReceipt"]>>>()
  const observeReceipt = vi.fn<Adapter["observeReceipt"]>(() => receipt.promise)
  const prepareHeld = vi.fn<Adapter["prepareHeld"]>((paused, token) => paused === request && token === attemptToken ? original : null)
  const legacyRelease = vi.fn()
  const adapter = { prepareHeld, observeReceipt, release: legacyRelease }
  const prepareTransport = vi.fn<Prepare>().mockResolvedValue(adapter)
  const marker = deferred<Marker>()
  const reportPhase = vi.fn<Reporter>(phase => { marker.resolve(phase); return report?.(phase) })
  const barriers = createBarriers({ order, prepareTransport, reportPhase })
  const controller = new AbortController()

  async function prepare() {
    const prepared = await barriers.prepareTransport(page, intent, attemptToken)
    if (!prepared) throw new Error("Missing test transport")
    return prepared
  }

  async function bind() {
    const prepared = await prepare()
    const handle = await prepared.prepareHeld(request, attemptToken)
    if (!handle) throw new Error("Missing test handle")
    return { prepared, handle }
  }

  return { barriers, marker, prepare, bind, reportPhase, prepareTransport, adapter, original, prepareHeld,
    controller, started, close, acknowledgement, receipt, observeReceipt, legacyRelease }
}

describe("completed Fill protected Stop barriers", () => {
  it("forwards the fixture's native upload callback without running it or granting release", async () => {
    const test = fixture("stop-first")
    const placeApprovedResume = vi.fn(async function (this: Adapter, signal: AbortSignal) {
      return this.prepareHeld === test.prepareHeld && signal === test.controller.signal
    })
    test.prepareTransport.mockResolvedValueOnce({ ...test.adapter, placeApprovedResume })
    const prepared = await test.prepare()
    expect(placeApprovedResume).not.toHaveBeenCalled()
    await expect(prepared.placeApprovedResume?.(test.controller.signal)).resolves.toBe(true)
    expect(placeApprovedResume).toHaveBeenCalledExactlyOnceWith(test.controller.signal)
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(test.started).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)
  })

  it("allows only a matching, established, one-shot Stop-first release after the arm hook", async () => {
    const test = fixture("stop-first")
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)
    const { handle } = await test.bind()
    expect(test.reportPhase).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)

    const wait = test.barriers.afterArmed(test.controller.signal)
    const settled = trackSettlement(wait)
    await expect(test.marker.promise).resolves.toBe(COMPLETED_FILL_STOP_FIRST_ARMED)
    expect(settled).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(true)
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)
    await wait
    expect(test.reportPhase).toHaveBeenCalledExactlyOnceWith(COMPLETED_FILL_STOP_FIRST_ARMED)
    expect(test.started).not.toHaveBeenCalled()
    expect(test.observeReceipt).not.toHaveBeenCalled()
    await expect(handle.close()).resolves.toBe("closed")
    expect(test.close).toHaveBeenCalledOnce()
  })

  it("holds the original same-token ACK and forwards only the original receipt observer", async () => {
    const test = fixture("grant-first")
    const prepared = await test.prepare()
    expect(test.prepareTransport).toHaveBeenCalledExactlyOnceWith(page, intent, attemptToken)
    await expect(prepared.prepareHeld(request, otherToken)).resolves.toBeNull()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    const handle = (await prepared.prepareHeld(request, attemptToken))!
    expect(test.prepareHeld).toHaveBeenCalledExactlyOnceWith(request, attemptToken)
    expect(test.prepareHeld.mock.contexts[0]).toBe(test.adapter)
    expect(handle.attemptToken).toBe(attemptToken)
    expect(test.started).not.toHaveBeenCalled()
    await test.barriers.afterArmed(test.controller.signal)
    expect(test.reportPhase).not.toHaveBeenCalled()

    const result = handle.continue(test.controller.signal)
    const settled = trackSettlement(result)
    expect(test.started).toHaveBeenCalledExactlyOnceWith(test.controller.signal)
    expect(test.started.mock.contexts[0]).toBe(test.original)
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    const ack = { status: "started", attemptToken } as const
    test.acknowledgement.resolve(ack)
    await expect(test.marker.promise).resolves.toBe(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)
    expect(settled).not.toHaveBeenCalled()
    expect(test.observeReceipt).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(true)
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    await expect(result).resolves.toBe(ack)
    expect(prepared.observeReceipt(test.controller.signal)).toBe(test.receipt.promise)
    expect(test.observeReceipt).toHaveBeenCalledExactlyOnceWith(test.controller.signal)
    expect(test.observeReceipt.mock.contexts[0]).toBe(test.adapter)
    expect(test.legacyRelease).not.toHaveBeenCalled()
    await expect(handle.close()).resolves.toBe("closed")
  })

  it("lets the original adapter reject a foreign request and never reuses its one-shot slot", async () => {
    const test = fixture("grant-first")
    const prepared = await test.prepare()
    const foreign = {} as Request
    await expect(prepared.prepareHeld(foreign, attemptToken)).resolves.toBeNull()
    expect(test.prepareHeld).toHaveBeenCalledExactlyOnceWith(foreign, attemptToken)
    await expect(prepared.prepareHeld(request, attemptToken)).resolves.toBeNull()
    await expect(test.barriers.prepareTransport(page, intent, attemptToken)).resolves.toBeNull()
    expect(test.prepareTransport).toHaveBeenCalledOnce()
    expect(test.started).not.toHaveBeenCalled()
    expect(test.reportPhase).not.toHaveBeenCalled()
  })

  it("rejects a foreign handle token and closes its underlying handle", async () => {
    const test = fixture("grant-first")
    test.prepareHeld.mockReturnValueOnce({ ...test.original, attemptToken: otherToken })
    const prepared = await test.prepare()
    await expect(prepared.prepareHeld(request, attemptToken)).resolves.toBeNull()
    await expect(test.barriers.close()).resolves.toBe("closed")
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.started).not.toHaveBeenCalled()
  })

  it("joins an inert binding still being prepared when the fixture closes", async () => {
    const test = fixture("grant-first")
    const prepared = await test.prepare()
    const pending = deferred<Handle>()
    const bindingEntered = deferred<void>()
    test.prepareHeld.mockImplementationOnce(() => { bindingEntered.resolve(); return pending.promise })
    const binding = prepared.prepareHeld(request, attemptToken)
    await bindingEntered.promise
    const shutdown = test.barriers.close()
    const settled = trackSettlement(shutdown)
    expect(settled).not.toHaveBeenCalled()
    pending.resolve(test.original)
    await expect(binding).resolves.toBeNull()
    await expect(shutdown).resolves.toBe("closed")
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.started).not.toHaveBeenCalled()
  })

  it("unblocks the Stop-first waiter on abort and closes the original without invoking it", async () => {
    const test = fixture("stop-first")
    await test.bind()
    const wait = test.barriers.afterArmed(test.controller.signal)
    const rejected = expect(wait).rejects.toThrow(unavailable)
    await test.marker.promise
    test.controller.abort(new Error("private cancellation details"))
    await rejected
    expect(test.barriers.release(COMPLETED_FILL_STOP_FIRST_ARMED)).toBe(false)
    await expect(test.barriers.close()).resolves.toBe("closed")
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.started).not.toHaveBeenCalled()
  })

  it.each(["abort", "close", "release then abort"] as const)("withholds a held ACK on %s and joins the original close", async action => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const closed = deferred<CloseResult>()
    test.close.mockReturnValueOnce(closed.promise)
    const result = handle.continue(test.controller.signal)
    const rejected = expect(result).rejects.toThrow(unavailable)
    test.acknowledgement.resolve({ status: "started", attemptToken })
    await test.marker.promise
    if (action === "release then abort") expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(true)
    if (action !== "close") test.controller.abort()
    const closing = handle.close()
    expect(test.barriers.close()).toBe(closing)
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    await rejected
    closed.resolve("closed")
    await expect(closing).resolves.toBe("closed")
  })

  it("keeps an aborted continuation pending when close is ambiguous, then declines its late ACK", async () => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    test.close.mockResolvedValueOnce("uncertain")
    const result = handle.continue(test.controller.signal)
    const settled = trackSettlement(result)
    test.controller.abort()
    await expect(handle.close()).resolves.toBe("uncertain")
    expect(settled).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    test.acknowledgement.resolve({ status: "started", attemptToken })
    await expect(result).rejects.toThrow(unavailable)
    expect(test.reportPhase).not.toHaveBeenCalled()
  })

  it("waits for confirmed close when the original continuation throws synchronously", async () => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const closed = deferred<CloseResult>()
    test.started.mockImplementationOnce(() => { throw new Error("private transport details") })
    test.close.mockReturnValueOnce(closed.promise)
    const result = handle.continue(test.controller.signal)
    const settled = trackSettlement(result)
    expect(test.close).toHaveBeenCalledOnce()
    expect(settled).not.toHaveBeenCalled()
    closed.resolve("closed")
    await expect(result).rejects.toThrow(unavailable)
    expect(test.reportPhase).not.toHaveBeenCalled()
  })

  it("revokes the wait on duplicate continuation and invokes the original only once", async () => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const first = handle.continue(test.controller.signal)
    test.acknowledgement.resolve({ status: "started", attemptToken })
    await test.marker.promise
    const second = handle.continue(test.controller.signal)
    await Promise.all([expect(first).rejects.toThrow(unavailable), expect(second).rejects.toThrow(unavailable)])
    expect(test.started).toHaveBeenCalledOnce()
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
  })

  it.each(["not_started", "uncertain"] as const)("propagates the original %s ACK without a release barrier", async status => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const result = handle.continue(test.controller.signal)
    const ack = { status, attemptToken }
    test.acknowledgement.resolve(ack)
    await expect(result).resolves.toBe(ack)
    expect(test.reportPhase).not.toHaveBeenCalled()
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(false)
    await handle.close()
  })

  it.each([
    { name: "foreign token", value: { status: "started", attemptToken: otherToken } },
    { name: "extra field", value: { status: "started", attemptToken, extra: true } },
    { name: "duplicate ACKs", value: [{ status: "started", attemptToken }, { status: "started", attemptToken }] },
  ])("closes on $name before emitting a phase", async ({ value }) => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const result = handle.continue(test.controller.signal)
    test.acknowledgement.resolve(value as unknown as ReviewedSubmissionStartAck)
    await expect(result).rejects.toThrow(unavailable)
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.reportPhase).not.toHaveBeenCalled()
  })

  it("declines the ACK if its exact identity changes while the phase is held", async () => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const ack = { status: "started" as const, attemptToken }
    const result = handle.continue(test.controller.signal)
    test.acknowledgement.resolve(ack)
    await test.marker.promise
    ack.attemptToken = otherToken
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(true)
    await expect(result).rejects.toThrow(unavailable)
  })

  it("closes after a rejected original continuation and keeps failure text bounded", async () => {
    const test = fixture("grant-first")
    const { handle } = await test.bind()
    const result = handle.continue(test.controller.signal)
    test.acknowledgement.reject(new Error("private continuation details"))
    await expect(result).rejects.toThrow(unavailable)
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.reportPhase).not.toHaveBeenCalled()
  })

  it("declines a released ACK when the phase reporter fails", async () => {
    const reporting = deferred<void>()
    const test = fixture("grant-first", () => reporting.promise)
    const { handle } = await test.bind()
    const result = handle.continue(test.controller.signal)
    test.acknowledgement.resolve({ status: "started", attemptToken })
    await test.marker.promise
    expect(test.barriers.release(COMPLETED_FILL_GRANT_FIRST_ACK_HELD)).toBe(true)
    reporting.reject(new Error("private reporter details"))
    await expect(result).rejects.toThrow(unavailable)
    expect(test.close).toHaveBeenCalledOnce()
  })
})
