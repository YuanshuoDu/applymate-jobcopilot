import { createHash } from "node:crypto"
import type { Job } from "bullmq"
import type { ApplyTaskPayload } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCompletedFillAdmission, createCompletedFillJobProcessor, revokeCompletedFillAdmission } from "./application-completed-fill-admission.js"
import { consumeCompletedFillPreparationFailure, prepareCompletedFillRun, type CompletedFillPreparation } from "./application-completed-fill-runner.js"
import { validateCompletedFillBrowserOptions } from "./application-completed-fill-browser.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() }
  return { client, pool: { connect: vi.fn(async () => client) }, queued: vi.fn(), post: vi.fn(), claim: vi.fn(), fence: vi.fn(),
    user: vi.fn(), policy: vi.fn(), rate: vi.fn(), load: vi.fn(), unlink: vi.fn(), browser: vi.fn() }
})
vi.mock("node:fs/promises", () => ({ unlink: mocks.unlink }))
vi.mock("../db/apply-results.js", () => ({ getPool: () => mocks.pool }))
vi.mock("../db/application-task-state.js", async original => ({ ...await original<typeof import("../db/application-task-state.js")>(), isUserActive: mocks.user }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({ inspectQueuedReviewedSubmissionReadiness: mocks.queued, inspectApprovedReviewedSubmissionStart: mocks.post }))
vi.mock("../db/submission-guard.js", async original => ({ ...await original<typeof import("../db/submission-guard.js")>(), claimUnattendedSubmissionWithClient: mocks.claim, withExactSubmissionClientWrite: mocks.fence }))
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: mocks.load }))
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: mocks.policy }))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: mocks.rate }))
vi.mock("./apply-browser-session.js", async original => ({ ...await original<typeof import("./apply-browser-session.js")>(), runApplyBrowserSession: mocks.browser }))

const identity = { userId: "owner", sessionId: "session", jobId: "job", applicationTaskId: "task", fillTurnId: "fill", receiptId: "approval", constraintHash: "a".repeat(64) }
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify(["task", "fill", "approval"])).digest("hex")}`
const payload = { ...identity, operation: "submit" as const, applyUrl: "https://boards.greenhouse.io/acme/jobs/1", personaId: "persona", resumePath: "" }
const target: SubmitOutboxIntent = { ...identity, workerTaskId, submitPayload: payload }
const loaded = { applyUrl: payload.applyUrl, persona: {}, jobTitle: "Engineer", jobCompany: "Acme", jobKeywords: "",
  coverLetterText: null, resumeTempPath: "/synthetic/resume.pdf", confirmedAnswers: {} }
function fixture() {
  let result: CompletedFillPreparation | undefined
  const pause = vi.fn(async () => false)
  const job = { id: workerTaskId, data: { ...payload }, opts: {}, token: "token", extendLock: vi.fn(async () => 1) } as unknown as Job<ApplyTaskPayload>
  const admission = createCompletedFillAdmission({ target, onReady: async (_scope, _binding, handoff) => { result = await prepareCompletedFillRun(handoff) } })
  const run = () => createCompletedFillJobProcessor(admission, pause)(job, "token")
  return { admission, pause, job, run, result: () => result }
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.pool.connect.mockResolvedValue(mocks.client)
  mocks.client.query.mockImplementation(async (sql: string) => ({ command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }))
  mocks.queued.mockResolvedValue({ kind: "ready" }); mocks.post.mockResolvedValue({ kind: "approved_reviewed_unreserved" })
  mocks.claim.mockResolvedValue("claimed"); mocks.fence.mockImplementation(async (_client, _scope, _phase, write) => ({ kind: "current", value: await write() }))
  mocks.user.mockResolvedValue(true); mocks.policy.mockResolvedValue({ allowed: true, flow: "greenhouse" }); mocks.rate.mockResolvedValue({ allowed: true })
  mocks.load.mockResolvedValue({ ...loaded }); mocks.unlink.mockResolvedValue(undefined)
})

describe("completed Fill post-claim preparation", () => {
  it("uses the actual admitted Job, committed binding, reviewed loader and queue callback", async () => {
    const f = fixture(); await f.run(); const result = f.result()
    expect(result?.state).toBe("ready")
    if (result?.state !== "ready") throw new Error("not ready")
    expect(result.context.job).toBe(f.job); expect(result.context.isQueuePaused).toBe(f.pause)
    expect(result.context.executionId).toBe(result.scope.executionId); expect(result.context.workerTaskId).toBe(workerTaskId)
    expect(result.context.state).toMatchObject({ submissionClaimed: true, approvedTurnScope: result.scope, flow: "greenhouse", submissionRequestStarted: false })
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(mocks.pool, identity.userId, identity.jobId, payload.applyUrl, identity.applicationTaskId, result.scope)
    expect(mocks.post).toHaveBeenCalledTimes(2); expect(mocks.browser).not.toHaveBeenCalled()
    expect(result.context.state.stopController.signal.aborted).toBe(true)
    expect(validateCompletedFillBrowserOptions(result.context, { scope: result.scope, completedFillBinding: result.binding, prepareTransport: async () => null })).toBeNull()
    await result.dispose(); await result.dispose(); expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(loaded.resumeTempPath)
  })
  it("does not accept an invented or expired handoff", async () => {
    await expect(prepareCompletedFillRun({} as never)).resolves.toEqual({ state: "pre_claim_unavailable" })
    let captured: Parameters<typeof prepareCompletedFillRun>[0] | undefined
    const f = fixture(); const admission = createCompletedFillAdmission({ target, onReady: async (_scope, _binding, handoff) => { captured = handoff } })
    await createCompletedFillJobProcessor(admission, f.pause)(f.job, "token")
    await expect(prepareCompletedFillRun(captured!)).resolves.toEqual({ state: "pre_claim_unavailable" })
    expect(mocks.load).not.toHaveBeenCalled()
  })
  it("consumes only the exact frozen post-claim preparation failure once", async () => {
    const f = fixture(); mocks.load.mockRejectedValueOnce(new Error("private loader detail")); await f.run()
    const result = f.result()
    if (result?.state !== "post_claim_unavailable") throw new Error("missing post-claim failure")
    expect(Object.isFrozen(result)).toBe(true)
    expect(consumeCompletedFillPreparationFailure(Object.freeze({ ...result }), result.binding, result.scope)).toBe(false)
    expect(consumeCompletedFillPreparationFailure(Object.freeze({ state: "post_claim_unavailable" }), result.binding, result.scope)).toBe(false)
    expect(consumeCompletedFillPreparationFailure({ state: "post_claim_unavailable" }, result.binding, result.scope)).toBe(false)
    const hostileScope = new Proxy(result.scope, { get: () => { throw new Error("private proxy detail") } })
    expect(consumeCompletedFillPreparationFailure(result, result.binding, hostileScope)).toBe(false)
    const hostileResult = new Proxy({}, { ownKeys: () => { throw new Error("private proxy detail") } })
    expect(consumeCompletedFillPreparationFailure(hostileResult, result.binding, result.scope)).toBe(false)
    expect(consumeCompletedFillPreparationFailure(result, {} as typeof result.binding, result.scope)).toBe(false)
    for (const change of ["workerTaskId", "turnId", "executionId"] as const) {
      const wrongScope = { ...result.scope, [change]: `other-${change}` }
      expect(consumeCompletedFillPreparationFailure(result, result.binding, wrongScope)).toBe(false)
    }
    const preClaim = await prepareCompletedFillRun({} as never)
    expect(consumeCompletedFillPreparationFailure(preClaim, result.binding, result.scope)).toBe(false)
    const readyFixture = fixture(); await readyFixture.run(); const ready = readyFixture.result()
    if (ready?.state !== "ready") throw new Error("missing ready preparation")
    expect(consumeCompletedFillPreparationFailure(ready, ready.binding, ready.scope)).toBe(false)
    expect(consumeCompletedFillPreparationFailure(result, result.binding, result.scope)).toBe(true)
    expect(consumeCompletedFillPreparationFailure(result, result.binding, result.scope)).toBe(false)
    expect(mocks.browser).not.toHaveBeenCalled()
  })
  it("reports an unconfirmed temporary-file cleanup without repeating it", async () => {
    const f = fixture(); mocks.unlink.mockRejectedValue(new Error("private filesystem detail"))
    await f.run(); const result = f.result()
    if (result?.state !== "ready") throw new Error("not ready")
    await expect(result.dispose()).resolves.toBe(false); await expect(result.dispose()).resolves.toBe(false)
    expect(mocks.unlink).toHaveBeenCalledOnce()
  })
  it.each(["wrong URL", "missing resume", "policy denied", "wrong flow", "paused", "pause error", "post proof", "commit rollback", "loader error"] as const)("keeps a confirmed claim closed for %s", async fault => {
    const f = fixture()
    if (fault === "wrong URL") mocks.load.mockResolvedValue({ ...loaded, applyUrl: "https://boards.greenhouse.io/other" })
    if (fault === "missing resume") mocks.load.mockResolvedValue({ ...loaded, resumeTempPath: undefined })
    if (fault === "policy denied") mocks.policy.mockResolvedValueOnce({ allowed: true, flow: "greenhouse" }).mockResolvedValueOnce({ allowed: false, flow: "greenhouse" })
    if (fault === "wrong flow") mocks.policy.mockResolvedValueOnce({ allowed: true, flow: "greenhouse" }).mockResolvedValueOnce({ allowed: true, flow: "lever" })
    if (fault === "paused") f.pause.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    if (fault === "pause error") f.pause.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("unavailable"))
    if (fault === "post proof") mocks.post.mockResolvedValueOnce({ kind: "approved_reviewed_unreserved" }).mockResolvedValueOnce(null)
    if (fault === "commit rollback") {
      let commits = 0
      mocks.client.query.mockImplementation(async (sql: string) => ({ command: sql === "COMMIT" && ++commits === 3 ? "ROLLBACK" : sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }))
    }
    if (fault === "loader error") mocks.load.mockRejectedValue(new Error("private error"))
    await f.run(); const result = f.result()
    expect(result?.state).toBe("post_claim_unavailable")
    if (result?.state !== "post_claim_unavailable") throw new Error("missing authority")
    expect(result.scope.workerTaskId).toBe(workerTaskId); expect(result.binding).toBeDefined(); expect(mocks.browser).not.toHaveBeenCalled()
    if (!["paused", "pause error", "loader error", "missing resume"].includes(fault)) expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(loaded.resumeTempPath)
    if (fault === "commit rollback") expect(mocks.client.release).toHaveBeenLastCalledWith(true)
  })
  it("rejects revocation and payload drift while the reviewed loader is in flight", async () => {
    for (const change of ["revoke", "payload"] as const) {
      const f = fixture(); let release!: (value: typeof loaded) => void; let entered!: () => void
      const enteredPromise = new Promise<void>(resolve => { entered = resolve })
      mocks.load.mockImplementationOnce(() => { entered(); return new Promise(resolve => { release = resolve }) })
      const work = f.run(); await enteredPromise
      if (change === "revoke") revokeCompletedFillAdmission(f.admission)
      else f.job.data = { ...f.job.data, applyUrl: "https://boards.greenhouse.io/other" }
      release({ ...loaded }); await work
      expect(f.result()?.state).toBe("post_claim_unavailable"); expect(mocks.browser).not.toHaveBeenCalled()
    }
    expect(mocks.unlink).toHaveBeenCalledTimes(2)
  })
  it("rejects target drift while policy is awaited", async () => {
    const f = fixture(); const mutable = { ...loaded }; let release!: () => void; let entered!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    mocks.load.mockResolvedValueOnce(mutable)
    mocks.policy.mockResolvedValueOnce({ allowed: true, flow: "greenhouse" }).mockImplementationOnce(async () => {
      entered(); await new Promise<void>(resolve => { release = resolve }); return { allowed: true, flow: "greenhouse" }
    })
    const work = f.run(); await reached; mutable.applyUrl = "https://boards.greenhouse.io/other"; release(); await work
    expect(f.result()?.state).toBe("post_claim_unavailable"); expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(loaded.resumeTempPath)
  })
  it("rejects a replaced resume path and removes only the owned temporary file", async () => {
    const f = fixture(); const mutable = { ...loaded }; let release!: () => void; let entered!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    mocks.load.mockResolvedValueOnce(mutable)
    mocks.policy.mockResolvedValueOnce({ allowed: true, flow: "greenhouse" }).mockImplementationOnce(async () => {
      entered(); await new Promise<void>(resolve => { release = resolve }); return { allowed: true, flow: "greenhouse" }
    })
    const work = f.run(); await reached; mutable.resumeTempPath = "/synthetic/other.pdf"; release(); await work
    expect(f.result()?.state).toBe("post_claim_unavailable")
    expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(loaded.resumeTempPath)
  })
  it("rechecks the original queue after the final claim observation", async () => {
    const f = fixture(); f.pause.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await f.run(); expect(f.result()?.state).toBe("post_claim_unavailable")
    expect(mocks.post).toHaveBeenCalledTimes(2); expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(loaded.resumeTempPath)
  })
  it.each(["revoke", "abort"] as const)("invalidates a prepared context immediately on %s", async cause => {
    const f = fixture(); const abort = new AbortController(); let ready!: Extract<CompletedFillPreparation, { state: "ready" }>
    let entered!: () => void; let release!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve }); const pending = new Promise<void>(resolve => { release = resolve })
    const admission = createCompletedFillAdmission({ target, onReady: async (_scope, _binding, handoff) => {
      const result = await prepareCompletedFillRun(handoff)
      if (result.state !== "ready") throw new Error("not ready")
      ready = result; entered(); await pending; await result.dispose()
    } })
    const work = createCompletedFillJobProcessor(admission, f.pause)(f.job, "token", abort.signal); await reached
    expect(ready.context.state.stopController.signal.aborted).toBe(false)
    if (cause === "revoke") revokeCompletedFillAdmission(admission); else abort.abort()
    expect(ready.context.state.stopController.signal.aborted).toBe(true)
    expect(validateCompletedFillBrowserOptions(ready.context, { scope: ready.scope, completedFillBinding: ready.binding, prepareTransport: async () => null })).toBeNull()
    release(); await work
  })
})
