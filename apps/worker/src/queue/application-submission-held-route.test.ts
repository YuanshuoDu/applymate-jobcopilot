import type { Request, Route } from "playwright-core"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { createHeldSubmissionRouteProtection, readHeldSubmissionRouteOutcome, runHeldSubmissionRoute } from "./application-submission-held-route.js"

const mocks = vi.hoisted(() => ({ pool: { connect: vi.fn() }, inspect: vi.fn(), mark: vi.fn(), record: vi.fn(), granted: vi.fn(), renew: vi.fn() }))
vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }))
vi.mock("../db/application-task-state.js", () => ({ markSubmissionRequestStarted: mocks.mark }))
vi.mock("../db/reviewed-application-submit-request-fence.js", () => ({ inspectApplicationSubmitRequestFence: mocks.inspect }))
vi.mock("../db/application-submission-stop-state.js", () => ({ recordApplicationSubmissionStopStage: mocks.record, hasExactApplicationSubmissionDispatchGrantWithClient: mocks.granted }))
vi.mock("./application-completed-fill-admission.js", () => ({ renewCompletedFillJobLease: mocks.renew }))

const identity = { userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill", applicationTaskId: "task", approvalId: "approval", constraintHash: "a".repeat(64) }
const scope: ApplicationSubmissionStartScope = { ...identity, turnId: "fill", workerTaskId: "worker", executionId: "execution" }
const token = "fixture-attempt-token"
const marker = { kind: "reviewed", sourceTurnId: "source", reservationId: "reservation", artifactHash: "artifact", consumedAt: "consumed" }
const destination = { url: "https://example.invalid/submit", method: "POST" }
type Options = Parameters<typeof createHeldSubmissionRouteProtection>[0]
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
function client() { return { query: vi.fn(async (sql: string) => ({ command: sql })), release: vi.fn() } }
function fixture(overrides: Partial<Options> = {}) {
  const request = { redirectedFrom: () => null, url: () => destination.url, method: () => "POST",
    headersArray: async () => [{ name: "Content-Type", value: "application/x-www-form-urlencoded" }],
    postDataBuffer: () => Buffer.from("cover_letter=Approved+letter") } as unknown as Request
  const start = vi.fn(async (_signal: AbortSignal) => ({ status: "started" as const, attemptToken: token }))
  const close = vi.fn<() => Promise<"closed" | "uncertain">>().mockResolvedValue("closed")
  const prepareHeld = vi.fn(() => ({ request, attemptToken: token, continue: start, close }))
  const protection = createHeldSubmissionRouteProtection({ scope, attemptToken: token,
    formIntent: { destination, fieldName: "cover_letter", fieldValue: "Approved letter" }, approvedLetter: "Approved letter", prepareHeld, ...overrides })
  const state = { approvedTurnScope: scope, stopController: new AbortController(), queueCatchStarted: false, turnStopped: false,
    submissionFenceUnavailable: false, submissionRequestStarted: false, submissionExecutionStartAttempted: false, submissionAcknowledgementUncertain: false }
  const context = { state, submissionIdentity: identity, validSubmitPayload: true, payload: { ...identity, receiptId: identity.approvalId,
    operation: "submit", applyUrl: destination.url, personaId: "fixture", resumePath: "" }, workerTaskId: scope.workerTaskId, executionId: scope.executionId } as unknown as ApplyJobRunContext
  const arm = client(), grant = client(), hold = client()
  mocks.pool.connect.mockResolvedValueOnce(arm).mockResolvedValueOnce(grant).mockResolvedValueOnce(hold)
  const abort = vi.fn(async () => undefined)
  return { request, start, close, prepareHeld, protection, state, context, abort, arm, grant, hold,
    run: () => runHeldSubmissionRoute(context, request, true, protection, abort), outcome: () => readHeldSubmissionRouteOutcome(protection) }
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.inspect.mockResolvedValue({ kind: "current", proof: marker }); mocks.mark.mockResolvedValue("started")
  mocks.record.mockResolvedValue("recorded"); mocks.granted.mockResolvedValue(true); mocks.renew.mockResolvedValue(true)
})

describe("private held reviewed request", () => {
  it.each([1, 2, 3, 4, 5])("never continues the request if lease check %s is lost", async check => {
    const f = fixture()
    for (let i = 1; i < check; i++) mocks.renew.mockResolvedValueOnce(true)
    mocks.renew.mockResolvedValueOnce(false)
    await f.run()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.outcome()).not.toBe("dispatch_acknowledged")
  })
  it("arms, grants and waits for exact held acknowledgement before reporting dispatch", async () => {
    const f = fixture(); const commit = deferred<{ command: string }>(); const committing = deferred<void>()
    f.hold.query.mockImplementation(async sql => { if (sql === "COMMIT") { committing.resolve(); return commit.promise }; return { command: sql } })
    const work = f.run(); await committing.promise
    expect(f.prepareHeld).toHaveBeenCalledExactlyOnceWith(f.request, token, undefined)
    expect(mocks.record).toHaveBeenNthCalledWith(1, mocks.pool, f.arm, scope, "armed")
    expect(mocks.record).toHaveBeenNthCalledWith(2, mocks.pool, f.grant, scope, "dispatch_granted")
    expect(f.state.submissionRequestStarted).toBe(false); expect(f.outcome()).toBeNull()
    commit.resolve({ command: "COMMIT" }); await work
    expect(f.abort).toHaveBeenCalledOnce(); expect(f.state.submissionRequestStarted).toBe(true)
    expect(f.outcome()).toBe("dispatch_acknowledged")
  })
  it("passes the exact intercepted native Route to the held adapter", async () => {
    const f = fixture(); const route = { request: () => f.request } as unknown as Route
    await runHeldSubmissionRoute(f.context, f.request, true, f.protection, f.abort, route)
    expect(f.prepareHeld).toHaveBeenCalledExactlyOnceWith(f.request, token, route)
  })
  it("refuses a native Route whose request is not the held request", async () => {
    const f = fixture(); const route = { request: () => ({}) } as unknown as Route
    await runHeldSubmissionRoute(f.context, f.request, true, f.protection, f.abort, route)
    expect(f.prepareHeld).not.toHaveBeenCalled(); expect(f.outcome()).toBe("unavailable")
  })
  it("returns stopped after the post-arm barrier and joins transport close", async () => {
    const barrier = deferred<void>(), armed = deferred<void>(), closing = deferred<"closed">()
    const f = fixture({ afterArmed: () => { armed.resolve(); return barrier.promise } })
    f.close.mockImplementation(() => closing.promise)
    mocks.record.mockResolvedValueOnce("recorded").mockResolvedValueOnce("stopped")
    const work = f.run(); await armed.promise; expect(f.start).not.toHaveBeenCalled()
    barrier.resolve(); await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce())
    expect(f.outcome()).toBeNull(); closing.resolve("closed"); await work
    expect(f.outcome()).toBe("stopped"); expect(f.start).not.toHaveBeenCalled(); expect(f.abort).toHaveBeenCalledOnce()
  })
  it("aborts the original route immediately but joins an interrupted post-arm barrier", async () => {
    const barrier = deferred<void>(), armed = deferred<void>()
    const f = fixture({ afterArmed: () => { armed.resolve(); return barrier.promise } })
    const work = f.run(); await armed.promise; f.state.stopController.abort()
    await vi.waitFor(() => expect(f.abort).toHaveBeenCalledOnce())
    expect(f.outcome()).toBeNull(); expect(f.start).not.toHaveBeenCalled()
    expect(mocks.record).toHaveBeenCalledTimes(1)
    barrier.resolve(); await work
    expect(f.outcome()).toBe("uncertain"); expect(f.close).toHaveBeenCalledOnce()
    expect(mocks.record).toHaveBeenCalledTimes(1); expect(f.abort).toHaveBeenCalledOnce()
  })
  it.each(["wrong owner", "wrong letter", "redirect", "wrong request", "wrong token"] as const)("refuses %s without granting", async fault => {
    const f = fault === "wrong letter" ? fixture({ approvedLetter: "Different letter" }) : fixture()
    if (fault === "wrong owner") f.state.approvedTurnScope = { ...scope, userId: "other" }
    if (fault === "redirect") Object.assign(f.request, { redirectedFrom: () => ({}) })
    if (fault === "wrong request") f.prepareHeld.mockReturnValueOnce({ request: {} as Request, attemptToken: token, continue: f.start, close: f.close })
    if (fault === "wrong token") f.prepareHeld.mockReturnValueOnce({ request: f.request, attemptToken: "different", continue: f.start, close: f.close })
    await f.run(); expect(f.outcome()).toBe("unavailable"); expect(f.abort).toHaveBeenCalledOnce()
    expect(mocks.record).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled()
  })
  it("rejects changed form bytes before preparing a transport", async () => {
    const f = fixture(); Object.assign(f.request, { postDataBuffer: () => Buffer.from("cover_letter=Changed") })
    await f.run(); expect(f.outcome()).toBe("unavailable"); expect(f.prepareHeld).not.toHaveBeenCalled()
    expect(mocks.pool.connect).not.toHaveBeenCalled(); expect(f.abort).toHaveBeenCalledOnce()
  })
  it("preserves the approved form snapshot against later caller mutation", async () => {
    const intent = { destination: { ...destination }, fieldName: "cover_letter", fieldValue: "Approved letter" }
    const f = fixture({ formIntent: intent })
    Object.assign(intent, { fieldValue: "Changed" }); Object.assign(intent.destination, { url: "https://other.invalid" })
    await f.run(); expect(f.outcome()).toBe("dispatch_acknowledged")
  })
  it("rejects a forged protection without opening the gate", async () => {
    const f = fixture()
    await runHeldSubmissionRoute(f.context, f.request, true, { kind: "reviewed-held" } as never, f.abort)
    expect(f.abort).toHaveBeenCalledOnce(); expect(mocks.pool.connect).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
  })
  it("marks an invalid acknowledgement uncertain and never uses the original route", async () => {
    const f = fixture(); f.start.mockResolvedValueOnce({ status: "started", attemptToken: "other" })
    await f.run(); expect(f.outcome()).toBe("uncertain"); expect(f.state.submissionRequestStarted).toBe(false)
    expect(f.state.submissionAcknowledgementUncertain).toBe(true); expect(f.abort).toHaveBeenCalledOnce()
  })
  it.each(["grant", "held"] as const)("reports uncertain if the %s commit throws", async phase => {
    const f = fixture(); const failed = phase === "grant" ? f.grant : f.hold
    failed.query.mockImplementation(async sql => { if (sql === "COMMIT") throw new Error("unconfirmed"); return { command: sql } })
    await f.run(); expect(f.outcome()).toBe("uncertain"); expect(f.state.submissionRequestStarted).toBe(false)
    expect(f.abort).toHaveBeenCalledOnce()
    expect(f.start).toHaveBeenCalledTimes(phase === "held" ? 1 : 0)
  })
  it("joins the in-flight transport after abort before releasing the held transaction", async () => {
    const f = fixture(); const started = deferred<void>()
    const ack = deferred<{ status: "started"; attemptToken: string }>()
    f.start.mockImplementation(() => { started.resolve(); return ack.promise })
    f.close.mockImplementation(async () => { await ack.promise; return "closed" })
    const work = f.run(); await started.promise; f.state.stopController.abort()
    await vi.waitFor(() => expect(f.close).toHaveBeenCalled())
    expect(f.hold.query).not.toHaveBeenCalledWith("ROLLBACK"); expect(f.outcome()).toBeNull()
    ack.resolve({ status: "started", attemptToken: token }); await work
    expect(f.hold.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.outcome()).toBe("uncertain")
    expect(f.abort).toHaveBeenCalledOnce(); expect(f.state.submissionRequestStarted).toBe(false)
  })
  it("joins one shared close when continuation settles before close completes", async () => {
    const f = fixture(); const started = deferred<void>(); const enteredClose = deferred<void>(); const closing = deferred<"closed" | "uncertain">()
    const ack = deferred<{ status: "started"; attemptToken: string }>()
    f.start.mockImplementation(() => { started.resolve(); return ack.promise })
    f.close.mockImplementation(() => { enteredClose.resolve(); return closing.promise })
    const work = f.run(); await started.promise; f.state.stopController.abort()
    await enteredClose.promise; expect(f.close).toHaveBeenCalledOnce()
    ack.resolve({ status: "started", attemptToken: token }); await ack.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.hold.query).not.toHaveBeenCalledWith("ROLLBACK"); expect(f.outcome()).toBeNull()
    closing.resolve("closed"); await work
    expect(f.hold.query).toHaveBeenCalledWith("ROLLBACK"); expect(f.outcome()).toBe("uncertain")
    expect(f.close).toHaveBeenCalledOnce(); expect(f.abort).toHaveBeenCalledOnce()
  })
  it("accepts the protection only once", async () => {
    const f = fixture(); await f.run(); await f.run()
    expect(f.prepareHeld).toHaveBeenCalledOnce(); expect(f.start).toHaveBeenCalledOnce()
  })
})
