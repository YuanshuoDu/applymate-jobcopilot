import type { Frame, Page, Request, Route } from "playwright-core"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { createCompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow, type ReviewedGreenhouseSubmitForm } from "../flows/greenhouse-flow.js"
import type { SubmissionRequestIntent } from "../flows/submission-intent.js"
import {
  executeBrowserSubmitTool, prepareCompletedFillReviewedBrowser, readReviewedSubmissionRequirement,
  type CompletedFillBrowserOptions, type ReviewedSubmissionReceipt,
} from "./application-completed-fill-browser.js"
import { createApplicationSubmissionRouteHandler, type ReviewedSubmissionStartAck, type SubmissionRequestProtection } from "./application-submission-route-gate.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"

const db = vi.hoisted(() => ({ pool: { connect: vi.fn() }, inspect: vi.fn(), record: vi.fn(), markStarted: vi.fn(), hasGrant: vi.fn() }))
const submitTool = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock("../db/apply-results.js", () => ({ getPool: () => db.pool }))
vi.mock("../runtime/tools/application-submit-tool.js", () => ({ createPgApplicationSubmitTool: submitTool.create }))
vi.mock("../db/application-task-state.js", () => ({ markSubmissionRequestStarted: db.markStarted }))
vi.mock("../db/reviewed-application-submit-request-fence.js", () => ({ inspectApplicationSubmitRequestFence: db.inspect }))
vi.mock("../db/application-submission-stop-state.js", () => ({
  recordApplicationSubmissionStopStage: db.record, hasExactApplicationSubmissionDispatchGrantWithClient: db.hasGrant,
}))
vi.mock("../flows/greenhouse-flow.js", () => ({ prepareReviewedGreenhouseSubmitForm: vi.fn(), runGreenhouseFlow: vi.fn() }))

const scope: ApplicationSubmissionStartScope = {
  userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill", turnId: "fill", applicationTaskId: "task",
  approvalId: "receipt", constraintHash: "a".repeat(64), workerTaskId: "worker-job", executionId: "execution",
}
const applyUrl = "https://boards.greenhouse.io/acme/jobs/123"
const intent = { method: "POST", url: "https://boards.greenhouse.io/acme/apply" } as const
const reviewed = "Approved material with résumé and line endings.\nThank you."
const field = { fieldName: "job_application[cover_letter_text]", encoding: "application/x-www-form-urlencoded" } as const
const manual = { status: "manual", log: [], durationMs: 0 } as const
const marker = { kind: "reviewed", sourceTurnId: "source", reservationId: "reservation", artifactHash: "artifact", consumedAt: "consumed" }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function client() {
  return { query: vi.fn<(statement: string) => Promise<unknown>>().mockImplementation(async statement => ({
    command: statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK" ? statement : "SELECT 1", rows: [],
  })), release: vi.fn() }
}

function nativeGuards(input: Parameters<typeof runGreenhouseFlow>[2]) {
  if (!input || !("form" in input)) throw new Error("Missing native reviewed form")
  return input
}

type FixtureTransport = NonNullable<Awaited<ReturnType<CompletedFillBrowserOptions["prepareTransport"]>>>
type PlaceApprovedResume = NonNullable<FixtureTransport["placeApprovedResume"]>
function fixture({ afterArmed, body = reviewed, placeApprovedResume, observeRouteBoundary, armTimeoutMs }: {
  afterArmed?: CompletedFillBrowserOptions["afterArmed"]; body?: string; placeApprovedResume?: PlaceApprovedResume;
  observeRouteBoundary?: CompletedFillBrowserOptions["observeRouteBoundary"]; armTimeoutMs?: number
} = {}) {
  const state = {
    approvedTurnScope: scope, stopController: new AbortController(), armedSubmissionIntent: null as typeof intent | null,
    submissionRouteState: { cleanup: null as null | (() => Promise<void>), work: null }, submissionFenceTimer: null as ReturnType<typeof setTimeout> | null,
    queueCatchStarted: false, turnStopped: false, submissionCandidateSeen: false, submissionFenceUnavailable: false,
    submissionRequestStarted: false, submissionAcknowledgementUncertain: false, submissionPageCloseConfirmed: false, submissionContextCloseConfirmed: false,
  }
  const context = {
    state, submissionIdentity: scope, validSubmitPayload: true, payload: { operation: "submit", applicationTaskId: scope.applicationTaskId },
    workerTaskId: scope.workerTaskId, executionId: scope.executionId,
  } as unknown as ApplyJobRunContext
  const pageClose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const page = { url: () => applyUrl, evaluate: vi.fn().mockResolvedValue(false), close: pageClose } as unknown as Page
  const frame = { page: () => page } as unknown as Frame
  const request = {
    frame: () => frame, method: () => intent.method, url: () => intent.url, isNavigationRequest: () => true, redirectedFrom: () => null,
    headersArray: async () => [{ name: "Content-Type", value: field.encoding }],
    postDataBuffer: () => Buffer.from(new URLSearchParams({ [field.fieldName]: body }).toString()),
  } as unknown as Request
  const routeAbort = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const routeContinue = vi.fn()
  const route = { request: () => request, abort: routeAbort, continue: routeContinue, fallback: vi.fn() } as unknown as Route
  const cleanup = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  let handler: ReturnType<typeof createApplicationSubmissionRouteHandler>
  const installRoute = vi.fn(async (_action: SubmissionRequestIntent, protection: SubmissionRequestProtection) => {
    handler = createApplicationSubmissionRouteHandler(context, page, intent, frame, new Set([page]), protection)
    state.submissionRouteState.cleanup = cleanup
    return true
  })
  const arm = vi.fn((_action: SubmissionRequestIntent) => {
    state.armedSubmissionIntent = intent
    if (armTimeoutMs !== undefined) state.submissionFenceTimer = setTimeout(() => {
      state.submissionFenceUnavailable = true
      state.stopController.abort()
    }, armTimeoutMs)
    return true
  })
  let attemptToken = ""
  const start = vi.fn<(signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>>()
    .mockImplementation(async () => ({ status: "started", attemptToken }))
  const close = vi.fn<() => Promise<"closed" | "uncertain">>().mockResolvedValue("closed")
  const observeReceipt = vi.fn<(signal: AbortSignal) => Promise<ReviewedSubmissionReceipt>>()
    .mockImplementation(async () => ({ status: "received", attemptToken }))
  const prepareHeld = vi.fn((_captured: Request, token: string) => ({ continue: start, close, attemptToken: token }))
  const prepareTransport = vi.fn<CompletedFillBrowserOptions["prepareTransport"]>().mockImplementation(async (_page, _action, token) => {
    attemptToken = token
    return { prepareHeld, observeReceipt, ...(placeApprovedResume ? { placeApprovedResume } : {}) }
  })
  const completedFillBinding = createCompletedFillSubmitReservationBinding(scope)
  const task = { jobId: scope.jobId, applyUrl, persona: {}, jobTitle: "Engineer", jobCompany: "Example", resumePath: "/tmp/bound-resume.pdf", allowSubmit: true }
  const form = { intent, submit: vi.fn<ReviewedGreenhouseSubmitForm["submit"]>() }
  vi.mocked(prepareReviewedGreenhouseSubmitForm).mockResolvedValue(form)
  const armClient = client(), grantClient = client(), holdClient = client()
  db.pool.connect.mockResolvedValueOnce(armClient).mockResolvedValueOnce(grantClient).mockResolvedValueOnce(holdClient)
  const submitController = new AbortController()
  const input = {
    reviewedCoverLetter: reviewed, approvedApplyUrl: applyUrl, signal: submitController.signal,
    beforeSubmit: vi.fn().mockResolvedValue(true),
  }

  return {
    state, page, pageClose, request, routeAbort, routeContinue, cleanup, installRoute, arm, scope, form, input, submitController,
    prepareHeld, prepareTransport, start, close, observeReceipt, armClient, grantClient, holdClient,
    token: () => attemptToken,
    prepare: () => prepareCompletedFillReviewedBrowser(
      context, page, task, { scope, completedFillBinding, prepareTransport, afterArmed, observeRouteBoundary }, { canSubmit: async () => true, installRoute, arm },
    ),
    click({ reject = false, goThroughFence = true, onFlowReturned }: { reject?: boolean; goThroughFence?: boolean; onFlowReturned?: () => void } = {}) {
      vi.mocked(form.submit).mockImplementation(async (_content, _signal, guards) => {
        if (!await guards.beforeWrite(intent) || !await guards.beforeSubmit(intent, field)) return { outcome: "blocked", reason: "guard_false", message: "fixture" }
        if (goThroughFence) void handler(route)
        return reject ? { outcome: "blocked", reason: "guard_false", message: "fixture" } : { outcome: "submitted" }
      })
      vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, _task, options) => {
        const guards = nativeGuards(options)
        await guards.form.submit(guards.content, guards.signal, guards)
        onFlowReturned?.()
        return { ...manual, log: [] }
      })
    },
    dispatchLate({ url = intent.url, method = intent.method, page: requestPage, frame: requestFrame }: {
      url?: string; method?: string; page?: Page; frame?: Frame
    } = {}) {
      const abort = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      const actualPage = requestPage ?? page
      const actualFrame = requestFrame ?? (actualPage === page ? frame : { page: () => actualPage } as Frame)
      const lateRequest = { ...request, frame: () => actualFrame, url: () => url, method: () => method } as Request
      return { abort, work: handler({ ...route, request: () => lateRequest, abort } as Route) }
    },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  db.inspect.mockResolvedValue({ kind: "current", proof: marker })
  db.record.mockResolvedValue("recorded")
  db.markStarted.mockResolvedValue("started")
  db.hasGrant.mockResolvedValue(true)
})

describe("staged browser settlement", () => {
  it("keeps ordinary submit reads and execution on the ordinary pool", async () => {
    const ordinaryClient = client()
    const privatePool = { connect: vi.fn() }
    db.pool.connect.mockResolvedValueOnce(ordinaryClient)
    const context = {
      submissionIdentity: scope, completedFillPool: privatePool, completedFillLedger: undefined,
      payload: { userId: scope.userId, jobId: scope.jobId, applicationTaskId: scope.applicationTaskId, receiptId: scope.approvalId, constraintHash: scope.constraintHash },
      state: { stopController: new AbortController() }, startedAt: Date.now(),
    } as unknown as ApplyJobRunContext

    await readReviewedSubmissionRequirement(context)
    const execute = vi.fn().mockResolvedValue({ status: "failed", confirmationId: null, postSubmitUrl: null, errorCode: "fixture", output: null })
    submitTool.create.mockReturnValue({ execute })
    await executeBrowserSubmitTool(context, scope, scope, { submit: vi.fn() })

    expect(db.pool.connect).toHaveBeenCalledOnce()
    expect(privatePool.connect).not.toHaveBeenCalled()
    expect(submitTool.create).toHaveBeenCalledWith(expect.objectContaining({ pool: db.pool, identity: scope }))
    expect(execute).toHaveBeenCalledOnce()
  })

  it("does not fall back to the ordinary pool when private completion evidence is missing", async () => {
    const context = {
      submissionIdentity: scope, payload: { userId: scope.userId, jobId: scope.jobId, applicationTaskId: scope.applicationTaskId,
        receiptId: scope.approvalId, constraintHash: scope.constraintHash }, state: { stopController: new AbortController() }, startedAt: Date.now(),
    } as unknown as ApplyJobRunContext
    const completedFillBinding = createCompletedFillSubmitReservationBinding(scope)
    const ports = { submit: vi.fn(), completedFillBinding }

    await expect(readReviewedSubmissionRequirement(context, true)).resolves.toBe("required")
    await expect(executeBrowserSubmitTool(context, scope, scope, ports, true)).rejects.toThrow("completed_fill_private_pool_unavailable")
    expect(db.pool.connect).not.toHaveBeenCalled()
    expect(submitTool.create).not.toHaveBeenCalled()
  })

  it("reports fixed route installation, arm, entry, and candidate labels without awaiting the observer", async () => {
    const observeRouteBoundary = vi.fn<NonNullable<CompletedFillBrowserOptions["observeRouteBoundary"]>>(
      () => new Promise<void>(() => undefined),
    )
    const test = fixture({ observeRouteBoundary })
    test.click()
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "submitted" })
    await expect(stage.settle(true)).resolves.toEqual({ state: "acknowledged_and_received" })
    await vi.waitFor(() => expect(observeRouteBoundary.mock.calls.map(([value]) => value)).toEqual([
      "route_install_registered", "route_arm_accepted", "route_entry_same_page_main_frame", "candidate_admitted",
    ]))
  })

  it("reports a local arm guard rejection without installing a candidate", async () => {
    const observeRouteBoundary = vi.fn<NonNullable<CompletedFillBrowserOptions["observeRouteBoundary"]>>()
    const test = fixture({ observeRouteBoundary })
    test.input.beforeSubmit.mockResolvedValueOnce(false)
    test.click()
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    await expect(stage.settle(false)).resolves.toMatchObject({ state: "uncertain" })
    await vi.waitFor(() => expect(observeRouteBoundary.mock.calls.map(([value]) => value)).toEqual([
      "route_install_registered", "route_arm_rejected",
    ]))
    expect(test.arm).not.toHaveBeenCalled()
  })

  it("uses the guarded browser upload after installing the route and before the native click", async () => {
    const placeApprovedResume = vi.fn<PlaceApprovedResume>().mockResolvedValue(true)
    const test = fixture({ placeApprovedResume })
    test.click()
    const stage = (await test.prepare())!
    expect(placeApprovedResume).not.toHaveBeenCalled()

    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "submitted" })
    expect(vi.mocked(runGreenhouseFlow).mock.calls[0]?.[1].resumePath).toBe("")
    expect(placeApprovedResume).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    expect(test.installRoute.mock.invocationCallOrder[0]).toBeLessThan(placeApprovedResume.mock.invocationCallOrder[0]!)
    expect(placeApprovedResume.mock.invocationCallOrder[0]).toBeLessThan(test.arm.mock.invocationCallOrder[0]!)
    await expect(stage.settle(true)).resolves.toEqual({ state: "acknowledged_and_received" })
  })

  it.each(["denied", "cancelled", "route unavailable"] as const)(
    "prevents the native click when guarded upload is %s",
    async fault => {
      const placeApprovedResume = vi.fn<PlaceApprovedResume>().mockResolvedValue(false)
      const test = fixture({ placeApprovedResume })
      if (fault === "cancelled") placeApprovedResume.mockImplementationOnce(async () => { test.submitController.abort(); return true })
      if (fault === "route unavailable") test.installRoute.mockResolvedValueOnce(false)
      test.click()
      const stage = (await test.prepare())!

      await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
      expect(vi.mocked(runGreenhouseFlow).mock.calls[0]?.[1].resumePath).toBe("")
      expect(placeApprovedResume).toHaveBeenCalledTimes(fault === "route unavailable" ? 0 : 1)
      expect(test.input.beforeSubmit).not.toHaveBeenCalled()
      expect(test.arm).not.toHaveBeenCalled()
      expect(test.prepareHeld).not.toHaveBeenCalled()
      await expect(stage.settle(false)).resolves.toMatchObject({ state: "uncertain" })
    },
  )

  it("joins a started fixture upload if the native form exits early", async () => {
    const uploading = deferred<void>(), uploaded = deferred<boolean>()
    const placeApprovedResume = vi.fn<PlaceApprovedResume>(async () => {
      uploading.resolve(undefined)
      return uploaded.promise
    })
    const test = fixture({ placeApprovedResume })
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, _task, options) => {
      void nativeGuards(options).beforeWrite(intent)
      await uploading.promise
      throw new Error("Native form stopped during upload")
    })
    const stage = (await test.prepare())!
    const provider = stage.run(test.input)
    await uploading.promise
    const settled = vi.fn()
    const disposition = stage.settle(false)
    void disposition.then(settled)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    expect(test.pageClose).not.toHaveBeenCalled()

    uploaded.resolve(true)
    await expect(provider).resolves.toMatchObject({ status: "manual" })
    await expect(disposition).resolves.toMatchObject({ state: "uncertain" })
    expect(test.pageClose).toHaveBeenCalledOnce()
    expect(test.arm).not.toHaveBeenCalled()
    expect(test.start).not.toHaveBeenCalled()
  })

  it.each([false, true])("joins the held commit and browser abort after native completion (reject=%s)", async reject => {
    const test = fixture()
    test.click({ reject })
    const committing = deferred<void>(), commit = deferred<{ command: string }>()
    test.holdClient.query.mockImplementation(statement => {
      if (statement !== "COMMIT") return Promise.resolve({ command: statement === "BEGIN" || statement === "ROLLBACK" ? statement : "SELECT 1", rows: [] })
      committing.resolve(undefined)
      return commit.promise
    })
    const aborting = deferred<void>(), aborted = deferred<void>()
    test.routeAbort.mockImplementationOnce(() => {
      aborting.resolve(undefined)
      return aborted.promise
    })
    const closing = deferred<void>(), closed = deferred<"closed">()
    test.close.mockImplementation(() => {
      closing.resolve(undefined)
      return closed.promise
    })

    const stage = (await test.prepare())!
    expect(test.prepareTransport).toHaveBeenCalledExactlyOnceWith(test.page, intent, test.token())
    expect(test.prepareHeld).not.toHaveBeenCalled()
    const result = stage.run(test.input)
    await committing.promise

    expect(test.input.beforeSubmit).toHaveBeenCalledExactlyOnceWith(intent)
    expect(vi.mocked(runGreenhouseFlow).mock.calls[0]?.[1].resumePath).toBe("/tmp/bound-resume.pdf")
    const submitted = vi.mocked(runGreenhouseFlow).mock.calls[0]?.[2]
    if (!submitted || !("form" in submitted)) throw new Error("Missing protected submit form")
    expect(submitted.form.intent).toEqual(intent)
    expect(submitted.form.submit).not.toBe(test.form.submit)
    expect(submitted.content).toBe(reviewed)
    expect(test.prepareHeld).toHaveBeenCalledExactlyOnceWith(test.request, test.token())
    expect(test.start).toHaveBeenCalledOnce()
    expect(test.observeReceipt).not.toHaveBeenCalled()
    expect(test.state.submissionRequestStarted).toBe(false)
    expect(test.state.armedSubmissionIntent).toBeNull()

    const delayed = test.dispatchLate()
    await delayed.work
    expect(delayed.abort).toHaveBeenCalledOnce()
    expect(test.routeContinue).not.toHaveBeenCalled()
    expect(test.prepareHeld).toHaveBeenCalledOnce()

    commit.resolve({ command: "COMMIT" })
    await aborting.promise
    expect(test.observeReceipt).not.toHaveBeenCalled()
    aborted.resolve(undefined)
    await closing.promise
    expect(test.state.submissionRequestStarted).toBe(true)
    expect(test.observeReceipt).toHaveBeenCalledOnce()
    const completed = vi.fn()
    void result.then(completed)
    await Promise.resolve()
    expect(completed).not.toHaveBeenCalled()

    closed.resolve("closed")
    await expect(result).resolves.toMatchObject({ status: "submitted" })
    await expect(stage.settle(true)).resolves.toEqual({ state: "acknowledged_and_received" })
    expect(test.pageClose.mock.invocationCallOrder[0]).toBeLessThan(test.cleanup.mock.invocationCallOrder[0]!)
    expect(test.start).toHaveBeenCalledOnce()
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
  })

  it("keeps a definite Stop through a native rejection and a concurrently failing typed caller", async () => {
    const armed = deferred<void>(), barrier = deferred<void>()
    const afterArmed = vi.fn(() => {
      armed.resolve(undefined)
      return barrier.promise
    })
    const test = fixture({ afterArmed })
    db.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")
    test.click({ reject: true })
    const stage = (await test.prepare())!
    const provider = stage.run(test.input)
    await armed.promise
    const resolved = vi.fn()
    const final = stage.settle(false)
    void final.then(resolved)
    await Promise.resolve()
    expect(resolved).not.toHaveBeenCalled()
    expect(test.start).not.toHaveBeenCalled()
    expect(test.observeReceipt).not.toHaveBeenCalled()
    expect(test.armClient.query).toHaveBeenCalledWith("COMMIT")

    barrier.resolve(undefined)
    await expect(provider).resolves.toMatchObject({ status: "manual" })
    await expect(final).resolves.toEqual({ state: "stopped" })
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.routeAbort).toHaveBeenCalledOnce()
    expect(test.routeContinue).not.toHaveBeenCalled()
    expect(test.state.turnStopped).toBe(false)
  })

  it("keeps the gated route and returns uncertainty when a definite Stop lacks page closure", async () => {
    const test = fixture()
    db.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")
    test.pageClose.mockRejectedValueOnce(new Error("Page closure unavailable"))
    test.click({ reject: true })
    const stage = (await test.prepare())!

    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(test.routeAbort).toHaveBeenCalledOnce()
    expect(test.close).toHaveBeenCalledOnce()
    expect(test.start).not.toHaveBeenCalled()
    expect(test.observeReceipt).not.toHaveBeenCalled()
    expect(test.pageClose).toHaveBeenCalledOnce()
    expect(test.state.submissionPageCloseConfirmed).toBe(false)
    expect(test.cleanup).not.toHaveBeenCalled()
    expect(test.state.submissionRouteState.cleanup).toBe(test.cleanup)
    const delayed = test.dispatchLate()
    await delayed.work
    expect(delayed.abort).toHaveBeenCalledOnce()
    expect(test.routeContinue).not.toHaveBeenCalled()
  })

  it("preserves confirmed page closure and its cleanup hook when unroute rejects", async () => {
    const test = fixture()
    db.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")
    test.cleanup.mockRejectedValueOnce(new Error("Unroute unavailable"))
    test.click()
    const stage = (await test.prepare())!

    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(test.state.submissionPageCloseConfirmed).toBe(true)
    expect(test.pageClose.mock.invocationCallOrder[0]).toBeLessThan(test.cleanup.mock.invocationCallOrder[0]!)
    expect(test.state.submissionRouteState.cleanup).toBe(test.cleanup)
  })

  it.each(["other page", "other frame", "stale URL"] as const)("keeps the successful arm through a rejected %s route", async mismatch => {
    const returned = deferred<void>(), test = fixture()
    test.click({ goThroughFence: false, onFlowReturned: () => returned.resolve(undefined) })
    const stage = (await test.prepare())!, provider = stage.run(test.input)
    await returned.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    let completed = false
    void provider.then(() => { completed = true })
    expect(completed).toBe(false)
    expect(test.state.armedSubmissionIntent).toEqual(intent)

    const wrongPage = { url: () => applyUrl } as Page
    const wrongFrame = { page: () => test.page } as Frame
    const rejected = test.dispatchLate(mismatch === "other page" ? { page: wrongPage }
      : mismatch === "other frame" ? { frame: wrongFrame } : { url: `${intent.url}/stale` })
    await rejected.work
    expect(rejected.abort).toHaveBeenCalledOnce()
    expect(test.state.armedSubmissionIntent).toEqual(intent)
    expect(test.state.submissionCandidateSeen).toBe(false)
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(completed).toBe(false)

    await test.dispatchLate().work
    await expect(provider).resolves.toMatchObject({ status: "submitted" })
    expect(test.state.armedSubmissionIntent).toBeNull()
    expect(test.prepareHeld).toHaveBeenCalledOnce()
    expect(test.start).toHaveBeenCalledOnce()
    await test.dispatchLate().work
    expect(test.start).toHaveBeenCalledOnce()
    await expect(stage.settle(true)).resolves.toEqual({ state: "acknowledged_and_received" })
  })

  it("does not wait when the local arm was rejected", async () => {
    const test = fixture()
    test.arm.mockImplementationOnce(() => false)
    test.click({ goThroughFence: false })
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    expect(test.arm).toHaveBeenCalledOnce()
    expect(test.state.armedSubmissionIntent).toBeNull()
    expect(test.prepareHeld).not.toHaveBeenCalled()
  })

  it("releases a successful armed wait on Stop without starting the route", async () => {
    const returned = deferred<void>(), test = fixture()
    test.click({ goThroughFence: false, onFlowReturned: () => returned.resolve(undefined) })
    const stage = (await test.prepare())!, provider = stage.run(test.input)
    await returned.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(test.state.armedSubmissionIntent).toEqual(intent)
    test.submitController.abort()
    await expect(provider).resolves.toMatchObject({ status: "manual" })
    expect(test.state.armedSubmissionIntent).toBeNull()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    const late = test.dispatchLate()
    await late.work
    expect(late.abort).toHaveBeenCalledOnce()
    expect(test.start).not.toHaveBeenCalled()
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
  })

  it("lets the existing finite arm fence end a successful action with no route", async () => {
    vi.useFakeTimers()
    try {
      const returned = deferred<void>(), test = fixture({ armTimeoutMs: 100 })
      test.click({ goThroughFence: false, onFlowReturned: () => returned.resolve(undefined) })
      const stage = (await test.prepare())!, provider = stage.run(test.input)
      await returned.promise
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      expect(test.state.armedSubmissionIntent).toEqual(intent)
      await vi.advanceTimersByTimeAsync(100)
      await expect(provider).resolves.toMatchObject({ status: "manual" })
      expect(test.state.submissionFenceUnavailable).toBe(true)
      expect(test.state.armedSubmissionIntent).toBeNull()
      expect(test.prepareHeld).not.toHaveBeenCalled()
      expect(test.start).not.toHaveBeenCalled()
      await stage.settle(false)
    } finally { vi.useRealTimers() }
  })

  it.each(["wrong-token", "uncertain-close", "page-close-rejected"] as const)("withholds success after a committed ACK on %s", async failure => {
    const test = fixture()
    test.click()
    if (failure === "wrong-token") test.observeReceipt.mockResolvedValueOnce({ status: "received", attemptToken: "another-attempt" })
    if (failure === "uncertain-close") test.close.mockResolvedValueOnce("uncertain")
    if (failure === "page-close-rejected") test.pageClose.mockRejectedValueOnce(new Error("Page closure unavailable"))
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: failure === "page-close-rejected" ? "submitted" : "manual" })
    await expect(stage.settle(true)).resolves.toEqual({
      state: "uncertain", dispatchAcknowledged: true, receiptVerified: failure !== "wrong-token",
    })
    expect(test.observeReceipt).toHaveBeenCalledOnce()
    expect(test.close).toHaveBeenCalledOnce()
  })

  it.each(["changed-body", "ack-uncertain"] as const)("never consults a receipt on %s", async failure => {
    const test = fixture({ body: failure === "changed-body" ? "changed text" : reviewed })
    test.click()
    if (failure === "ack-uncertain") {
      test.start.mockImplementationOnce(async () => ({ status: "uncertain", attemptToken: test.token() }))
    }
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(test.observeReceipt).not.toHaveBeenCalled()
    expect(test.routeAbort).toHaveBeenCalledOnce()
    expect(test.routeContinue).not.toHaveBeenCalled()
    expect(test.prepareHeld).toHaveBeenCalledTimes(failure === "changed-body" ? 0 : 1)
  })

  it("propagates a typed cancellation to the held continuation and joins its close", async () => {
    const test = fixture()
    test.click({ reject: true })
    const start = deferred<AbortSignal>(), started = deferred<ReviewedSubmissionStartAck>()
    test.start.mockImplementationOnce(signal => {
      start.resolve(signal)
      return started.promise
    })
    const close = deferred<void>(), closed = deferred<"closed">()
    test.close.mockImplementationOnce(() => {
      close.resolve(undefined)
      return closed.promise
    })
    const stage = (await test.prepare())!
    const provider = stage.run(test.input)
    const heldSignal = await start.promise
    test.submitController.abort()
    await close.promise
    expect(heldSignal.aborted).toBe(true)
    expect(test.holdClient.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(test.observeReceipt).not.toHaveBeenCalled()
    started.resolve({ status: "started", attemptToken: test.token() })
    closed.resolve("closed")

    await expect(provider).resolves.toMatchObject({ status: "manual" })
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(test.holdClient.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.holdClient.query).not.toHaveBeenCalledWith("COMMIT")
    expect(test.observeReceipt).not.toHaveBeenCalled()
  })

  it("joins an installation in flight when the native flow throws", async () => {
    const test = fixture()
    const installing = deferred<void>(), installed = deferred<void>()
    const install = test.installRoute.getMockImplementation()!
    test.installRoute.mockImplementationOnce(async (...args) => {
      installing.resolve(undefined)
      await installed.promise
      return install(...args)
    })
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, _task, options) => {
      void nativeGuards(options).beforeWrite(intent)
      await installing.promise
      throw new Error("Native flow failed during route registration")
    })
    const stage = (await test.prepare())!
    const provider = stage.run(test.input)
    await installing.promise
    const resolved = vi.fn()
    const final = stage.settle(false)
    void final.then(resolved)
    await Promise.resolve()
    expect(resolved).not.toHaveBeenCalled()
    expect(test.pageClose).not.toHaveBeenCalled()
    installed.resolve(undefined)

    await expect(provider).resolves.toMatchObject({ status: "manual" })
    await expect(final).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(test.arm).not.toHaveBeenCalled()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(test.cleanup).toHaveBeenCalledOnce()
  })

  it("seals an armed page before any late paused route can start", async () => {
    const test = fixture()
    test.click({ reject: true, goThroughFence: false })
    const stage = (await test.prepare())!
    await expect(stage.run(test.input)).resolves.toMatchObject({ status: "manual" })
    expect(test.state.armedSubmissionIntent).toBeNull()
    const delayed = test.dispatchLate()
    await delayed.work
    expect(delayed.abort).toHaveBeenCalledOnce()
    expect(test.prepareHeld).not.toHaveBeenCalled()
    expect(db.pool.connect).not.toHaveBeenCalled()
    await expect(stage.settle(false)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
  })
})
