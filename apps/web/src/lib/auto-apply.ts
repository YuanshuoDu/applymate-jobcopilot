import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { hashAgentReceiptValue, matchesApplyTaskSubmitPayload, type ApplyTaskSubmitPayload } from "@jobcopilot/shared";
import { lockAndReadReviewedSubmitMaterial, readCommittedSubmitReplayMode, replayReceiptScopeMatches } from "@/lib/agent/approval/reviewed-submit-material";
import { createSubmitIntent, enqueueApplyTask, isReplayableSubmitState, resolveExistingSubmitIntent } from "@/lib/apply-queue-client";
import { readCompletedFillDispatchMode, selectCompletedFillDispatchIntent } from "./completed-fill-dispatch-intent";
import { AgentCommandService } from '@/lib/agent/control-plane/commands/agent-command-service'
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
  const claimed = await db.applicationTask.updateMany({
    where: {
      id: input.applicationTaskId,
      userId: input.userId,
      jobId: input.jobId,
      status: "waiting_for_user",
      checkpoint: input.resumeAfterUserInput ? "form_answer_required" : "materials_ready",
    },
    data: { status: "filling", checkpoint: "form_fill_queued", question: Prisma.DbNull, startedAt: new Date() },
  });
  if (claimed.count !== 1) throw new AutoApplyError("This application is no longer ready for the form-fill review pass.");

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

export async function queueAutonomousApplication(input: {
  userId: string;
  jobId: string;
  applyUrl: string | null | undefined;
  applicationTaskId: string;
  /** Approved per-job authorization. Global settings can never replace this. */
  approvalId: string;
  receiptNonce?: string;
  sessionId?: string;
  /** Read-only replay of an already persisted submit intent. */
  replayOnly?: boolean;
}): Promise<{ taskId: string }> {
  await assertActiveAccount(input.userId)
  let applyUrl = input.replayOnly ? "" : validateAutoApplyUrl(input.applyUrl)
  if (!input.replayOnly) {
    await assertUnattendedApplyEnabled(input.userId)
    await assertJobPreflight(input)
  }
  const approval = await db.agentApproval.findFirst({
    where: {
      id: input.approvalId, userId: input.userId, type: "submit_application",
      status: input.replayOnly ? { in: ["approved", "consumed"] } : "approved",
    },
    select: { id: true, status: true, payload: true, sessionId: true, taskId: true, turnId: true, toolCallId: true, jobId: true, revision: true, expiresAt: true, scopeHash: true, nonceHash: true, resourceHash: true, materialHash: true, answersHash: true },
  });
  const payload = asRecord(approval?.payload);
  const taskSnapshot = await db.applicationTask.findFirst({
    where: { id: input.applicationTaskId, userId: input.userId, jobId: input.jobId },
    select: { sessionId: true, fillTurnId: true, workerTaskId: true, resumeId: true, coverLetterId: true, confirmedAnswers: true },
  });
  const material = {
    applicationTaskId: input.applicationTaskId,
    jobId: input.jobId,
    resumeId: taskSnapshot?.resumeId ?? null,
    coverLetterId: taskSnapshot?.coverLetterId ?? null,
  };
  const snapshotMaterialHash = await hashAgentReceiptValue("material", material);
  const snapshotAnswersHash = await hashAgentReceiptValue("answers", taskSnapshot?.confirmedAnswers ?? null);
  const replayReceiptValid = !input.replayOnly || Boolean(approval && input.receiptNonce &&
    await replayReceiptScopeMatches(approval, { userId: input.userId, receiptNonce: input.receiptNonce }));
  if (!approval || !taskSnapshot?.sessionId || !taskSnapshot.fillTurnId ||
    (input.sessionId && input.sessionId !== taskSnapshot.sessionId) || approval.sessionId !== taskSnapshot.sessionId ||
    approval.taskId !== input.applicationTaskId || approval.turnId !== taskSnapshot.fillTurnId ||
    payload.applicationTaskId !== input.applicationTaskId || payload.jobId !== input.jobId ||
    payload.resumeId !== material.resumeId || payload.coverLetterId !== material.coverLetterId ||
    ("confirmedAnswers" in payload && JSON.stringify(payload.confirmedAnswers ?? null) !== JSON.stringify(taskSnapshot?.confirmedAnswers ?? null)) ||
    approval.answersHash !== snapshotAnswersHash ||
    !approval.toolCallId || approval.jobId !== input.jobId || !approval.expiresAt ||
    !approval.scopeHash || !input.receiptNonce || !replayReceiptValid) {
    throw new AutoApplyError("A current, explicit approval is required before this application can be submitted.");
  }
  const receiptSessionId = taskSnapshot.sessionId, fillTurnId = taskSnapshot.fillTurnId, receiptExpiresAt = approval.expiresAt;

  const submitIdentity = { applicationTaskId: input.applicationTaskId, jobId: input.jobId, userId: input.userId,
    personaId: "server-side", resumePath: "", operation: "submit" as const, sessionId: receiptSessionId, fillTurnId,
    receiptId: approval.id, constraintHash: approval.scopeHash };
  const stableWorkerTaskId = createSubmitIntent({ ...submitIdentity, applyUrl }).payload.workerTaskId;
  let expectedJobUrl: string | undefined = input.replayOnly ? undefined : input.applyUrl ?? undefined;
  if (input.replayOnly && taskSnapshot.workerTaskId !== stableWorkerTaskId && approval.status === "approved") {
    if (approval.expiresAt <= new Date()) throw new AutoApplyError("The approval expired before its submit intent was committed.");
    await assertUnattendedApplyEnabled(input.userId);
    const job = await db.job.findFirst({ where: { id: input.jobId, userId: input.userId }, select: { url: true } });
    if (!job?.url) throw new AutoApplyError("The job could not be found for application preflight.");
    expectedJobUrl = job.url;
    applyUrl = validateAutoApplyUrl(job.url);
    await assertJobPreflight(input);
  }
  const submitPayload: ApplyTaskSubmitPayload = { ...submitIdentity, applyUrl };
  const dispatchMode = readCompletedFillDispatchMode(), intent = createSubmitIntent(submitPayload);

  try {
    if (!input.replayOnly) requireLegacyPolicy({
      userId: input.userId, sessionId: receiptSessionId, turnId: approval.turnId,
      stepId: `submit:${input.applicationTaskId}`, toolCallId: approval.toolCallId, toolName: "application.submit",
      domain: "application", risk: "external_write", capabilities: ["read", "write", "external_write"],
      input: { requiresReceipt: true, receiptValidated: true, unknownSensitiveFacts: false },
    });
  } catch (error) {
    throw new AutoApplyError(error instanceof Error ? error.message : "Submission policy denied this application.");
  }

  if (!matchesApplyTaskSubmitPayload(submitPayload, {
    applicationTaskId: input.applicationTaskId, userId: input.userId, jobId: input.jobId,
    sessionId: receiptSessionId, fillTurnId, receiptId: approval.id, constraintHash: approval.scopeHash,
  })) throw new AutoApplyError("The submit payload does not match the current approved application attempt.");

  const scope = { userId: input.userId, sessionId: receiptSessionId, applicationTaskId: input.applicationTaskId, jobId: input.jobId, fillTurnId, approvalId: approval.id, receiptNonce: input.receiptNonce };
  const taskId = await db.$transaction(async tx => {
    const proof = taskSnapshot.workerTaskId === stableWorkerTaskId ? null : await lockAndReadReviewedSubmitMaterial(tx, scope)
      .catch(() => { throw new AutoApplyError("Application submission is temporarily unavailable."); });
    const taskWhere = { id: input.applicationTaskId, userId: input.userId, jobId: input.jobId, sessionId: receiptSessionId, fillTurnId };
    const current = await tx.applicationTask.findFirst({
      where: taskWhere,
      select: { status: true, checkpoint: true, workerTaskId: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true },
    });
    if (!current) return false;
    if (current.resumeId !== material.resumeId || current.coverLetterId !== material.coverLetterId ||
      JSON.stringify(current.confirmedAnswers ?? null) !== JSON.stringify(taskSnapshot.confirmedAnswers ?? null)) return false;
    if (current.workerTaskId === intent.payload.workerTaskId) {
      if (!isReplayableSubmitState(current.status, current.checkpoint)) return false;
      if (!await replayReceiptScopeMatches(approval, { userId: input.userId, receiptNonce: scope.receiptNonce })) return false;
      const replayMode = await readCommittedSubmitReplayMode(tx, scope)
        .catch(() => { throw new AutoApplyError("Application submission is temporarily unavailable."); });
      if (replayMode === "unavailable" || (replayMode === "legacy" && approval.materialHash !== snapshotMaterialHash)) return false;
      return resolveExistingSubmitIntent(tx, intent);
    }
    if (input.replayOnly && approval.status !== "approved") return false;
    if (current.status !== "waiting_for_authorization" || current.checkpoint !== "form_filled" || !current.resumeId || current.question !== null) return false;
    if (receiptExpiresAt <= new Date()) throw new AutoApplyError("The approval expired before its submit intent was committed.");
    if (proof?.mode === "legacy" && proof.materialHash !== snapshotMaterialHash) throw new AutoApplyError("A current, explicit approval is required before this application can be submitted.");
    if (!proof || proof.mode === "unavailable" || proof.scopeHash !== approval.scopeHash || proof.resourceHash !== approval.resourceHash
      || proof.materialHash !== approval.materialHash || proof.answersHash !== snapshotAnswersHash) throw new AutoApplyError("The approved submission receipt changed or its material proof is unavailable.");

    const resume = await tx.resume.findFirst({
      where: { id: current.resumeId, userId: input.userId, OR: [{ targetJobId: input.jobId }, { isDefault: true }] }, select: { id: true },
    });
    if (!resume) return false;
    if (current.coverLetterId && !await tx.coverLetter.findFirst({
      where: { id: current.coverLetterId, userId: input.userId, jobId: input.jobId, resumeId: current.resumeId }, select: { id: true },
    })) return false;

    const claim = await tx.applicationTask.updateMany({
      where: { ...taskWhere, workerTaskId: current.workerTaskId, status: "waiting_for_authorization", checkpoint: "form_filled",
        resumeId: material.resumeId, coverLetterId: material.coverLetterId,
        confirmedAnswers: { equals: taskSnapshot.confirmedAnswers === null ? Prisma.DbNull : taskSnapshot.confirmedAnswers as Prisma.InputJsonValue }, question: { equals: Prisma.DbNull } },
      data: { status: "filling", checkpoint: "submission_authorized", question: Prisma.DbNull, workerTaskId: intent.payload.workerTaskId, startedAt: new Date() },
    });
    if (claim.count !== 1) {
      const raced = await tx.applicationTask.findFirst({ where: taskWhere, select: { workerTaskId: true, status: true, checkpoint: true } });
      return raced?.workerTaskId === intent.payload.workerTaskId && isReplayableSubmitState(raced.status, raced.checkpoint)
        ? resolveExistingSubmitIntent(tx, intent) : false;
    }
    const job = await tx.job.updateMany({
      where: { id: input.jobId, userId: input.userId, ...(expectedJobUrl ? { url: expectedJobUrl } : {}), status: "saved", workflowState: "ready_to_apply" },
      data: { workflowState: "queued", analysisNote: "[Approved submission] Applying in the background after explicit user authorization." },
    });
    if (job.count !== 1) throw new AutoApplyError("This application is no longer ready for the approved submission step.");

    const lockedApproval = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "agent_approvals"
      WHERE "id" = ${approval.id} AND "userId" = ${input.userId} AND "sessionId" = ${receiptSessionId}
        AND "taskId" = ${input.applicationTaskId} AND "turnId" = ${fillTurnId}
        AND "jobId" = ${input.jobId} AND "toolCallId" = ${approval.toolCallId}
        AND "type" = 'submit_application' AND "status" = 'approved' AND "scopeHash" = ${approval.scopeHash}
        AND "nonceHash" = ${approval.nonceHash} AND "resourceHash" = ${approval.resourceHash}
        AND "materialHash" = ${approval.materialHash} AND "answersHash" = ${snapshotAnswersHash}
        AND "revision" = ${approval.revision} AND "expiresAt" = ${approval.expiresAt} AND "expiresAt" > clock_timestamp()
        AND "payload" = ${JSON.stringify(approval.payload)}::jsonb
      FOR UPDATE
    `);
    if (lockedApproval.length !== 1) throw new AutoApplyError("The approved submission receipt changed before its intent was committed.");

    const selectedIntent = selectCompletedFillDispatchIntent(submitPayload, dispatchMode, proof?.mode === "reviewed");
    if (!selectedIntent) throw new AutoApplyError("The private submission dispatcher is unavailable.");
    const identity = selectedIntent.payload;
    await tx.applicationTaskEvent.create({ data: {
      taskId: input.applicationTaskId, type: "submission_queued", actor: "user", body: "User approved this job for background submission.",
      data: { applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
        sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, approvalId: identity.receiptId, receiptId: identity.receiptId,
        constraintHash: identity.constraintHash, workerTaskId: identity.workerTaskId },
    } });
    await tx.agentOutbox.create({ data: { ...selectedIntent, payload: selectedIntent.payload as unknown as Prisma.InputJsonObject } });
    await tx.activity.create({ data: { userId: input.userId, jobId: input.jobId, type: "agent_action",
      text: "Agent queued this application after explicit per-job user authorization.", color: "#7C3AED" } });
    return identity.workerTaskId;
  });
  if (!taskId) throw new AutoApplyError("This application is no longer ready for the approved submission step."); return { taskId };
}
