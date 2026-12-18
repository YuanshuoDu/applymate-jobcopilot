import type { Request } from "playwright-core"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import type { ReviewedSubmissionStartAck } from "./application-submission-route-gate.js"
import { rememberCompletedFillQueueLease } from "./application-completed-fill-claim.js"
import {
  createHeldSubmissionRouteProtection, observeHeldSubmissionRouteBoundary, readHeldSubmissionRouteOutcome, runHeldSubmissionRoute,
} from "./application-submission-held-route.js"

const mocks = vi.hoisted(() => ({
  pool: { connect: vi.fn() },
  inspect: vi.fn(), markStarted: vi.fn(), recordStage: vi.fn(), hasGrant: vi.fn(), startGate: vi.fn(),
}))
vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }))
vi.mock("../db/application-task-state.js", () => ({ markSubmissionRequestStarted: mocks.markStarted }))
vi.mock("../db/reviewed-application-submit-request-fence.js", () => ({ inspectApplicationSubmitRequestFence: mocks.inspect }))
vi.mock("../db/application-submission-stop-state.js", () => ({
  recordApplicationSubmissionStopStage: mocks.recordStage,
  hasExactApplicationSubmissionDispatchGrantWithClient: mocks.hasGrant,
}))
vi.mock("../runtime/interrupt/application-submission-start-gate.js", async original => {
  const actual = await original<typeof import("../runtime/interrupt/application-submission-start-gate.js")>()
  return { ...actual, createApplicationSubmissionStartGate: (...args: Parameters<typeof actual.createApplicationSubmissionStartGate>) => {
    mocks.startGate(...args)
    return actual.createApplicationSubmissionStartGate(...args)
  } }
})

const identity = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill",
  applicationTaskId: "task", approvalId: "approval", constraintHash: "a".repeat(64),
}
const scope: ApplicationSubmissionStartScope = Object.freeze({ ...identity, turnId: identity.fillTurnId, workerTaskId: "job-id", executionId: "execution" })
const attemptToken = "123e4567-e89b-12d3-a456-426614174000"
const marker = { kind: "reviewed", sourceTurnId: "source", reservationId: "reservation", artifactHash: "artifact", consumedAt: "consumed" }
type FixtureOptions = Parameters<typeof createHeldSubmissionRouteProtection>[0]
type HeldTransport = NonNullable<Awaited<ReturnType<FixtureOptions["prepareHeld"]>>>

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function transactionResult(statement: string) {
  const command = /^(BEGIN|COMMIT|ROLLBACK)(?:\s|$)/.exec(statement)?.[1] ?? "SELECT 1"
  return { command, rows: [] }
}

function client() {
  const query = vi.fn<(statement: string, values?: unknown[]) => Promise<unknown>>().mockImplementation(async statement => transactionResult(statement))
  return { query, release: vi.fn() }
}

function fixture(overrides: Partial<FixtureOptions> = {}) {
  const request = { redirectedFrom: () => null } as Request
  const abortRoute = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const verify = vi.fn<FixtureOptions["verify"]>().mockReturnValue(true)
  const start = vi.fn<HeldTransport["continue"]>().mockResolvedValue({ status: "started", attemptToken })
  const close = vi.fn<HeldTransport["close"]>().mockResolvedValue("closed")
  const transport: HeldTransport = { request, attemptToken, continue: start, close }
  const prepareHeld = vi.fn<FixtureOptions["prepareHeld"]>().mockReturnValue(Object.freeze(transport))
  const protection = createHeldSubmissionRouteProtection({ scope, attemptToken, verify, prepareHeld, ...overrides })
  const state = {
    approvedTurnScope: scope as ApplicationSubmissionStartScope | null, stopController: new AbortController(),
    queueCatchStarted: false, turnStopped: false, submissionFenceUnavailable: false,
    submissionRequestStarted: false, submissionExecutionStartAttempted: false, submissionAcknowledgementUncertain: false,
  }
  const context = {
    state, submissionIdentity: identity, validSubmitPayload: true, payload: { operation: "submit" },
    workerTaskId: scope.workerTaskId, executionId: scope.executionId,
  } as unknown as ApplyJobRunContext
  const arm = client(), grant = client(), hold = client()
  mocks.pool.connect.mockResolvedValueOnce(arm).mockResolvedValueOnce(grant).mockResolvedValueOnce(hold)
  return {
    arm, grant, hold, state, context, request, protection, abortRoute, verify, prepareHeld, start, close,
    outcome: () => readHeldSubmissionRouteOutcome(protection),
    run: () => runHeldSubmissionRoute(context, request, true, protection, abortRoute),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.inspect.mockResolvedValue({ kind: "current", proof: marker })
  mocks.markStarted.mockResolvedValue("started")
  mocks.recordStage.mockResolvedValue("recorded")
  mocks.hasGrant.mockResolvedValue(true)
  mocks.startGate.mockReset()
})

describe("private completed-Fill pool selection", () => {
  it("fails closed when a committed private ledger has no dedicated pool", async () => {
    const test = fixture()
    test.context.completedFillLedger = Object.freeze({}) as NonNullable<ApplyJobRunContext["completedFillLedger"]>
    test.context.job = {} as ApplyJobRunContext["job"]
    rememberCompletedFillQueueLease(test.context.job, scope, async () => true)
    await test.run()
    expect(mocks.startGate).not.toHaveBeenCalled()
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.start).not.toHaveBeenCalled()
    expect(test.outcome()).toBe("unavailable")
  })

  it("binds a private ledger gate to the dedicated pool rather than the ordinary pool", async () => {
    const test = fixture(), privatePool = { connect: vi.fn() }
    test.context.completedFillLedger = Object.freeze({}) as NonNullable<ApplyJobRunContext["completedFillLedger"]>
    test.context.completedFillPool = privatePool as unknown as NonNullable<ApplyJobRunContext["completedFillPool"]>
    test.context.job = {} as ApplyJobRunContext["job"]
    rememberCompletedFillQueueLease(test.context.job, scope, async () => true)
    await test.run()
    expect(mocks.startGate).toHaveBeenCalledExactlyOnceWith(privatePool, scope, test.context.completedFillLedger)
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.outcome()).toBe("unavailable")
  })
})

describe("the staged route uses the real arm, grant and held acknowledgement coordinators", () => {
  it("publishes the local ACK after the actual held commit and browser abort settle", async () => {
    const test = fixture()
    const commit = deferred<{ command: string }>(), committing = deferred<void>()
    const abort = deferred<void>(), aborting = deferred<void>()
    test.hold.query.mockImplementation(statement => {
      if (statement !== "COMMIT") return Promise.resolve(transactionResult(statement))
      committing.resolve(undefined)
      return commit.promise
    })
    test.abortRoute.mockImplementationOnce(() => {
      aborting.resolve(undefined)
      return abort.promise
    })
    const work = test.run()
    await committing.promise

    expect(test.verify).toHaveBeenCalledExactlyOnceWith(test.request)
    expect(test.prepareHeld).toHaveBeenCalledExactlyOnceWith(test.request, attemptToken)
    expect(mocks.inspect).toHaveBeenNthCalledWith(1, mocks.pool, test.arm, scope, { kind: "normal_completed_marker" })
    expect(mocks.recordStage).toHaveBeenNthCalledWith(1, mocks.pool, test.arm, scope, "armed")
    expect(mocks.inspect).toHaveBeenNthCalledWith(2, mocks.pool, test.grant, scope, { kind: "normal_completed_grant", marker })
    expect(mocks.recordStage).toHaveBeenNthCalledWith(2, mocks.pool, test.grant, scope, "dispatch_granted")
    expect(mocks.inspect).toHaveBeenNthCalledWith(3, mocks.pool, test.hold, scope, { kind: "normal_completed_grant", marker })
    expect(mocks.hasGrant).toHaveBeenCalledExactlyOnceWith(test.hold, scope)
    expect(test.start).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    expect(test.grant.release.mock.invocationCallOrder[0]).toBeLessThan(test.start.mock.invocationCallOrder[0]!)
    expect(test.abortRoute).not.toHaveBeenCalled()
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.outcome()).toBeNull()

    commit.resolve({ command: "COMMIT" })
    await aborting.promise
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.outcome()).toBeNull()
    abort.resolve(undefined)
    await work
    expect(test.state.submissionRequestStarted).toBe(true)
    expect(test.state.submissionExecutionStartAttempted).toBe(true)
    expect(test.outcome()).toBe("dispatch_acknowledged")
    expect(test.close).not.toHaveBeenCalled()
    expect(test.abortRoute).toHaveBeenCalledOnce()
  })

  it("runs the Stop barrier after the arm commit and exposes the definitive Stop only after cleanup", async () => {
    const atArm = deferred<AbortSignal>(), resolveBarrier = deferred<void>()
    const closing = deferred<void>(), closed = deferred<"closed">()
    const afterArmed = vi.fn((signal: AbortSignal) => {
      atArm.resolve(signal)
      return resolveBarrier.promise
    })
    const test = fixture({ afterArmed })
    test.close.mockImplementation(() => {
      closing.resolve(undefined)
      return closed.promise
    })
    mocks.recordStage.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")

    const work = test.run()
    expect(await atArm.promise).toBe(test.state.stopController.signal)
    expect(test.arm.query).toHaveBeenCalledWith("COMMIT")
    expect(test.arm.release).toHaveBeenCalledOnce()
    expect(mocks.pool.connect).toHaveBeenCalledOnce()
    expect(mocks.recordStage).toHaveBeenCalledExactlyOnceWith(mocks.pool, test.arm, scope, "armed")
    expect(test.start).not.toHaveBeenCalled()
    expect(test.outcome()).toBeNull()

    resolveBarrier.resolve(undefined)
    await closing.promise
    expect(test.grant.query).toHaveBeenCalledWith("ROLLBACK")
    expect(mocks.pool.connect).toHaveBeenCalledTimes(2)
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBeNull()
    closed.resolve("closed")
    await work
    expect(test.outcome()).toBe("stopped")
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.state.submissionAcknowledgementUncertain).toBe(false)
    expect(test.state.turnStopped).toBe(false)
    expect(test.start).not.toHaveBeenCalled()
  })

  it("treats a duplicate grant as uncertain without continuing or retrying", async () => {
    const test = fixture()
    mocks.recordStage.mockResolvedValueOnce("recorded").mockResolvedValueOnce("duplicate")
    await test.run()
    expect(test.grant.query).toHaveBeenCalledWith("ROLLBACK")
    expect(mocks.pool.connect).toHaveBeenCalledTimes(2)
    expect(test.start).not.toHaveBeenCalled()
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.outcome()).toBe("uncertain")
  })

  it.each(["wrong-token ACK", "ambiguous arm commit", "ambiguous grant commit", "ambiguous held commit"] as const)(
    "reports uncertainty on %s and joins transport close", async fault => {
      const afterArmed = vi.fn()
      const test = fixture({ afterArmed })
      if (fault === "wrong-token ACK") test.start.mockResolvedValue({ status: "started", attemptToken: "another-token" })
      if (fault !== "wrong-token ACK") {
        const failedTransaction = fault === "ambiguous arm commit" ? test.arm : fault === "ambiguous grant commit" ? test.grant : test.hold
        failedTransaction.query.mockImplementation(async statement => {
          if (statement === "COMMIT") throw new Error("unconfirmed commit")
          return transactionResult(statement)
        })
      }

      await test.run()
      if (fault === "ambiguous arm commit") {
        expect(afterArmed).not.toHaveBeenCalled()
        expect(mocks.pool.connect).toHaveBeenCalledOnce()
        expect(test.start).not.toHaveBeenCalled()
      } else if (fault === "ambiguous grant commit") {
        expect(mocks.pool.connect).toHaveBeenCalledTimes(2)
        expect(test.grant.query).toHaveBeenCalledWith("ROLLBACK")
        expect(test.start).not.toHaveBeenCalled()
      } else {
        expect(test.start).toHaveBeenCalledOnce()
        expect(test.hold.query).toHaveBeenCalledWith("ROLLBACK")
      }
      expect(test.abortRoute).toHaveBeenCalledOnce()
      expect(test.close).toHaveBeenCalledOnce()
      expect(test.state.submissionAcknowledgementUncertain).toBe(true)
      expect(test.state.submissionRequestStarted).toBe(false)
      expect(test.outcome()).toBe("uncertain")
    },
  )

  it("aborts the transport before rollback and waits for settlement when close proof is unavailable", async () => {
    const test = fixture()
    const started = deferred<AbortSignal>(), ack = deferred<ReviewedSubmissionStartAck>(), closing = deferred<void>()
    const closeProof = deferred<"uncertain">()
    test.start.mockImplementation(signal => {
      started.resolve(signal)
      return ack.promise
    })
    test.close.mockImplementation(() => {
      closing.resolve(undefined)
      return closeProof.promise
    })

    const work = test.run()
    const signal = await started.promise
    test.state.stopController.abort()
    await closing.promise
    expect(signal.aborted).toBe(true)
    expect(test.hold.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(test.abortRoute).not.toHaveBeenCalled()
    expect(test.outcome()).toBeNull()
    closeProof.resolve("uncertain")
    await Promise.resolve()
    expect(test.hold.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(test.state.submissionRequestStarted).toBe(false)

    ack.resolve({ status: "started", attemptToken })
    await work
    expect(test.hold.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.hold.query).not.toHaveBeenCalledWith("COMMIT")
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBe("uncertain")
    expect(test.state.submissionRequestStarted).toBe(false)
  })

  it("does not grant when the fixture barrier is released by cancellation", async () => {
    const inside = deferred<AbortSignal>()
    const test = fixture({
      afterArmed(signal) {
        inside.resolve(signal)
        return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    })
    const work = test.run()
    await inside.promise
    test.state.stopController.abort()
    await work
    expect(mocks.pool.connect).toHaveBeenCalledOnce()
    expect(test.start).not.toHaveBeenCalled()
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBe("uncertain")
  })

  it("requires the original paused route abort before reporting a positive outcome", async () => {
    const test = fixture()
    test.abortRoute.mockRejectedValueOnce(new Error("route abort unconfirmed"))
    await test.run()
    expect(test.hold.query).toHaveBeenCalledWith("COMMIT")
    expect(test.start).toHaveBeenCalledOnce()
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.outcome()).toBe("uncertain")
  })
})

describe("exact staged protection bindings", () => {
  it("routes only fixed observations through the exact private protection without awaiting them", async () => {
    const observed = vi.fn(() => new Promise<void>(() => undefined))
    const test = fixture({ observeBoundary: observed })
    observeHeldSubmissionRouteBoundary(test.protection, "candidate_admitted")
    await vi.waitFor(() => expect(observed).toHaveBeenCalledExactlyOnceWith("candidate_admitted"))
    expect(test.outcome()).toBeNull()
    expect(mocks.pool.connect).not.toHaveBeenCalled()
  })

  it.each([
    { userId: "different-owner" }, { fillTurnId: "different-fill" }, { applicationTaskId: "different-task" },
    { approvalId: "different-approval" }, { workerTaskId: "different-job-id" }, { executionId: "different-execution" },
  ])("closes a different current scope %j before verification", async change => {
    const test = fixture()
    test.state.approvedTurnScope = { ...scope, ...change }
    await test.run()
    expect(test.verify).not.toHaveBeenCalled()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBe("unavailable")
  })

  it.each(["different Request", "different token", "unexpected gate", "no closed handle"] as const)(
    "declines the adapter with %s before arm", async fault => {
      const test = fixture()
      const original: HeldTransport = { request: test.request, attemptToken, continue: test.start, close: test.close }
      const invalid = fault === "different Request" ? { ...original, request: { ...test.request } as Request }
        : fault === "different token" ? { ...original, attemptToken: "some other token" }
        : fault === "unexpected gate" ? { ...original, gate: {} } : null
      test.prepareHeld.mockReturnValueOnce(invalid)
      await test.run()
      expect(mocks.pool.connect).not.toHaveBeenCalled()
      expect(test.abortRoute).toHaveBeenCalledOnce()
      expect(test.state.submissionExecutionStartAttempted).toBe(false)
      expect(test.start).not.toHaveBeenCalled()
      expect(test.outcome()).toBe("unavailable")
    },
  )

  it("joins a verification in progress and denies the request when cancellation wins", async () => {
    const test = fixture()
    const result = deferred<boolean>()
    test.verify.mockReturnValueOnce(result.promise)
    const work = test.run()
    expect(test.verify).toHaveBeenCalledExactlyOnceWith(test.request)
    test.state.stopController.abort()
    expect(test.outcome()).toBeNull()
    result.resolve(true)
    await work

    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBe("unavailable")
  })

  it("requires a closed true reviewed proof before binding the paused Request", async () => {
    const test = fixture()
    test.verify.mockReturnValueOnce({ verified: true } as unknown as boolean)
    await test.run()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(test.abortRoute).toHaveBeenCalledOnce()
    expect(test.outcome()).toBe("unavailable")
  })
})
