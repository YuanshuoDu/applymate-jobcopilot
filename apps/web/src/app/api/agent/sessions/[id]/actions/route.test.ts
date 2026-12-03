import { beforeEach, describe, expect, it, vi } from "vitest"
import { hashApprovalNonce } from "@jobcopilot/agent-protocol"
import { OriginalFillCompletionAdmissionError, SUBMIT_NOT_READY } from "@/lib/auto-apply-submit-transaction"
import { POST } from "./route"

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  sessionFindFirst: vi.fn(),
  sessionUpdate: vi.fn(),
  sessionUpdateMany: vi.fn(),
  approvalFindFirst: vi.fn(),
  approvalUpdateMany: vi.fn(),
  approvalCreate: vi.fn(),
  agentTurnUpdate: vi.fn(),
  agentTurnFindFirst: vi.fn(),
  agentTurnUpdateMany: vi.fn(),
  transaction: vi.fn(),
  queryRaw: vi.fn(),
  resolveLegacyApproval: vi.fn(),
  resolveWorkbenchApprovalAtRevision: vi.fn(),
  verifyWorkbenchSubmitReplay: vi.fn(),
  validateLegacyReceipt: vi.fn(),
  validatePendingApprovalReceipt: vi.fn(),
  consumeLegacyReceipt: vi.fn(),
  issueLegacyReceipt: vi.fn(),
  clientReceipt: vi.fn(),
  ensureV2Turn: vi.fn(),
  automationFindFirst: vi.fn(),
  automationCreate: vi.fn(),
  automationUpdate: vi.fn(),
  transcriptCreate: vi.fn(),
  resumeFindFirst: vi.fn(),
  jobFindFirst: vi.fn(),
  jobUpdate: vi.fn(),
  applicationTaskUpdateMany: vi.fn(),
  applicationTaskFindFirst: vi.fn(),
  agentOutboxFindUnique: vi.fn(),
  applicationTaskEventCreate: vi.fn(),
  queueApplicationFill: vi.fn(),
  confirmSubmissionNotReceived: vi.fn(),
  applicationFillTaskGraphEnabled: vi.fn(),
  queueAutonomousApplication: vi.fn(),
  tailorResumeForAgent: vi.fn(),
  loadUserAiConfig: vi.fn(),
  enqueueApplyTask: vi.fn(),
  isFeatureAllowed: vi.fn(),
  resolveAiAccess: vi.fn(),
}))

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (val: unknown) => val instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: mocks.transaction,
    agentSession: { findFirst: mocks.sessionFindFirst, update: mocks.sessionUpdate, updateMany: mocks.sessionUpdateMany },
    agentApproval: { findFirst: mocks.approvalFindFirst, updateMany: mocks.approvalUpdateMany, create: mocks.approvalCreate },
    agentTurn: { update: mocks.agentTurnUpdate, findFirst: mocks.agentTurnFindFirst, updateMany: mocks.agentTurnUpdateMany },
    agentAutomation: {
      findFirst: mocks.automationFindFirst,
      create: mocks.automationCreate,
      update: mocks.automationUpdate,
    },
    agentTranscriptEvent: { create: mocks.transcriptCreate },
    resume: { findFirst: mocks.resumeFindFirst },
    job: { findFirst: mocks.jobFindFirst, update: mocks.jobUpdate },
    applicationTask: { findFirst: mocks.applicationTaskFindFirst, updateMany: mocks.applicationTaskUpdateMany },
    applicationTaskEvent: { create: mocks.applicationTaskEventCreate },
  },
}))

vi.mock("@/lib/model-router", () => ({ loadUserAiConfig: mocks.loadUserAiConfig }))
vi.mock("@/lib/entitlements", () => ({ isFeatureAllowed: mocks.isFeatureAllowed, resolveAiAccess: mocks.resolveAiAccess }))
vi.mock("@/lib/agent/resume-tailoring", () => ({ tailorResumeForAgent: mocks.tailorResumeForAgent }))
vi.mock("@/lib/auto-apply", () => ({
  applicationFillTaskGraphEnabled: mocks.applicationFillTaskGraphEnabled,
  queueApplicationFill: mocks.queueApplicationFill,
  queueAutonomousApplication: mocks.queueAutonomousApplication,
}))
vi.mock("@/lib/auto-apply-guards", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auto-apply-guards")>(),
  assertActiveAccount: vi.fn(),
  assertUnattendedApplyEnabled: vi.fn(),
  validateAutoApplyUrl: (url: string) => url,
  assertJobPreflight: vi.fn(),
}))
vi.mock("@/lib/agent/control-plane/commands/application-submission-recovery-command", () => ({
  confirmSubmissionNotReceived: mocks.confirmSubmissionNotReceived,
}))
vi.mock("@/lib/apply-queue-client", () => ({ enqueueApplyTask: mocks.enqueueApplyTask }))
vi.mock("@/lib/agent/approval/legacy-receipt", () => ({
  clientReceipt: mocks.clientReceipt,
  consumeLegacyReceipt: mocks.consumeLegacyReceipt,
  issueLegacyReceipt: mocks.issueLegacyReceipt,
  resolveLegacyApproval: mocks.resolveLegacyApproval,
  resolveWorkbenchApprovalAtRevision: mocks.resolveWorkbenchApprovalAtRevision,
  validateLegacyReceipt: mocks.validateLegacyReceipt,
}))
vi.mock("@/lib/agent/approval/decision", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/agent/approval/decision")>()),
  verifyWorkbenchSubmitReplay: mocks.verifyWorkbenchSubmitReplay,
}))
vi.mock("@/lib/agent/approval/store", () => ({
  validatePendingApprovalReceipt: mocks.validatePendingApprovalReceipt,
}))
vi.mock("@/lib/agent/session/v2-turn", () => ({ ensureV2Turn: mocks.ensureV2Turn }))
vi.mock("@/lib/agent/policy/legacy", () => ({ requireLegacyPolicy: vi.fn() }))

function postRequest(body: unknown) {
  return new Request("http://localhost/api/agent/sessions/session_1/actions", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

function approvalRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "approval_1",
    type: "apply_jobs",
    payload: { applicationTaskId: "task_1", jobId: "job_1" },
    turnId: "turn_1",
    toolCallId: "call_1",
    jobId: "job_1",
    revision: 0,
    expiresAt: new Date(Date.now() + 60_000),
    resourceHash: "a".repeat(64),
    materialHash: "b".repeat(64),
    answersHash: "c".repeat(64),
    ...overrides,
  }
}

function canonicalResolution(decision: "approved" | "rejected", disposition: "resolved" | "duplicate" = "resolved") {
  return {
    disposition: "canonical_wait",
    decision,
    result: {
      waitKind: "approval",
      waitId: "approval_1",
      itemId: "agent-wait:approval:approval_1",
      turnId: "turn_1",
      toolCallId: "call_1",
      disposition,
      status: decision,
      nextTurnRevision: 1,
      sequence: "9",
    },
  }
}

const ctx = { params: Promise.resolve({ id: "session_1" }) }

async function callPost(request: unknown, context: unknown) {
  return POST(request as never, context as never)
}
let turnStatus = "waiting_for_approval"
let applicationTaskStatus = "waiting_for_authorization"

describe("agent session actions API", () => {
  beforeEach(() => {
    mocks.requireAuth.mockReset()
    mocks.sessionFindFirst.mockReset()
    mocks.sessionUpdate.mockReset()
    mocks.sessionUpdateMany.mockReset().mockResolvedValue({ count: 1 })
    mocks.approvalFindFirst.mockReset()
    mocks.approvalUpdateMany.mockReset()
    mocks.approvalCreate.mockReset()
    mocks.agentTurnUpdate.mockReset()
    mocks.agentTurnFindFirst.mockReset()
    mocks.agentTurnUpdateMany.mockReset()
    mocks.transaction.mockReset()
    mocks.queryRaw.mockReset()
    mocks.resolveLegacyApproval.mockReset()
    mocks.resolveWorkbenchApprovalAtRevision.mockReset()
    mocks.verifyWorkbenchSubmitReplay.mockReset().mockResolvedValue(false)
    mocks.validateLegacyReceipt.mockReset()
    mocks.validatePendingApprovalReceipt.mockReset().mockResolvedValue({})
    mocks.consumeLegacyReceipt.mockReset()
    mocks.issueLegacyReceipt.mockReset()
    mocks.clientReceipt.mockReset()
    mocks.ensureV2Turn.mockReset()
    mocks.automationFindFirst.mockReset()
    mocks.automationCreate.mockReset()
    mocks.automationUpdate.mockReset()
    mocks.transcriptCreate.mockReset()
    mocks.resumeFindFirst.mockReset()
    mocks.jobFindFirst.mockReset()
    mocks.jobUpdate.mockReset()
    mocks.applicationTaskUpdateMany.mockReset()
    mocks.applicationTaskFindFirst.mockReset().mockResolvedValue(null)
    mocks.agentOutboxFindUnique.mockReset().mockResolvedValue(null)
    mocks.applicationTaskEventCreate.mockReset()
    mocks.queueApplicationFill.mockReset()
    mocks.confirmSubmissionNotReceived.mockReset()
    mocks.applicationFillTaskGraphEnabled.mockReset().mockReturnValue(false)
    mocks.queueAutonomousApplication.mockReset()
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.sessionFindFirst.mockResolvedValue({ id: "session_1" })
    turnStatus = "waiting_for_approval"
    mocks.queryRaw.mockImplementation(async (query: TemplateStringsArray | { strings: readonly string[] }) => (
      "strings" in query ? query.strings : query).join(" ").includes("pg_current_xact_id")
      ? [{ transaction_id: "42" }] : [{ id: "session_1" }])
    mocks.agentTurnFindFirst.mockImplementation(async () => ({ id: "turn_1", status: turnStatus }))
    applicationTaskStatus = "waiting_for_authorization"
    mocks.applicationTaskUpdateMany.mockImplementation(async (args: { where: { status?: string }; data: { status: string } }) => {
      if (args.where.status && args.where.status !== applicationTaskStatus) return { count: 0 }
      applicationTaskStatus = args.data.status
      return { count: 1 }
    })
    mocks.applicationTaskEventCreate.mockResolvedValue({})
    mocks.agentTurnUpdateMany.mockImplementation(async (args: { where: { status: { in: string[] } }; data: { status: string } }) => {
      if (!args.where.status.in.includes(turnStatus)) return { count: 0 }
      turnStatus = args.data.status
      return { count: 1 }
    })
    mocks.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({
      $queryRaw: mocks.queryRaw,
      agentTurn: { findFirst: mocks.agentTurnFindFirst, updateMany: mocks.agentTurnUpdateMany },
      agentOutbox: { findUnique: mocks.agentOutboxFindUnique },
      applicationTask: { updateMany: mocks.applicationTaskUpdateMany },
    }))
    mocks.sessionUpdate.mockResolvedValue({})
    mocks.approvalFindFirst.mockResolvedValue(approvalRecord())
    mocks.approvalUpdateMany.mockResolvedValue({ count: 1 })
    mocks.approvalCreate.mockResolvedValue({ id: 'approval_review', type: 'confirm_tailored_resume', title: 'Confirm tailored resume', body: 'Review it', impact: {}, payload: {}, status: 'pending' })
    mocks.agentTurnUpdate.mockResolvedValue({})
    mocks.resolveLegacyApproval.mockResolvedValue(undefined)
    mocks.resolveWorkbenchApprovalAtRevision.mockResolvedValue(canonicalResolution("approved"))
    mocks.validateLegacyReceipt.mockResolvedValue({})
    mocks.consumeLegacyReceipt.mockResolvedValue({ approvalId: "approval_1", reservationId: null, consumedAt: new Date() })
    mocks.issueLegacyReceipt.mockResolvedValue({
      approval: { id: "approval_review", type: "confirm_tailored_resume", title: "Final resume review", body: "Review it" },
      nonce: "nonce_1",
    })
    mocks.clientReceipt.mockImplementation((result: { approval: object; nonce: string }) => ({ ...result.approval, receiptNonce: result.nonce }))
    mocks.ensureV2Turn.mockResolvedValue({ sessionId: "session_1", turnId: "turn_1", revision: 0 })
    mocks.loadUserAiConfig.mockResolvedValue({ provider: 'openai', model: 'test' })
    mocks.tailorResumeForAgent.mockResolvedValue({ id: 'resume_tailored', name: 'Tailored for N26', jobId: 'job_1', company: 'N26', role: 'Backend Engineer', reused: false })
    mocks.enqueueApplyTask.mockResolvedValue('apply_task_1')
    mocks.queueApplicationFill.mockResolvedValue({ taskId: "fill_task_1" })
    mocks.queueAutonomousApplication.mockResolvedValue({ taskId: "submit_task_1" })
    mocks.isFeatureAllowed.mockReset()
    mocks.resolveAiAccess.mockReset()
    mocks.isFeatureAllowed.mockResolvedValue(true)
    mocks.resolveAiAccess.mockResolvedValue('allowed')
    mocks.automationFindFirst.mockResolvedValue(null)
    mocks.transcriptCreate.mockResolvedValue({
      id: "event_1",
      sessionId: "session_1",
      taskId: null,
      type: "approval_response",
      speaker: "You",
      title: "Approved",
      body: "Approved application submission",
      data: { decision: "approved" },
      durationMs: null,
      createdAt: new Date("2026-06-18T10:00:00Z"),
    })
  })

  it("returns the bound Turn for a replayed approval response after the approval is consumed", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.approvalFindFirst.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(approvalRecord({ type: "review_application", payload: { applicationTaskId: "task_1", jobId: "job_1" } }))
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ fillTurnId: "turn_fill_1" })

    const post = callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)
    const res = await post

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ turnId: "turn_fill_1", taskId: "turn_fill_1", duplicate: true })
    expect(mocks.resolveLegacyApproval).not.toHaveBeenCalled()
    expect(mocks.queueApplicationFill).not.toHaveBeenCalled()
  })

  it("allows only an authenticated, scoped explicit fill retry with a stable request ID", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "task_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.lever.co/acme/123" })
    mocks.queueApplicationFill.mockResolvedValueOnce({ taskId: "turn_fill_2", turnId: "turn_fill_2", disposition: "started" })

    const res = await callPost(postRequest({
      type: "retry_application_fill", applicationTaskId: "task_1", requestId: "retry_req_12345678",
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ turnId: "turn_fill_2", retried: true })
    expect(mocks.queueApplicationFill).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user_1", jobId: "job_1", applicationTaskId: "task_1", sessionId: "session_1", retry: true, retryId: "retry_req_12345678",
    }))
  })

  it("creates an automation from a transcript draft action", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      id: "automation_approval",
      type: "automation_mutation",
      payload: { draft: { name: "Weekday Berlin SWE Scout" } },
    }))
    mocks.automationCreate.mockResolvedValueOnce({
      id: "automation_1",
      name: "Weekday Berlin SWE Scout",
    })
    mocks.transcriptCreate.mockResolvedValueOnce({
      id: "event_2",
      sessionId: "session_1",
      taskId: null,
      type: "automation_created",
      speaker: "Orchestrator",
      title: "Automation created",
      body: "Created automation: Weekday Berlin SWE Scout",
      data: { automationId: "automation_1" },
      durationMs: null,
      createdAt: new Date("2026-06-18T10:05:00Z"),
    })

    const res = await callPost(postRequest({
      type: "create_automation",
      approvalId: "automation_approval",
      receiptNonce: "nonce_1",
      draft: {
        name: "  Weekday Berlin SWE Scout  ",
        triggerType: "weekdays",
        cron: "0 9 * * 1-5",
        timezone: "Europe/Berlin",
        targetRoles: [" Software Engineer "],
        targetLocations: [" Berlin "],
        minScore: 85,
        dailyCap: 8,
        requireApproval: true,
        autoApply: true,
      },
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      event: {
        id: "event_2",
        type: "automation_created",
        createdAt: "2026-06-18T10:05:00.000Z",
      },
      automation: {
        id: "automation_1",
        name: "Weekday Berlin SWE Scout",
      },
    })
    expect(mocks.automationCreate).toHaveBeenCalledWith({
      data: {
        userId: "user_1",
        name: "Weekday Berlin SWE Scout",
        enabled: true,
        triggerType: "weekdays",
        cron: "0 9 * * 1-5",
        timezone: "Europe/Berlin",
        targetRoles: ["Software Engineer"],
        targetLocations: ["Berlin"],
        minScore: 85,
        dailyCap: 8,
        requireApproval: true,
        autoApply: true,
        createdBy: "agent",
        nextRunAt: expect.any(Date),
      },
    })
    expect(mocks.transcriptCreate).toHaveBeenCalledWith({
      data: {
        sessionId: "session_1",
        taskId: null,
        type: "automation_created",
        speaker: "Orchestrator",
        title: "Automation created",
        body: "Created automation: Weekday Berlin SWE Scout",
        data: {
          automationId: "automation_1",
          draft: {
            autoApply: true,
            cron: "0 9 * * 1-5",
            dailyCap: 8,
            minScore: 85,
            name: "Weekday Berlin SWE Scout",
            requireApproval: true,
            targetLocations: ["Berlin"],
            targetRoles: ["Software Engineer"],
            timezone: "Europe/Berlin",
            triggerType: "weekdays",
          },
          mode: "created_new",
        },
        durationMs: null,
      },
    })
  })

  it("updates an existing same-name automation from a transcript draft action", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      id: "automation_approval",
      type: "automation_mutation",
      payload: { draft: { name: "Weekday Berlin SWE Scout" } },
    }))
    mocks.automationFindFirst.mockResolvedValueOnce({ id: "automation_1" })
    mocks.automationUpdate.mockResolvedValueOnce({
      id: "automation_1",
      name: "Weekday Berlin SWE Scout",
    })
    mocks.transcriptCreate.mockResolvedValueOnce({
      id: "event_3",
      sessionId: "session_1",
      taskId: null,
      type: "automation_updated",
      speaker: "Orchestrator",
      title: "Automation updated",
      body: "Updated automation: Weekday Berlin SWE Scout",
      data: { automationId: "automation_1", mode: "updated_existing" },
      durationMs: null,
      createdAt: new Date("2026-06-18T10:06:00Z"),
    })

    const res = await callPost(postRequest({
      type: "create_automation",
      approvalId: "automation_approval",
      receiptNonce: "nonce_1",
      draft: {
        name: "Weekday Berlin SWE Scout",
        triggerType: "daily",
        cron: "0 8 * * *",
        timezone: "Europe/Berlin",
        targetRoles: ["SWE"],
        targetLocations: ["Berlin"],
        minScore: 90,
        dailyCap: 4,
        requireApproval: true,
        autoApply: false,
      },
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      event: { type: "automation_updated" },
      automation: { id: "automation_1" },
    })
    expect(mocks.automationCreate).not.toHaveBeenCalled()
    expect(mocks.automationUpdate).toHaveBeenCalledWith({
      where: { id: "automation_1" },
      data: expect.objectContaining({
        userId: "user_1",
        name: "Weekday Berlin SWE Scout",
        triggerType: "daily",
        minScore: 90,
        dailyCap: 4,
        createdBy: "agent",
      }),
    })
    expect(mocks.transcriptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "automation_updated",
        title: "Automation updated",
        body: "Updated automation: Weekday Berlin SWE Scout",
        data: expect.objectContaining({
          automationId: "automation_1",
          mode: "updated_existing",
        }),
      }),
    })
  })

  it("records an approval response and updates the approval when approvalId is provided", async () => {

    const res = await callPost(postRequest({
      type: "approval_response",
      approvalId: "approval_1",
      decision: "approved",
      receiptNonce: "nonce_1",
      body: "Approved application submission",
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      event: {
        id: "event_1",
        type: "approval_response",
        createdAt: "2026-06-18T10:00:00.000Z",
      },
    })
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1" },
      select: { id: true },
    })
    expect(mocks.resolveLegacyApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approval: expect.objectContaining({ id: "approval_1" }),
      decision: "approved",
    }), expect.objectContaining({ beforeResolve: expect.any(Function) }))
    expect(mocks.consumeLegacyReceipt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approvalId: "approval_1",
      nonce: "nonce_1",
    }))
    expect(mocks.transcriptCreate).toHaveBeenCalledWith({
      data: {
        sessionId: "session_1",
        taskId: null,
        type: "approval_response",
        speaker: "You",
        title: "Approved",
        body: "Approved application submission",
        data: {
          approvalId: "approval_1",
          decision: "approved",
        },
        durationMs: null,
      },
    })
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({
      where: { id: "session_1" },
      data: {
        status: "completed",
        completedAt: expect.any(Date),
      },
    })
  })

  it("forwards the nonce and exact reviewed source only for an approved review application", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "review_application" }))
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))

    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
      reviewedSourceTurnId: "source_turn_1",
    }) as never, ctx)

    expect(response.status).toBe(202)
    expect(mocks.resolveLegacyApproval).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      decision: "approved", receiptNonce: "nonce_1", requestedSourceTurnId: "source_turn_1",
    }), expect.objectContaining({ beforeResolve: expect.any(Function) }))
  })

  it("rejects an explicit reviewed source selector on an unrelated approval", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application" }))

    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
      reviewedSourceTurnId: "source_turn_1",
    }) as never, ctx)

    expect(response.status).toBe(400)
    expect(mocks.resolveLegacyApproval).not.toHaveBeenCalled()
  })

  it("forwards a nonce for a marked review approval without inventing a source selector", async () => {
    const approvalId = "reviewed-application-review:turn_1"
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ id: approvalId, type: "review_application", turnId: "turn_1" }))
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))

    await callPost(postRequest({
      type: "approval_response", approvalId, decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(mocks.resolveLegacyApproval).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ beforeResolve: expect.any(Function) }))
    const input = mocks.resolveLegacyApproval.mock.calls[0]?.[1]
    expect(input).toHaveProperty("receiptNonce", "nonce_1")
    expect(input?.requestedSourceTurnId).toBeUndefined()
  })

  it("leaves non-review approval resolve options unchanged", async () => {
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))

    await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(mocks.resolveLegacyApproval).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ beforeResolve: expect.any(Function) }))
    const options = mocks.resolveLegacyApproval.mock.calls[0]?.[2]
    expect(options).not.toHaveProperty("receiptNonce")
    expect(options).not.toHaveProperty("requestedSourceTurnId")
  })

  it.each([
    ["approved", "approved"],
    ["rejected", "rejected"],
  ] as const)("returns a 202 canonical %s disposition without legacy side effects", async (decision, expectedDisposition) => {
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution(decision))

    const res = await callPost(postRequest({
      type: "approval_response",
      approvalId: "approval_1",
      decision,
      ...(decision === "approved" ? { receiptNonce: "nonce_1" } : {}),
    }) as never, ctx)

    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual({ disposition: expectedDisposition, duplicate: false })
    expect(mocks.resolveLegacyApproval).toHaveBeenCalledTimes(1)
    expect(mocks.agentTurnUpdate).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
    expect(mocks.sessionUpdate).not.toHaveBeenCalled()
    expect(mocks.tailorResumeForAgent).not.toHaveBeenCalled()
    expect(mocks.enqueueApplyTask).not.toHaveBeenCalled()
  })

  it("queues an approved canonical submission after validating its scoped receipt", async () => {
    const payload = { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null }
    const expiresAt = new Date("2026-06-18T10:15:00.000Z")
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application", payload, expiresAt }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.resolveLegacyApproval.mockImplementationOnce(async (_db, _input, options) => {
      await options?.beforeResolve?.()
      return canonicalResolution("approved")
    })
    mocks.transcriptCreate.mockResolvedValueOnce({
      id: "event_queued", sessionId: "session_1", taskId: null, type: "application_queued", speaker: "Executor",
      title: "Submission queued", body: "Your approved application was queued for background execution.",
      data: { taskId: "submit_task_1", jobId: "job_1" }, durationMs: null,
      createdAt: new Date("2026-06-18T10:01:00.000Z"),
    })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      event: { id: "event_queued", type: "application_queued", title: "Submission queued" },
    })
    expect(mocks.validatePendingApprovalReceipt).toHaveBeenCalledWith(expect.anything(), "approval_1", expect.objectContaining({
      userId: "user_1", sessionId: "session_1", turnId: "turn_1", toolCallId: "call_1",
      jobId: "job_1", action: "submit_application", nonce: "nonce_1", revision: 0, expiresAt,
      resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: "c".repeat(64),
    }))
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledTimes(1)
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledWith({
      userId: "user_1", jobId: "job_1", applyUrl: "https://jobs.example/apply", applicationTaskId: "task_1",
      approvalId: "approval_1", receiptNonce: "nonce_1", sessionId: "session_1",
    })
    expect(mocks.transcriptCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "application_queued", title: "Submission queued" }),
    }))
    expect(mocks.sessionUpdateMany).toHaveBeenCalledWith({ where: { id: "session_1", userId: "user_1", status: { notIn: ["aborted", "archived"] } }, data: { status: "running", completedAt: null } })
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
  })

  it("returns the persisted intent after its approval was consumed without replaying approval side effects", async () => {
    const payload = { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null }
    const nonceHash = await hashApprovalNonce("nonce_1")
    mocks.approvalFindFirst.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(approvalRecord({ type: "submit_application", status: "consumed", payload, nonceHash }))
    mocks.queueAutonomousApplication.mockResolvedValueOnce({ taskId: "apply-submit-original" })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ queued: true, taskId: "apply-submit-original", duplicate: true })
    expect(mocks.approvalFindFirst).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { id: "approval_1", sessionId: "session_1", userId: "user_1", status: { in: ["approved", "consumed"] }, type: "submit_application" },
    }))
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledTimes(1)
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledWith({
      userId: "user_1", jobId: "job_1", applyUrl: null, applicationTaskId: "task_1",
      approvalId: "approval_1", receiptNonce: "nonce_1", sessionId: "session_1", replayOnly: true,
    })
    expect(mocks.resolveLegacyApproval).not.toHaveBeenCalled()
    expect(mocks.validatePendingApprovalReceipt).not.toHaveBeenCalled()
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.approvalUpdateMany).not.toHaveBeenCalled()
    expect(mocks.applicationTaskUpdateMany).not.toHaveBeenCalled()
    expect(mocks.applicationTaskEventCreate).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
    expect(mocks.sessionUpdate).not.toHaveBeenCalled()
  })

  it("does not replay a committed intent when the retry receipt nonce differs", async () => {
    mocks.approvalFindFirst.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(approvalRecord({ type: "submit_application", nonceHash: "0".repeat(64) }))

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(409)
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
    expect(mocks.resolveLegacyApproval).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it.each(["transcript", "session"] as const)("reports queued success when the %s projection fails after queue resolution", async (failedProjection) => {
    const payload = { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null }
    const queuedEvent = {
      id: "event_queued", sessionId: "session_1", taskId: null, type: "application_queued", speaker: "Executor",
      title: "Submission queued", body: "Your approved application was queued for background execution.",
      data: { taskId: "submit_task_1", jobId: "job_1" }, durationMs: null,
      createdAt: new Date("2026-06-18T10:01:00.000Z"),
    }
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application", payload }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.resolveLegacyApproval.mockImplementationOnce(async (_db, _input, options) => {
      await options?.beforeResolve?.()
      return canonicalResolution("approved")
    })
    if (failedProjection === "transcript") {
      mocks.transcriptCreate.mockRejectedValueOnce(new Error("transcript store unavailable"))
    } else {
      mocks.transcriptCreate.mockResolvedValueOnce(queuedEvent)
      mocks.sessionUpdateMany.mockRejectedValueOnce(new Error("session store unavailable"))
    }

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      queued: true,
      taskId: "submit_task_1",
      projectionPending: true,
      event: failedProjection === "transcript" ? null : { id: "event_queued", type: "application_queued" },
    })
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledTimes(1)
    expect(mocks.applicationTaskUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ checkpoint: "queue_retry" }),
    }))
    if (failedProjection === "transcript") expect(mocks.sessionUpdate).not.toHaveBeenCalled()
  })

  it.each([
    { decision: "rejected", status: "waiting_for_user", checkpoint: "review_requested", cancelled: false, eventType: "submission_rejected" },
    { decision: "cancelled", status: "cancelled", checkpoint: "submission_cancelled", cancelled: true, eventType: "submission_cancelled" },
  ] as const)("projects a canonical submission $decision onto its exact fill task", async ({ decision, status, checkpoint, cancelled, eventType }) => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("rejected"))
    mocks.applicationTaskUpdateMany.mockResolvedValueOnce({ count: 1 })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision,
    }) as never, ctx)

    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual({ disposition: "rejected", duplicate: false })
    expect(mocks.applicationTaskUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", jobId: "job_1", sessionId: "session_1",
        fillTurnId: "turn_1", fillTurnSessionId: "session_1", fillTurnUserId: "user_1",
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: {
        status, checkpoint, completedAt: cancelled ? expect.any(Date) : null,
      },
    })
    expect(mocks.applicationTaskEventCreate).toHaveBeenCalledTimes(1)
    expect(mocks.applicationTaskEventCreate).toHaveBeenCalledWith({
      data: {
        taskId: "task_1", type: eventType, actor: "user",
        body: decision === "cancelled" ? "Cancelled the requested action." : "Rejected the requested action.",
      },
    })
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("does not append a canonical submission decision event when the exact fill task no longer matches", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("rejected"))
    mocks.applicationTaskUpdateMany.mockResolvedValueOnce({ count: 0 })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "rejected",
    }) as never, ctx)

    expect(res.status).toBe(202)
    expect(mocks.applicationTaskEventCreate).not.toHaveBeenCalled()
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
  })

  it("does not reopen a submission task when Stop cancels it during queue continuation", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application", taskId: "task_1",
      payload: { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null },
    }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ workerTaskId: null })
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))
    mocks.queueAutonomousApplication.mockImplementationOnce(async () => {
      turnStatus = "interrupted"
      applicationTaskStatus = "cancelled"
      throw new Error("This application is no longer ready for the approved submission step.")
    })

    const res = await callPost(postRequest({
      type: "approval_response",
      approvalId: "approval_1",
      decision: "approved",
      receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(409)
    expect(turnStatus).toBe("interrupted")
    expect(applicationTaskStatus).toBe("cancelled")
    expect(mocks.applicationTaskUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "turn_1",
        fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: null,
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: {
        status: "waiting_for_authorization",
        checkpoint: "queue_retry",
        error: "This application is no longer ready for the approved submission step.",
      },
    })
  })

  it("sets queue_retry for the same approved Fill Turn when its submit handoff fails", async () => {
    const fillTurnId = "fill_turn_1"
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application", taskId: "task_1", turnId: fillTurnId,
      payload: { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null },
    }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ workerTaskId: "worker_fill_1" })
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))
    mocks.queueAutonomousApplication.mockRejectedValueOnce(new Error("submission handoff unavailable"))

    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(response.status).toBe(409)
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledWith(expect.objectContaining({
      approvalId: "approval_1", receiptNonce: "nonce_1", sessionId: "session_1", applicationTaskId: "task_1",
    }))
    expect(mocks.applicationTaskUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId,
        fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: "worker_fill_1",
        status: "waiting_for_authorization", checkpoint: "form_filled",
      },
      data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: "submission handoff unavailable" },
    })
  })

  it("preserves the approved task when an intentional Fill deferral reaches the handler after completion", async () => {
    const fillTurnId = "fill_turn_1", approvalId = `application-fill:task_1:${fillTurnId}`
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      id: approvalId, type: "submit_application", taskId: "task_1", turnId: fillTurnId,
    }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ workerTaskId: null })
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))
    mocks.queueAutonomousApplication.mockImplementationOnce(async () => {
      const deferral = new OriginalFillCompletionAdmissionError("conflict", SUBMIT_NOT_READY)
      turnStatus = "completed"
      mocks.agentOutboxFindUnique.mockResolvedValue({ id: "private-receipt", publishedAt: new Date(), attemptCount: 1 })
      throw deferral
    })

    const response = await callPost(postRequest({
      type: "approval_response", approvalId, decision: "approved", receiptNonce: "nonce_1",
    }), ctx)

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: SUBMIT_NOT_READY })
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledTimes(1)
    expect(turnStatus).toBe("completed")
    expect(applicationTaskStatus).toBe("waiting_for_authorization")
    expect(mocks.agentOutboxFindUnique).not.toHaveBeenCalled()
    expect(mocks.applicationTaskUpdateMany).not.toHaveBeenCalled()
  })

  it("does not mark a successor Fill Turn retryable after an older handoff rejects", async () => {
    const currentAttempt: Record<string, unknown> = {
      id: "task_1", userId: "user_1", sessionId: "session_1", jobId: "job_1", fillTurnId: "fill_turn_1",
      fillTurnSessionId: "session_1", fillTurnUserId: "user_1", workerTaskId: "worker_original",
      status: "waiting_for_authorization", checkpoint: "form_filled",
    }
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application", taskId: "task_1", turnId: "fill_turn_1",
      payload: { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null },
    }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ workerTaskId: "worker_original" })
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))
    mocks.queueAutonomousApplication.mockImplementationOnce(async () => {
      currentAttempt.fillTurnId = "fill_turn_successor"
      currentAttempt.workerTaskId = "worker_successor"
      throw new Error("late submission handoff failure")
    })
    mocks.applicationTaskUpdateMany.mockImplementationOnce(async (args: {
      where: Record<string, unknown>; data: Record<string, unknown>
    }) => {
      if (!Object.entries(args.where).every(([key, value]) => currentAttempt[key] === value)) return { count: 0 }
      Object.assign(currentAttempt, args.data)
      return { count: 1 }
    })

    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(response.status).toBe(409)
    expect(mocks.applicationTaskFindFirst.mock.invocationCallOrder[0]).toBeLessThan(mocks.queueAutonomousApplication.mock.invocationCallOrder[0])
    expect(currentAttempt).toMatchObject({ fillTurnId: "fill_turn_successor", workerTaskId: "worker_successor",
      status: "waiting_for_authorization", checkpoint: "form_filled" })
    expect(mocks.applicationTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ fillTurnId: "fill_turn_1", workerTaskId: "worker_original", checkpoint: "form_filled" }),
    }))
  })

  it("does not capture a retry attempt when the approval task differs from its payload task", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application", taskId: "approval_task_other", turnId: "fill_turn_1",
      payload: { applicationTaskId: "task_1", jobId: "job_1", resumeId: "resume_1", coverLetterId: null },
    }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved"))
    mocks.queueAutonomousApplication.mockRejectedValueOnce(new Error("submission handoff unavailable"))

    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(response.status).toBe(409)
    expect(mocks.applicationTaskFindFirst).not.toHaveBeenCalled()
    expect(mocks.applicationTaskUpdateMany).not.toHaveBeenCalled()
  })

  it("returns a duplicate canonical disposition without replaying the action", async () => {
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved", "duplicate"))

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual({ disposition: "approved", duplicate: true })
    expect(mocks.agentTurnUpdate).not.toHaveBeenCalled()
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("does not queue a duplicate canonical submission", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.resolveLegacyApproval.mockResolvedValueOnce(canonicalResolution("approved", "duplicate"))

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual({ disposition: "approved", duplicate: true })
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
    expect(mocks.jobFindFirst).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("fails closed when another approval wait is active in the same Turn", async () => {
    mocks.resolveLegacyApproval.mockRejectedValueOnce(Object.assign(new Error("Another approval wait is already active for this Turn"), { code: "approval_wait_active" }))

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
    }) as never, ctx)

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: "Another approval wait is already active for this Turn", code: "approval_wait_active" })
    expect(mocks.agentTurnUpdate).not.toHaveBeenCalled()
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
    expect(mocks.sessionUpdate).not.toHaveBeenCalled()
    expect(mocks.enqueueApplyTask).not.toHaveBeenCalled()
  })

  it.each([
    {
      path: "generic approval",
      approvalType: "review_application",
      action: { type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1" },
    },
    {
      path: "automation approval",
      approvalType: "automation_mutation",
      action: {
        type: "create_automation",
        approvalId: "approval_1",
        receiptNonce: "nonce_1",
        draft: { name: "Weekday Berlin SWE Scout" },
      },
    },
  ] as const)("does not resume or consume when Stop wins before the $path continuation", async ({ approvalType, action }) => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: approvalType,
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.resolveLegacyApproval.mockImplementationOnce(async () => {
      turnStatus = "interrupted"
      return { disposition: "legacy_only", decision: "approved" }
    })

    const res = await callPost(postRequest(action) as never, ctx)

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: "Approval turn is no longer active" })
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.agentTurnFindFirst.mock.invocationCallOrder[0])
    expect(mocks.agentTurnUpdateMany).not.toHaveBeenCalled()
    expect(turnStatus).toBe("interrupted")
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.enqueueApplyTask).not.toHaveBeenCalled()
    expect(mocks.automationCreate).not.toHaveBeenCalled()
    expect(mocks.automationUpdate).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
    expect(mocks.sessionUpdate).not.toHaveBeenCalled()
  })

  it("stops before canonical delegation when the scoped receipt is invalid", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.validatePendingApprovalReceipt.mockRejectedValueOnce(new Error("Approval nonce does not match"))
    mocks.resolveLegacyApproval.mockImplementationOnce(async (_db, _input, options) => {
      await options?.beforeResolve?.()
      return canonicalResolution("approved")
    })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "bad_nonce",
    }) as never, ctx)

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: "Approval nonce does not match" })
    expect(mocks.resolveLegacyApproval).toHaveBeenCalledTimes(1)
    expect(mocks.validatePendingApprovalReceipt).toHaveBeenCalledTimes(1)
    expect(mocks.agentTurnUpdate).not.toHaveBeenCalled()
    expect(mocks.consumeLegacyReceipt).not.toHaveBeenCalled()
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("rejects stale approval responses without writing transcript events", async () => {
    mocks.resolveLegacyApproval.mockRejectedValueOnce(new Error("Approval is no longer pending"))

    const res = await callPost(postRequest({
      type: "approval_response",
      approvalId: "approval_1",
      decision: "approved",
      receiptNonce: "nonce_1",
      body: "Approved application submission",
    }) as never, ctx)

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({ error: "Approval is no longer pending" })
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("keeps a started or uncertain review task when a stale decline loses its conditional update", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "review_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.applicationTaskUpdateMany.mockResolvedValueOnce({ count: 0 })

    const res = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "rejected", body: "Declined review",
    }) as never, ctx)

    expect(res.status).toBe(200)
    expect(mocks.applicationTaskUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "task_1",
        userId: "user_1",
        jobId: "job_1",
        OR: [
          { checkpoint: null },
          { checkpoint: { notIn: ["submission_request_started", "submission_uncertain"] } },
        ],
      },
      data: { status: "cancelled", checkpoint: "review_declined", completedAt: expect.any(Date) },
    })
    expect(mocks.applicationTaskEventCreate).not.toHaveBeenCalled()
  })

  it.each(["cancelled", "rejected"] as const)("does not overwrite a sticky submission checkpoint on a late %s response", async decision => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({
      type: "submit_application",
      payload: { applicationTaskId: "task_1", jobId: "job_1" },
    }))
    mocks.applicationTaskUpdateMany.mockResolvedValueOnce({ count: 0 })

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision }) as never, ctx)

    expect(res.status).toBe(200)
    const update = mocks.applicationTaskUpdateMany.mock.calls[0]?.[0]
    expect(update.where.OR).toEqual([
      { checkpoint: null },
      { checkpoint: { notIn: ["submission_request_started", "submission_uncertain"] } },
    ])
    expect(mocks.applicationTaskEventCreate).not.toHaveBeenCalled()
  })

  it('turns approved Writer tailoring into a resume artifact and a separate Reviewer gate', async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: 'tailor_resume', payload: { resumeId: 'resume_1', jobId: 'job_1' } }))
    mocks.transcriptCreate
      .mockResolvedValueOnce({ id: 'event_tailored', sessionId: 'session_1', taskId: null, type: 'resume_tailored', speaker: 'Writer', title: 'Tailored resume ready', body: 'Ready', data: {}, durationMs: null, createdAt: new Date('2026-06-18T10:01:00Z') })
      .mockResolvedValueOnce({ id: 'event_review', sessionId: 'session_1', taskId: null, type: 'approval_request', speaker: 'Reviewer', title: 'Final resume review', body: 'Review it', data: {}, durationMs: null, createdAt: new Date('2026-06-18T10:02:00Z') })

    const res = await callPost(postRequest({ type: 'approval_response', approvalId: 'approval_writer', decision: 'approved', receiptNonce: 'nonce_1' }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ events: [{ type: 'resume_tailored' }, { type: 'approval_request' }] })
    expect(mocks.tailorResumeForAgent).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_1', resumeId: 'resume_1', jobId: 'job_1' }))
    expect(mocks.issueLegacyReceipt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'confirm_tailored_resume', sessionId: 'session_1' }))
    expect(mocks.sessionUpdate).toHaveBeenCalledWith({ where: { id: 'session_1' }, data: { status: 'waiting_for_user', completedAt: null } })
  })

  it('does not tailor a resume when AI credits are disabled', async () => {
    mocks.resolveAiAccess.mockResolvedValueOnce('disabled')
    mocks.tailorResumeForAgent.mockClear()
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: 'tailor_resume', payload: { resumeId: 'resume_1', jobId: 'job_1' } }))

    const res = await callPost(postRequest({ type: 'approval_response', approvalId: 'approval_writer', decision: 'approved', receiptNonce: 'nonce_1' }) as never, ctx)

    expect(res.status).toBe(403)
    expect(mocks.tailorResumeForAgent).not.toHaveBeenCalled()
  })

  it('does not tailor a resume when the tailored-resume entitlement is disabled', async () => {
    mocks.isFeatureAllowed.mockResolvedValueOnce(false)
    mocks.tailorResumeForAgent.mockClear()
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: 'tailor_resume', payload: { resumeId: 'resume_1', jobId: 'job_1' } }))

    const res = await callPost(postRequest({ type: 'approval_response', approvalId: 'approval_writer', decision: 'approved', receiptNonce: 'nonce_1' }) as never, ctx)

    expect(res.status).toBe(403)
    expect(mocks.resolveAiAccess).not.toHaveBeenCalled()
    expect(mocks.tailorResumeForAgent).not.toHaveBeenCalled()
  })

  it('does not tailor a resume when monthly AI credits are exhausted', async () => {
    mocks.isFeatureAllowed.mockResolvedValueOnce(true)
    mocks.resolveAiAccess.mockResolvedValueOnce('exhausted')
    mocks.tailorResumeForAgent.mockClear()
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: 'tailor_resume', payload: { resumeId: 'resume_1', jobId: 'job_1' } }))

    const res = await callPost(postRequest({ type: 'approval_response', approvalId: 'approval_writer', decision: 'approved', receiptNonce: 'nonce_1' }) as never, ctx)

    expect(res.status).toBe(429)
    expect(mocks.tailorResumeForAgent).not.toHaveBeenCalled()
  })

  it('prepares the assisted application only after the Reviewer confirmation binds the final resume', async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: 'confirm_tailored_resume', payload: { resumeId: 'resume_tailored', jobId: 'job_1' } }))
    mocks.resumeFindFirst.mockResolvedValueOnce({ id: 'resume_tailored', name: 'Tailored for N26' })
    mocks.jobFindFirst.mockResolvedValueOnce({ id: 'job_1', company: 'N26', role: 'Backend Engineer', url: 'https://jobs.example/apply', status: 'saved' })
    mocks.jobUpdate.mockResolvedValue({})
    mocks.transcriptCreate.mockResolvedValueOnce({ id: 'event_ready', sessionId: 'session_1', taskId: null, type: 'resume_finalized', speaker: 'Reviewer', title: 'Application pack ready', body: 'Ready', data: {}, durationMs: null, createdAt: new Date('2026-06-18T10:03:00Z') })

    const res = await callPost(postRequest({ type: 'approval_response', approvalId: 'approval_reviewer', decision: 'approved', receiptNonce: 'nonce_1' }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ event: { type: 'resume_finalized', title: 'Application pack ready' } })
    expect(mocks.enqueueApplyTask).not.toHaveBeenCalled()
    expect(mocks.jobUpdate).toHaveBeenCalledWith({ where: { id: 'job_1' }, data: expect.objectContaining({
      finalResumeId: 'resume_tailored', status: 'saved', workflowState: 'ready_to_apply', analysisNote: expect.stringContaining('extension'),
    }) })
  })

  it("rejects unsupported action types", async () => {

    const res = await callPost(postRequest({ type: "unknown" }) as never, ctx)

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: "Unsupported action type" })
  })

  it("routes an explicit uncertain-submission attestation to the safe recovery command", async () => {
    mocks.applicationFillTaskGraphEnabled.mockReturnValue(true)
    mocks.applicationTaskFindFirst.mockResolvedValueOnce({ id: "application_1", jobId: "job_1" })
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.lever.co/acme/123" })
    mocks.confirmSubmissionNotReceived.mockResolvedValueOnce({ inputId: "input_1", turnId: "turn_new", sequence: "10", disposition: "started" })

    const res = await callPost(postRequest({
      type: "confirm_submission_not_received", applicationTaskId: "application_1", requestId: "confirm_12345678", confirmedNotReceived: true,
    }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ turnId: "turn_new", disposition: "started", recovered: true })
    expect(mocks.confirmSubmissionNotReceived).toHaveBeenCalledWith(expect.anything(), {
      type: "confirm_submission_not_received", applicationTaskId: "application_1", requestId: "confirm_12345678",
      confirmedNotReceived: true, sessionId: "session_1", userId: "user_1",
    })
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
  })

  it("returns 404 when the session is not owned by the user", async () => {
    mocks.sessionFindFirst.mockResolvedValueOnce(null)

    const res = await callPost(postRequest({ type: "approval_response", decision: "rejected" }) as never, ctx)

    expect(res.status).toBe(404)
    expect(mocks.transcriptCreate).not.toHaveBeenCalled()
  })

  it("routes the exact Workbench submit approval through nonce-fenced queue dispatch", async () => {
    const approval = approvalRecord({ type: "submit_application", taskId: "task_1", scopeHash: "scope_hash", nonceHash: "nonce_hash",
      payload: { applicationTaskId: "task_1", jobId: "job_1" } })
    mocks.approvalFindFirst.mockResolvedValueOnce(approval)
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.queueAutonomousApplication.mockResolvedValueOnce({ taskId: "submit_task_1" })

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_1", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ queued: true, taskId: "submit_task_1", duplicate: false })
    expect(mocks.resolveWorkbenchApprovalAtRevision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      approval, userId: "user_1", sessionId: "session_1", expectedTurnId: "turn_1", expectedRevision: 7, decision: "approved", nonce: "nonce_1",
    }))
    expect(mocks.resolveLegacyApproval).not.toHaveBeenCalled()
    expect(mocks.sessionUpdateMany).toHaveBeenCalledWith({
      where: { id: "session_1", userId: "user_1", status: { notIn: ["aborted", "archived"] } },
      data: { status: "running", completedAt: null },
    })
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledWith(expect.objectContaining({
      approvalId: "approval_1", receiptNonce: "nonce_1", applicationTaskId: "task_1", sessionId: "session_1",
    }))
  })

  it("keeps an aborted session closed after the submit was durably queued", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application", taskId: "task_1", scopeHash: "scope_hash", nonceHash: "nonce_hash",
      payload: { applicationTaskId: "task_1", jobId: "job_1" } }))
    mocks.jobFindFirst.mockResolvedValueOnce({ url: "https://jobs.example/apply" })
    mocks.queueAutonomousApplication.mockResolvedValueOnce({ taskId: "submit_task_1" })
    mocks.sessionUpdateMany.mockResolvedValueOnce({ count: 0 })

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_1", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ queued: true, taskId: "submit_task_1" })
    expect(mocks.sessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: "user_1", status: { notIn: ["aborted", "archived"] } }) }))
  })

  it("does not report a generic Broker duplicate as queued submission success", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application", turnId: "turn_1", scopeHash: "scope_hash", nonceHash: "nonce_hash" }))
    mocks.resolveWorkbenchApprovalAtRevision.mockResolvedValueOnce(canonicalResolution("approved", "duplicate"))

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_1", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toMatchObject({ disposition: "approved", duplicate: true })
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
  })

  it("rejects a stale Workbench Turn selection before deciding or queueing", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(approvalRecord({ type: "submit_application", turnId: "turn_1" }))

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_old", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(409)
    expect(mocks.resolveWorkbenchApprovalAtRevision).not.toHaveBeenCalled()
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
  })

  it("replays only a witnessed submit decision with its original nonce", async () => {
    const nonceHash = await hashApprovalNonce("nonce_1")
    mocks.approvalFindFirst.mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ payload: { applicationTaskId: "task_1", jobId: "job_1" }, nonceHash })
    mocks.verifyWorkbenchSubmitReplay.mockResolvedValueOnce(true)
    mocks.queueAutonomousApplication.mockResolvedValueOnce({ taskId: "submit_task_1" })

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_1", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ queued: true, taskId: "submit_task_1", duplicate: true })
    expect(mocks.verifyWorkbenchSubmitReplay).toHaveBeenCalledWith(expect.anything(), {
      sessionId: "session_1", userId: "user_1", approvalId: "approval_1", nonce: "nonce_1", turnId: "turn_1", expectedRevision: 7,
    })
    expect(mocks.queueAutonomousApplication).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "approval_1", receiptNonce: "nonce_1", replayOnly: true }))
    expect(mocks.resolveWorkbenchApprovalAtRevision).not.toHaveBeenCalled()
  })

  it("refuses a reviewed source selector on a scoped Workbench submission before any approval or replay", async () => {
    const response = await callPost(postRequest({
      type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1",
      expectedTurnId: "turn_1", expectedRevision: 7, reviewedSourceTurnId: "source_turn_1",
    }) as never, ctx)

    expect(response.status).toBe(422)
    expect(mocks.resolveWorkbenchApprovalAtRevision).not.toHaveBeenCalled()
    expect(mocks.verifyWorkbenchSubmitReplay).not.toHaveBeenCalled()
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
    expect(mocks.queueApplicationFill).not.toHaveBeenCalled()
  })

  it("does not use a pending-approval replay fallback when the durable command witness is absent", async () => {
    mocks.approvalFindFirst.mockResolvedValueOnce(null)
    mocks.verifyWorkbenchSubmitReplay.mockResolvedValueOnce(false)

    const res = await callPost(postRequest({ type: "approval_response", approvalId: "approval_1", decision: "approved", receiptNonce: "nonce_1", expectedTurnId: "turn_1", expectedRevision: 7 }) as never, ctx)

    expect(res.status).toBe(409)
    expect(mocks.approvalFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.queueAutonomousApplication).not.toHaveBeenCalled()
  })
})
