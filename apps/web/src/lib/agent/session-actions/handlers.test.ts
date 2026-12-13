import { beforeEach, describe, expect, it, vi } from "vitest"
import { hashApprovalNonce, hashApprovalScope } from "@jobcopilot/agent-protocol"
import { hashAgentReceiptValue } from "@jobcopilot/shared"
import { protocolScope, type ApprovalScopeInput } from "../approval/types"

vi.mock("@/lib/api-helpers", () => ({
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
  ok: (value: unknown, status = 200) => Response.json(value, { status }),
}))

const mocks = vi.hoisted(() => ({
  applicationFillTaskGraphEnabled: vi.fn(),
  assertActiveAccount: vi.fn(),
  assertUnattendedApplyEnabled: vi.fn(),
  validateAutoApplyUrl: vi.fn(),
  assertJobPreflight: vi.fn(),
  loadUserAiConfig: vi.fn(),
  isFeatureAllowed: vi.fn(),
  resolveAiAccess: vi.fn(),
  tailorResumeForAgent: vi.fn(),
  applicationTaskFindFirst: vi.fn(),
  jobFindFirst: vi.fn(),
  transaction: vi.fn(),
  confirmTailoredResumeSourceWrite: vi.fn(),
  eventCreate: vi.fn(),
  updateAgentSession: vi.fn(),
  approvalFindFirst: vi.fn(),
  queueApplicationFill: vi.fn(),
  confirmSubmissionNotReceived: vi.fn(),
}))

vi.mock("@/lib/db", () => ({
  db: {
    applicationTask: { findFirst: mocks.applicationTaskFindFirst },
    job: { findFirst: mocks.jobFindFirst },
    agentApproval: { findFirst: mocks.approvalFindFirst },
    agentTranscriptEvent: { create: mocks.eventCreate },
    $transaction: mocks.transaction,
  },
}))
vi.mock("../session/repository", () => ({ updateAgentSession: mocks.updateAgentSession }))
vi.mock("@/lib/model-router", () => ({ loadUserAiConfig: mocks.loadUserAiConfig }))
vi.mock("@/lib/entitlements", () => ({ isFeatureAllowed: mocks.isFeatureAllowed, resolveAiAccess: mocks.resolveAiAccess }))
vi.mock("@/lib/agent/resume-tailoring", () => ({ tailorResumeForAgent: mocks.tailorResumeForAgent }))
vi.mock("./confirm-tailored-resume", () => ({ confirmTailoredResumeSourceWrite: mocks.confirmTailoredResumeSourceWrite }))

vi.mock("@/lib/auto-apply", () => ({
  applicationFillTaskGraphEnabled: mocks.applicationFillTaskGraphEnabled,
  queueApplicationFill: mocks.queueApplicationFill,
}))
vi.mock("@/lib/auto-apply-guards", () => ({
  assertActiveAccount: mocks.assertActiveAccount,
  assertUnattendedApplyEnabled: mocks.assertUnattendedApplyEnabled,
  validateAutoApplyUrl: mocks.validateAutoApplyUrl,
  assertJobPreflight: mocks.assertJobPreflight,
}))
vi.mock("../control-plane/commands/application-submission-recovery-command", () => ({
  confirmSubmissionNotReceived: mocks.confirmSubmissionNotReceived,
}))

import { handleConfirmSubmissionNotReceivedAction, handleRetryApplicationFillAction, handleConfirmedTailoredResume, validateReceiptForApproval } from "./handlers"

describe("session action handlers", () => {
  beforeEach(() => {
    mocks.applicationFillTaskGraphEnabled.mockReset().mockReturnValue(false)
    mocks.assertActiveAccount.mockReset().mockResolvedValue(undefined)
    mocks.assertUnattendedApplyEnabled.mockReset().mockResolvedValue(undefined)
    mocks.validateAutoApplyUrl.mockReset().mockReturnValue("https://jobs.example/apply")
    mocks.assertJobPreflight.mockReset().mockResolvedValue(undefined)
    mocks.loadUserAiConfig.mockReset()
    mocks.isFeatureAllowed.mockReset()
    mocks.resolveAiAccess.mockReset()
    mocks.tailorResumeForAgent.mockReset()
    mocks.applicationTaskFindFirst.mockReset()
    mocks.jobFindFirst.mockReset()
    mocks.transaction.mockReset()
    mocks.confirmTailoredResumeSourceWrite.mockReset()
    mocks.eventCreate.mockReset()
    mocks.updateAgentSession.mockReset()
    mocks.queueApplicationFill.mockReset()
    mocks.confirmSubmissionNotReceived.mockReset()
    mocks.approvalFindFirst.mockReset()
  })

  it("routes confirmation through one transaction and emits completion only after a saved result", async () => {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({}))
    mocks.confirmTailoredResumeSourceWrite.mockResolvedValue({
      kind: "ready",
      job: { id: "job_1", company: "Acme", role: "Engineer", url: "https://jobs.example/1", status: "interview" },
      resume: { id: "resume_1", name: "Tailored" },
    })
    mocks.eventCreate.mockResolvedValue({ id: "event_1", sessionId: "session_1", taskId: null, type: "resume_finalized",
      speaker: "Reviewer", title: "Application pack ready", body: "Ready", data: {}, durationMs: null, createdAt: new Date() })
    mocks.updateAgentSession.mockResolvedValue(undefined)

    const response = await handleConfirmedTailoredResume("session_1", "user_1", {
      id: "approval_1", payload: { resumeId: "resume_1", jobId: "job_1" },
    } as Parameters<typeof handleConfirmedTailoredResume>[2])

    expect(response.status).toBe(200)
    expect(mocks.transaction).toHaveBeenCalledOnce()
    expect(mocks.confirmTailoredResumeSourceWrite).toHaveBeenCalledWith(expect.anything(), "user_1", { resumeId: "resume_1", jobId: "job_1" })
    expect(mocks.eventCreate).toHaveBeenCalledOnce()
    expect(mocks.updateAgentSession).toHaveBeenCalledOnce()
  })

  it("preserves missing-material and already-submitted responses without completion side effects", async () => {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({}))
    const approval = { id: "approval_1", payload: { resumeId: "resume_1", jobId: "job_1" } }

    mocks.confirmTailoredResumeSourceWrite.mockResolvedValueOnce({ kind: "missing" })
    const missing = await handleConfirmedTailoredResume("session_1", "user_1", approval as Parameters<typeof handleConfirmedTailoredResume>[2])
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({ error: "The tailored resume or job is no longer available." })

    mocks.confirmTailoredResumeSourceWrite.mockResolvedValueOnce({ kind: "submitted" })
    const submitted = await handleConfirmedTailoredResume("session_1", "user_1", approval as Parameters<typeof handleConfirmedTailoredResume>[2])
    expect(submitted.status).toBe(409)
    await expect(submitted.json()).resolves.toEqual({ error: "This job has already been submitted." })
    expect(mocks.eventCreate).not.toHaveBeenCalled()
    expect(mocks.updateAgentSession).not.toHaveBeenCalled()
  })

  it("preserves the fenced CAS conflict and emits no completion event", async () => {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({}))
    mocks.confirmTailoredResumeSourceWrite.mockResolvedValue({ kind: "changed" })

    const response = await handleConfirmedTailoredResume("session_1", "user_1", {
      id: "approval_1", payload: { resumeId: "resume_1", jobId: "job_1" },
    } as Parameters<typeof handleConfirmedTailoredResume>[2])

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: "The job changed while confirming the final resume." })
    expect(mocks.eventCreate).not.toHaveBeenCalled()
    expect(mocks.updateAgentSession).not.toHaveBeenCalled()
  })

  it("emits no completion side effects when the fenced transaction fails", async () => {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({}))
    mocks.confirmTailoredResumeSourceWrite.mockRejectedValue(new Error("source fence unavailable"))

    await expect(handleConfirmedTailoredResume("session_1", "user_1", {
      id: "approval_1", payload: { resumeId: "resume_1", jobId: "job_1" },
    } as Parameters<typeof handleConfirmedTailoredResume>[2])).rejects.toThrow("source fence unavailable")
    expect(mocks.eventCreate).not.toHaveBeenCalled()
    expect(mocks.updateAgentSession).not.toHaveBeenCalled()
  })
  it("validates canonical submission receipts with the stored hashes and rejects a wrong nonce when answers exist", async () => {
    const nonce = "canonical-submit-nonce"
    const nonceHash = await hashApprovalNonce(nonce)
    const expiresAt = new Date(Date.now() + 60_000)
    const scope: ApprovalScopeInput = {
      userId: "user_1", sessionId: "session_1", turnId: "turn_1", jobId: "job_1", toolCallId: "application-submit:task_1",
      action: "submit_application", resourceHash: "sha256:" + "a".repeat(64), materialHash: "sha256:" + "b".repeat(64),
      answersHash: await hashAgentReceiptValue("answers", { eligible: "yes" }), revision: 4, expiresAt,
    }
    const row = {
      id: "approval_1", ...scope, type: "submit_application", status: "pending", payload: { applicationTaskId: "task_1", jobId: "job_1" },
      nonceHash, scopeHash: await hashApprovalScope(protocolScope(scope, nonceHash)),
      createdAt: new Date(), decidedAt: null, consumedAt: null,
    }
    mocks.approvalFindFirst.mockResolvedValue(row)

    await expect(validateReceiptForApproval({
      id: row.id, type: row.type, payload: row.payload, turnId: scope.turnId, toolCallId: scope.toolCallId, jobId: scope.jobId,
      revision: scope.revision, expiresAt, resourceHash: scope.resourceHash, materialHash: scope.materialHash, answersHash: scope.answersHash,
    }, nonce, scope.userId, scope.sessionId)).resolves.toBeUndefined()

    await expect(validateReceiptForApproval({
      id: row.id, type: row.type, payload: row.payload, turnId: scope.turnId, toolCallId: scope.toolCallId, jobId: scope.jobId,
      revision: scope.revision, expiresAt, resourceHash: scope.resourceHash, materialHash: scope.materialHash, answersHash: scope.answersHash,
    }, "wrong-nonce", scope.userId, scope.sessionId)).rejects.toMatchObject({ code: "approval_nonce_mismatch" })
    expect(mocks.approvalFindFirst).toHaveBeenCalledWith({ where: { id: row.id, userId: scope.userId } })
  })

  it("keeps explicit fill retries unavailable when the feature is disabled", async () => {
    const response = await handleRetryApplicationFillAction("session_1", "user_1", {
      type: "retry_application_fill", applicationTaskId: "task_1", requestId: "retry_12345678",
    })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: "Explicit TaskGraph fill retry is unavailable while the feature is disabled" })
    expect(mocks.applicationTaskFindFirst).not.toHaveBeenCalled()
  })

  it("scopes a retry to the user and session and forwards its idempotency key", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "task_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.queueApplicationFill.mockResolvedValueOnce({ turnId: "turn_fill_1", disposition: "started" })

    const response = await handleRetryApplicationFillAction("session_1", "user_1", {
      type: "retry_application_fill", applicationTaskId: "task_1", requestId: "retry_12345678",
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ turnId: "turn_fill_1", disposition: "started", retried: true })
    expect(mocks.applicationTaskFindFirst).toHaveBeenCalledWith({
      where: { id: "task_1", userId: "user_1", sessionId: "session_1" }, select: { id: true, jobId: true },
    })
    expect(mocks.queueApplicationFill).toHaveBeenCalledWith({
      userId: "user_1", jobId: "job_1", applyUrl: "https://jobs.example/apply", applicationTaskId: "task_1",
      sessionId: "session_1", retry: true, retryId: "retry_12345678",
    })
  })

  it("forwards the explicit attestation to the transactional recovery command", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "task_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.confirmSubmissionNotReceived.mockResolvedValueOnce({ inputId: "input_1", turnId: "turn_new", sequence: "8", disposition: "started" })
    const action = { type: "confirm_submission_not_received" as const, applicationTaskId: "task_1", requestId: "confirm_12345678", confirmedNotReceived: true as const }

    const response = await handleConfirmSubmissionNotReceivedAction("session_1", "user_1", action)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ inputId: "input_1", turnId: "turn_new", disposition: "started", recovered: true })
    expect(mocks.confirmSubmissionNotReceived).toHaveBeenCalledWith(expect.anything(), { ...action, sessionId: "session_1", userId: "user_1" })
    expect(mocks.assertActiveAccount).toHaveBeenCalledWith("user_1")
    expect(mocks.assertUnattendedApplyEnabled).toHaveBeenCalledWith("user_1")
    expect(mocks.validateAutoApplyUrl).toHaveBeenCalledWith("https://jobs.example/apply")
    expect(mocks.assertJobPreflight).toHaveBeenCalledWith({ userId: "user_1", jobId: "job_1" })
  })

  it("returns a conflict when the old submission cannot be proven safe to cancel", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "task_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.confirmSubmissionNotReceived.mockRejectedValueOnce(Object.assign(new Error("The prior submit job or Redis lock is not safely terminal"), { status: 409 }))

    const response = await handleConfirmSubmissionNotReceivedAction("session_1", "user_1", {
      type: "confirm_submission_not_received", applicationTaskId: "task_1", requestId: "confirm_12345678", confirmedNotReceived: true,
    })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: "The prior submit job or Redis lock is not safely terminal" })
  })

  it("keeps submission recovery unavailable when TaskGraph fill is disabled", async () => {
    const response = await handleConfirmSubmissionNotReceivedAction("session_1", "user_1", {
      type: "confirm_submission_not_received", applicationTaskId: "task_1", requestId: "confirm_12345678", confirmedNotReceived: true,
    })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: "Submission recovery is unavailable while TaskGraph fill is disabled" })
    expect(mocks.confirmSubmissionNotReceived).not.toHaveBeenCalled()
  })

  it.each([
    ["active-account", () => mocks.assertActiveAccount.mockRejectedValueOnce(new Error("inactive"))],
    ["entitlement/runtime", () => mocks.assertUnattendedApplyEnabled.mockRejectedValueOnce(new Error("disabled"))],
    ["direct ATS URL", () => mocks.validateAutoApplyUrl.mockImplementationOnce(() => { throw new Error("unsupported URL") })],
    ["Job preflight", () => mocks.assertJobPreflight.mockRejectedValueOnce(new Error("job blocked"))],
  ] as const)("rejects recovery when %s preflight fails", async (_label, failPreflight) => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "task_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    failPreflight()

    const response = await handleConfirmSubmissionNotReceivedAction("session_1", "user_1", {
      type: "confirm_submission_not_received", applicationTaskId: "task_1", requestId: "confirm_12345678", confirmedNotReceived: true,
    })

    expect(response.status).toBe(409)
    expect(mocks.confirmSubmissionNotReceived).not.toHaveBeenCalled()
  })
})
