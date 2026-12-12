import type { Page, Request } from "playwright-core"
import { createHash } from "node:crypto"
import type { Pool } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"

const mocks = vi.hoisted(() => ({ tool: vi.fn(), outcome: vi.fn(), protection: vi.fn(), queued: vi.fn(), post: vi.fn(), claim: vi.fn(), fence: vi.fn(), arm: vi.fn(), grant: vi.fn(), renew: vi.fn() }))
vi.mock("../db/apply-results.js", () => ({ getPool: () => ({}) }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.queued, inspectApprovedReviewedSubmissionStart: mocks.post }))
vi.mock("../db/submission-guard.js", () => ({ claimUnattendedSubmissionWithClient: mocks.claim, withExactSubmissionClientWrite: mocks.fence }))
vi.mock("../runtime/interrupt/application-submission-start-gate.js", () => ({ createApplicationSubmissionStartGate: () => ({ arm: mocks.arm, grant: mocks.grant }) }))
vi.mock("../runtime/interrupt/application-submission-held-acknowledgement.js", () => ({ acknowledgeHeldApplicationSubmission: async ({ transport, signal }: { transport: { continue(signal: AbortSignal): Promise<{ status: string; attemptToken: string }>; attemptToken: string }; signal: AbortSignal }) => {
  const ack = await transport.continue(signal)
  return { state: ack.status === "started" && ack.attemptToken === transport.attemptToken ? "dispatch_acknowledged" : "uncertain" }
} }))
vi.mock("../runtime/tools/application-submit-tool.js", () => ({ createPgApplicationSubmitTool: mocks.tool }))
vi.mock("./application-completed-fill-admission.js", () => ({ renewCompletedFillJobLease: mocks.renew }))
vi.mock("./application-submission-held-route.js", () => ({
  createHeldSubmissionRouteProtection: mocks.protection, readHeldSubmissionRouteOutcome: mocks.outcome,
}))
import { consumeCompletedFillBrowserResult, runCompletedFillBrowserStrategy, validateCompletedFillBrowserOptions } from "./application-completed-fill-browser.js"
import { claimCompletedFillSubmission } from "./application-completed-fill-claim.js"

const identity = { userId: "owner", sessionId: "session", fillTurnId: "fill", applicationTaskId: "task", jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64) }
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify(["task", "fill", "approval"])).digest("hex")}`
const scope: ApplicationSubmissionStartScope = { ...identity, turnId: "fill", workerTaskId, executionId: "execution" }
const destination = { url: "https://boards.greenhouse.io/acme/submit", method: "POST" }
const form = { destination, fieldName: "cover_letter", fieldValue: "Approved letter" }
type Options = Parameters<typeof validateCompletedFillBrowserOptions>[1]
async function fixture() {
  const payload = { ...identity, receiptId: identity.approvalId, operation: "submit" as const, applyUrl: "https://boards.greenhouse.io/acme", personaId: "fixture", resumePath: "" }
  const target = { ...identity, receiptId: identity.approvalId, workerTaskId, submitPayload: payload }
  const client = { query: vi.fn(async (sql: string) => ({ command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] })), release: vi.fn() }
  const binding = await claimCompletedFillSubmission({ connect: async () => client } as unknown as Pool, scope, target, () => true)
  const state = { approvedTurnScope: scope, submissionClaimed: true, flow: "greenhouse", stopController: new AbortController(),
    turnStopped: false, queueCatchStarted: false, submissionFenceUnavailable: false, submissionRequestStarted: false,
    submissionAcknowledgementUncertain: false, submissionCandidateSeen: false, submissionFenceTimer: null as ReturnType<typeof setTimeout> | null,
    submissionRouteState: { work: null as null | Promise<void>, cleanup: null as null | (() => Promise<void>) }, armedSubmissionIntent: null as null | typeof destination,
    submissionPageCloseConfirmed: false, submissionContextCloseConfirmed: false }
  const context = { state, submissionIdentity: identity, validSubmitPayload: true, workerTaskId, executionId: "execution",
    job: { id: workerTaskId, data: { ...payload } }, payload: { ...payload },
    taskContext: { applyUrl: "https://boards.greenhouse.io/acme", resumeTempPath: "/synthetic.pdf" } } as unknown as ApplyJobRunContext
  const page = { close: vi.fn(async () => undefined), url: () => "https://boards.greenhouse.io/acme" } as unknown as Page
  const close = vi.fn(async () => "closed" as const)
  const proceed = vi.fn(async (token: string) => ({ status: "started" as const, attemptToken: token }))
  const prepareHeld = vi.fn((request: Request, token: string) => ({ request, attemptToken: token,
    continue: async () => proceed(token), close }))
  const observeReceipt = vi.fn(async (_signal: AbortSignal) => ({ status: "received", attemptToken: capturedToken }))
  let capturedToken = ""
  const prepareTransport: Options["prepareTransport"] = vi.fn(async (_page, _intent, token) => {
    capturedToken = token; return { prepareHeld, observeReceipt }
  })
  const options = { scope, completedFillBinding: binding, prepareTransport }
  const request = {} as Request
  const armRoute = vi.fn<Parameters<typeof runCompletedFillBrowserStrategy>[4]>(async (_intent, protection) => {
    state.armedSubmissionIntent = destination; state.submissionCandidateSeen = true
    state.submissionRouteState.cleanup = vi.fn(async () => undefined)
    const callback = mocks.protection.mock.calls.at(-1)?.[0]
    await callback.prepareHeld(request, capturedToken)
    state.submissionRequestStarted = true
    mocks.outcome.mockReturnValue("dispatch_acknowledged")
    return Boolean(protection)
  })
  const runReviewed = vi.fn<Parameters<typeof runCompletedFillBrowserStrategy>[3]>(async (letter, beforeSubmit, arm) => {
    expect(await beforeSubmit(destination)).toBe(true)
    expect(await arm(form, letter)).toBe(true)
    return { status: "manual" as const, turns: 1, durationMs: 1, log: [] }
  })
  return { context, page, options, state, close, proceed, prepareTransport, prepareHeld, observeReceipt, armRoute, runReviewed }
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.protection.mockImplementation(options => ({ options })); mocks.outcome.mockReturnValue(null)
  mocks.queued.mockResolvedValue({ kind: "ready" }); mocks.post.mockResolvedValue({ kind: "approved_reviewed_unreserved" })
  mocks.claim.mockResolvedValue("claimed"); mocks.fence.mockImplementation(async (_client, _scope, _phase, write) => ({ kind: "current", value: await write() }))
  mocks.arm.mockResolvedValue("armed"); mocks.grant.mockResolvedValue("granted")
  mocks.renew.mockResolvedValue(true)
  mocks.tool.mockImplementation(options => ({ execute: async () => {
    try { await options.submitReviewed({ reviewedCoverLetter: "Approved letter", beforeSubmit: async () => true,
      context: { signal: new AbortController().signal } }); return { status: "submitted" } }
    catch { return { status: "failed" } }
  } }))
})

describe("private completed Fill browser", () => {
  it("requires the real private binding and consumes it once before a page can be obtained", async () => {
    const f = await fixture(); const validated = validateCompletedFillBrowserOptions(f.context, f.options)
    expect(validated?.scope).toEqual(scope)
    expect(validateCompletedFillBrowserOptions(f.context, f.options)).toBeNull()
    const other = await fixture()
    expect(validateCompletedFillBrowserOptions(other.context, { ...other.options, scope: { ...scope, executionId: "other" } })).toBeNull()
    expect(validateCompletedFillBrowserOptions(other.context, { ...other.options, completedFillBinding: {} as never })).toBeNull()
  })
  it("rejects an already armed route and an unvalidated strategy invocation", async () => {
    const f = await fixture()
    const result = await runCompletedFillBrowserStrategy(f.context, f.page, f.options, f.runReviewed, f.armRoute)
    expect(result).toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, scope)).toBeNull()
    f.state.armedSubmissionIntent = destination
    expect(validateCompletedFillBrowserOptions(f.context, f.options)).toBeNull()
    expect(f.prepareTransport).not.toHaveBeenCalled()
  })
  it("rejects matching mutable URLs when they differ from the claimed target", async () => {
    const f = await fixture()
    f.context.payload = { ...f.context.payload, applyUrl: "https://boards.greenhouse.io/other" }
    f.context.taskContext = { ...f.context.taskContext!, applyUrl: f.context.payload.applyUrl }
    f.context.job.data = { ...f.context.payload }
    expect(validateCompletedFillBrowserOptions(f.context, f.options)).toBeNull()
  })
  it("refuses an armed request if its claimed target drifts before release", async () => {
    const f = await fixture()
    f.armRoute.mockImplementation(async (_intent, protection) => {
      f.state.armedSubmissionIntent = destination; f.state.submissionCandidateSeen = true
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      const callback = mocks.protection.mock.calls.at(-1)?.[0]
      const held = await callback.prepareHeld({} as Request, callback.attemptToken)
      f.context.payload = { ...f.context.payload, applyUrl: "https://boards.greenhouse.io/other" }
      f.context.job.data = { ...f.context.payload }
      f.context.taskContext = { ...f.context.taskContext!, applyUrl: f.context.payload.applyUrl }
      await expect(callback.afterArmed(new AbortController().signal)).rejects.toThrow("completed_fill_binding_unavailable")
      expect(() => held.continue(new AbortController().signal)).toThrow("completed_fill_binding_unavailable")
      return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    await expect(runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(f.proceed).not.toHaveBeenCalled(); expect(f.observeReceipt).not.toHaveBeenCalled()
  })
  it("requires both held dispatch and same-token receipt before returning submitted", async () => {
    const f = await fixture(); const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const result = await runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    expect(result).toEqual({ state: "acknowledged_and_received" })
    expect(Object.isFrozen(result)).toBe(true)
    const other = await fixture()
    expect(consumeCompletedFillBrowserResult({ state: "acknowledged_and_received" }, f.options.completedFillBinding, scope)).toBeNull()
    expect(consumeCompletedFillBrowserResult(result, other.options.completedFillBinding, scope)).toBeNull()
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, { ...scope, executionId: "other" })).toBeNull()
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, { ...scope, turnId: "other" })).toBeNull()
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, { ...scope, workerTaskId: "other" })).toBeNull()
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, scope)).toBe(result)
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, scope)).toBeNull()
    expect(f.prepareHeld).toHaveBeenCalledOnce(); expect(f.observeReceipt).toHaveBeenCalledOnce(); expect(f.close).toHaveBeenCalledOnce()
    expect(f.page.close).toHaveBeenCalledOnce(); expect(f.state.submissionRouteState.cleanup).toBeNull()
    expect(mocks.tool.mock.calls[0]?.[0].completedFillBinding).toBe(f.options.completedFillBinding)
  })
  it("routes the claimed reviewed request through held-route checks with a stubbed lease", async () => {
    const f = await fixture()
    const held = await vi.importActual<typeof import("./application-submission-held-route.js")>("./application-submission-held-route.js")
    mocks.protection.mockImplementation(held.createHeldSubmissionRouteProtection)
    mocks.outcome.mockImplementation(held.readHeldSubmissionRouteOutcome)
    f.armRoute.mockImplementation(async (_intent, protection) => {
      f.state.armedSubmissionIntent = destination; f.state.submissionCandidateSeen = true
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      const request = { redirectedFrom: () => null, url: () => destination.url, method: () => "POST",
        headersArray: async () => [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }],
        postDataBuffer: () => Buffer.from("cover_letter=Approved+letter") } as unknown as Request
      await held.runHeldSubmissionRoute(f.context, request, true, protection, async () => undefined)
      return true
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    await expect(runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)).resolves.toEqual({ state: "acknowledged_and_received" })
    expect(mocks.arm).toHaveBeenCalledOnce(); expect(mocks.grant).toHaveBeenCalledOnce(); expect(f.proceed).toHaveBeenCalledOnce()
  })
  it("consumes the validated capability before a concurrent second strategy can run", async () => {
    const f = await fixture(); const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const first = runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    const second = runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    await expect(second).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    await expect(first).resolves.toEqual({ state: "acknowledged_and_received" })
    expect(mocks.tool).toHaveBeenCalledOnce(); expect(f.prepareTransport).toHaveBeenCalledOnce()
  })
  it("joins the held route before retiring its page and reporting the receipt", async () => {
    const f = await fixture(); let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    f.armRoute.mockImplementation(async (_intent, protection) => {
      f.state.armedSubmissionIntent = destination; f.state.submissionCandidateSeen = true
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      const callback = mocks.protection.mock.calls.at(-1)?.[0]
      await callback.prepareHeld({} as Request, callback.attemptToken)
      f.state.submissionRouteState.work = pending.then(() => {
        f.state.submissionRequestStarted = true; mocks.outcome.mockReturnValue("dispatch_acknowledged")
      })
      return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const result = runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    await vi.waitFor(() => expect(f.prepareHeld).toHaveBeenCalledOnce())
    expect(f.page.close).not.toHaveBeenCalled(); expect(f.observeReceipt).not.toHaveBeenCalled()
    release()
    await expect(result).resolves.toEqual({ state: "acknowledged_and_received" })
  })
  it("keeps an exact arm until a late native route enters after the reviewed flow returns", async () => {
    const f = await fixture()
    let routeEntered!: () => Promise<void>
    let liveAfterArm: (() => boolean) | undefined
    f.armRoute.mockImplementation(async (_intent, protection, current) => {
      f.state.armedSubmissionIntent = destination
      f.state.submissionFenceTimer = setTimeout(() => { f.state.submissionFenceUnavailable = true }, 30_000)
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      liveAfterArm = current
      const callback = mocks.protection.mock.calls.at(-1)?.[0]
      routeEntered = async () => {
        expect(f.state.armedSubmissionIntent).toEqual(destination)
        f.state.submissionCandidateSeen = true
        clearTimeout(f.state.submissionFenceTimer!)
        f.state.submissionFenceTimer = null
        const held = await callback.prepareHeld({} as Request, callback.attemptToken)
        if (!held) throw new Error("completed_fill_route_unavailable")
        await held.continue(new AbortController().signal)
        f.state.submissionRequestStarted = true
        mocks.outcome.mockReturnValue("dispatch_acknowledged")
      }
      return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const result = runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    await vi.waitFor(() => expect(liveAfterArm).toBeDefined())
    await vi.waitFor(() => expect(liveAfterArm?.()).toBe(false))
    expect(f.state.armedSubmissionIntent).toEqual(destination)
    expect(f.page.close).not.toHaveBeenCalled()
    await routeEntered()
    await expect(result).resolves.toEqual({ state: "acknowledged_and_received" })
    expect(f.state.submissionRequestStarted).toBe(true)
    expect(f.prepareHeld).toHaveBeenCalledOnce()
    expect(f.proceed).toHaveBeenCalledOnce()
    expect(f.page.close).toHaveBeenCalledOnce()
    expect(f.state.submissionRouteState.cleanup).toBeNull()
  })
  it("does not wait for a route when the reviewed flow never establishes an arm", async () => {
    const f = await fixture()
    f.runReviewed.mockImplementation(async () => ({ status: "manual", turns: 0, durationMs: 1, log: [] }))
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    await expect(runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute))
      .resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(f.armRoute).not.toHaveBeenCalled()
    expect(f.page.close).toHaveBeenCalledOnce()
    expect(f.state.armedSubmissionIntent).toBeNull()
  })
  it("does not turn a wrong-token receiver into a submission", async () => {
    const f = await fixture(); f.observeReceipt.mockResolvedValue({ status: "received", attemptToken: "wrong" })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const result = await runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    expect(result).toEqual({ state: "uncertain", dispatchAcknowledged: true, receiptVerified: false })
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, scope)).toBe(result)
    expect(f.close).toHaveBeenCalledOnce()
  })
  it("rejects an accessor-backed transport without invoking the accessor", async () => {
    const f = await fixture(); const getter = vi.fn()
    f.prepareHeld.mockImplementation((request, token) => {
      const handle = { request, attemptToken: token, continue: async () => ({ status: "started" as const, attemptToken: token }), close: f.close }
      Object.defineProperty(handle, "request", { get: getter, enumerable: true })
      return handle
    })
    f.armRoute.mockImplementation(async (_intent, protection) => {
      const callback = mocks.protection.mock.calls.at(-1)?.[0]
      expect(await callback.prepareHeld({} as Request, callback.attemptToken)).toBeNull()
      return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    await expect(runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(getter).not.toHaveBeenCalled(); expect(f.observeReceipt).not.toHaveBeenCalled()
  })
  it("joins a valid handle returned after Stop without granting or continuing", async () => {
    const f = await fixture(); let finish!: (value: ReturnType<typeof f.prepareHeld>) => void; let closed!: (value: "closed") => void
    const pending = new Promise<ReturnType<typeof f.prepareHeld>>(resolve => { finish = resolve })
    f.close.mockImplementation(() => new Promise(resolve => { closed = resolve }))
    f.prepareHeld.mockImplementation(() => pending as never)
    f.armRoute.mockImplementation(async (_intent, protection) => {
      f.state.armedSubmissionIntent = destination; f.state.submissionCandidateSeen = true
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      const callback = mocks.protection.mock.calls.at(-1)?.[0]; const request = {} as Request
      const work = callback.prepareHeld(request, callback.attemptToken)
      f.state.stopController.abort()
      finish({ request, attemptToken: callback.attemptToken, continue: async () => f.proceed(callback.attemptToken), close: f.close })
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce())
      let completed = false; void work.then(() => { completed = true }); await Promise.resolve(); expect(completed).toBe(false)
      closed("closed"); expect(await work).toBeNull()
      return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    await expect(runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false })
    expect(mocks.grant).not.toHaveBeenCalled(); expect(f.proceed).not.toHaveBeenCalled()
  })
  it("closes at the receipt deadline and joins the late observation without accepting it", async () => {
    const f = await fixture(); const timeout = new AbortController(); const originalTimeout = AbortSignal.timeout
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 8_000 ? timeout.signal : originalTimeout(ms))
    let finish!: (value: { status: string; attemptToken: string }) => void
    f.observeReceipt.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    try {
      const options = validateCompletedFillBrowserOptions(f.context, f.options)!
      const result = runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
      await vi.waitFor(() => expect(f.observeReceipt).toHaveBeenCalledOnce())
      timeout.abort()
      await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce())
      let completed = false; void result.then(() => { completed = true })
      await Promise.resolve(); expect(completed).toBe(false)
      finish({ status: "received", attemptToken: "late" })
      await expect(result).resolves.toEqual({ state: "uncertain", dispatchAcknowledged: true, receiptVerified: false })
    } finally { timeoutSpy.mockRestore() }
  })
  it("never consults a receipt when the held route reports stopped", async () => {
    const f = await fixture(); f.armRoute.mockImplementation(async (_intent, protection) => {
      f.state.armedSubmissionIntent = destination; f.state.submissionCandidateSeen = true
      f.state.submissionRouteState.cleanup = vi.fn(async () => undefined)
      const callback = mocks.protection.mock.calls.at(-1)?.[0]; await callback.prepareHeld({} as Request, callback.attemptToken)
      mocks.outcome.mockReturnValue("stopped"); return Boolean(protection)
    })
    const options = validateCompletedFillBrowserOptions(f.context, f.options)!
    const result = await runCompletedFillBrowserStrategy(f.context, f.page, options, f.runReviewed, f.armRoute)
    expect(result).toEqual({ state: "stopped" })
    expect(consumeCompletedFillBrowserResult(result, f.options.completedFillBinding, scope)).toBe(result)
    expect(f.observeReceipt).not.toHaveBeenCalled()
  })
})
