import { db } from "@/lib/db";
import { runPipeline } from "@/lib/agent/pipeline";
import { createRunSessionRecorder } from "@/lib/agent/session/run-recorder";
import { isRuntimeAgentHarnessFeatureEnabled } from "@/lib/runtime-feature-flags";
import { resumeToText, type RunReport } from "@/lib/agent/types";
import { loadRoleConfigs, toRoleConfigMap } from "@/lib/agent/role-config";
import { pipelineAgentConfigFrom } from "@/app/api/agent/run/run-helpers";
import { automationRunOverrides, withAutomationOverrides } from "@/lib/agent/automation-overrides";
import { AgentExecutionCancelledError, claimAgentExecution, ensureAgentExecution, saveExecutionCheckpoint } from "@/lib/agent/execution-control";
import { checkpointState, createDurableEventWriter, createRunAttemptOwnership, handleAgentPipelineFailure, isActiveAccount, saveHistory, type RunHistoryEvent } from "@/lib/agent/run-service-helpers";
import type { AiConfig } from "@/lib/model-router";
import type { ResumeContent } from "@/lib/types";
import type { V2TurnSource } from "@/lib/agent/session/v2-turn";
import { parseScheduledAutomationSnapshot } from "@/lib/agent/scheduled-automation-snapshot";
import { scheduledTaskGraphContinuationKey } from "@/lib/agent/scheduled-taskgraph-pipeline-checkpoint";
import { finishScheduledTaskGraphExecution, persistScheduledTaskGraphWaitMarker, saveScheduledTaskGraphCheckpoint, scheduledTaskGraphClaimMatches } from "@/lib/agent/scheduled-taskgraph-pipeline-fence";
import { scheduledTaskGraphRecorderLifecycleOptions, scheduledTaskGraphRunContext, scheduledTaskGraphRunOwnerFence, type ScheduledTaskGraphRunInput } from "@/lib/agent/scheduled-taskgraph-audit-action";
import type { PipelineCtx } from "@/lib/agent/pipeline-context";
import { assertScheduledTaskGraphAnalyzeCheckpointSourcesCurrent, prepareRunResumeState, runScheduledTaskGraphAnalyzeOnly, serializeScheduledTaskGraphCheckpoint, type ScheduledTaskGraphAnalyzeCheckpointProof } from "@/lib/agent/scheduled-taskgraph-run-service";
export type ScheduledTaskGraphWaitResult = { status: "waiting_for_user"; waitId: string; stage: string };
export interface AgentPipelineRunInput {
  userId: string;
  aiConfig: AiConfig;
  sessionId?: string; executionId?: string;
  turnId?: string; legacyTurnId?: string;
  questionId?: string;
  workerTaskId?: string;
  expectedAttemptCount?: number;
  signal?: AbortSignal;
  autonomous: boolean;
  source?: V2TurnSource;
  emit?: (event: string, data: unknown) => void;
  scheduledTaskGraph?: ScheduledTaskGraphRunInput;
}
export async function runAgentPipeline(input: AgentPipelineRunInput): Promise<RunReport | ScheduledTaskGraphWaitResult | ScheduledTaskGraphAnalyzeCheckpointProof | { status: "gate_checkpointed" } | null> {
  const startedAt = Date.now(), events: RunHistoryEvent[] = [];
  const dualWrite = await isRuntimeAgentHarnessFeatureEnabled(
    "AGENT_PROTOCOL_V2_DUAL_WRITE",
    input.userId,
  ).catch(() => false) || Boolean(input.turnId);
  if (input.signal?.aborted) return null
  const requestedExecution = input.executionId ? await db.agentExecution.findFirst({
    where: { id: input.executionId, userId: input.userId, ...(input.sessionId ? { sessionId: input.sessionId } : {}) },
  }) : null
  if (input.executionId && (!requestedExecution || input.signal?.aborted)) {
    if (!requestedExecution && !input.signal?.aborted) console.warn("Agent execution was not found for the requested session")
    return null
  }
  const recorder = await createRunSessionRecorder(db, {
    userId: input.userId,
    goal: input.sessionId || input.executionId ? "Agent Pipeline Run" : "Manual Agent Pipeline Run",
    sessionId: requestedExecution?.sessionId ?? input.sessionId,
    dualWrite,
    source: input.source ?? "system",
    turnId: input.turnId ?? input.legacyTurnId,
    legacyResumeQuestionId: !input.turnId && !input.legacyTurnId && input.questionId && !input.questionId.startsWith("agent-question:") ? input.questionId : undefined,
    ...scheduledTaskGraphRecorderLifecycleOptions(input),
    deferActivation: true,
    ensureTurn: true,
  });
  const execution = requestedExecution ?? await ensureAgentExecution({ userId: input.userId, sessionId: recorder.sessionId, autonomous: input.autonomous })
  if (!execution) { console.warn("Agent execution was not found for the requested session"); return null }
  const scheduled = input.scheduledTaskGraph;
  const scheduledFence = scheduledTaskGraphRunOwnerFence(scheduled), assertScheduledOwnerCurrent = scheduledFence.assertCurrent;
  const scheduledOwnerIsCurrent = scheduledFence.isCurrent;
  let scheduledState: unknown = execution.state;
  if (input.signal?.aborted) return null
  const attemptCount = scheduled
    ? execution.status === "running" && execution.attemptCount === scheduled.owner.executionAttemptCount
      && scheduledTaskGraphContinuationKey(scheduled.owner, scheduled.attestation) === scheduled.continuationKey
      && scheduledTaskGraphClaimMatches(execution.state, scheduled.continuationKey, scheduled.owner, scheduled.claimToken)
      ? execution.attemptCount : null
    : await claimAgentExecution({
        id: execution.id, userId: input.userId,
        ...(!input.turnId && input.workerTaskId && input.expectedAttemptCount !== undefined
          ? { sessionId: recorder.sessionId, workerTaskId: input.workerTaskId, expectedAttemptCount: input.expectedAttemptCount }
          : {}),
      })
  if (attemptCount === null) return null
  const { isCurrentAttempt, finishAttempt, canPublishAttemptResult, recorderOwner, cleanupAnalyzeSourceChanged } = createRunAttemptOwnership({
    id: execution.id, userId: input.userId, sessionId: recorder.sessionId, attemptCount,
    turnId: recorder.getTurnId, signal: input.signal,
  })
  const finishOwnedAttempt = scheduled
    ? (status: "completed" | "failed", error?: string | null) => finishScheduledTaskGraphExecution({ state: scheduledState, owner: scheduled.owner, key: scheduled.continuationKey, claimToken: scheduled.claimToken, status, error, assertOwnerCurrent: assertScheduledOwnerCurrent })
    : finishAttempt
  if (!await isCurrentAttempt()) return null
  try {
    if (!await recorder.activate({ executionAttempt: { id: execution.id, attemptCount }, signal: input.signal,
      assertCurrent: isCurrentAttempt })) return null
  } catch (error) {
    if (error instanceof AgentExecutionCancelledError || !await isCurrentAttempt()) return null
    const failed = await finishOwnedAttempt("failed", error instanceof Error ? error.message : "Unable to activate agent session")
    if (failed) console.warn("Failed to activate agent session", error)
    return null
  }
  if (!await isCurrentAttempt()) return null
  let scheduledQuestionPersistenceFailed = false;
  const eventWriter = createDurableEventWriter({
    record: async (event, data) => {
      if (!scheduled || event !== "orchestrator_question") return recorder.record(event, data);
      try {
        const question = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
        const waitId = typeof question?.id === "string" ? question.id : question?.questionId;
        if (typeof waitId !== "string" || typeof question?.stage !== "string") throw new AgentExecutionCancelledError();
        const waitingState = await persistScheduledTaskGraphWaitMarker({ state: scheduledState, owner: scheduled.owner,
          key: scheduled.continuationKey, claimToken: scheduled.claimToken, waitId, stage: question.stage, assertOwnerCurrent: assertScheduledOwnerCurrent });
        if (!waitingState) throw new AgentExecutionCancelledError();
        scheduledState = waitingState;
        return await recorder.record(event, data);
      } catch (error) {
        scheduledQuestionPersistenceFailed = true;
        throw error;
      }
    },
    publish: (event, data) => {
      events.push({ event, data, at: new Date().toISOString() });
      input.emit?.(event, data);
    },
    onError: error => console.warn("Failed to record agent session event", error),
  });
  const emit = (event: string, data: unknown) => eventWriter.emit(event, data);
  const finalize = async (status: "completed" | "failed", report: RunReport | null): Promise<boolean> => {
    await eventWriter.drain();
    const owner = recorderOwner(status);
    return recorder.finalize({ status, report, ...(owner ? { owner } : {}) });
  };
  const failPreflight = async (message: string, error: string) => {
    if (!await isCurrentAttempt()) return null
    const failed = await finishOwnedAttempt("failed", error)
    if (!failed || !await canPublishAttemptResult("failed")) return null
    emit("error", { message })
    await eventWriter.drain()
    if (!await finalize("failed", null)) return null
    await saveHistory(input.userId, events, startedAt, null, true); return null
  }
  try {
    if (!await isActiveAccount(input.userId)) {
      if (!await isCurrentAttempt()) return null
      return await failPreflight("Account is not active.", "Account is not active")
    }
    if (!await isCurrentAttempt()) return null
    const agentConfig = await db.agentConfig.findUnique({ where: { userId: input.userId } });
    if (!await isCurrentAttempt()) return null
    if (!agentConfig) return await failPreflight("Agent not configured. Save settings first.", "Agent not configured")
    const hasAutomationSession = Boolean(input.sessionId || input.executionId)
    const automationEvent = hasAutomationSession
      ? await db.agentTranscriptEvent.findFirst({
          where: { sessionId: recorder.sessionId, type: "automation_started" },
          orderBy: { createdAt: "desc" },
          select: { data: true },
        })
      : null;
    if (!await isCurrentAttempt()) return null
    const scheduledSnapshot = scheduled ? parseScheduledAutomationSnapshot(scheduled.snapshot) : null;
    const overrides = scheduledSnapshot
      ? automationRunOverrides({ automation: scheduledSnapshot })
      : automationRunOverrides(automationEvent?.data);
    const effectiveConfig = withAutomationOverrides(pipelineAgentConfigFrom(agentConfig), overrides);
    let resume = scheduled
      ? await db.resume.findFirst({ where: { userId: input.userId },
          orderBy: (await import("./stages/analyze-model-input")).analyzeResumeSelectionOrderBy() })
      : await db.resume.findFirst({ where: { userId: input.userId, isDefault: true } });
    if (!await isCurrentAttempt()) return null
    if (!resume && !scheduled) { resume = await db.resume.findFirst({ where: { userId: input.userId }, orderBy: { createdAt: "desc" } }); if (!await isCurrentAttempt()) return null }
    if (!resume) return await failPreflight("No resume found. Create a resume first.", "No resume found")
    const roleConfigs = toRoleConfigMap(await loadRoleConfigs(input.userId));
    if (!await isCurrentAttempt()) return null
    const pipelineInput: PipelineCtx = {
      userId: input.userId,
      sessionId: recorder.sessionId,
      turnId: recorder.getTurnId(),
      questionProjectionMode: input.turnId || input.questionId?.includes(":canonical:") || (!input.questionId && dualWrite) ? "canonical" : "legacy",
      resumeQuestionId: input.questionId,
      agentCfg: effectiveConfig,
      roleConfigs,
      resumeText: resumeToText(resume.content as unknown as ResumeContent).slice(0, 2500),
      resumeContent: resume.content as unknown as ResumeContent,
      defaultResume: {
        id: resume.id, name: resume.name, templateId: resume.templateId ?? null,
        templateOptions: resume.templateOptions, directionId: resume.directionId ?? null,
        basicsDetached: resume.basicsDetached ?? false,
      },
      aiConfig: input.aiConfig,
      executionAttempt: { id: execution.id, attemptCount },
      assertExecutionCurrent: async () => Boolean(await db.agentExecution.findFirst({
        where: { id: execution.id, userId: input.userId, status: "running", attemptCount },
        select: { id: true },
      })) && await scheduledOwnerIsCurrent(),
      ...(scheduled ? { scheduledTaskGraphOwnerFence: {
        owner: scheduled.owner,
        key: scheduled.continuationKey,
        claimToken: scheduled.claimToken,
        assertCurrent: assertScheduledOwnerCurrent,
      } } : {}),
      autonomous: input.autonomous,
      emit,
      signal: input.signal,
      resumeState: checkpointState(execution.state),
      checkpoint: async state => {
        if (!await isActiveAccount(input.userId)) throw new Error("Account is not active")
        const persistedCheckpoint = scheduled ? serializeScheduledTaskGraphCheckpoint(state) : state
        if (!persistedCheckpoint) throw new AgentExecutionCancelledError()
        const saved = scheduled
          ? await saveScheduledTaskGraphCheckpoint({ expectedState: scheduledState, state: persistedCheckpoint, owner: scheduled.owner,
              key: scheduled.continuationKey, claimToken: scheduled.claimToken, assertOwnerCurrent: assertScheduledOwnerCurrent })
          : await saveExecutionCheckpoint({ id: execution.id, userId: input.userId, attemptCount, state: persistedCheckpoint })
        if (!saved) throw new AgentExecutionCancelledError()
        if (scheduled) scheduledState = persistedCheckpoint;
      },
    };
    if (scheduled && scheduled.prepareProof === undefined) {
      const checkpointProof = await runScheduledTaskGraphAnalyzeOnly({ ...scheduled, context: pipelineInput,
        state: scheduledState, onStateChange: state => { scheduledState = state; } });
      await eventWriter.drain();
      return checkpointProof;
    }
    const preparedResume = await prepareRunResumeState({ executionState: execution.state, scheduledState, scheduled, assertScheduledOwnerCurrent, assertScheduledAnalyzeSourcesCurrent: tx => assertScheduledTaskGraphAnalyzeCheckpointSourcesCurrent(tx, pipelineInput, scheduledState) }); scheduledState = preparedResume.scheduledState
    const resumeState = preparedResume.resumeState
    if (scheduled?.prepareProof !== undefined && scheduled.gateCompletionProof === undefined) { await eventWriter.drain(); return { status: "gate_checkpointed" } }
    const report = await runPipeline(scheduledTaskGraphRunContext(pipelineInput, resumeState, scheduled));
    const finished = await finishOwnedAttempt("completed")
    if (!finished || !await canPublishAttemptResult("completed")) return null
    if (report.pending > 0 && scheduled?.action !== "scheduled_audit_execute") {
      const owner = recorderOwner("completed");
      const paused = await recorder.pause(
        `${report.pending} application package${report.pending === 1 ? " is" : "s are"} ready for your review and final submit authorization.`,
        "reviewer",
        ...(owner ? [owner] : []),
      )
      if (!paused) return null
    } else {
      if (!await finalize("completed", report)) return null
    }
    await saveHistory(input.userId, events, startedAt, report);
    return report;
  } catch (error) {
    const outcome = await handleAgentPipelineFailure({
      error, scheduled: Boolean(scheduled), signal: input.signal, scheduledQuestionPersistenceFailed,
      cleanupAnalyzeSourceChanged,
      drainEvents: eventWriter.drain, isCurrentAttempt, scheduledOwnerIsCurrent,
      recorderOwner, pause: (message, stage, owner) => recorder.pause(message,
        stage as "scout" | "analyst" | "writer" | "reviewer" | "executor" | "auditor", owner),
      finishAttempt: finishOwnedAttempt, canPublish: canPublishAttemptResult, emit, finalize,
      saveFailedHistory: () => saveHistory(input.userId, events, startedAt, null, true),
    })
    if (outcome.kind === "throw") throw outcome.error
    return outcome.result
  }
}
