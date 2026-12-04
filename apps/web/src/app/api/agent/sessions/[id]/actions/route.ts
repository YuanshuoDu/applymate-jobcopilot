import { NextRequest } from "next/server"
import { db } from "@/lib/db"
import { err, isErrorResponse, ok, requireAuth } from "@/lib/api-helpers"
import { applicationFillTaskGraphEnabled, queueApplicationFill, queueAutonomousApplication } from "@/lib/auto-apply"
import { resolveLegacyApproval, resolveWorkbenchApprovalAtRevision } from "@/lib/agent/approval/legacy-receipt"
import { verifyWorkbenchSubmitReplay } from "@/lib/agent/approval/decision"
import { updateAgentSession } from "@/lib/agent/session/repository"
import { resumeLegacyApprovalTurnInTransaction } from "@/lib/agent/approval/legacy-approval-fence"
import { isFeatureAllowed, resolveAiAccess } from "@/lib/entitlements"
import { markSubmitQueueRetry, readSubmitQueueRetrySnapshot } from "@/lib/agent/session-actions/submit-queue-retry"
import { approvalActionPolicyError, applicationPayload, approvalTitle, canonicalApprovalResponse, legacyApprovalErrorResponse,
  readBody, replayConsumedSubmitApproval, safeEventFields, serializeEvent, type ScopedApproval } from "@/lib/agent/session-actions/support"
import { consumeReceiptForApproval, handleApprovedResumeTailoring, handleConfirmedTailoredResume,
  handleCreateAutomationAction, handleRetryApplicationFillAction, handleConfirmSubmissionNotReceivedAction, handleReviewApplicationApproval,
  validateReceiptForApproval } from "@/lib/agent/session-actions/handlers"
type RouteCtx = { params: Promise<{ id: string }> }; type WorkbenchApprovalFence = { expectedTurnId: string; expectedRevision: number }
function readWorkbenchApprovalFence(value: unknown): WorkbenchApprovalFence | null | false {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  if (!row || (!Object.prototype.hasOwnProperty.call(row, "expectedTurnId") && !Object.prototype.hasOwnProperty.call(row, "expectedRevision"))) return null
  if (typeof row.expectedTurnId !== "string" || !row.expectedTurnId || row.expectedTurnId.trim() !== row.expectedTurnId
    || typeof row.expectedRevision !== "number" || !Number.isSafeInteger(row.expectedRevision) || row.expectedRevision < 0 || row.expectedRevision === Number.MAX_SAFE_INTEGER) return false
  return { expectedTurnId: row.expectedTurnId, expectedRevision: row.expectedRevision }
}
export async function POST(req: NextRequest, ctx: RouteCtx) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth
  const { id } = await ctx.params
  const session = await db.agentSession.findFirst({ where: { id, userId: auth.userId }, select: { id: true } })
  if (!session) return err("Session not found", 404)
  const requestBody = await req.json().catch(() => null)
  const workbenchFence = readWorkbenchApprovalFence(requestBody)
  if (workbenchFence === false) return err("Workbench approval scope is invalid", 422)
  const action = readBody(requestBody)
  if (!action) return err("Unsupported action type", 400)
  if (workbenchFence && (action.type !== "approval_response" || !action.approvalId)) return err("Workbench approval scope requires a receipt", 422)
  if (action.type === "create_automation") return handleCreateAutomationAction(id, auth.userId, action)
  if (action.type === "retry_application_fill") return handleRetryApplicationFillAction(id, auth.userId, action)
  if (action.type === "confirm_submission_not_received") return handleConfirmSubmissionNotReceivedAction(id, auth.userId, action)
  let approval: (ScopedApproval & { scopeHash: string | null; nonceHash: string | null }) | null = null
  let canonicalSubmissionApproved = false
  if (action.approvalId) {
    approval = await db.agentApproval.findFirst({
      where: { id: action.approvalId, sessionId: id, userId: auth.userId, status: "pending" },
      select: {
        id: true, type: true, payload: true, turnId: true, toolCallId: true, jobId: true,
        revision: true, expiresAt: true, resourceHash: true, materialHash: true, answersHash: true, scopeHash: true, nonceHash: true,
      },
    })
    if (!approval) {
      if (action.decision === "approved" && action.receiptNonce) {
        const replayProof = workbenchFence ? await verifyWorkbenchSubmitReplay(db, {
          sessionId: id, userId: auth.userId, approvalId: action.approvalId, nonce: action.receiptNonce,
          turnId: workbenchFence.expectedTurnId, expectedRevision: workbenchFence.expectedRevision,
        }).catch(() => false) : true
        const replay = replayProof ? await replayConsumedSubmitApproval({
          sessionId: id, userId: auth.userId, approvalId: action.approvalId, receiptNonce: action.receiptNonce,
        }) : null
        if (replay) return replay
      }
      if (!workbenchFence && (action.decision === "approved" || action.decision === "rejected") && applicationFillTaskGraphEnabled()) {
        const prior = await db.agentApproval.findFirst({
          where: { id: action.approvalId, sessionId: id, userId: auth.userId, status: action.decision, type: "review_application" },
          select: { id: true, type: true, payload: true, turnId: true, toolCallId: true, jobId: true, revision: true, expiresAt: true },
        })
        if (prior?.turnId && prior.id === `reviewed-application-review:${prior.turnId}` && prior.toolCallId === `review_application:${prior.turnId}`) {
          if (action.decision === "approved" && !action.receiptNonce) return err("A scoped receipt is required to approve this action", 428)
          const replay = await resolveLegacyApproval(db, { approval: prior, userId: auth.userId, sessionId: id,
            decision: action.decision, receiptNonce: action.receiptNonce }, { beforeLegacyOnlyResolve: async () => { throw new Error("Reviewed approval requires the canonical wait") } }).catch(() => null)
          return replay?.disposition === "canonical_wait" && replay.result.disposition === "duplicate"
            ? canonicalApprovalResponse(replay) : err("Reviewed approval replay is unavailable", 409)
        }
        if (prior?.id.startsWith("reviewed-application-review:") || prior?.toolCallId?.startsWith("review_application:")) return err("Reviewed approval replay is unavailable", 409)
        const payload = action.decision === "approved" ? applicationPayload(prior?.payload) : null
        if (payload) {
          const task = await db.applicationTask.findFirst({
            where: { id: payload.applicationTaskId, userId: auth.userId, sessionId: id, jobId: payload.jobId },
            select: { fillTurnId: true },
          })
          if (task?.fillTurnId) return ok({ turnId: task.fillTurnId, taskId: task.fillTurnId, duplicate: true })
          const job = await db.job.findFirst({ where: { id: payload.jobId, userId: auth.userId }, select: { url: true } })
          if (job) {
            try {
              const queued = await queueApplicationFill({
                userId: auth.userId, jobId: payload.jobId, applyUrl: job.url,
                applicationTaskId: payload.applicationTaskId, sessionId: id,
              })
              return ok({ ...queued, duplicate: true })
            } catch (error) {
              return err(error instanceof Error ? error.message : "Could not resume the form-fill review pass", 409)
            }
          }
        }
      }
      return err("Approval is no longer pending", 409)
    }
    if (workbenchFence && (approval.type !== "submit_application" || (action.decision !== "approved" && action.decision !== "rejected")
      || approval.turnId !== workbenchFence.expectedTurnId)) return err("Workbench submission receipt no longer matches the selected action", 409)
    const reviewed = approval.type === "review_application" && !!approval.turnId && approval.id === `reviewed-application-review:${approval.turnId}` && approval.toolCallId === `review_application:${approval.turnId}`
    if (!reviewed && approval.type === "review_application" && (approval.id.startsWith("reviewed-application-review:") || approval.toolCallId?.startsWith("review_application:"))) return err("Reviewed approval does not match its Turn", 409)
    if (reviewed && action.decision !== "approved" && action.decision !== "rejected") return err("Reviewed approval decision is invalid", 400)
    const policyError = approvalActionPolicyError(approval, action.decision, Boolean(action.receiptNonce), auth.userId, id)
    if (policyError) return policyError
    if (action.decision === "approved" && !action.receiptNonce) return err("A scoped receipt is required to approve this action", 428)
    if (action.decision === "approved" && approval.type === "tailor_resume") {
      if (!(await isFeatureAllowed(auth.userId, "tailored_resume"))) return err("This feature is not included in your current plan", 403)
      const aiAccess = await resolveAiAccess(auth.userId)
      if (aiAccess === "disabled") return err("This feature is not included in your current plan", 403)
      if (aiAccess === "exhausted") return err("Monthly AI credits exhausted", 429)
    }
    try {
      const decision = action.decision === "approved" ? "approved" : "rejected"
      const resolution = workbenchFence && approval.type === "submit_application"
        ? await resolveWorkbenchApprovalAtRevision(db, {
            approval, userId: auth.userId, sessionId: id, expectedTurnId: workbenchFence.expectedTurnId,
            expectedRevision: workbenchFence.expectedRevision, decision, nonce: action.receiptNonce,
          })
        : await resolveLegacyApproval(db, { approval, userId: auth.userId, sessionId: id, decision, ...(reviewed ? { receiptNonce: action.receiptNonce } : {}) }, {
            beforeResolve: action.decision === "approved" && !reviewed ? () => validateReceiptForApproval(approval!, action.receiptNonce!, auth.userId, id) : undefined,
            ...(reviewed ? { beforeLegacyOnlyResolve: async () => { throw new Error("Reviewed approval requires the canonical wait") } } : {}),
          })
      if (reviewed && resolution?.disposition !== "canonical_wait") return err("Reviewed approval requires the canonical wait", 409)
      if (resolution?.disposition === "canonical_wait") {
        const canonicalSubmissionDeclined = approval.type === "submit_application"
          && (action.decision === "rejected" || action.decision === "cancelled")
          && resolution.decision === "rejected"
          && resolution.result.status === "rejected"
          && resolution.result.disposition !== "duplicate"
        if (canonicalSubmissionDeclined && approval.turnId && approval.jobId) {
          const payload = applicationPayload(approval.payload)
          if (payload?.jobId === approval.jobId) {
            const cancelled = action.decision === "cancelled"
            const updated = await db.applicationTask.updateMany({
              where: {
                id: payload.applicationTaskId, userId: auth.userId, jobId: payload.jobId, sessionId: id,
                fillTurnId: approval.turnId, fillTurnSessionId: id, fillTurnUserId: auth.userId,
                status: "waiting_for_authorization", checkpoint: "form_filled",
              },
              data: {
                status: cancelled ? "cancelled" : "waiting_for_user",
                checkpoint: cancelled ? "submission_cancelled" : "review_requested",
                completedAt: cancelled ? new Date() : null,
              },
            })
            if (updated.count === 1) {
              await db.applicationTaskEvent.create({
                data: {
                  taskId: payload.applicationTaskId, type: "submission_" + action.decision, actor: "user",
                  body: safeEventFields("submission_" + action.decision, action.body, {}).body,
                },
              })
            }
          }
        }
        canonicalSubmissionApproved = action.decision === "approved"
          && resolution.decision === "approved"
          && approval.type === "submit_application"
          && resolution.result.disposition !== "duplicate"
        if (!canonicalSubmissionApproved) return canonicalApprovalResponse(resolution)
      }
      if (!canonicalSubmissionApproved) {
        if (approval.turnId) await resumeLegacyApprovalTurnInTransaction(db, { sessionId: id, userId: auth.userId, turnId: approval.turnId })
        if (action.decision === "approved" && approval.type !== "submit_application") {
          await consumeReceiptForApproval(approval, action.receiptNonce!, auth.userId, id)
        }
      }
    } catch (error) {
      return legacyApprovalErrorResponse(error, "Approval could not be resolved")
    }
  }
  if (action.decision === "approved" && approval?.type === "tailor_resume") {
    return handleApprovedResumeTailoring(id, auth.userId, action, approval)
  }
  if (action.decision === "approved" && approval?.type === "confirm_tailored_resume") {
    return handleConfirmedTailoredResume(id, auth.userId, approval)
  }
  if (approval?.type === "review_application") {
    const response = await handleReviewApplicationApproval(id, auth.userId, action, approval)
    if (response) return response
  }
  if (action.decision === "approved" && approval?.type === "submit_application") {
    const payload = applicationPayload(approval.payload)
    if (!payload) return err("Submission authorization is missing its task.", 400)
    const job = await db.job.findFirst({ where: { id: payload.jobId, userId: auth.userId }, select: { url: true } })
    if (!job) return err("Job not found", 404)
    const retrySnapshot = approval.turnId && approval.jobId === payload.jobId ? await readSubmitQueueRetrySnapshot(db, { userId: auth.userId, sessionId: id, applicationTaskId: payload.applicationTaskId, jobId: payload.jobId, fillTurnId: approval.turnId, approvalId: approval.id }).catch(() => null) : null
    let queued: { taskId: string }
    try {
      queued = await queueAutonomousApplication({
        userId: auth.userId, jobId: payload.jobId, applyUrl: job.url, applicationTaskId: payload.applicationTaskId,
        approvalId: action.approvalId!, receiptNonce: action.receiptNonce!, sessionId: id,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not queue the approved application."
      await markSubmitQueueRetry(db, retrySnapshot, message)
      return err(message, 409)
    }
    let projectedEvent: ReturnType<typeof serializeEvent> | null = null
    try {
      const event = await db.agentTranscriptEvent.create({
        data: {
          sessionId: id, taskId: null, type: "application_queued", speaker: "Executor",
          title: "Submission queued", durationMs: null,
          ...safeEventFields("application_queued", "Your approved application was queued for background execution.", { ...queued, jobId: payload.jobId }),
        },
      })
      projectedEvent = serializeEvent(event)
      await db.agentSession.updateMany({ where: { id, userId: auth.userId, status: { notIn: ["aborted", "archived"] } }, data: { status: "running", completedAt: null } })
      return ok({ event: projectedEvent, queued: true, taskId: queued.taskId, duplicate: false })
    } catch {
      return ok({ event: projectedEvent, queued: true, taskId: queued.taskId, duplicate: false, projectionPending: true })
    }
  }
  if (approval?.type === "submit_application") {
    const payload = applicationPayload(approval.payload)
    if (payload) {
      const updated = await db.applicationTask.updateMany({
        where: {
          id: payload.applicationTaskId,
          userId: auth.userId,
          jobId: payload.jobId,
          status: "waiting_for_authorization",
          OR: [{ checkpoint: null }, { checkpoint: { notIn: ["submission_request_started", "submission_uncertain"] } }],
        },
        data: {
          status: action.decision === "cancelled" ? "cancelled" : "waiting_for_user",
          checkpoint: action.decision === "cancelled" ? "submission_cancelled" : "review_requested",
          completedAt: action.decision === "cancelled" ? new Date() : null,
        },
      })
      if (updated.count === 1) {
        await db.applicationTaskEvent.create({
          data: {
            taskId: payload.applicationTaskId, type: "submission_" + action.decision, actor: "user",
            body: safeEventFields("submission_" + action.decision, action.body, {}).body,
          },
        })
      }
    }
  }
  const event = await db.agentTranscriptEvent.create({
    data: {
      sessionId: id, taskId: null, type: "approval_response", speaker: "You",
      title: approvalTitle(action.decision), durationMs: null,
      ...safeEventFields("approval_response", action.body, { approvalId: action.approvalId, decision: action.decision }),
    },
  })
  await updateAgentSession(db, { sessionId: id, status: "completed", completedAt: new Date() })
  return ok({ event: serializeEvent(event as Parameters<typeof serializeEvent>[0]) })
}
