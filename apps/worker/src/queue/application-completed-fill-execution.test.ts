import type { ApplyTaskPayload } from "@jobcopilot/shared"
import type { Job } from "bullmq"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CompletedFillSubmitSettlement } from "../db/application-completed-fill-submit-outcome.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { createCompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import type { CompletedFillClaimHandoff } from "./application-completed-fill-admission.js"
import { UNVERIFIED_COMPLETED_FILL_BROWSER, type CompletedFillBrowserOptions, type CompletedFillBrowserResult } from "./application-completed-fill-browser.js"
import { createCompletedFillExecution } from "./application-completed-fill-execution.js"
import type { CompletedFillWorkerPreparation } from "./application-completed-fill-runner.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { createApplyJobRunContext } from "./apply-job-run-context.js"

const mocks = vi.hoisted(() => {
  const pool = {}
  return { pool, getPool: vi.fn(() => pool), prepare: vi.fn(), browser: vi.fn(), settleStop: vi.fn(), settleOutcome: vi.fn() }
})
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("../db/application-completed-fill-stop-outcome.js", () => ({ settleCompletedFillSubmissionStop: mocks.settleStop }))
vi.mock("../db/application-completed-fill-submit-outcome.js", () => ({ settleCompletedFillSubmissionOutcome: mocks.settleOutcome }))
vi.mock("./application-completed-fill-runner.js", async original => ({
  ...await original<typeof import("./application-completed-fill-runner.js")>(), prepareCompletedFillWorkerContext: mocks.prepare,
}))
vi.mock("./apply-browser-session.js", () => ({ runCompletedFillBrowserSession: mocks.browser }))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: vi.fn() }))
vi.mock("./apply-job-finalization.js", () => ({ createApplyJobFinalization: vi.fn() }))

const targetIdentity = {
  userId: "owner", jobId: "fixture-job", applicationTaskId: "application", sessionId: "session", fillTurnId: "fill", receiptId: "approval",
  constraintHash: "a".repeat(64),
}
const target: SubmitOutboxIntent = {
  ...targetIdentity, workerTaskId: "exact-worker-job",
  submitPayload: {
    ...targetIdentity, operation: "submit", applyUrl: "https://boards.greenhouse.io/example-fixture/jobs/1",
    resumePath: "", personaId: "fixture-persona",
  },
}
const { receiptId, ...scopeIdentity } = targetIdentity
const scope: Readonly<ApplicationSubmissionStartScope> = Object.freeze({
  ...scopeIdentity, approvalId: receiptId, turnId: targetIdentity.fillTurnId, workerTaskId: target.workerTaskId, executionId: "exact-execution",
})
const stopped = { state: "stopped" } as const
const acknowledged = { state: "acknowledged_and_received" } as const
const uncertainty = { state: "submission_uncertain", written: true } as const
const submitted = { state: "submitted", written: true } as const
const unavailable = { state: "unavailable" } as const
const resumeTempPath = "/synthetic/worker-owned-approved.pdf"
type FixturePrepareTransport = Parameters<typeof createCompletedFillExecution>[0]["prepareTransport"]

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed })
  return { promise, resolve, reject }
}

function failure(state: string) {
  return { name: "UnrecoverableError", message: `completed_fill_execution_${state}` }
}

function fixture(options: Parameters<typeof createCompletedFillExecution>[0] = {
  target, prepareTransport: vi.fn(), afterArmed: vi.fn(),
}) {
  const worker = new AbortController()
  const submitPayload = Object.freeze({ ...target.submitPayload })
  const job = { id: scope.workerTaskId, data: { ...submitPayload } } as unknown as Job<ApplyTaskPayload>
  const isQueuePaused = vi.fn(async () => false)
  const isCurrent = vi.fn(() => !worker.signal.aborted && !options.signal?.aborted)
  const completedFillBinding = createCompletedFillSubmitReservationBinding(scope)
  const claim: CompletedFillClaimHandoff = {
    scope, completedFillBinding, completedFillLedger: null, submitPayload, job, pool: mocks.pool as unknown as Pool,
    isQueuePaused, workerSignal: worker.signal, isCurrent,
  }
  const context = createApplyJobRunContext({ job, payload: submitPayload, isQueuePaused, workerTaskId: scope.workerTaskId, executionId: scope.executionId })
  context.taskContext = {
    persona: { fullName: "  Synthetic Candidate  " }, jobTitle: "Synthetic role", jobCompany: "Fixture",
    jobKeywords: "", applyUrl: target.submitPayload.applyUrl, coverLetterText: null, resumeTempPath, confirmedAnswers: {},
  }
  context.state.approvedTurnScope = scope
  context.state.submissionClaimed = true
  const dispose = vi.fn()
  const ready: Extract<CompletedFillWorkerPreparation, { kind: "ready" }> = { kind: "ready", claim, context, dispose }
  mocks.prepare.mockImplementation(async (_scope: Readonly<ApplicationSubmissionStartScope>, signal?: AbortSignal) => {
    const linked = AbortSignal.any(signal ? [worker.signal, signal] : [worker.signal])
    const cancel = () => context.state.stopController.abort(linked.reason)
    if (linked.aborted) cancel()
    else linked.addEventListener("abort", cancel, { once: true })
    dispose.mockImplementation(() => linked.removeEventListener("abort", cancel))
    return ready
  })
  const execution = createCompletedFillExecution(options)
  return {
    worker, context, claim, completedFillBinding, job, ready, dispose, isCurrent, options, execution,
    onReady: (provided = scope) => execution.onReady(provided),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.prepare.mockReset()
  mocks.browser.mockReset().mockResolvedValue(acknowledged)
  mocks.settleStop.mockReset().mockResolvedValue("settled")
  mocks.settleOutcome.mockReset().mockResolvedValue(submitted)
})

describe("private completed Fill Worker execution", () => {
  it("awaits the real admission-shaped callback through exact submitted settlement and disposal", async () => {
    const test = fixture()
    const entering = deferred<void>(), complete = deferred<CompletedFillSubmitSettlement>()
    const terminal = vi.fn()
    mocks.settleOutcome.mockImplementationOnce(() => {
      entering.resolve(undefined)
      return complete.promise
    })
    const running = test.onReady()
    void running.then(terminal)
    await entering.promise
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(scope, undefined, undefined)
    expect(mocks.prepare.mock.calls[0]?.[0]).toBe(scope)
    expect(mocks.browser).toHaveBeenCalledExactlyOnceWith(test.context, {
      scope, completedFillBinding: test.completedFillBinding, prepareTransport: expect.any(Function), afterArmed: test.options.afterArmed,
    })
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, acknowledged)
    expect(mocks.settleOutcome.mock.calls[0]?.[1]).toBe(scope)
    expect(mocks.settleOutcome.mock.calls[0]?.[2]).toBe(test.completedFillBinding)
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(test.execution.readDisposition()).toBeNull()
    expect(test.dispose).not.toHaveBeenCalled()
    expect(terminal).not.toHaveBeenCalled()

    complete.resolve(submitted)
    await expect(running).resolves.toBeUndefined()
    expect(test.execution.readDisposition()).toEqual(submitted)
    expect(test.dispose).toHaveBeenCalledOnce()
    await expect(test.onReady()).rejects.toMatchObject(failure("already_observed"))
    expect(mocks.prepare).toHaveBeenCalledOnce()
    expect(test.execution.readDisposition()).toEqual(submitted)
  })

  it.each(["settled", "duplicate"] as const)("uses only the exact Stop writer and preserves %s", async outcome => {
    const test = fixture()
    mocks.browser.mockResolvedValueOnce(stopped)
    mocks.settleStop.mockResolvedValueOnce(outcome)
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.settleStop).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding)
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(test.execution.readDisposition()).toEqual({ state: "stopped", written: outcome === "settled" })
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("forwards the browser's uncertainty and preserves the exact durable wait", async () => {
    const test = fixture()
    const observed = { state: "uncertain", dispatchAcknowledged: true, receiptVerified: false } as const
    mocks.browser.mockResolvedValueOnce(observed)
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, observed)
    expect(test.execution.readDisposition()).toEqual(uncertainty)
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it.each([{ state: "stopped", written: false }, { state: "submitted", written: false }] as const)(
    "preserves an existing $state when the uncertain writer verifies the durable terminal pair", async existing => {
      const test = fixture()
      mocks.browser.mockResolvedValueOnce(UNVERIFIED_COMPLETED_FILL_BROWSER)
      mocks.settleOutcome.mockResolvedValueOnce(existing)
      await expect(test.onReady()).resolves.toBeUndefined()
      expect(test.execution.readDisposition()).toEqual(existing)
      expect(mocks.settleStop).not.toHaveBeenCalled()
      expect(test.dispose).toHaveBeenCalledOnce()
    },
  )

  it("observes actual staged browser entry without waiting for the observer", async () => {
    const observeMilestone = vi.fn(() => new Promise<void>(() => undefined))
    const test = fixture({ target, prepareTransport: vi.fn(), observeMilestone })
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(scope, undefined, observeMilestone)
    expect(observeMilestone.mock.calls).toEqual([["browser_entered"]])
    expect(mocks.browser).toHaveBeenCalledExactlyOnceWith(test.context, expect.objectContaining({ observeMilestone }))
    expect(test.execution.readDisposition()).toEqual(submitted)
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("forwards the optional private route observer without changing execution settlement", async () => {
    const observeRouteBoundary = vi.fn()
    const test = fixture({ target, prepareTransport: vi.fn(), observeRouteBoundary })
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.browser).toHaveBeenCalledExactlyOnceWith(test.context, expect.objectContaining({ observeRouteBoundary }))
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, acknowledged)
    expect(test.execution.readDisposition()).toEqual(submitted)
  })

  it.each([
    { candidate: false, arm: false, closed: true, expected: "no_matching_request" },
    { candidate: true, arm: false, closed: true, expected: "request_seen_without_arm" },
    { candidate: true, arm: true, closed: true, expected: "arm_attempted" },
    { candidate: false, arm: true, closed: true, expected: null },
    { candidate: false, arm: false, closed: false, expected: null },
  ])("reports $expected only after joining route work and settling the attempt", async ({ candidate, arm, closed, expected }) => {
    const observeMilestone = vi.fn(async () => { throw new Error("observer failure") })
    const test = fixture({ target, prepareTransport: vi.fn(), observeMilestone })
    const returnedBrowser = deferred<void>(), route = deferred<void>()
    mocks.browser.mockImplementationOnce(async () => {
      const { state } = test.context
      state.submissionCandidateSeen = candidate
      state.submissionExecutionStartAttempted = arm
      state.submissionPageCloseConfirmed = closed
      state.submissionRouteState.work = route.promise
      returnedBrowser.resolve(undefined)
      return UNVERIFIED_COMPLETED_FILL_BROWSER
    })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)

    const running = test.onReady()
    await returnedBrowser.promise
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(observeMilestone.mock.calls).toEqual([["browser_entered"]])

    route.resolve(undefined)
    await expect(running).resolves.toBeUndefined()
    expect(observeMilestone.mock.calls).toEqual(expected ? [["browser_entered"], [expected]] : [["browser_entered"]])
    expect(test.execution.readDisposition()).toEqual(uncertainty)
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("settles only uncertainty for confirmed-claim setup failure and opens no browser", async () => {
    const observeMilestone = vi.fn()
    const test = fixture({ target, prepareTransport: vi.fn(), observeMilestone })
    mocks.prepare.mockResolvedValueOnce({ kind: "post_claim_unavailable", claim: {
      scope, completedFillBinding: test.completedFillBinding,
    } } satisfies CompletedFillWorkerPreparation)
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(observeMilestone).not.toHaveBeenCalled()
    expect(test.dispose).not.toHaveBeenCalled()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, UNVERIFIED_COMPLETED_FILL_BROWSER)
    expect(test.execution.readDisposition()).toEqual(uncertainty)
  })

  it("does not settle an unknown claim commit", async () => {
    const test = fixture()
    mocks.prepare.mockResolvedValueOnce({ kind: "pre_claim_unavailable" } satisfies CompletedFillWorkerPreparation)
    await expect(test.onReady()).rejects.toMatchObject(failure("pre_claim_unavailable"))
    expect(test.execution.readDisposition()).toEqual({ state: "pre_claim_unavailable" })
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.getPool).not.toHaveBeenCalled()
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(mocks.settleStop).not.toHaveBeenCalled()
  })

  it("rejects foreign ready scope before preparation or any settlement DB", async () => {
    const test = fixture()
    await expect(test.onReady({ ...scope, fillTurnId: "another-fill" })).rejects.toMatchObject(failure("stale_scope"))
    expect(test.execution.readDisposition()).toEqual({ state: "stale_scope" })
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.getPool).not.toHaveBeenCalled()
  })

  it.each(["copied scope", "forged binding"] as const)("rejects an invalid post-claim handoff with %s", async fault => {
    const test = fixture()
    mocks.prepare.mockResolvedValueOnce({ kind: "post_claim_unavailable", claim: {
      scope: fault === "copied scope" ? { ...scope } : scope,
      completedFillBinding: fault === "forged binding" ? { ...test.completedFillBinding } : test.completedFillBinding,
    } } satisfies CompletedFillWorkerPreparation)
    await expect(test.onReady()).rejects.toMatchObject(failure("stale_scope"))
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.getPool).not.toHaveBeenCalled()
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
  })

  it.each(["before browser", "after browser"] as const)("refuses stale ready job payload %s and disposes", async when => {
    const test = fixture()
    const drift = () => { test.job.data = { ...target.submitPayload, personaId: "different-persona" } }
    if (when === "before browser") drift()
    else mocks.browser.mockImplementationOnce(async () => { drift(); return acknowledged })
    await expect(test.onReady()).rejects.toMatchObject(failure("stale_scope"))
    expect(mocks.browser).toHaveBeenCalledTimes(when === "before browser" ? 0 : 1)
    expect(test.dispose).toHaveBeenCalledOnce()
    expect(mocks.getPool).not.toHaveBeenCalled()
  })

  it("rejects cancellation before any claim preparation", async () => {
    const host = new AbortController()
    const test = fixture({ target, prepareTransport: vi.fn(), signal: host.signal })
    host.abort()
    await expect(test.onReady()).rejects.toMatchObject(failure("pre_claim_unavailable"))
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.getPool).not.toHaveBeenCalled()
  })

  it("settles exact uncertainty when the Worker is cancelled after claim but before browser", async () => {
    const test = fixture()
    mocks.prepare.mockImplementationOnce(async () => { test.worker.abort(); return test.ready })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    await expect(test.onReady()).resolves.toBeUndefined()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, UNVERIFIED_COMPLETED_FILL_BROWSER)
    expect(test.dispose).toHaveBeenCalledOnce()
  })
})

describe("fixture-private prepared transport facts", () => {
  const page = { firstName: "page value" } as unknown as Parameters<CompletedFillBrowserOptions["prepareTransport"]>[0]
  const intent = { method: "POST" as const, url: target.submitPayload.applyUrl }
  const attemptToken = "synthetic-attempt"

  it.each([undefined, "Explicit"] as const)("forwards only the frozen Worker facts for first name %s", async firstName => {
    const prepareTransport = vi.fn<FixturePrepareTransport>().mockResolvedValue(null)
    const test = fixture({ target, prepareTransport })
    if (firstName) test.context.taskContext!.persona.firstName = firstName
    mocks.browser.mockImplementationOnce(async (_context, options: CompletedFillBrowserOptions) => {
      await options.prepareTransport(page, intent, attemptToken)
      return acknowledged
    })
    await test.onReady()
    expect(prepareTransport).toHaveBeenCalledExactlyOnceWith(page, intent, attemptToken, {
      resumeTempPath, firstName: firstName ?? "Synthetic",
    })
    expect(Object.isFrozen(prepareTransport.mock.calls[0]?.[3])).toBe(true)
  })

  it.each([
    "attachment missing", "attachment replaced", "name missing", "name changed", "context replaced", "cancelled",
  ] as const)("denies transport if %s", async fault => {
    const prepareTransport = vi.fn<FixturePrepareTransport>()
    const test = fixture({ target, prepareTransport })
    mocks.browser.mockImplementationOnce(async (_context, options: CompletedFillBrowserOptions) => {
      const current = test.context.taskContext!
      if (fault === "attachment missing") current.resumeTempPath = undefined
      if (fault === "attachment replaced") current.resumeTempPath = "/synthetic/replaced.pdf"
      if (fault === "name missing") current.persona = {}
      if (fault === "name changed") current.persona.firstName = "Other"
      if (fault === "context replaced") test.context.taskContext = { ...current }
      if (fault === "cancelled") test.worker.abort()
      await expect(options.prepareTransport(page, intent, attemptToken)).resolves.toBeNull()
      return UNVERIFIED_COMPLETED_FILL_BROWSER
    })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    await test.onReady()
    expect(prepareTransport).not.toHaveBeenCalled()
    expect(test.execution.readDisposition()).toEqual(uncertainty)
    expect(test.dispose).toHaveBeenCalledOnce()
  })
})

describe("staged cancellation and failure containment", () => {
  it("passes fixture cancellation through the ready context and joins held route work before settling", async () => {
    const host = new AbortController()
    const afterArmed = vi.fn<NonNullable<CompletedFillBrowserOptions["afterArmed"]>>()
    const prepareTransport = vi.fn<FixturePrepareTransport>()
    const test = fixture({ target, signal: host.signal, prepareTransport, afterArmed })
    const entering = deferred<void>(), route = deferred<void>()
    const cancelled = deferred<unknown>()
    mocks.browser.mockImplementationOnce(async () => {
      const signal = test.context.state.stopController.signal
      signal.addEventListener("abort", () => cancelled.resolve(signal.reason), { once: true })
      test.context.state.submissionRouteState.work = route.promise
      entering.resolve(undefined)
      await cancelled.promise
      return UNVERIFIED_COMPLETED_FILL_BROWSER
    })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    const running = test.onReady()
    await entering.promise
    const reason = new Error("fixture cancellation")
    host.abort(reason)
    await expect(cancelled.promise).resolves.toBe(reason)
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(scope, host.signal, undefined)
    expect(test.execution.readDisposition()).toBeNull()
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(test.dispose).not.toHaveBeenCalled()

    route.resolve(undefined)
    await expect(running).resolves.toBeUndefined()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, UNVERIFIED_COMPLETED_FILL_BROWSER)
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("aborts and joins pending route work when the protected session rejects", async () => {
    const test = fixture()
    const route = deferred<void>(), aborted = deferred<void>()
    test.context.state.stopController.signal.addEventListener("abort", () => aborted.resolve(undefined), { once: true })
    mocks.browser.mockImplementationOnce(async () => {
      test.context.state.armedSubmissionIntent = { url: target.submitPayload.applyUrl, method: "POST" }
      test.context.state.submissionRouteState.work = route.promise
      throw new Error("native page exception")
    })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    const running = test.onReady()
    await aborted.promise
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(test.dispose).not.toHaveBeenCalled()
    expect(test.context.state.armedSubmissionIntent).toBeNull()

    route.reject(new Error("registered route rejected"))
    await expect(running).resolves.toBeUndefined()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, UNVERIFIED_COMPLETED_FILL_BROWSER)
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("keeps positive ACK and receipt as evidence if a registered route rejects before settlement", async () => {
    const test = fixture()
    const route = deferred<void>(), entering = deferred<void>()
    mocks.browser.mockImplementationOnce(async (): Promise<CompletedFillBrowserResult> => {
      test.context.state.submissionRouteState.work = route.promise
      entering.resolve(undefined)
      return acknowledged
    })
    mocks.settleOutcome.mockResolvedValueOnce(uncertainty)
    const running = test.onReady()
    await entering.promise
    route.reject(new Error("route teardown unknown"))
    await expect(running).resolves.toBeUndefined()
    expect(mocks.settleOutcome).toHaveBeenCalledExactlyOnceWith(mocks.pool, scope, test.completedFillBinding, {
      state: "uncertain", dispatchAcknowledged: true, receiptVerified: true,
    })
    expect(test.execution.readDisposition()).toEqual(uncertainty)
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it.each([unavailable, { state: "commit_uncertain" }, { state: "unchanged", reason: "submitted_attempt" }] as const)(
    "exposes an unresolved $state as an unrecoverable callback result while disposing once", async outcome => {
      const test = fixture()
      mocks.settleOutcome.mockResolvedValueOnce(outcome)
      await expect(test.onReady()).rejects.toMatchObject(failure(outcome.state))
      expect(test.execution.readDisposition()).toEqual(outcome)
      expect(mocks.prepare).toHaveBeenCalledOnce()
      expect(mocks.browser).toHaveBeenCalledOnce()
      expect(mocks.settleOutcome).toHaveBeenCalledOnce()
      expect(mocks.settleStop).not.toHaveBeenCalled()
      expect(test.dispose).toHaveBeenCalledOnce()
    },
  )

  it("never substitutes the uncertainty writer for failed Stop settlement", async () => {
    const test = fixture()
    mocks.browser.mockResolvedValueOnce(stopped)
    mocks.settleStop.mockResolvedValueOnce("unavailable")
    await expect(test.onReady()).rejects.toMatchObject(failure("unavailable"))
    expect(test.execution.readDisposition()).toEqual(unavailable)
    expect(mocks.settleStop).toHaveBeenCalledOnce()
    expect(mocks.settleOutcome).not.toHaveBeenCalled()
    expect(test.dispose).toHaveBeenCalledOnce()
  })

  it("contains an unexpected atomic writer rejection and disposes once", async () => {
    const test = fixture()
    mocks.settleOutcome.mockRejectedValueOnce(new Error("private storage details"))
    await expect(test.onReady()).rejects.toMatchObject(failure("unavailable"))
    expect(test.execution.readDisposition()).toEqual(unavailable)
    expect(mocks.settleOutcome).toHaveBeenCalledOnce()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(test.dispose).toHaveBeenCalledOnce()
  })
})
