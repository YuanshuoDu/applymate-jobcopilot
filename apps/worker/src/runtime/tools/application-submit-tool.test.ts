import { describe, expect, it, vi } from "vitest"
import type { AgentApproval } from "@jobcopilot/agent-protocol"
import type { PoolClient } from "pg"

import { InMemoryArtifactToolStore } from "./artifact-tools.js"
import { createApplicationSubmitTool, type SubmissionApprovalStore, type SubmissionAttemptStore } from "./application-submit-tool.js"
import type { ApplicationTarget, ReviewedReservationOptions, SubmissionAttempt } from "../../db/application-submit-repo.js"
import {
  createCompletedFillSubmitReservationBinding, type CompletedFillSubmitReservationBinding,
} from "../../db/reviewed-application-submit-material.js"
import type { ApplicationSubmitIdentity } from "../../queue/application-submit-fence.js"
import type { SubmissionRequestIntent } from "../../flows/submission-intent.js"

const userId = "user-a"
const jobId = "job-a"
const constraintHash = "c".repeat(64)
const identity: ApplicationSubmitIdentity = { sessionId: "session-a", fillTurnId: "turn-a", applicationTaskId: "application-a", userId, jobId, approvalId: "receipt-a", constraintHash }
function target(): ApplicationTarget { return { id: jobId, userId, jobId, company: "Acme", role: "Engineer", applyUrl: "https://jobs.example/apply", source: "greenhouse" } }
function approval(resourceHash: string, status: "approved" | "consumed" = "approved"): AgentApproval {
  return {
    schemaVersion: "agent-harness.v2", id: "receipt-a", type: "submit_application", status, title: "Submit", body: "Review", scope: {
      userId, sessionId: identity.sessionId, turnId: identity.fillTurnId, jobId, action: "submit_application", toolCallId: "application-submit:application-a",
      resourceHash, materialHash: "m".repeat(64), answersHash: "a".repeat(64), revision: 1, nonceHash: "n".repeat(64), expiresAt: "2026-09-05T00:00:00.000Z",
    }, scopeHash: constraintHash, payload: {}, decidedAt: "2026-09-04T00:00:00.000Z", consumedAt: status === "consumed" ? "2026-09-04T00:01:00.000Z" : null, createdAt: "2026-09-04T00:00:00.000Z",
  }
}

class Attempts implements SubmissionAttemptStore {
  readonly rows = new Map<string, SubmissionAttempt>()
  superseded = false
  audit: string[] = []
  reviewedOptions: Array<ReviewedReservationOptions | undefined> = []
  reviewedCoverLetterForClaim: string | null = null
  forceReviewedClaim = false
  async reserveAndConsume(attemptIdentity: ApplicationSubmitIdentity, authorize: (client: PoolClient, mode: "new" | "replay") => Promise<{ kind: "authorized"; artifactHash: string } | { kind: "fenced" }>, reviewed?: ReviewedReservationOptions) {
    this.reviewedOptions.push(reviewed)
    if (this.superseded) { this.audit.push("claim"); return { kind: "fenced" as const } }
    const existing = this.rows.get(attemptIdentity.approvalId)
    const authorization = await authorize({} as PoolClient, existing ? "replay" : "new")
    if (authorization.kind === "fenced") { this.audit.push("claim"); return { kind: "fenced" as const } }
    if (existing) return { kind: "replay" as const, attempt: existing, artifactHash: existing.artifactHash }
    const now = new Date()
    const attempt: SubmissionAttempt = { id: "attempt-a", userId: attemptIdentity.userId, jobId: attemptIdentity.jobId, receiptId: attemptIdentity.approvalId, constraintHash: attemptIdentity.constraintHash, artifactHash: authorization.artifactHash, state: "reserved", responseRef: null, errorCode: null, createdAt: now, updatedAt: now }
    this.rows.set(attemptIdentity.approvalId, attempt)
    const reviewedCoverLetter = reviewed?.reviewedSubmissionReady ? this.reviewedCoverLetterForClaim : null
    return { kind: "reserved" as const, attempt, artifactHash: authorization.artifactHash,
      ...(reviewedCoverLetter !== null || this.forceReviewedClaim ? { reviewedCoverLetter: reviewedCoverLetter ?? "private reviewed cover letter" } : {}) }
  }
  async isCurrent() { if (this.superseded) this.audit.push("pre_submit"); return !this.superseded }
  async markSubmitted(_identity: ApplicationSubmitIdentity, responseRef: string) {
    if (this.superseded) { this.audit.push("success"); return { kind: "fenced" as const } }
    const current = this.rows.get("receipt-a")!
    const attempt = { ...current, state: "submitted" as const, responseRef, errorCode: null }
    this.rows.set("receipt-a", attempt)
    return { kind: "updated" as const, attempt }
  }
  async markFailed(_identity: ApplicationSubmitIdentity, errorCode: string) {
    if (this.superseded) { this.audit.push(`failure:${errorCode}`); return { kind: "fenced" as const } }
    const current = this.rows.get("receipt-a")!
    const attempt = { ...current, state: "failed" as const, errorCode }
    this.rows.set("receipt-a", attempt)
    return { kind: "updated" as const, attempt }
  }
}
function context(overrides: Record<string, unknown> = {}) {
  return { scope: { userId }, sessionId: identity.sessionId, turnId: identity.fillTurnId, stepId: "application.submit", taskId: identity.applicationTaskId, signal: new AbortController().signal, capabilities: ["submission"], reportProgress: vi.fn(), ...overrides }
}
function input(overrides: Record<string, unknown> = {}) { return { applicationTargetId: jobId, receiptId: identity.approvalId, constraintHash, ...overrides } }
function harness(options: {
  resourceHash?: string; approvalError?: string; target?: ApplicationTarget | null; reviewedAdapter?: boolean
  completedFillBinding?: CompletedFillSubmitReservationBinding
  onReservationConfirmed?: () => void | PromiseLike<unknown>
} = {}) {
  const artifacts = new InMemoryArtifactToolStore()
  const base = artifacts.registerBase({ id: "artifact-a", type: "resume", jobId, userId, content: "verified resume" })
  const attempts = new Attempts()
  const approvals: SubmissionApprovalStore = {
    inspectSubmissionInTransaction: vi.fn(async () => {
      if (options.approvalError) throw { code: options.approvalError }
      return approval(options.resourceHash ?? base.hash.slice("sha256:".length), "consumed")
    }),
    consumeSubmissionInTransaction: vi.fn(async () => {
      if (options.approvalError) throw { code: options.approvalError }
      return approval(options.resourceHash ?? base.hash.slice("sha256:".length), "consumed")
    }),
  }
  const submit = vi.fn(async (_input: { beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean> }) => ({ confirmationId: "confirmation-1", postSubmitUrl: "https://jobs.example/confirmation" }))
  const submitReviewed = vi.fn(async (_input: { reviewedCoverLetter: string; beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean> }) => ({ confirmationId: "reviewed-confirmation-1", postSubmitUrl: "https://jobs.example/confirmation" }))
  const tool = createApplicationSubmitTool({
    identity, targets: { findTarget: vi.fn(async () => options.target === undefined ? target() : options.target) }, attempts, approvals, artifacts, submit,
    ...(options.reviewedAdapter ? { submitReviewed } : {}), completedFillBinding: options.completedFillBinding,
    onReservationConfirmed: options.onReservationConfirmed,
  })
  return { tool, attempts, approvals, artifacts, submit, submitReviewed, base }
}

describe("application.submit typed tool", () => {
  it.each([false, true])("matches the approved digest without an ordinary reservation observation (observer=%s)", async observe => {
    const onReservationConfirmed = vi.fn()
    const tested = harness(observe ? { onReservationConfirmed } : {})
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted", confirmationId: "confirmation-1" })
    expect(tested.approvals.consumeSubmissionInTransaction).toHaveBeenCalledOnce()
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({
      state: "submitted", responseRef: "confirmation-1", artifactHash: tested.base.hash.slice("sha256:".length),
    })
    expect(tested.attempts.reviewedOptions).toEqual([undefined])
    expect(tested.submit).toHaveBeenCalledOnce()
    expect(onReservationConfirmed).not.toHaveBeenCalled()
  })

  it("routes a reserved reviewed cover letter only to the reviewed provider", async () => {
    const tested = harness({ reviewedAdapter: true })
    const privateText = "Private reviewed cover letter"
    const intent: SubmissionRequestIntent = { url: "https://jobs.example/api/applications", method: "POST" }
    tested.attempts.reviewedCoverLetterForClaim = privateText
    tested.submitReviewed.mockImplementation(async ({ beforeSubmit }) => {
      await expect(beforeSubmit(intent)).resolves.toBe(true)
      return { confirmationId: "reviewed-confirmation-1", postSubmitUrl: "https://jobs.example/confirmation" }
    })
    const result = await tested.tool.execute(context(), input())
    expect(result).toMatchObject({ status: "submitted", confirmationId: "reviewed-confirmation-1" })
    expect(tested.attempts.reviewedOptions).toEqual([{ reviewedSubmissionReady: true }])
    expect(tested.submitReviewed).toHaveBeenCalledOnce()
    expect(tested.submitReviewed.mock.calls[0]?.[0]).toMatchObject({ reviewedCoverLetter: privateText })
    expect(tested.submit).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain(privateText)
  })

  it("does not fall back to the legacy provider when a reviewed claim lacks its adapter", async () => {
    const tested = harness()
    tested.attempts.forceReviewedClaim = true
    const result = await tested.tool.execute(context(), input())
    expect(result).toMatchObject({ status: "failed", errorCode: "reviewed_submission_adapter_unavailable", output: null })
    expect(tested.attempts.reviewedOptions).toEqual([undefined])
    expect(tested.submitReviewed).not.toHaveBeenCalled()
    expect(tested.submit).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toContain("private reviewed cover letter")
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "failed", errorCode: "reviewed_submission_adapter_unavailable" })
  })

  it("keeps ordinary reservations on the legacy provider when a reviewed adapter is installed", async () => {
    const tested = harness({ reviewedAdapter: true })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted", confirmationId: "confirmation-1" })
    expect(tested.attempts.reviewedOptions).toEqual([{ reviewedSubmissionReady: true }])
    expect(tested.submit).toHaveBeenCalledOnce()
    expect(tested.submitReviewed).not.toHaveBeenCalled()
  })

  it("does not call either provider for a rejected reviewed proof", async () => {
    const tested = harness({ approvalError: "approval_scope_mismatch", reviewedAdapter: true })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "approval_scope_mismatch" })
    expect(tested.submitReviewed).not.toHaveBeenCalled()
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.size).toBe(0)
  })

  it("does not send reviewed material to either provider on a replay", async () => {
    const tested = harness({ reviewedAdapter: true })
    tested.attempts.reviewedCoverLetterForClaim = "Private reviewed cover letter"
    await tested.tool.execute(context(), input())
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "replayed" })
    expect(tested.submitReviewed).toHaveBeenCalledOnce()
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.reviewedOptions).toEqual([{ reviewedSubmissionReady: true }, { reviewedSubmissionReady: true }])
  })

  it("preserves the exact request intent through the provider's final submission guard", async () => {
    const tested = harness()
    const intent: SubmissionRequestIntent = { url: "https://jobs.example/api/applications", method: "POST" }
    tested.submit.mockImplementation(async ({ beforeSubmit }) => {
      await expect(beforeSubmit(intent)).resolves.toBe(true)
      return { confirmationId: "confirmation-1", postSubmitUrl: "https://jobs.example/confirmation" }
    })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted" })
    expect(tested.submit).toHaveBeenCalledOnce()
  })

  it("returns the durable confirmation on a duplicate without calling the provider", async () => {
    const tested = harness()
    await tested.tool.execute(context(), input())
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "replayed", confirmationId: "confirmation-1" })
    expect(tested.submit).toHaveBeenCalledOnce()
    expect(tested.approvals.inspectSubmissionInTransaction).toHaveBeenCalledOnce()
  })

  it("rejects mismatched runtime or queue identity before reading the target or consuming approval", async () => {
    const tested = harness()
    await expect(tested.tool.execute(context({ turnId: "old-turn" }), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_scope_mismatch" })
    await expect(tested.tool.execute(context({ taskId: "different-application-task" }), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_scope_mismatch" })
    expect(tested.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(tested.submit).not.toHaveBeenCalled()
  })

  it("rejects a superseded Turn as audit-only before consuming its old approval", async () => {
    const tested = harness()
    tested.attempts.superseded = true
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_attempt_fenced" })
    expect(tested.attempts.audit).toEqual(["claim"])
    expect(tested.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.size).toBe(0)
  })

  it("does not persist a late success after the successor Turn is bound", async () => {
    const tested = harness()
    tested.submit.mockImplementation(async () => {
      tested.attempts.superseded = true
      return { confirmationId: "late-confirmation", postSubmitUrl: "https://jobs.example/confirmation" }
    })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_attempt_fenced" })
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "reserved", responseRef: null })
    expect(tested.attempts.audit).toContain("success")
  })

  it.each([["missing receipt", "approval_not_found"], ["wrong scope", "approval_scope_mismatch"], ["expired receipt", "approval_expired"]])("fails closed for %s", async (_label, errorCode) => {
    const tested = harness({ approvalError: errorCode })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode, output: null })
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.size).toBe(0)
  })

  it("rejects model payload fields before any repository or provider call", async () => {
    const tested = harness()
    await expect(tested.tool.execute(context(), input({ formData: { email: "candidate@example.com" } }))).resolves.toMatchObject({ status: "failed", errorCode: "invalid_input", output: null })
    expect(tested.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
  })

  it("fails closed when the approved artifact hash is stale", async () => {
    const tested = harness({ resourceHash: "f".repeat(64) })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "stale_artifact", output: null })
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "failed", errorCode: "stale_artifact" })
  })

  it.each([
    ["prefixed", `sha256:${"f".repeat(64)}`],
    ["uppercase", "A".repeat(64)],
    ["trailing newline", `${"f".repeat(64)}\n`],
  ])("fails closed for a malformed approved artifact digest (%s)", async (_label, resourceHash) => {
    const tested = harness({ resourceHash })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "stale_artifact", output: null })
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "failed", errorCode: "stale_artifact" })
  })

  it("fails closed when the re-read persisted hash is malformed", async () => {
    const tested = harness()
    vi.spyOn(tested.artifacts, "read").mockResolvedValue({ ...tested.base, hash: `${tested.base.hash}\n` })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "stale_artifact", output: null })
    expect(tested.submit).not.toHaveBeenCalled()
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "failed", errorCode: "stale_artifact" })
  })

  it("rejects an unknown server target before claim or receipt consumption", async () => {
    const tested = harness({ target: null })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "target_not_found", output: null })
    expect(tested.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(tested.submit).not.toHaveBeenCalled()
  })

  it("maps provider status errors without exposing provider text", async () => {
    const tested = harness()
    tested.submit.mockRejectedValueOnce({ provider: "Greenhouse", statusCode: 422, message: "candidate secret" })
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "greenhouse_422", output: null })
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({ state: "failed", errorCode: "greenhouse_422" })
  })
})

describe("private completed Fill typed submission", () => {
  const fullScope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
  const completedFillBinding = createCompletedFillSubmitReservationBinding(fullScope)

  it("observes only the confirmed private reservation before using the reviewed provider, then replays without another observation", async () => {
    const onReservationConfirmed = vi.fn(() => { throw new Error("private observer failure") })
    const test = harness({ reviewedAdapter: true, completedFillBinding, onReservationConfirmed })
    let enterReservation!: () => void, finishReservation!: () => void
    const entered = new Promise<void>(resolve => { enterReservation = resolve })
    const confirmed = new Promise<void>(resolve => { finishReservation = resolve })
    const artifactHash = test.base.hash.slice("sha256:".length)
    const attempt: SubmissionAttempt = { id: "attempt-a", userId, jobId, receiptId: identity.approvalId, constraintHash, artifactHash,
      state: "reserved", responseRef: null, errorCode: null, createdAt: new Date(), updatedAt: new Date() }
    const reviewedCoverLetter = "Private reviewed cover letter"
    const reserve = vi.spyOn(test.attempts, "reserveAndConsume")
      .mockImplementationOnce(async (expected, authorize, reviewed) => {
        expect(expected).toBe(identity)
        expect(reviewed?.completedFillBinding).toBe(completedFillBinding)
        expect(reviewed?.reviewedSubmissionReady).toBe(true)
        await expect(authorize({} as PoolClient, "new")).resolves.toEqual({ kind: "fenced" })
        enterReservation()
        await confirmed
        test.attempts.rows.set(identity.approvalId, attempt)
        return { kind: "reserved", attempt, artifactHash, reviewedCoverLetter }
      })
      .mockImplementationOnce(async (_identity, authorize) => {
        await expect(authorize({} as PoolClient, "replay")).resolves.toEqual({ kind: "fenced" })
        return { kind: "replay", attempt: test.attempts.rows.get(identity.approvalId)!, artifactHash }
      })

    const running = test.tool.execute(context(), input())
    await entered
    try {
      expect(onReservationConfirmed).not.toHaveBeenCalled()
      expect(test.submitReviewed).not.toHaveBeenCalled()
    } finally { finishReservation() }
    await expect(running).resolves.toMatchObject({ status: "submitted", confirmationId: "reviewed-confirmation-1" })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "replayed", confirmationId: "reviewed-confirmation-1" })
    expect(onReservationConfirmed).toHaveBeenCalledExactlyOnceWith()
    expect(onReservationConfirmed.mock.invocationCallOrder[0]).toBeLessThan(test.submitReviewed.mock.invocationCallOrder[0]!)
    expect(reserve).toHaveBeenCalledTimes(2)
    expect(test.submitReviewed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reviewedCoverLetter }))
    expect(test.submit).not.toHaveBeenCalled()
    expect(test.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(test.approvals.inspectSubmissionInTransaction).not.toHaveBeenCalled()
  })

  it("keeps the legacy authorizer fenced when the staged reservation proof is unavailable", async () => {
    const onReservationConfirmed = vi.fn()
    const test = harness({ reviewedAdapter: true, completedFillBinding, onReservationConfirmed })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_attempt_fenced" })
    expect(onReservationConfirmed).not.toHaveBeenCalled()
    expect(test.attempts.reviewedOptions[0]?.completedFillBinding).toBe(completedFillBinding)
    expect(test.attempts.rows.size).toBe(0)
    expect(test.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(test.submit).not.toHaveBeenCalled()
    expect(test.submitReviewed).not.toHaveBeenCalled()
  })

  it.each(["absent observer", "rejection", "pending observer", "wrong receipt"] as const)(
    "preserves missing reviewed material after reservation with %s",
    async mode => {
      const observer = vi.fn(() => mode === "rejection" ? Promise.reject(new Error("private observer failure"))
        : new Promise<void>(() => undefined))
      const test = harness({ reviewedAdapter: true, completedFillBinding,
        onReservationConfirmed: mode === "absent observer" ? undefined : observer })
      const artifactHash = test.base.hash.slice("sha256:".length)
      const attempt: SubmissionAttempt = { id: "attempt-a", userId, jobId, receiptId: identity.approvalId, constraintHash, artifactHash,
        state: "reserved", responseRef: null, errorCode: null, createdAt: new Date(), updatedAt: new Date() }
      vi.spyOn(test.attempts, "reserveAndConsume").mockImplementationOnce(async () => {
        test.attempts.rows.set(identity.approvalId, attempt)
        return { kind: "reserved", attempt: mode === "wrong receipt" ? { ...attempt, receiptId: "other-receipt" } : attempt, artifactHash }
      })
      await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "reviewed_submission_invalid" })
      expect(observer).toHaveBeenCalledTimes(mode === "absent observer" || mode === "wrong receipt" ? 0 : 1)
      expect(test.submit).not.toHaveBeenCalled()
      expect(test.submitReviewed).not.toHaveBeenCalled()
    },
  )

  it.each([{ completedFillBinding }, { onReservationConfirmed: "reservation_confirmed" }])("rejects a private port in public tool input", async extra => {
    const test = harness({ reviewedAdapter: true })
    await expect(test.tool.execute(context(), input(extra)))
      .resolves.toMatchObject({ status: "failed", errorCode: "invalid_input" })
    expect(test.attempts.reviewedOptions).toEqual([])
  })

  it.each([
    { completedFillBinding: {} as CompletedFillSubmitReservationBinding, reviewedAdapter: true, errorCode: "submission_scope_mismatch" },
    { completedFillBinding: createCompletedFillSubmitReservationBinding({ ...fullScope, approvalId: "other-approval" }),
      reviewedAdapter: true, errorCode: "submission_scope_mismatch" },
    { completedFillBinding, reviewedAdapter: false, errorCode: "reviewed_submission_adapter_unavailable" },
  ])("rejects an invalid server binding or unavailable reviewed adapter before reservation %#", async options => {
    const test = harness(options)
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: options.errorCode })
    expect(test.attempts.reviewedOptions).toEqual([])
    expect(test.submit).not.toHaveBeenCalled()
    expect(test.submitReviewed).not.toHaveBeenCalled()
  })
})
