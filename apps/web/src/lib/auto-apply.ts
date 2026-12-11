import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { lockAndReadReviewedSubmitMaterial, replayReceiptScopeMatches } from "@/lib/agent/approval/reviewed-submit-material";
import { createSubmitIntent, enqueueApplyTask, isReplayableSubmitState, resolveExistingSubmitIntent } from "@/lib/apply-queue-client";
import { AgentCommandService } from '@/lib/agent/control-plane/commands/agent-command-service'
import { claimUnmarkedLegacyApplicationFill } from "@/lib/agent/approval/reviewed-fill-admission"
import { selectSubmitDispatchTopic } from "@/lib/completed-fill-dispatch-intent"
import { requireLegacyPolicy } from '@/lib/agent/policy/legacy'
import { applicationFillTaskGraphEnabled, asRecord, assertActiveAccount, assertJobPreflight, assertUnattendedApplyEnabled, AutoApplyError, validateAutoApplyUrl } from "./auto-apply-guards";

export { AutoApplyError, applicationFillTaskGraphEnabled, validateAutoApplyUrl } from "./auto-apply-guards";

/** Dispatches the safe first browser pass: fill fields, then stop for review. */
export async function queueApplicationFill(input: {
  userId: string;
  jobId: string;
  applyUrl: string | null | undefined;
  applicationTaskId: string;
  resumeAfterUserInput?: boolean;
  sessionId?: string;
  retry?: boolean;
  retryId?: string;
}): Promise<{ taskId: string; turnId?: string; disposition?: string }> {
  await assertActiveAccount(input.userId)
  await assertUnattendedApplyEnabled(input.userId)
  const applyUrl = validateAutoApplyUrl(input.applyUrl);
  await assertJobPreflight(input)
  try {
    requireLegacyPolicy({
      userId: input.userId, sessionId: `application:${input.applicationTaskId}`, turnId: `fill:${input.applicationTaskId}`,
      stepId: "application.fill", toolCallId: `fill:${input.applicationTaskId}`, toolName: "application.fill",
      domain: "application", risk: "internal_write", capabilities: ["read", "write", "browser"],
      input: { requiresReceipt: false, unknownSensitiveFacts: false, resumeAfterUserInput: input.resumeAfterUserInput === true },
    })
  } catch (error) {
    throw new AutoApplyError(error instanceof Error ? error.message : "Application fill was denied by policy.")
  }
  if (applicationFillTaskGraphEnabled()) {
    if (input.retry && (!input.retryId || !/^[A-Za-z0-9_-]{8,128}$/.test(input.retryId))) {
      throw new AutoApplyError("A valid retry request ID is required for an explicit application fill retry.")
    }
    const task = await db.applicationTask.findFirst({
      where: { id: input.applicationTaskId, userId: input.userId, jobId: input.jobId },
      select: { sessionId: true, fillTurnId: true },
    })
    if (!task?.sessionId || (input.sessionId && input.sessionId !== task.sessionId)) {
      throw new AutoApplyError("The application is missing its scoped Agent session.")
    }
    const clientMessageId = input.retry
      ? `application-fill-retry:${input.applicationTaskId}:${input.retryId}`
      : input.resumeAfterUserInput
        ? `application-fill-resume:${input.applicationTaskId}`
        : `application-fill:${input.applicationTaskId}`
    const result = await new AgentCommandService(db).startApplicationFillForReview({
      sessionId: task.sessionId, userId: input.userId, clientMessageId,
      applicationTaskId: input.applicationTaskId, retry: input.retry, resumeAfterUserInput: input.resumeAfterUserInput,
    })
    return { taskId: result.turnId, turnId: result.turnId, disposition: result.disposition }
  }
  if (!await claimUnmarkedLegacyApplicationFill(db, input)) throw new AutoApplyError("This application is no longer ready for the form-fill review pass.");

  try {
    const taskId = await enqueueApplyTask({ applicationTaskId: input.applicationTaskId, jobId: input.jobId, userId: input.userId, applyUrl, operation: "fill" });
    await db.applicationTask.update({ where: { id: input.applicationTaskId }, data: { workerTaskId: taskId } });
    await db.applicationTaskEvent.create({ data: { taskId: input.applicationTaskId, type: "form_fill_queued", actor: "reviewer", body: "Material review approved; worker will fill the form without submitting it.", data: { workerTaskId: taskId } } });
    return { taskId };
  } catch (error) {
    await db.applicationTask.updateMany({ where: { id: input.applicationTaskId, status: "filling", checkpoint: "form_fill_queued" }, data: { status: "waiting_for_user", checkpoint: "materials_ready" } }).catch(() => undefined);
    throw error;
  }
}

const SUBMIT_SCOPE_REQUIRED = "A current, explicit approval is required before this application can be submitted.";
const SUBMIT_SCOPE_CHANGED = "The approved submission receipt changed or its material proof is unavailable.";
const SUBMIT_EXPIRED = "The approval expired before its submit intent was committed.";
const SUBMIT_NOT_READY = "This application is no longer ready for the approved submission step.";

export async function queueAutonomousApplication(input: {
  userId: string;
  jobId: string;
  applyUrl: string | null | undefined;
  applicationTaskId: string;
  /** Approved per-job authorization. Global settings can never replace this. */
  approvalId: string;
  receiptNonce?: string;
  sessionId?: string;
  /** Acknowledges an exact intent, or recovers an approved decision before dispatch. */
  replayOnly?: boolean;
}): Promise<{ taskId: string }> {
  const { userId, jobId, applicationTaskId, approvalId, receiptNonce, replayOnly } = input;
  try {
    await assertActiveAccount(userId);
    let expectedJobUrl = replayOnly ? "" : input.applyUrl ?? "";
    let applyUrl = replayOnly ? "" : validateAutoApplyUrl(expectedJobUrl);
    if (!replayOnly) {
      await assertUnattendedApplyEnabled(userId);
      await assertJobPreflight(input);
    }

    const [approval, task] = await Promise.all([
      db.agentApproval.findFirst({
        where: { id: approvalId, userId, type: "submit_application", status: replayOnly ? { in: ["approved", "consumed"] } : "approved" },
        select: { id: true, status: true, payload: true, sessionId: true, taskId: true, turnId: true, toolCallId: true, jobId: true,
          revision: true, expiresAt: true, scopeHash: true, nonceHash: true, resourceHash: true, materialHash: true, answersHash: true },
      }),
      db.applicationTask.findFirst({ where: { id: applicationTaskId, userId, jobId }, select: { sessionId: true, fillTurnId: true, workerTaskId: true } }),
    ]);
    const { sessionId, fillTurnId } = task ?? {};
    if (!sessionId || !fillTurnId || (input.sessionId && input.sessionId !== sessionId) || !receiptNonce
      || approval?.id !== approvalId || approval.sessionId !== sessionId || approval.turnId !== fillTurnId
      || approval.taskId !== applicationTaskId || approval.jobId !== jobId
      || !approval.scopeHash || !approval.expiresAt || !approval.toolCallId
      || !submitPayloadMatches(approval.payload, applicationTaskId, jobId)
      || !await replayReceiptScopeMatches(approval, { userId, receiptNonce })) throw new AutoApplyError(SUBMIT_SCOPE_REQUIRED);

    const scope = { userId, sessionId, jobId, applicationTaskId, fillTurnId, approvalId, receiptNonce };
    const taskWhere = { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId };
    const { expiresAt, toolCallId, scopeHash: constraintHash } = approval;
    const identity = { applicationTaskId, jobId, userId, sessionId, fillTurnId, receiptId: approvalId, constraintHash,
      personaId: "server-side", resumePath: "", operation: "submit" as const };
    const knownIntent = task?.workerTaskId === createSubmitIntent({ ...identity, applyUrl }).payload.workerTaskId;
    const canQueue = !knownIntent && approval.status === "approved";
    if (canQueue && expiresAt <= new Date()) throw new AutoApplyError(SUBMIT_EXPIRED);
    if (replayOnly && canQueue) {
      await assertUnattendedApplyEnabled(userId);
      const job = await db.job.findFirst({ where: { id: jobId, userId }, select: { url: true } });
      if (!job?.url) throw new AutoApplyError("The job could not be found for application preflight.");
      expectedJobUrl = job.url;
      applyUrl = validateAutoApplyUrl(job.url);
      await assertJobPreflight(input);
    }
    const intent = createSubmitIntent({ ...identity, applyUrl });
    const { workerTaskId } = intent.payload;

    const taskId = await db.$transaction(async tx => {
      // A new intent acquires the owner source fence, then Session, Turn, ApplicationTask, Job and receipt.
      const proof = canQueue ? await lockAndReadReviewedSubmitMaterial(tx, scope) : null;
      const current = await tx.applicationTask.findFirst({ where: taskWhere,
        select: { status: true, checkpoint: true, workerTaskId: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true } });
      if (current?.workerTaskId === workerTaskId) {
        if (!isReplayableSubmitState(current.status, current.checkpoint)) throw new AutoApplyError(SUBMIT_NOT_READY);
        return acknowledgeSubmitIntent(tx, intent, receiptNonce);
      }
      if (!canQueue || !current?.resumeId || current.question !== null || current.status !== "waiting_for_authorization"
        || !(current.checkpoint === "form_filled" || (replayOnly && current.checkpoint === "queue_retry"))) throw new AutoApplyError(SUBMIT_NOT_READY);
      if (expiresAt <= new Date()) throw new AutoApplyError(SUBMIT_EXPIRED);
      if (!proof || proof.mode === "unavailable" || proof.scopeHash !== constraintHash) throw new AutoApplyError(SUBMIT_SCOPE_CHANGED);
      const persistedIntent = { ...intent, topic: selectSubmitDispatchTopic(proof.mode) };

      try {
        requireLegacyPolicy({
          userId, sessionId, turnId: fillTurnId, stepId: `submit:${applicationTaskId}`, toolCallId, toolName: "application.submit",
          domain: "application", risk: "external_write", capabilities: ["read", "write", "external_write"],
          input: { requiresReceipt: true, receiptValidated: true, unknownSensitiveFacts: false },
        });
      } catch (error) {
        throw new AutoApplyError(error instanceof Error ? error.message : "Submission policy denied this application.");
      }

      const [outbox, event] = await Promise.all([
        tx.agentOutbox.findUnique({ where: { idempotencyKey: intent.idempotencyKey }, select: { id: true } }),
        tx.applicationTaskEvent.findFirst({ where: { taskId: applicationTaskId, type: "submission_queued", OR: [
          { data: { path: ["fillTurnId"], equals: fillTurnId } }, { data: { path: ["receiptId"], equals: approvalId } },
          { data: { path: ["workerTaskId"], equals: workerTaskId } },
        ] }, select: { id: true } }),
      ]);
      if (outbox || event) throw new AutoApplyError(SUBMIT_NOT_READY);
      if (expiresAt <= new Date()) throw new AutoApplyError(SUBMIT_EXPIRED);

      const claim = await tx.applicationTask.updateMany({
        where: { ...taskWhere, workerTaskId: current.workerTaskId, status: "waiting_for_authorization", checkpoint: current.checkpoint,
          resumeId: current.resumeId, coverLetterId: current.coverLetterId,
          confirmedAnswers: { equals: current.confirmedAnswers === null ? Prisma.DbNull : current.confirmedAnswers as Prisma.InputJsonValue },
          question: { equals: Prisma.DbNull } },
        data: { status: "filling", checkpoint: "submission_authorized", question: Prisma.DbNull, workerTaskId, startedAt: new Date() },
      });
      if (claim.count !== 1) throw new AutoApplyError(SUBMIT_NOT_READY);
      const job = await tx.job.updateMany({
        where: { id: jobId, userId, url: expectedJobUrl, status: "saved", workflowState: "ready_to_apply", appliedAt: null },
        data: { workflowState: "queued", analysisNote: "[Approved submission] Applying in the background after explicit user authorization." },
      });
      if (job.count !== 1) throw new AutoApplyError(SUBMIT_NOT_READY);

      await tx.applicationTaskEvent.create({ data: {
        taskId: applicationTaskId, type: "submission_queued", actor: "user", body: "User approved this job for background submission.",
        data: { applicationTaskId, userId, jobId, sessionId, fillTurnId, approvalId, receiptId: approvalId, constraintHash, workerTaskId },
      } });
      await tx.agentOutbox.create({ data: { ...persistedIntent, payload: persistedIntent.payload as unknown as Prisma.InputJsonObject } });
      await tx.activity.create({ data: { userId, jobId, type: "agent_action",
        text: "Agent queued this application after explicit per-job user authorization.", color: "#7C3AED" } });
      return workerTaskId;
    });
    return { taskId };
  } catch (error) {
    if (error instanceof AutoApplyError) throw error;
    throw new AutoApplyError("Application submission is temporarily unavailable.");
  }
}

async function acknowledgeSubmitIntent(tx: Prisma.TransactionClient, intent: ReturnType<typeof createSubmitIntent>, receiptNonce: string) {
  const { receiptId, userId, sessionId, applicationTaskId, fillTurnId, jobId, constraintHash } = intent.payload;
  const receipt = await tx.agentApproval.findFirst({ where: { id: receiptId, userId, sessionId, taskId: applicationTaskId, turnId: fillTurnId,
    jobId, scopeHash: constraintHash, type: "submit_application", status: { in: ["approved", "consumed"] } } });
  if (!receipt || !submitPayloadMatches(receipt.payload, applicationTaskId, jobId)
    || !await replayReceiptScopeMatches(receipt, { userId, receiptNonce })) throw new AutoApplyError(SUBMIT_SCOPE_CHANGED);
  return resolveExistingSubmitIntent(tx, intent);
}

function submitPayloadMatches(value: unknown, applicationTaskId: string, jobId: string): boolean {
  const payload = asRecord(value);
  return payload.applicationTaskId === applicationTaskId && payload.jobId === jobId;
}
