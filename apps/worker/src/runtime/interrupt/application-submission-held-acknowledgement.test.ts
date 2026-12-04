import type { Pool, PoolClient } from "pg"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../../db/application-task-state.js"
import {
  acknowledgeHeldApplicationSubmission,
  type CooperativeHeldSubmissionTransport,
} from "./application-submission-held-acknowledgement.js"
import { createApplicationSubmissionStartGate } from "./application-submission-start-gate.js"

type ReviewedSubmissionStartAck = Readonly<{ status: "started"; attemptToken: string }>
const spies = vi.hoisted(() => ({ inspect: vi.fn(), mark: vi.fn(), record: vi.fn(), hasGrant: vi.fn() }))
vi.mock("../../db/reviewed-application-submit-request-fence.js", () => ({ inspectApplicationSubmitRequestFence: spies.inspect }))
vi.mock("../../db/application-task-state.js", () => ({ markSubmissionRequestStarted: spies.mark }))
vi.mock("../../db/application-submission-stop-state.js", () => ({
  recordApplicationSubmissionStopStage: spies.record,
  hasExactApplicationSubmissionDispatchGrantWithClient: spies.hasGrant,
}))

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", turnId: "fill", fillTurnId: "fill", applicationTaskId: "application",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution",
}
const current = { kind: "current", proof: {
  kind: "reviewed", sourceTurnId: "source", reservationId: "reservation",
  artifactHash: "artifact-hash", consumedAt: "2026-01-01T00:00:00.000Z",
} } as const
const attemptToken = "private-test-attempt"
const started = { status: "started", attemptToken } satisfies ReviewedSubmissionStartAck

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function fixture() {
  const calls: string[] = []
  const onCommit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const onRollback = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const query = vi.fn(async (sql: string) => {
    if (sql === "BEGIN") calls.push("begin")
    if (sql === "COMMIT") { calls.push("commit"); await onCommit() }
    if (sql === "ROLLBACK") { calls.push("rollback"); await onRollback() }
    return { rows: [], rowCount: 1, command: sql }
  })
  const release = vi.fn((_discard?: boolean) => { calls.push("release") })
  const client = { query, release } as unknown as PoolClient
  const connect = vi.fn(async () => client)
  const gate = createApplicationSubmissionStartGate({ connect } as unknown as Pool, scope)
  await expect(gate.arm()).resolves.toBe("armed")
  await expect(gate.grant()).resolves.toBe("granted")
  calls.length = 0
  connect.mockClear()
  release.mockClear()

  const entered = deferred<AbortSignal>()
  const acknowledgement = deferred<ReviewedSubmissionStartAck>()
  const closing = deferred<void>()
  const termination = deferred<"closed" | "uncertain">()
  const transport = {
    gate, attemptToken,
    continue: vi.fn<CooperativeHeldSubmissionTransport["continue"]>(signal => {
      calls.push("continue")
      signal.addEventListener("abort", () => calls.push("abort"), { once: true })
      entered.resolve(signal)
      return acknowledgement.promise
    }),
    close: vi.fn<CooperativeHeldSubmissionTransport["close"]>(() => {
      calls.push("close")
      closing.resolve(undefined)
      return termination.promise
    }),
  } satisfies CooperativeHeldSubmissionTransport
  const stop = new AbortController()
  const input = { gate, attemptToken, transport, signal: stop.signal }
  return { calls, query, connect, release, gate, stop, transport, entered, acknowledgement, closing, termination, onCommit, onRollback, input,
    run: () => acknowledgeHeldApplicationSubmission(input) }
}

beforeEach(() => {
  vi.resetAllMocks()
  spies.inspect.mockResolvedValue(current)
  spies.mark.mockResolvedValue("started")
  spies.record.mockResolvedValue("recorded")
  spies.hasGrant.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("private held submission acknowledgement", () => {
  it("does not report an acknowledgement when held COMMIT actually returns ROLLBACK", async () => {
    const test = await fixture()
    const original = test.query.getMockImplementation()!
    test.query.mockImplementation(async sql => sql === "COMMIT"
      ? { rows: [], rowCount: 0, command: "ROLLBACK" } : original(sql))
    const work = test.run()
    await test.entered.promise
    test.acknowledgement.resolve(started)
    await expect(work).resolves.toEqual({ state: "uncertain", reason: "release_uncertain" })
    expect(test.release).toHaveBeenCalledWith(true)
  })
  it("awaits the exact ACK under the real held grant, commits once and returns only dispatch acknowledgement", async () => {
    const test = await fixture()
    const result = test.run()
    const signal = await test.entered.promise
    expect(signal.aborted).toBe(false)
    expect(test.calls).toEqual(["begin", "continue"])
    expect(spies.hasGrant).toHaveBeenCalledOnce()
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    test.acknowledgement.resolve(started)
    await expect(result).resolves.toEqual({ state: "dispatch_acknowledged" })
    expect(test.calls).toEqual(["begin", "continue", "commit", "release"])
    expect(test.transport.continue).toHaveBeenCalledOnce()
    expect(test.transport.close).not.toHaveBeenCalled()
    expect(test.release).toHaveBeenCalledOnce()
    await expect(test.gate.holdGranted()).resolves.toEqual({ state: "inactive" })
  })

  it("refuses a structural copy of the exact staged gate before opening a hold", async () => {
    const test = await fixture()
    const gate = { ...test.gate }
    const result = await acknowledgeHeldApplicationSubmission({ ...test.input, gate, transport: { ...test.transport, gate } })
    expect(result).toEqual({ state: "unavailable", reason: "hold_inactive" })
    expect(test.connect).not.toHaveBeenCalled()
    expect(test.transport.continue).not.toHaveBeenCalled()
  })

  it.each(["missing handle", "missing close", "wrong attempt token", "wrong gate"] as const)
    ("refuses %s before attempting a hold", async failure => {
      const test = await fixture()
      const transport = failure === "missing handle" ? null
        : failure === "missing close" ? { ...test.transport, close: undefined } as unknown as CooperativeHeldSubmissionTransport
        : failure === "wrong attempt token" ? { ...test.transport, attemptToken: "another-attempt" }
        : { ...test.transport, gate: { ...test.gate } }
      await expect(acknowledgeHeldApplicationSubmission({ ...test.input, transport }))
        .resolves.toEqual({ state: "unavailable", reason: "transport_unavailable" })
      await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
      expect(test.connect).not.toHaveBeenCalled()
      expect(test.transport.continue).not.toHaveBeenCalled()
    })

  it("maps a broken transport binding to a fixed unavailable outcome before opening the hold", async () => {
    const test = await fixture()
    const transport = {
      ...test.transport,
      get close(): CooperativeHeldSubmissionTransport["close"] { throw new Error("private driver binding details") },
    }
    await expect(acknowledgeHeldApplicationSubmission({ ...test.input, transport }))
      .resolves.toEqual({ state: "unavailable", reason: "transport_unavailable" })
    expect(test.connect).not.toHaveBeenCalled()
    expect(test.transport.continue).not.toHaveBeenCalled()
  })

  it("stays unavailable when the exact gate's hold was already acquired and closed", async () => {
    const test = await fixture()
    const held = await test.gate.holdGranted()
    if (held.state !== "ready") throw new Error("Missing test hold")
    await held.release(false)
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    expect(test.calls).toEqual(["begin", "rollback", "release"])
    expect(test.transport.continue).not.toHaveBeenCalled()
  })

  it("keeps a stale hold uncertain and never invokes the continuation", async () => {
    const test = await fixture()
    spies.inspect.mockResolvedValueOnce({ kind: "inactive" })
    await expect(test.run()).resolves.toEqual({ state: "uncertain", reason: "hold_uncertain" })
    expect(test.calls).toEqual(["begin", "rollback", "release"])
    expect(test.transport.continue).not.toHaveBeenCalled()
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    expect(test.connect).toHaveBeenCalledOnce()
  })

  it("declines an already cancelled invocation before opening a hold", async () => {
    const test = await fixture()
    test.stop.abort()
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "cancelled_before_continuation" })
    expect(test.connect).not.toHaveBeenCalled()
    expect(test.transport.continue).not.toHaveBeenCalled()
  })

  it("joins a hold opening during cancellation and closes it without entering the driver", async () => {
    const test = await fixture()
    const enteredHold = deferred<void>(), allowHold = deferred<boolean>()
    spies.hasGrant.mockImplementationOnce(() => {
      enteredHold.resolve(undefined)
      return allowHold.promise
    })
    const result = test.run()
    await enteredHold.promise
    test.stop.abort()
    expect(test.calls).toEqual(["begin"])
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    allowHold.resolve(true)
    await expect(result).resolves.toEqual({ state: "unavailable", reason: "cancelled_before_continuation" })
    expect(test.calls).toEqual(["begin", "rollback", "release"])
    expect(test.transport.continue).not.toHaveBeenCalled()
    expect(test.transport.close).not.toHaveBeenCalled()
  })

  it.each([
    { name: "foreign attempt ACK", value: { ...started, attemptToken: "foreign" } },
    { name: "extra request data", value: { ...started, data: "private-body" } },
    { name: "extra symbol key", value: { ...started, [Symbol("extra")]: 1 } },
    { name: "missing ACK", value: undefined },
    { name: "not-started ACK", value: { ...started, status: "not_started" } },
    { name: "uncertain ACK", value: { ...started, status: "uncertain" } },
    { name: "duplicate ACKs", value: [started, started] },
  ])("closes conservatively after $name without granting a retry", async ({ value }) => {
    const test = await fixture()
    const result = test.run()
    const signal = await test.entered.promise
    test.acknowledgement.resolve(value as unknown as ReviewedSubmissionStartAck)
    await test.closing.promise
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_unverified" })
    expect(signal.aborted).toBe(true)
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    expect(test.transport.continue).toHaveBeenCalledOnce()
  })

  it("does not invoke property getters while validating a closed ACK", async () => {
    const test = await fixture()
    const getter = vi.fn(() => "started")
    const ack = { attemptToken, get status() { return getter() } }
    test.transport.continue.mockResolvedValueOnce(ack as ReviewedSubmissionStartAck)
    const result = test.run()
    await test.closing.promise
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_unverified" })
    expect(getter).not.toHaveBeenCalled()
    expect(test.calls).toEqual(["begin", "close", "rollback", "release"])
  })

  it("aborts a synchronous continuation failure and joins a confirmed close before rollback", async () => {
    const test = await fixture()
    test.transport.continue.mockImplementationOnce(signal => {
      test.calls.push("continue")
      signal.addEventListener("abort", () => test.calls.push("abort"), { once: true })
      throw new Error("private request data from driver")
    })
    const result = test.run()
    await test.closing.promise
    expect(test.calls).toEqual(["begin", "continue", "abort", "close"])
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_unverified" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
  })

  it("drops a matching ACK when Stop arrives in the same acknowledgement turn", async () => {
    const test = await fixture()
    const result = test.run()
    const signal = await test.entered.promise
    test.acknowledgement.resolve(started)
    test.stop.abort()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "continuation_aborted" })
    expect(signal.aborted).toBe(true)
    expect(test.calls.slice(-2)).toEqual(["rollback", "release"])
    expect(test.calls).not.toContain("commit")
  })

  it("signals Stop before closing the driver and waits for trusted termination before releasing", async () => {
    const test = await fixture()
    const result = test.run()
    const signal = await test.entered.promise
    test.stop.abort(new Error("private stop details"))
    await test.closing.promise
    expect(signal.aborted).toBe(true)
    expect(signal.reason).not.toBe(test.stop.signal.reason)
    expect(test.calls).toEqual(["begin", "continue", "abort", "close"])
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await Promise.resolve(); await Promise.resolve()
    expect(test.release).not.toHaveBeenCalled()
    test.acknowledgement.resolve(started)
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "continuation_aborted" })
    await test.acknowledgement.promise
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
  })

  it("joins the already-started close even if continuation settles first", async () => {
    const test = await fixture(); const work = test.run()
    await test.entered.promise; test.stop.abort(); await test.closing.promise
    test.acknowledgement.resolve(started)
    await test.acknowledgement.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(test.calls).toEqual(["begin", "continue", "abort", "close"])
    expect(test.transport.close).toHaveBeenCalledOnce()
    test.termination.resolve("closed")
    await expect(work).resolves.toEqual({ state: "uncertain", reason: "continuation_aborted" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
  })

  it("aborts at the existing eight-second deadline and joins the late operation without accepting its ACK", async () => {
    vi.useFakeTimers()
    const test = await fixture()
    const result = test.run()
    const signal = await test.entered.promise
    await vi.advanceTimersByTimeAsync(7_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await test.closing.promise
    expect(test.calls).toEqual(["begin", "continue", "abort", "close"])
    expect(test.release).not.toHaveBeenCalled()
    test.acknowledgement.resolve(started)
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_timeout" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rejects a matching ACK sampled at the deadline even before the timer callback runs", async () => {
    vi.useFakeTimers()
    const test = await fixture()
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(8_000)
    const result = test.run()
    await test.entered.promise
    test.acknowledgement.resolve(started)
    await test.closing.promise
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_timeout" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps the DB fence pending when an invalid ACK arrives while close is pending", async () => {
    const test = await fixture()
    const result = test.run()
    await test.entered.promise
    test.acknowledgement.resolve({ ...started, attemptToken: "foreign" })
    await test.closing.promise
    expect(test.transport.close).toHaveBeenCalledOnce()
    expect(test.release).not.toHaveBeenCalled()
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "acknowledgement_unverified" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
  })

  it.each(["uncertain close", "close error"] as const)("keeps the held DB fence pending after settled continuation and %s", async failure => {
    const test = await fixture()
    if (failure === "close error") test.transport.close.mockImplementationOnce(async () => {
      test.calls.push("close")
      throw new Error("private close details")
    })
    const result = test.run()
    await test.entered.promise
    test.acknowledgement.resolve({ ...started, attemptToken: "foreign" })
    await vi.waitFor(() => expect(test.transport.close).toHaveBeenCalledOnce())
    if (failure === "uncertain close") test.termination.resolve("uncertain")
    else await Promise.resolve()
    await test.acknowledgement.promise
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    let completed = false
    void result.then(() => { completed = true }, () => { completed = true })
    await Promise.resolve()
    expect(completed).toBe(false)
    expect(test.transport.close).toHaveBeenCalledOnce()
    expect(test.release).not.toHaveBeenCalled()
    expect(test.calls).toEqual(["begin", "continue", "abort", "close"])
  })

  it("keeps Stop during a pending commit uncertain and closes the transaction once", async () => {
    const test = await fixture()
    const committing = deferred<void>(), committed = deferred<void>()
    test.onCommit.mockImplementationOnce(() => {
      committing.resolve(undefined)
      return committed.promise
    })
    const result = test.run()
    const signal = await test.entered.promise
    test.acknowledgement.resolve(started)
    await committing.promise
    test.stop.abort()
    expect(signal.aborted).toBe(true)
    expect(test.release).not.toHaveBeenCalled()
    committed.resolve(undefined)
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "continuation_aborted" })
    expect(test.calls).toEqual(["begin", "continue", "commit", "abort", "release"])
    expect(test.release).toHaveBeenCalledOnce()
  })

  it.each(["commit failure", "client disposal failure"] as const)("reports %s as uncertain after a timely exact ACK", async failure => {
    const test = await fixture()
    if (failure === "commit failure") test.onCommit.mockRejectedValueOnce(new Error("private commit failure"))
    else test.release.mockImplementationOnce(() => { throw new Error("private disposal failure") })
    const result = test.run()
    await test.entered.promise
    test.acknowledgement.resolve(started)
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "release_uncertain" })
    expect(test.release).toHaveBeenCalledOnce()
    await expect(test.run()).resolves.toEqual({ state: "unavailable", reason: "hold_inactive" })
    expect(test.transport.continue).toHaveBeenCalledOnce()
  })

  it("keeps rollback failure uncertain and discards the held client after the driver settles", async () => {
    const test = await fixture()
    test.onRollback.mockRejectedValueOnce(new Error("private rollback failure"))
    const result = test.run()
    await test.entered.promise
    test.acknowledgement.resolve({ status: "uncertain", attemptToken } as unknown as ReviewedSubmissionStartAck)
    await test.closing.promise
    test.termination.resolve("closed")
    await expect(result).resolves.toEqual({ state: "uncertain", reason: "release_uncertain" })
    expect(test.calls).toEqual(["begin", "continue", "abort", "close", "rollback", "release"])
    expect(test.release).toHaveBeenCalledExactlyOnceWith(true)
  })
})
