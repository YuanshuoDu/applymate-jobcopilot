import { describe, expect, it, vi } from "vitest"
import type { AgentApproval } from "@jobcopilot/agent-protocol"
import type { PoolClient } from "pg"

import { InMemoryArtifactToolStore } from "./artifact-tools.js"
import { createApplicationSubmitTool, type SubmissionApprovalStore, type SubmissionAttemptStore } from "./application-submit-tool.js"
import type { ApplicationTarget, SubmissionAttempt } from "../../db/application-submit-repo.js"
import { createCompletedFillSubmitReservationBinding, type CompletedFillSubmitReservationBinding } from "../../db/reviewed-application-submit-material.js"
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
  reviewedOptions: Array<{ readonly reviewedSubmissionReady: true } | undefined> = []
  reviewedCoverLetterForClaim: string | null = null
  async reserveAndConsume(attemptIdentity: ApplicationSubmitIdentity, authorize: (client: PoolClient, mode: "new" | "replay") => Promise<{ kind: "authorized"; artifactHash: string } | { kind: "fenced" }>, reviewed?: { readonly reviewedSubmissionReady: true }) {
    this.reviewedOptions.push(reviewed)
    if (this.superseded) { this.audit.push("claim"); return { kind: "fenced" as const } }
    const existing = this.rows.get(attemptIdentity.approvalId)
    const authorization = await authorize({} as PoolClient, existing ? "replay" : "new")
    if (authorization.kind === "fenced") { this.audit.push("claim"); return { kind: "fenced" as const } }
    if (existing) return { kind: "replay" as const, attempt: existing, artifactHash: existing.artifactHash }
    const now = new Date()
    const attempt: SubmissionAttempt = { id: "attempt-a", userId: attemptIdentity.userId, jobId: attemptIdentity.jobId, receiptId: attemptIdentity.approvalId, constraintHash: attemptIdentity.constraintHash, artifactHash: authorization.artifactHash, state: "reserved", responseRef: null, errorCode: null, createdAt: now, updatedAt: now }
    this.rows.set(attemptIdentity.approvalId, attempt)
    return { kind: "reserved" as const, attempt, artifactHash: authorization.artifactHash,
      ...(reviewed?.reviewedSubmissionReady && this.reviewedCoverLetterForClaim ? { reviewedCoverLetter: this.reviewedCoverLetterForClaim } : {}) }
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
function harness(options: { resourceHash?: string; approvalError?: string; target?: ApplicationTarget | null; reviewedProvider?: boolean; reviewedCoverLetter?: string; completedFillBinding?: CompletedFillSubmitReservationBinding } = {}) {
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
  const submitReviewed = vi.fn(async (_input: { reviewedCoverLetter: string }) => ({ confirmationId: "reviewed-confirmation", postSubmitUrl: "https://jobs.example/reviewed-confirmation" }))
  attempts.reviewedCoverLetterForClaim = options.reviewedCoverLetter ?? null
  const tool = createApplicationSubmitTool({
    identity, targets: { findTarget: vi.fn(async () => options.target === undefined ? target() : options.target) }, attempts, approvals, artifacts, submit,
    ...(options.reviewedProvider ? { submitReviewed } : {}), completedFillBinding: options.completedFillBinding,
  })
  return { tool, attempts, approvals, artifacts, submit, submitReviewed, base }
}

describe("application.submit typed tool", () => {
  it("matches the bare approved digest to the exact persisted artifact hash before submission", async () => {
    const tested = harness()
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted", confirmationId: "confirmation-1" })
    expect(tested.approvals.consumeSubmissionInTransaction).toHaveBeenCalledOnce()
    expect(tested.attempts.rows.get(identity.approvalId)).toMatchObject({
      state: "submitted", responseRef: "confirmation-1", artifactHash: tested.base.hash.slice("sha256:".length),
    })
    expect(tested.submit).toHaveBeenCalledOnce()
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

  it("routes transient reviewed text only through an explicitly supplied protected provider", async () => {
    const privateDraft = "Exact approved reviewed letter."
    const tested = harness({ reviewedProvider: true, reviewedCoverLetter: privateDraft })
    const result = await tested.tool.execute(context(), input())
    expect(result).toMatchObject({ status: "submitted", confirmationId: "reviewed-confirmation" })
    expect(tested.attempts.reviewedOptions).toEqual([{ reviewedSubmissionReady: true }])
    expect(tested.submitReviewed).toHaveBeenCalledWith(expect.objectContaining({ reviewedCoverLetter: privateDraft }))
    expect(tested.submit).not.toHaveBeenCalled()
    expect(JSON.stringify(tested.attempts.rows.get(identity.approvalId))).not.toContain(privateDraft)
    expect(JSON.stringify(result)).not.toContain(privateDraft)
  })

  it("does not call either provider when an exact reviewed replay returns only its durable attempt", async () => {
    const tested = harness({ reviewedProvider: true, reviewedCoverLetter: "Exact approved reviewed letter." })
    await tested.tool.execute(context(), input())
    await expect(tested.tool.execute(context(), input())).resolves.toMatchObject({ status: "replayed", confirmationId: "reviewed-confirmation" })
    expect(tested.submitReviewed).toHaveBeenCalledOnce()
    expect(tested.submit).not.toHaveBeenCalled()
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

describe("private completed Fill submission", () => {
  const scope = { ...identity, turnId: identity.fillTurnId, workerTaskId: "worker", executionId: "execution" }
  const binding = createCompletedFillSubmitReservationBinding(scope)
  it("passes the private binding only to the reviewed reservation and never falls back to the ordinary authorizer", async () => {
    const test = harness({ reviewedProvider: true, completedFillBinding: binding })
    const hash = test.base.hash.slice("sha256:".length), now = new Date()
    const attempt: SubmissionAttempt = { id: "attempt-a", userId, jobId, receiptId: identity.approvalId, constraintHash,
      artifactHash: hash, state: "reserved", responseRef: null, errorCode: null, createdAt: now, updatedAt: now }
    vi.spyOn(test.attempts, "reserveAndConsume").mockImplementationOnce(async (_identity, authorize, reviewed) => {
      expect(reviewed).toEqual({ reviewedSubmissionReady: true, completedFillBinding: binding })
      await expect(authorize({} as PoolClient, "new")).resolves.toEqual({ kind: "fenced" })
      test.attempts.rows.set(identity.approvalId, attempt)
      return { kind: "reserved", attempt, artifactHash: hash, reviewedCoverLetter: "Approved text" }
    })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted" })
    expect(test.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(test.submitReviewed).toHaveBeenCalledOnce(); expect(test.submit).not.toHaveBeenCalled()
  })
  it("does not fall back when a private reservation is unavailable", async () => {
    const test = harness({ reviewedProvider: true, completedFillBinding: binding })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "submission_attempt_fenced" })
    expect(test.approvals.consumeSubmissionInTransaction).not.toHaveBeenCalled()
    expect(test.submit).not.toHaveBeenCalled(); expect(test.submitReviewed).not.toHaveBeenCalled()
  })
  it("returns the exact prior result on replay without another submission", async () => {
    const test = harness({ reviewedProvider: true, completedFillBinding: binding })
    const hash = test.base.hash.slice("sha256:".length), now = new Date()
    const attempt: SubmissionAttempt = { id: "attempt-a", userId, jobId, receiptId: identity.approvalId, constraintHash,
      artifactHash: hash, state: "reserved", responseRef: null, errorCode: null, createdAt: now, updatedAt: now }
    vi.spyOn(test.attempts, "reserveAndConsume")
      .mockImplementationOnce(async () => {
        test.attempts.rows.set(identity.approvalId, attempt)
        return { kind: "reserved", attempt, artifactHash: hash, reviewedCoverLetter: "Approved text" }
      })
      .mockImplementationOnce(async (_identity, authorize, reviewed) => {
        expect(reviewed).toEqual({ reviewedSubmissionReady: true, completedFillBinding: binding })
        await expect(authorize({} as PoolClient, "replay")).resolves.toEqual({ kind: "fenced" })
        return { kind: "replay", attempt: test.attempts.rows.get(identity.approvalId)!, artifactHash: hash }
      })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "submitted" })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "replayed", confirmationId: "reviewed-confirmation" })
    expect(test.submitReviewed).toHaveBeenCalledOnce(); expect(test.submit).not.toHaveBeenCalled()
    expect(test.approvals.inspectSubmissionInTransaction).not.toHaveBeenCalled()
  })
  it.each([
    { binding: {} as CompletedFillSubmitReservationBinding, reviewedProvider: true, error: "submission_scope_mismatch" },
    { binding: createCompletedFillSubmitReservationBinding({ ...scope, approvalId: "different" }), reviewedProvider: true, error: "submission_scope_mismatch" },
    { binding, reviewedProvider: false, error: "reviewed_submission_adapter_unavailable" },
  ])("rejects invalid private configuration before reservation %#", async row => {
    const test = harness({ reviewedProvider: row.reviewedProvider, completedFillBinding: row.binding })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: row.error })
    expect(test.attempts.reviewedOptions).toEqual([]); expect(test.submit).not.toHaveBeenCalled()
  })
  it("rejects attempts to supply a private capability in the tool payload", async () => {
    const test = harness({ reviewedProvider: true })
    await expect(test.tool.execute(context(), input({ completedFillBinding: binding }))).resolves.toMatchObject({ status: "failed", errorCode: "invalid_input" })
    expect(test.attempts.reviewedOptions).toEqual([])
  })
  it("does not send if a private reserved result omits the reviewed material", async () => {
    const test = harness({ reviewedProvider: true, completedFillBinding: binding }), hash = test.base.hash.slice("sha256:".length), now = new Date()
    const attempt: SubmissionAttempt = { id: "attempt-a", userId, jobId, receiptId: identity.approvalId, constraintHash,
      artifactHash: hash, state: "reserved", responseRef: null, errorCode: null, createdAt: now, updatedAt: now }
    vi.spyOn(test.attempts, "reserveAndConsume").mockImplementationOnce(async () => {
      test.attempts.rows.set(identity.approvalId, attempt); return { kind: "reserved", attempt, artifactHash: hash }
    })
    await expect(test.tool.execute(context(), input())).resolves.toMatchObject({ status: "failed", errorCode: "reviewed_submission_adapter_unavailable" })
    expect(test.submit).not.toHaveBeenCalled(); expect(test.submitReviewed).not.toHaveBeenCalled()
  })
})
