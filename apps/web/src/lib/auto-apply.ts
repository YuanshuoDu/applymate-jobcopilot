import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import type { ApplicationFillTerminalOnlyReceipt } from "@jobcopilot/shared";
import { lockAndReadReviewedSubmitMaterial, lockReviewedSubmitHandoffScope, replayReceiptScopeMatches } from "@/lib/agent/approval/reviewed-submit-material";
import {
  acknowledgeWorkbenchSubmitEnqueueHandoff, lockWorkbenchSubmitEnqueueWitness, readWorkbenchSubmitDecision,
  readWorkbenchSubmitEnqueueCandidate, SubmitEnqueueRecoveryError, type WorkbenchSubmitEnqueueRecoveryResult,
} from "@/lib/agent/approval/workbench-submit-enqueue-recovery";
import { createSubmitIntent, enqueueApplyTask, isReplayableSubmitState, resolveExistingSubmitIntent } from "@/lib/apply-queue-client";
import { AgentCommandService } from '@/lib/agent/control-plane/commands/agent-command-service'
import { claimUnmarkedLegacyApplicationFill } from "@/lib/agent/approval/reviewed-fill-admission"
import { requireLegacyPolicy } from '@/lib/agent/policy/legacy'
import { applicationFillTaskGraphEnabled, asRecord, assertActiveAccount, assertJobPreflight, assertUnattendedApplyEnabled,
  AutoApplyError, readApplicationJobPreflight, validateAutoApplyUrl } from "./auto-apply-guards";
import { exactSubmitTaskWhere, newSubmitQueueWriteError, SUBMIT_EXPIRED, SUBMIT_NOT_READY, SUBMIT_SCOPE_CHANGED, SubmitIntentAdmissionError, writeAuthorizedSubmitIntent } from "./auto-apply-submit-transaction";
import { withTenantContext } from "./db/tenant-context";
import { runWithTenantContext, validateTenantUserId } from "./db/tenant-store";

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

function assertSubmitPolicy(scope: { userId: string; sessionId: string; fillTurnId: string; applicationTaskId: string }, toolCallId: string) {
  const { userId, sessionId, fillTurnId, applicationTaskId } = scope;
  try {
    requireLegacyPolicy({
      userId, sessionId, turnId: fillTurnId, stepId: `submit:${applicationTaskId}`, toolCallId, toolName: "application.submit",
      domain: "application", risk: "external_write", capabilities: ["read", "write", "external_write"],
      input: { requiresReceipt: true, receiptValidated: true, unknownSensitiveFacts: false },
    });
  } catch (error) {
    throw new AutoApplyError(error instanceof Error ? error.message : "Submission policy denied this application.");
  }
}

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
  let completedFillAtWrite: ApplicationFillTerminalOnlyReceipt | undefined;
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
    const taskWhere = exactSubmitTaskWhere(scope);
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

      assertSubmitPolicy(scope, toolCallId);
      return writeAuthorizedSubmitIntent(tx, { intent, proof, current, expectedJobUrl,
        beforeCompletedFillWrite: completion => { completedFillAtWrite = completion },
      });
    });
    return { taskId };
  } catch (error) {
    if (error instanceof AutoApplyError) throw error;
    throw newSubmitQueueWriteError(completedFillAtWrite);
  }
}

/** Server-only recovery of one nominated, already committed Workbench handoff. */
export async function recoverWorkbenchSubmitEnqueueHandoff(input: { userId: string; candidateId: string }): Promise<WorkbenchSubmitEnqueueRecoveryResult> {
  const { userId, candidateId } = input;
  try { validateTenantUserId(userId); }
  catch { return { status: "unavailable" }; }
  try {
    const candidate = await withTenantContext(userId, async tx => {
      const current = await readWorkbenchSubmitEnqueueCandidate(tx, userId, candidateId);
      await readWorkbenchSubmitDecision(tx, current.handoff);
      return current;
    });
    const job = await runWithTenantContext(userId, async () => {
      await assertActiveAccount(userId);
      await assertUnattendedApplyEnabled(userId, { preserveUnexpectedErrors: true });
      return readApplicationJobPreflight({ userId, jobId: candidate.handoff.jobId });
    });
    if (!job.url) return { status: "ineligible" };
    const expectedJobUrl = job.url;
    return await withTenantContext(userId, async tx => {
      const material = await lockReviewedSubmitHandoffScope(tx, candidate.handoff);
      if (!material) return { status: "unavailable" };
      const { phase, witness, intent, task } = await lockWorkbenchSubmitEnqueueWitness(tx, candidate, expectedJobUrl);
      const proof = await material.read(witness);
      if (proof.mode !== "reviewed" || proof.scopeHash !== candidate.handoff.scopeHash) return { status: "ineligible" };
      if (phase === "initial") {
        assertSubmitPolicy(candidate.handoff, `application-submit:${candidate.handoff.applicationTaskId}`);
        await writeAuthorizedSubmitIntent(tx, { intent, proof, current: task, expectedJobUrl });
      }
      await acknowledgeWorkbenchSubmitEnqueueHandoff(tx, witness);
      return { status: phase === "initial" ? "enqueued" : "acknowledged" };
    });
  } catch (error) {
    if (error instanceof SubmitEnqueueRecoveryError) return { status: error.status };
    if (error instanceof SubmitIntentAdmissionError) return { status: error.reason };
    return { status: error instanceof AutoApplyError ? "ineligible" : "retryable" };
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
