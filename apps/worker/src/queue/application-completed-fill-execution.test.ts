import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import type { CompletedFillPreparation } from "./application-completed-fill-runner.js"
import type { CompletedFillClaimHandoff } from "./application-completed-fill-admission.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import type { CompletedFillBrowserOptions } from "./application-completed-fill-browser.js"
import { createFixtureOwnedCompletedFillExecution, createFixtureOwnedCompletedFillReadyHandler,
  type CompletedFillFixtureResumeContext } from "./application-completed-fill-execution.js"

const mocks = vi.hoisted(() => ({
  admission: vi.fn(), prepare: vi.fn(), browser: vi.fn(), consumeBrowser: vi.fn(),
  settleStop: vi.fn(), settleSubmit: vi.fn(), readLedger: vi.fn(),
  browserProofs: new WeakMap<object, { state: string; scope: unknown; binding: unknown }>(),
  preparationProofs: new WeakMap<object, { scope: unknown; binding: unknown }>(),
  pool: {},
}))

vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }))
vi.mock("../db/application-completed-fill-stop-outcome.js", () => ({ settleCompletedFillStop: mocks.settleStop }))
vi.mock("../db/application-completed-fill-submit-outcome.js", () => ({ settleCompletedFillSubmission: mocks.settleSubmit }))
vi.mock("./application-completed-fill-admission.js", () => ({ createCompletedFillAdmission: mocks.admission }))
vi.mock("./application-completed-fill-runner.js", () => ({ prepareCompletedFillRun: mocks.prepare }))
vi.mock("./application-completed-fill-browser.js", () => ({ consumeCompletedFillBrowserResult: mocks.consumeBrowser }))
vi.mock("./application-completed-fill-claim.js", () => ({ readCommittedCompletedFillLedgerIdentity: mocks.readLedger }))
vi.mock("./apply-browser-session.js", () => ({ runCompletedFillBrowserSession: mocks.browser }))

const scope = Object.freeze({ userId: "user", sessionId: "session", turnId: "turn", fillTurnId: "turn",
  applicationTaskId: "application", jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64),
  workerTaskId: "worker-task", executionId: "execution" }) as ApplicationSubmissionStartScope
const binding = Object.freeze({}) as CompletedFillSubmitReservationBinding
const handoff = Object.freeze({}) as CompletedFillClaimHandoff
const ledger = Object.freeze({ scope, ledgerId: "ledger", sourceTurnId: "source", artifactHash: "b".repeat(64),
  generation: 1, dispatchKey: "dispatch", queueLeaseHash: "c".repeat(64) })
const target = Object.freeze({ workerTaskId: "worker-task", submitPayload: Object.freeze({ applyUrl: "https://boards.greenhouse.io/acme/jobs/1" }) }) as unknown as SubmitOutboxIntent
const context = Object.freeze({ taskContext: Object.freeze({ applyUrl: target.submitPayload.applyUrl, resumeTempPath: "fixture-owned-resume.pdf",
  persona: Object.freeze({ fullName: "Ada Lovelace" }) }) }) as never
const transport = vi.fn(async () => null)
type Handler = (scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
  handoff: CompletedFillClaimHandoff) => Promise<void>
type AdmissionInput = { target: SubmitOutboxIntent; onReady: Handler }
let captured: AdmissionInput | undefined
let nextPreparation: CompletedFillPreparation = Object.freeze({ state: "pre_claim_unavailable" })
let nextBrowserResult: unknown
let dispose: ReturnType<typeof vi.fn>

function readyPreparation(cleanup: () => Promise<boolean> = async () => true): Extract<CompletedFillPreparation, { state: "ready" }> {
  dispose = vi.fn(cleanup)
  return Object.freeze({ state: "ready", context, scope, binding, dispose, pool: mocks.pool }) as unknown as Extract<CompletedFillPreparation, { state: "ready" }>
}

function issueBrowserResult(state: "stopped" | "uncertain" | "acknowledged_and_received"): object {
  const result = Object.freeze({ state })
  mocks.browserProofs.set(result, { state, scope, binding })
  return result
}

function configureMocks(): void {
  mocks.admission.mockImplementation((value: unknown) => { captured = value as AdmissionInput; return Object.freeze({ admission: true }) })
  mocks.prepare.mockImplementation(async () => nextPreparation)
  mocks.browser.mockImplementation(async () => nextBrowserResult)
  mocks.consumeBrowser.mockImplementation((value: unknown, owner: unknown, current: unknown) => {
    if (!value || typeof value !== "object") return null
    const proof = mocks.browserProofs.get(value)
    if (!proof || proof.binding !== owner || proof.scope !== current) return null
    mocks.browserProofs.delete(value)
    return Object.freeze({ state: proof.state })
  })
  mocks.settleStop.mockResolvedValue("stopped")
  mocks.readLedger.mockReturnValue(ledger)
  mocks.settleSubmit.mockImplementation(async (_pool: unknown, current: unknown, owner: unknown, input: unknown) => {
    if (!input || typeof input !== "object") return "unavailable"
    const value = input as { kind?: unknown; result?: unknown }
    if (current !== scope || owner !== binding) return "unavailable"
    if (value.kind === "preparation" && value.result && typeof value.result === "object") {
      const proof = mocks.preparationProofs.get(value.result)
      if (proof && proof.scope === current && proof.binding === owner) { mocks.preparationProofs.delete(value.result); return "uncertain" }
      return "unavailable"
    }
    if (value.kind === "browser" && value.result && typeof value.result === "object") {
      const proof = mocks.browserProofs.get(value.result)
      if (proof && proof.scope === current && proof.binding === owner) {
        mocks.browserProofs.delete(value.result)
        return proof.state === "acknowledged_and_received" ? "submitted" : proof.state === "uncertain" ? "uncertain" : "unavailable"
      }
    }
    return "unavailable"
  })
}

function create(): void {
  createFixtureOwnedCompletedFillExecution({ fixtureOwnedTarget: target, prepareInertTransport: transport })
}

async function runReady(): Promise<void> {
  const handler = captured?.onReady
  if (!handler) throw new Error("fixture admission handler missing")
  await handler(scope, binding, handoff)
}

describe("fixture-owned completed Fill execution", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.browserProofs = new WeakMap()
    mocks.preparationProofs = new WeakMap()
    captured = undefined
    nextPreparation = readyPreparation()
    nextBrowserResult = issueBrowserResult("uncertain")
    configureMocks()
  })

  it("requires one explicit target and inert transport and binds them to a private admission", () => {
    expect(() => createFixtureOwnedCompletedFillExecution({ fixtureOwnedTarget: undefined as never, prepareInertTransport: transport })).toThrow()
    expect(() => createFixtureOwnedCompletedFillExecution({ fixtureOwnedTarget: target, prepareInertTransport: undefined as never })).toThrow()
    create()
    expect(mocks.admission).toHaveBeenCalledOnce()
    expect(captured?.target).toBe(target)
    expect(captured?.onReady).toEqual(expect.any(Function))
  })

  it("exposes the same exact ready execution for the guarded Worker constructor", async () => {
    const handler = createFixtureOwnedCompletedFillReadyHandler({ fixtureOwnedTarget: target, prepareInertTransport: transport })
    await expect(handler(scope, binding, handoff)).resolves.toBeUndefined()
    expect(mocks.admission).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).toHaveBeenCalledWith(mocks.pool, scope, binding,
      { kind: "browser", result: nextBrowserResult }, ledger)
  })

  it("rejects accessor input without evaluating it", () => {
    let read = false
    const unsafe = Object.defineProperty({ fixtureOwnedTarget: target, prepareInertTransport: transport }, "afterArmed", {
      get() { read = true; return vi.fn() }, enumerable: true,
    })
    expect(() => createFixtureOwnedCompletedFillExecution(unsafe as never)).toThrow("completed_fill_execution_unavailable")
    expect(read).toBe(false)
    expect(mocks.admission).not.toHaveBeenCalled()
  })

  it("does not write or dispose when claim authority is unavailable", async () => {
    create()
    nextPreparation = Object.freeze({ state: "pre_claim_unavailable" })
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()
  })

  it("settles only the exact post-claim preparation failure as uncertain", async () => {
    create()
    const failedDispose = vi.fn(async () => true)
    const preparation = Object.freeze({ state: "post_claim_unavailable", scope, binding, dispose: failedDispose, pool: mocks.pool })
    mocks.preparationProofs.set(preparation, { scope, binding })
    nextPreparation = preparation as unknown as CompletedFillPreparation
    await expect(runReady()).resolves.toBeUndefined()
    expect(mocks.settleSubmit).toHaveBeenCalledWith(mocks.pool, scope, binding, { kind: "preparation", result: preparation }, ledger)
    expect(failedDispose).toHaveBeenCalledOnce()
    expect(mocks.browser).not.toHaveBeenCalled()
  })

  it.each(["ready", "post_claim_unavailable"] as const)("disposes but does not settle a mismatched %s preparation", async state => {
    create()
    const cleanup = vi.fn(async () => true)
    nextPreparation = (state === "ready"
      ? Object.freeze({ state, scope: Object.freeze({ ...scope, executionId: "foreign" }), binding, dispose: cleanup, context })
      : Object.freeze({ state, scope: Object.freeze({ ...scope, executionId: "foreign" }), binding, dispose: cleanup, pool: mocks.pool })) as unknown as CompletedFillPreparation
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(cleanup).toHaveBeenCalledOnce()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
  })

  it("does not turn a forged browser result into a submission", async () => {
    create()
    nextBrowserResult = Object.freeze({ state: "acknowledged_and_received" })
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(dispose).toHaveBeenCalledOnce()
    expect(mocks.settleSubmit).toHaveBeenCalledWith(mocks.pool, scope, binding, { kind: "browser", result: nextBrowserResult }, ledger)
    expect(mocks.settleStop).not.toHaveBeenCalled()
  })

  it("settles a proven received submission only after browser completion and cleanup", async () => {
    create()
    nextBrowserResult = issueBrowserResult("acknowledged_and_received")
    await expect(runReady()).resolves.toBeUndefined()
    expect(dispose).toHaveBeenCalledOnce()
    expect(mocks.settleSubmit).toHaveBeenCalledWith(mocks.pool, scope, binding, { kind: "browser", result: nextBrowserResult }, ledger)
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(mocks.settleSubmit.mock.invocationCallOrder[0]!)
    expect(mocks.settleStop).not.toHaveBeenCalled()
  })

  it("does not settle an unknown browser outcome", async () => {
    create()
    nextBrowserResult = Object.freeze({ state: "unknown" })
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(dispose).toHaveBeenCalledOnce()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
  })

  it("consumes the genuine Stop result before the atomic Stop settlement", async () => {
    create()
    nextBrowserResult = issueBrowserResult("stopped")
    await expect(runReady()).resolves.toBeUndefined()
    expect(mocks.consumeBrowser).toHaveBeenCalledWith(nextBrowserResult, binding, scope)
    expect(mocks.consumeBrowser.mock.invocationCallOrder[0]).toBeLessThan(mocks.settleStop.mock.invocationCallOrder[0]!)
    expect(mocks.settleStop).toHaveBeenCalledWith(mocks.pool, scope, binding, ledger)
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
  })

  it("preserves a committed Stop but does not report completion when cleanup is unknown", async () => {
    create()
    nextBrowserResult = issueBrowserResult("stopped")
    nextPreparation = readyPreparation(async () => false)
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(mocks.settleStop).toHaveBeenCalledWith(mocks.pool, scope, binding, ledger)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it("passes the private after-armed barrier through the existing browser contract", async () => {
    const barrier = vi.fn(async () => undefined)
    createFixtureOwnedCompletedFillExecution({ fixtureOwnedTarget: target, prepareInertTransport: transport, afterArmed: barrier })
    nextBrowserResult = issueBrowserResult("uncertain")
    mocks.browser.mockImplementation(async (_context: unknown, options: { afterArmed?: (signal: AbortSignal) => void | Promise<void> }) => {
      await options.afterArmed?.(new AbortController().signal)
      return nextBrowserResult
    })
    await expect(runReady()).resolves.toBeUndefined()
    expect(barrier).toHaveBeenCalledOnce()
  })

  it("forwards only the verified resume path and canonical first name to the native transport callback", async () => {
    create()
    mocks.browser.mockImplementation(async (_context: unknown, options: CompletedFillBrowserOptions) => {
      await options.prepareTransport({} as never, {} as never, "fixture-token")
      return nextBrowserResult
    })
    await expect(runReady()).resolves.toBeUndefined()
    expect(transport).toHaveBeenCalledOnce()
    const args = (transport.mock.calls as unknown as Array<unknown[]>)[0]
    const resumeContext = args?.[3] as CompletedFillFixtureResumeContext
    expect(resumeContext).toEqual({ resumeTempPath: "fixture-owned-resume.pdf", firstName: "Ada" })
    expect(Object.isFrozen(resumeContext)).toBe(true)
    expect(Object.keys(resumeContext).sort()).toEqual(["firstName", "resumeTempPath"])
  })

  it("does not prepare a native transport when the ready context URL or required fields drift", async () => {
    create()
    nextPreparation = Object.freeze({ ...nextPreparation, context: Object.freeze({ taskContext: Object.freeze({
      applyUrl: "https://foreign.invalid/apply", resumeTempPath: "fixture-owned-resume.pdf", persona: { firstName: "Ada" },
    }) }) }) as unknown as CompletedFillPreparation
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(dispose).toHaveBeenCalledOnce()
    expect(mocks.browser).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
  })

  it("joins browser work and cleanup before uncertain settlement", async () => {
    create()
    let finishBrowser!: (value: unknown) => void
    let finishCleanup!: (value: boolean) => void
    const browserPending = new Promise<unknown>(resolve => { finishBrowser = resolve })
    const cleanupPending = new Promise<boolean>(resolve => { finishCleanup = resolve })
    nextBrowserResult = browserPending
    nextPreparation = readyPreparation(() => cleanupPending)
    let completed = false
    let executionError: unknown
    const pending = runReady().then(() => { completed = true }, error => { completed = true; executionError = error })
    await vi.waitFor(() => expect(mocks.browser).toHaveBeenCalledOnce())
    expect(completed).toBe(false)
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()

    const uncertain = issueBrowserResult("uncertain")
    finishBrowser(uncertain)
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
    expect(completed).toBe(false)
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
    finishCleanup(false)
    await pending
    expect(executionError).toBeInstanceOf(Error)
    expect((executionError as Error).message).toBe("completed_fill_execution_unavailable")
    expect(mocks.settleSubmit).toHaveBeenCalledWith(mocks.pool, scope, binding, { kind: "browser", result: uncertain }, ledger)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it("never settles a possible success when cleanup or transaction commit is unknown", async () => {
    create()
    nextBrowserResult = issueBrowserResult("acknowledged_and_received")
    nextPreparation = readyPreparation(async () => false)
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
    expect(mocks.settleSubmit).not.toHaveBeenCalled()

    nextPreparation = readyPreparation()
    nextBrowserResult = issueBrowserResult("acknowledged_and_received")
    mocks.settleSubmit.mockResolvedValue("commit_unknown")
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
  })

  it("joins a failed browser session and disposes without settlement", async () => {
    create()
    mocks.browser.mockRejectedValue(new Error("inert fixture failure"))
    await expect(runReady()).rejects.toThrow("inert fixture failure")
    expect(dispose).toHaveBeenCalledOnce()
    expect(mocks.settleStop).not.toHaveBeenCalled()
    expect(mocks.settleSubmit).not.toHaveBeenCalled()
  })

  it("does not return successful completion if Stop settlement is unconfirmed", async () => {
    create()
    nextBrowserResult = issueBrowserResult("stopped")
    mocks.settleStop.mockResolvedValue("commit_unknown")
    await expect(runReady()).rejects.toThrow("completed_fill_execution_unavailable")
  })
})
