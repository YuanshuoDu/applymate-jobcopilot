import type { ApplyTaskPayload } from "@jobcopilot/shared"
import type { Job } from "bullmq"
import type { Pool } from "pg"
import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { TaskContext } from "../db/load-task-context.js"
import { createCompletedFillAdmission, createCompletedFillJobProcessor } from "./application-completed-fill-admission.js"
import { prepareCompletedFillWorkerContext, type CompletedFillMilestoneObserver, type CompletedFillWorkerPreparation } from "./application-completed-fill-runner.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

const mocks = vi.hoisted(() => {
  const client = { query: vi.fn(), release: vi.fn() }
  const pool = { connect: vi.fn(async () => client) }
  return {
    client, pool, getPool: vi.fn(() => pool), queued: vi.fn(), postClaim: vi.fn(), claim: vi.fn(), fence: vi.fn(), load: vi.fn(),
    control: vi.fn(), lifecycle: vi.fn(), finalize: vi.fn(), failure: vi.fn(), unlink: vi.fn(), stopProbe: vi.fn(),
  }
})
vi.mock("../db/apply-results.js", () => ({ getPool: mocks.getPool }))
vi.mock("../db/application-task-state.js", () => ({ isUserActive: vi.fn(async () => true) }))
vi.mock("../db/load-task-context.js", () => ({ loadTaskContext: mocks.load }))
vi.mock("../db/reviewed-application-submit-pre-arm.js", () => ({
  inspectQueuedReviewedSubmissionReadiness: mocks.queued,
  inspectApprovedReviewedSubmissionStart: mocks.postClaim,
}))
vi.mock("../db/submission-guard.js", () => ({
  claimUnattendedSubmissionWithClient: mocks.claim, withExactSubmissionClientWrite: mocks.fence,
}))
vi.mock("../rate-limit.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }))
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: mocks.control }))
vi.mock("./apply-job-finalization.js", () => ({
  createApplyJobFinalization: mocks.lifecycle, finalizeApplyJob: mocks.finalize, handleApplyJobFailure: mocks.failure,
}))
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({ startApplicationSubmissionStopProbe: mocks.stopProbe }))
vi.mock("node:fs", async () => ({ ...await vi.importActual<typeof import("node:fs")>("node:fs"), unlinkSync: mocks.unlink }))

const identity = {
  userId: "owner", jobId: "job", applicationTaskId: "application", sessionId: "session", fillTurnId: "fill", receiptId: "approval",
  constraintHash: "a".repeat(64),
}
const workerTaskId = `apply-submit-${createHash("sha256").update(JSON.stringify([identity.applicationTaskId, identity.fillTurnId, identity.receiptId])).digest("hex")}`
const applyUrl = "https://boards.greenhouse.io/example-fixture/jobs/1"
const target: SubmitOutboxIntent = {
  ...identity, workerTaskId,
  submitPayload: { ...identity, operation: "submit", applyUrl, resumePath: "", personaId: "stored-persona" },
}
const reviewedTask: TaskContext = {
  persona: { firstName: "Synthetic" }, jobTitle: "Reviewed title", jobCompany: "Fixture", jobKeywords: "",
  applyUrl, coverLetterText: null, resumeTempPath: "fixture-owned-temporary.pdf", confirmedAnswers: {},
}
const allowed = { allowed: true, flow: "greenhouse" }
const approved = { kind: "approved_reviewed_unreserved" }
const lifecycle = { closeActivePage: vi.fn() }
const preClaimUnavailable = { kind: "pre_claim_unavailable" }
const handoffFailure = { name: "UnrecoverableError", message: "completed_fill_handoff_failed" }

function bind(
  onReady?: (scope: Readonly<ApplicationSubmissionStartScope>) => Promise<void>, observeMilestone?: CompletedFillMilestoneObserver,
) {
  const isQueuePaused = vi.fn(async () => false)
  const worker = new AbortController()
  const data = { ...target.submitPayload }
  const job = { id: target.workerTaskId, data } as unknown as Job<ApplyTaskPayload>
  let outcome: CompletedFillWorkerPreparation | undefined
  let originalScope: Readonly<ApplicationSubmissionStartScope> | undefined
  const admission = createCompletedFillAdmission({ target, pool: mocks.pool as unknown as Pool, async onReady(scope) {
    originalScope = scope
    if (onReady) await onReady(scope)
    else outcome = await prepareCompletedFillWorkerContext(scope, undefined, observeMilestone)
  } })
  const processor = createCompletedFillJobProcessor(admission, isQueuePaused)
  return {
    job, data, worker, isQueuePaused, run: () => processor(job, "owner-lock", worker.signal),
    outcome: () => outcome, scope: () => originalScope,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.queued.mockReset().mockResolvedValue({ kind: "ready" })
  mocks.postClaim.mockReset().mockResolvedValue(approved)
  mocks.claim.mockReset().mockResolvedValue("claimed")
  mocks.fence.mockReset().mockImplementation(async (_client, _scope, _phase, write) => ({ kind: "current", value: await write() }))
  mocks.load.mockReset().mockResolvedValue(reviewedTask)
  mocks.control.mockReset().mockResolvedValue(allowed)
  mocks.lifecycle.mockReset().mockReturnValue(lifecycle)
  mocks.client.query.mockReset().mockImplementation(async (sql: string) => ({
    command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [],
  }))
})

describe("private completed Fill Worker preparation", () => {
  it.each(["throws", "rejects", "stays pending"] as const)("keeps ordered proven milestones when the observer %s", async fault => {
    const observe = vi.fn<CompletedFillMilestoneObserver>(() => {
      if (fault === "throws") throw new Error("private observer failure")
      if (fault === "rejects") return Promise.reject(new Error("private observer failure"))
      return new Promise<void>(() => undefined)
    })
    const test = bind(undefined, observe)
    await expect(test.run()).resolves.toBeUndefined()
    const result = test.outcome()
    expect(result?.kind).toBe("ready")
    if (result?.kind === "ready") result.dispose()
    expect(observe.mock.calls.flat()).toEqual([
      "claim_confirmed", "binding_and_queue_checked", "materials_loaded", "policy_allowed", "context_ready",
    ])
  })

  it("builds the canonical context from the real one-use queue handoff", async () => {
    let unregisteredAttempt: CompletedFillWorkerPreparation | undefined
    let preparation: CompletedFillWorkerPreparation | undefined
    let repeatedAttempt: CompletedFillWorkerPreparation | undefined
    let cancellation: Error | undefined
    const test = bind(async scope => {
      unregisteredAttempt = await prepareCompletedFillWorkerContext({ ...scope })
      preparation = await prepareCompletedFillWorkerContext(scope)
      if (preparation.kind !== "ready") return
      repeatedAttempt = await prepareCompletedFillWorkerContext(scope)
      cancellation = new Error("fixture worker cancelled")
      test.worker.abort(cancellation)
      preparation.dispose()
      preparation.dispose()
    })
    await expect(test.run()).resolves.toBeUndefined()
    expect(unregisteredAttempt).toEqual(preClaimUnavailable)
    expect(preparation?.kind).toBe("ready")
    if (preparation?.kind !== "ready") return
    const { context, claim } = preparation
    expect(claim.scope).toBe(test.scope())
    expect(context.job).toBe(test.job)
    expect(context.isQueuePaused).toBe(test.isQueuePaused)
    expect(context.payload).toBe(claim.submitPayload)
    expect(context.payload).not.toBe(test.job.data)
    expect(Object.isFrozen(context.payload)).toBe(true)
    expect(context.workerTaskId).toBe(claim.scope.workerTaskId)
    expect(context.executionId).toBe(claim.scope.executionId)
    expect(context.submissionIdentity).toEqual({
      applicationTaskId: claim.scope.applicationTaskId, userId: claim.scope.userId, jobId: claim.scope.jobId, sessionId: claim.scope.sessionId,
      fillTurnId: claim.scope.fillTurnId, approvalId: claim.scope.approvalId, constraintHash: claim.scope.constraintHash,
    })
    expect(context.taskContext).toBe(reviewedTask)
    expect(context.lifecycle).toBe(lifecycle)
    expect(context.state).toMatchObject({ approvedTurnScope: claim.scope, submissionClaimed: true, flow: "greenhouse",
      browserAttemptStarted: false, stopProbe: null })
    expect(context.state.approvedTurnScope).toBe(claim.scope)
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(mocks.pool, claim.scope.userId, claim.scope.jobId, applyUrl, claim.scope.applicationTaskId, claim.scope)
    expect(mocks.postClaim).toHaveBeenNthCalledWith(1, mocks.pool, mocks.client, claim.scope, claim.completedFillBinding)
    expect(mocks.postClaim).toHaveBeenNthCalledWith(2, mocks.pool, mocks.client, claim.scope, claim.completedFillBinding, undefined)
    expect(repeatedAttempt).toEqual(preClaimUnavailable)
    expect(context.state.stopController.signal.reason).toBe(cancellation)
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.control).toHaveBeenCalledTimes(2)
    expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(reviewedTask.resumeTempPath)
    expect(mocks.stopProbe).not.toHaveBeenCalled()
    expect(mocks.finalize).not.toHaveBeenCalled()
    expect(mocks.failure).not.toHaveBeenCalled()
  })

  it.each(["ambiguous", "rolled back"] as const)("reports unavailable before transfer when the claim commit is %s", async fault => {
    let commits = 0
    const observe = vi.fn<CompletedFillMilestoneObserver>()
    const test = bind(undefined, observe)
    mocks.client.query.mockImplementation(async (sql: string) => {
      if (sql === "COMMIT" && ++commits === 2) {
        if (fault === "ambiguous") throw new Error("fixture commit acknowledgement lost")
        return { command: "ROLLBACK", rows: [] }
      }
      return { command: sql, rows: sql.includes('outbox."payload"') ? [{ exact: true }] : [] }
    })
    await expect(test.run()).rejects.toMatchObject(handoffFailure)
    expect(test.outcome()).toEqual(preClaimUnavailable)
    expect(observe).not.toHaveBeenCalled()
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.lifecycle).not.toHaveBeenCalled()
  })

  it.each(["cancelled", "delivery drifted"] as const)("preserves only the known claim when the execution is %s after COMMIT", async fault => {
    const test = bind()
    // The second release is after the canonical claim's COMMIT response was observed.
    mocks.client.release.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      if (fault === "cancelled") test.worker.abort()
      else test.data.receiptId = "different-approval"
    })
    await expect(test.run()).resolves.toBeUndefined()
    const scope = test.scope()
    const result = test.outcome()
    expect(result).toEqual({ kind: "post_claim_unavailable", claim: {
      scope, completedFillBinding: mocks.postClaim.mock.calls[0]?.[3], completedFillLedger: null, pool: mocks.pool,
    } })
    if (result?.kind === "post_claim_unavailable") {
      expect(result.claim.scope).toBe(scope)
      expect(result.claim.completedFillBinding).toBe(mocks.postClaim.mock.calls[0]?.[3])
    }
    expect(mocks.client.query).not.toHaveBeenCalledWith("ROLLBACK")
    expect(mocks.claim).toHaveBeenCalledOnce()
    expect(mocks.postClaim).toHaveBeenCalledOnce()
    expect(mocks.load).not.toHaveBeenCalled()
    expect(mocks.lifecycle).not.toHaveBeenCalled()
    expect(mocks.control).toHaveBeenCalledOnce()
  })

  it.each(["paused", "loader error", "destination moved", "approved resume missing", "policy denied", "unsupported flow", "persisted attempt changed"] as const)(
    "returns the exact committed claim without a browser context when %s", async fault => {
      const observe = vi.fn<CompletedFillMilestoneObserver>()
      const test = bind(undefined, observe)
      if (fault === "paused") test.isQueuePaused.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      if (fault === "loader error") mocks.load.mockRejectedValueOnce(new Error("fixture loader failed"))
      if (fault === "destination moved") mocks.load.mockResolvedValueOnce({ ...reviewedTask, applyUrl: applyUrl + "/changed" })
      if (fault === "approved resume missing") mocks.load.mockResolvedValueOnce({ ...reviewedTask, resumeTempPath: undefined })
      if (fault === "policy denied") mocks.control.mockResolvedValueOnce(allowed).mockResolvedValueOnce({ ...allowed, allowed: false })
      if (fault === "unsupported flow") mocks.control.mockResolvedValueOnce(allowed).mockResolvedValueOnce({ ...allowed, flow: "lever" })
      if (fault === "persisted attempt changed") mocks.postClaim.mockResolvedValueOnce(approved).mockResolvedValueOnce(null)
      await expect(test.run()).resolves.toBeUndefined()
      const result = test.outcome()
      expect(result?.kind).toBe("post_claim_unavailable")
      const last = fault === "paused" ? "claim_confirmed" : fault === "persisted attempt changed" ? "policy_allowed"
        : fault === "policy denied" || fault === "unsupported flow" ? "materials_loaded" : "binding_and_queue_checked"
      expect(observe.mock.calls.at(-1)).toEqual([last])
      if (result?.kind !== "post_claim_unavailable") return
      expect(result.claim.scope).toBe(test.scope())
      expect(result.claim.completedFillBinding).toBe(mocks.postClaim.mock.calls[0]?.[3])
      expect(Object.keys(result.claim).sort()).toEqual(["completedFillBinding", "completedFillLedger", "pool", "scope"])
      expect(result).not.toHaveProperty("context")
      expect(mocks.claim).toHaveBeenCalledOnce()
      expect(mocks.lifecycle).not.toHaveBeenCalled()
      expect(mocks.unlink).toHaveBeenCalledTimes(["paused", "loader error", "approved resume missing"].includes(fault) ? 0 : 1)
    },
  )

  it.each(["queue pause", "task loader", "policy", "post-claim proof"] as const)(
    "detects an abort after the awaited %s and preserves only the claim", async boundary => {
      const test = bind()
      const cancel = async <T>(value: T) => {
        await Promise.resolve()
        test.worker.abort()
        return value
      }
      if (boundary === "queue pause") test.isQueuePaused.mockResolvedValueOnce(false).mockImplementationOnce(() => cancel(false))
      if (boundary === "task loader") mocks.load.mockImplementationOnce(() => cancel(reviewedTask))
      if (boundary === "policy") mocks.control.mockResolvedValueOnce(allowed).mockImplementationOnce(() => cancel(allowed))
      if (boundary === "post-claim proof") mocks.postClaim.mockResolvedValueOnce(approved).mockImplementationOnce(() => cancel(approved))

      await expect(test.run()).resolves.toBeUndefined()
      expect(test.outcome()).toMatchObject({ kind: "post_claim_unavailable", claim: { scope: test.scope() } })
      expect(mocks.lifecycle).not.toHaveBeenCalled()
      expect(mocks.claim).toHaveBeenCalledOnce()
    },
  )

  it("rejects Bull payload drift during preparation even though the checked snapshot is immutable", async () => {
    const test = bind()
    mocks.load.mockImplementationOnce(async () => {
      await Promise.resolve()
      test.data.receiptId = "different-approval"
      return reviewedTask
    })
    await expect(test.run()).resolves.toBeUndefined()
    const result = test.outcome()
    expect(result).toMatchObject({ kind: "post_claim_unavailable", claim: { scope: { approvalId: identity.receiptId } } })
    expect(mocks.postClaim).toHaveBeenCalledOnce()
    expect(mocks.lifecycle).not.toHaveBeenCalled()
    expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith(reviewedTask.resumeTempPath)
  })
})
