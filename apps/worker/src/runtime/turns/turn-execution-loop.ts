import type { ModelContinuation } from "@jobcopilot/agent-model"
import { createHash } from "node:crypto"
import { createTurnBudgetLedger, type TurnBudgetLimits } from "../budget.js"
import { createProgressDetector, progressCheckpointFromStepContext } from "../progress.js"
import { normalizeProjectedToolCallIds, projectChildToolCallIdsForModelContext, scopeChildExecutionReceipts } from "./turn-tool-call-id-projection.js"
import { type ModelStepResult } from "./turn-engine-model.js"
import { prepareTurnExecutionModelRequest, runTurnExecutionModelStep } from "./turn-execution-model-step.js"
import { schedulePlanSchemaRepair, withPlanSchemaRepairSnapshot } from "./turn-execution-plan-repair.js"
import { TurnEngineError, toRepositoryJson, type TurnEngineResult, type TurnEngineStep } from "./turn-engine-types.js"
import { publishCommentary, publishReasoningSummary, TurnExecutionEventWriter } from "./turn-execution-events.js"
import { READ_TASK_GRAPH_DENIAL_CHECKPOINT, RESET_NATIVE_SEMANTIC_PROGRESS, type TurnExecutionOptions } from "./turn-execution-types.js"
import { assertExecutionAlive, assertModelAllowance, makeExecutionId, resumedBudgetLimits, withRemainingTurnStepBudget } from "./turn-engine-helpers.js"
import { buildCognitiveActionAgenda, excludeUnconsumedRootReferenceFromAgenda } from "./cognitive-action-agenda.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { buildCognitiveAgendaStepReceipt } from "./cognitive-agenda-progress-delta.js"
import { hasFreshSteering, recoverPersistedToolCalls, rememberSteeringMarkers, withServerGeneratedFinalDependencyWait } from "./turn-execution-tools.js"
import { stopForRepeatedTaskGraphDenial } from "./turn-execution-final-candidate.js"
import { nativeQuestionCallId, recoverPendingNativeQuestion } from "./turn-execution-question.js"
import { hasNewlyAcceptedInput } from "../context/step-context-support.js"
import { handoffRecoveredArchivedWait } from "./turn-execution-wait.js"
import { assertFinalDependencyWaitAvailable, prepareFinalDependencyWaitCall } from "./turn-execution-final-dependency-wait.js"
import { executeTurnToolStep } from "./turn-execution-tool-step.js"
import { createTaskGraphDenialProgressTracker } from "./task-graph-denial-progress.js"
import { applyVerifiedScheduledPostGateRecovery, isScheduledPostGateRecoveryBlock, retireScheduledPostGateRecovery, SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY } from "./completion-recovery-context.js"
import { takeRecoveredScheduledPipelineCandidate } from "../subagents/scheduled-pipeline-candidate-store.js"
import { resolveTurnFinalAnswerMarkers } from "./turn-execution-evidence.js"
import { completeTurnExecutionFinalAnswer, replayScheduledFinalAnswer } from "./turn-execution-final-answer.js"
import { discoveryReplayOverflowStepIds, hasAcceptedAgentPlan } from "./turn-execution-loop-support.js"
import { scheduledPipelineRecoveryStepMarker, withScheduledPipelineRecoveryStepProfile } from "../subagents/scheduled-pipeline-recovery-step.js"
import { bindRootTerminalModelRequest, prepareRootBudgetWakeModelRequest, replayRootBudgetCandidateStart, rootTerminalResultsContextInput,
  selectRootBudgetStep, startRootBudgetLoopStep } from "./turn-execution-root-budget-wait.js"
import { handleTurnExecutionStepError, matchedTaskGraphDenialCheckpoint, terminalizeTurnExecutionError, withTaskGraphDenialCheckpoint } from "./turn-engine-no-progress-terminalization.js"
const DEFAULT_MAX_STEPS = 32; type ObjectiveProgressContextBuilder = TurnExecutionOptions["contextBuilder"] & { readonly objectiveProgressGoalRevision?: () => string | undefined }
export async function runTurnExecutionLoop(options: TurnExecutionOptions): Promise<TurnEngineResult> {
  const signal = options.signal ?? new AbortController().signal, now = options.now ?? (() => new Date()), writer = new TurnExecutionEventWriter({ ...options, signal, now })
  const baseBudget: TurnBudgetLimits = { ...options.budget, maxSteps: options.budget?.maxSteps ?? options.maxSteps ?? DEFAULT_MAX_STEPS }, budget = createTurnBudgetLedger(resumedBudgetLimits(baseBudget, options.resume) ?? {})
  let sharedRemainingTurnSteps: number | undefined
  const executionOptions = withRemainingTurnStepBudget(options, budget, () => sharedRemainingTurnSteps)
  const progress = createProgressDetector(options.noProgressRepeatLimit ?? 2), denialProgress = createTaskGraphDenialProgressTracker(options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId ? options.resume?.taskGraphDenialProgress : undefined)
  let snapshot = options.snapshot, inputThroughSequence = options.resume?.inputThroughSequence ?? 0n, consumedInputIds: readonly string[] = options.resume?.consumedInputIds ?? []
  let steps = options.resume?.stepCount ?? 0, toolCalls = options.resume?.toolCallCount ?? 0
  let continuation: ModelContinuation | undefined, childToolReplayReceipts = options.childToolReplayReceipts ?? [], childWaitReplayReceipts = options.childWaitReplayReceipts ?? []
  const canonicalRootTurn = options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId
  let planSchemaRepair = canonicalRootTurn ? options.resume?.planSchemaRepair : undefined
  let recoveredCandidate = options.recoveredFinalCandidate, recoveredScheduledCandidate: ReturnType<typeof takeRecoveredScheduledPipelineCandidate> = undefined
  if (options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId && recoveredCandidate !== undefined) recoveredScheduledCandidate = takeRecoveredScheduledPipelineCandidate({ owner: options.identity, candidateText: recoveredCandidate })
  let steeringMarkerState = options.steeringMarkerState, priorAgendaReceipt = options.resume?.cognitiveAgendaReceipt; const seenCallIds = new Set<string>()
  let lastStep: TurnEngineStep | null = null, closedSteps = new Set<string>(), receiptClosedSteps = new Set<string>()
  try {
    await writer.append("turn.started", options.identity.turnId, null,
      { goal: options.goal, taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId }, "turn-started")
    if (options.recoveredWaitControl) { const recoveredWait = await handoffRecoveredArchivedWait(options, writer, options.recoveredWaitControl, { stepCount: steps, toolCallCount: toolCalls }, now); if (recoveredWait) return recoveredWait }
    let recoveredToolObservations: Awaited<ReturnType<typeof recoverPersistedToolCalls>>
    try {
      recoveredToolObservations = await recoverPersistedToolCalls(executionOptions, writer, now)
    } catch (error: unknown) {
      const replayStepIds = discoveryReplayOverflowStepIds(error)
      for (const stepId of replayStepIds) {
        try {
          await handleTurnExecutionStepError({ error, options, writer, step: { id: stepId, ordinal: Math.max(0, (options.resume?.nextOrdinal ?? 1) - 1) },
            stepOutput: null, questionIntentCallId: null, executionOptions, signal, now, closedSteps, receiptClosedSteps })
        } catch (stepError: unknown) {
          if (stepError !== error) throw stepError
        }
      }
      throw error
    }
    if (recoveredToolObservations.length > 0) snapshot = { ...snapshot, toolObservations: [...snapshot.toolObservations, ...recoveredToolObservations] }
    const recoveredQuestion = await recoverPendingNativeQuestion(executionOptions, now, steps, toolCalls)
    if (recoveredQuestion) return recoveredQuestion
    if (recoveredScheduledCandidate && !options.resume) {
      throw new TurnEngineError("persistence_conflict", "Scheduled candidate recovery does not match the next durable step")
    }
    for (let ordinal = options.resume?.nextOrdinal ?? 0; ; ordinal += 1) {
      assertExecutionAlive(options, signal)
      const replayCandidate = recoveredScheduledCandidate && ordinal === options.resume?.nextOrdinal ? recoveredScheduledCandidate : undefined
      const replayScheduled = replayCandidate !== undefined
      const tail = replayCandidate?.recoveryTail
      const existingRecovery = tail?.status === "streaming" ? tail : undefined
      const recoveryStepId = replayCandidate ? existingRecovery?.marker.recoveryStepId
        ?? makeExecutionId(options, `scheduled-recovery:${createHash("sha256").update(replayCandidate.recoverySource.sourceEventId, "utf8").digest("hex")}:${(tail?.marker.recoveryCursor ?? 0) + 1}`) : undefined
      const recoveryMarker = replayCandidate ? existingRecovery?.marker ?? scheduledPipelineRecoveryStepMarker({
        owner: replayCandidate.recoverySource.owner, source: replayCandidate.recoverySource, recoveryStepId: recoveryStepId!,
        recoveryCursor: (tail?.marker.recoveryCursor ?? 0) + 1, inputThroughSequence: inputThroughSequence.toString(),
        ...(tail ? { previous: tail.marker } : {}),
      }) : undefined
      if (!replayScheduled) budget.reserveStep(); if (!replayScheduled || !existingRecovery) steps += 1
      const stepId = recoveryStepId ?? makeExecutionId(options, `step:${ordinal}`)
      const stepStartOrdinal = existingRecovery?.ordinal ?? ordinal
      const recoveryInputThroughSequence = recoveryMarker ? BigInt(recoveryMarker.inputThroughSequence) : inputThroughSequence
      const modelProfileSnapshot = recoveryMarker
        ? existingRecovery?.modelProfileSnapshot ?? withScheduledPipelineRecoveryStepProfile(toRepositoryJson(options.model.profile), recoveryMarker)
        : toRepositoryJson(options.model.profile)
      const stepIntent = { stepId, ordinal: stepStartOrdinal, attempt: options.identity.kind === "task" ? options.identity.attemptCount ?? 1 : 1,
        inputThroughSequence: recoveryInputThroughSequence, consumedInputIds: [], modelProfileSnapshot, now: now() }
      const rootStart = replayScheduled ? null : await startRootBudgetLoopStep(options, writer, stepIntent)
      const selectedStep = await selectRootBudgetStep(options, rootStart, stepIntent)
      if (selectedStep.kind === "waiting") {
        lastStep = selectedStep.step
        return { status: "waiting_for_dependency", waitId: selectedStep.waitId, waitKind: "root_budget", stepCount: steps, toolCallCount: toolCalls }
      }
      const { step, terminalEvaluation: rootTerminalEvaluation, wakeCandidate: rootBudgetWake } = selectedStep
      sharedRemainingTurnSteps = typeof selectedStep.remainingTurnSteps === "number" && Number.isSafeInteger(selectedStep.remainingTurnSteps) && selectedStep.remainingTurnSteps >= 0 ? selectedStep.remainingTurnSteps : undefined
      lastStep = step
      let stepOutput: ModelStepResult | null = null
      let questionIntentCallId: string | null = null
      try {
        if (replayCandidate) {
          recoveredCandidate = undefined
          const replay = await replayScheduledFinalAnswer({ options, writer, step, candidate: replayCandidate, recoveryMarker, snapshot,
            stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), signal, now, inputThroughSequence, consumedInputIds,
            onSnapshot: next => { snapshot = next }, onOutput: output => { stepOutput = output }, onStepClosed: kind => {
              closedSteps.add(step.id)
              if (kind === "native_semantic_receipt") receiptClosedSteps.add(step.id)
            } })
          const { outcome, replayContext } = replay
          if (outcome.kind === "wait" || outcome.kind === "completed") return outcome.result
          snapshot = applyVerifiedScheduledPostGateRecovery(denialProgress.replan(snapshot, step.id, outcome.feedback, outcome.taskGraphDenialCheckpoint, replayContext), outcome.feedback, outcome[SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]); continuation = undefined; continue
        }
        if (!rootBudgetWake && !rootTerminalEvaluation) await writer.append("step.started", step.id, null, { stepId: step.id, ordinal: step.ordinal, taskId: options.identity.taskId }, `step-started:${step.id}`)
        if (options.identity.kind === "turn" && options.refreshTaskGraphBeforeStep) snapshot = await options.refreshTaskGraphBeforeStep(snapshot)
        const toolCallProjection = options.identity.kind === "task" && options.identity.taskId !== options.identity.rootTaskId ? projectChildToolCallIdsForModelContext(snapshot, options.identity, step.id, childToolReplayReceipts, childWaitReplayReceipts) : undefined
        const context = await options.contextBuilder.build({
          scope: options.scope, identity: options.identity, stepId: step.id, snapshot: toolCallProjection?.snapshot ?? (canonicalRootTurn && planSchemaRepair?.retryPending ? withPlanSchemaRepairSnapshot(snapshot, step.id) : snapshot),
          rootInputId: step.ordinal === 0 ? options.rootInputId : undefined, now: now(),
          rootContextInputId: options.rootContextInputId,
          taskId: options.identity.taskId,
          steeringMarkerState,
          ...(rootBudgetWake ? { rootBudgetWait: { waitId: rootBudgetWake.waitId, outcomeDigest: rootBudgetWake.outcomeDigest, projection: rootBudgetWake.projection } } : {}),
          ...(rootTerminalEvaluation ? { rootTerminalResults: rootTerminalResultsContextInput(rootTerminalEvaluation) } : {}),
        })
        const freshSteering = hasFreshSteering(context, consumedInputIds), acceptedInput = hasNewlyAcceptedInput(context, consumedInputIds)
        if (acceptedInput) { options.completionGate?.[RESET_NATIVE_SEMANTIC_PROGRESS]?.(); denialProgress.clear(); snapshot = retireScheduledPostGateRecovery(snapshot) }
        const newlyObservedMarkers = context.steeringMarkerControl?.newlyObservedMarkers ?? []
        if (newlyObservedMarkers.length > 0) steeringMarkerState = rememberSteeringMarkers(steeringMarkerState, newlyObservedMarkers)
        inputThroughSequence = context.inputThroughSequence
        consumedInputIds = context.consumedInputIds
        // The model sees the durable root background, but later agenda receipts must not turn it into actionable pending input.
        const agendaContext = excludeUnconsumedRootReferenceFromAgenda(context, ordinal > 0 ? options.rootContextInputId : undefined)
        const readCheckpoint = options.completionGate?.[READ_TASK_GRAPH_DENIAL_CHECKPOINT]
        const checkpoint = await matchedTaskGraphDenialCheckpoint(denialProgress.shouldStop, context, options.identity.rootTaskId, readCheckpoint)
        if (checkpoint) {
          const terminal = await stopForRepeatedTaskGraphDenial({ options: withTaskGraphDenialCheckpoint(options, checkpoint, readCheckpoint), writer, step, context, stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), now })
          closedSteps.add(step.id); return terminal
        }
        const previousGoalRevision = priorAgendaReceipt?.goalRevision, receipt = buildCognitiveAgendaStepReceipt({ scope: { sessionId: options.identity.sessionId, turnId: options.identity.turnId, taskId: options.identity.taskId, stepId: step.id }, rootTaskId: options.identity.rootTaskId,
          context: agendaContext, agenda: buildCognitiveActionAgenda(agendaContext, { freshSteering }), previousReceipt: priorAgendaReceipt,
          objectiveProgressGoalRevision: (options.contextBuilder as ObjectiveProgressContextBuilder).objectiveProgressGoalRevision, inputThroughSequence, consumedInputIds })
        const receiptKey = cognitiveAgendaReceiptIdempotencyKey(step.id)
        if (!receipt || !receiptKey) throw new TurnEngineError("invalid_output", "Cognitive agenda receipt could not be built")
        const persistAgenda = async () => {
          try { await writer.append(COGNITIVE_AGENDA_EVENT_TYPE, step.id, null, receipt, receiptKey); priorAgendaReceipt = receipt }
          catch { throw new TurnEngineError("persistence_conflict", "Cognitive agenda receipt could not be persisted") }
        }
        if (!rootBudgetWake) await persistAgenda()
        const goalChanged = previousGoalRevision !== undefined && previousGoalRevision !== receipt.goalRevision; if (goalChanged) snapshot = retireScheduledPostGateRecovery(snapshot)
        const requestContext = acceptedInput || goalChanged ? { ...context, blocks: context.blocks.filter(block => !isScheduledPostGateRecoveryBlock(block)) } : context
        if (freshSteering) recoveredCandidate = undefined
        let answerEvidenceBindingMap: ReturnType<typeof prepareTurnExecutionModelRequest>["bindingMap"] = null
        let output: ModelStepResult
        if (recoveredCandidate !== undefined) {
          if (rootBudgetWake) throw new TurnEngineError("persistence_conflict", "Root wait recovery cannot reuse a prior final candidate")
          output = { text: recoveredCandidate, reasoningSummary: "", toolCalls: [], provider: "recovered", model: "recovered", finishReason: "stop", usage: null, continuation: null }
          recoveredCandidate = undefined
        } else {
          assertModelAllowance(budget.snapshot())
          const prepared = rootBudgetWake
            ? await prepareRootBudgetWakeModelRequest({ options, context: requestContext, snapshot, stepId: step.id, signal, continuation,
              freshSteering: options.identity.kind === "turn" && freshSteering, cognitiveAgendaReceipt: receipt, waitId: rootBudgetWake.waitId })
            : prepareTurnExecutionModelRequest({ options, context: requestContext, snapshot, stepId: step.id, signal,
              continuation, freshSteering: options.identity.kind === "turn" && freshSteering, cognitiveAgendaReceipt: receipt })
          const terminalBinding = rootTerminalEvaluation ? await bindRootTerminalModelRequest({ options, writer, stepId: step.id,
            context: requestContext, preparedRequest: prepared.request }) : undefined
          const preparedRequest = terminalBinding ? { ...prepared, request: terminalBinding.request } : prepared
          if (rootBudgetWake) {
            await replayRootBudgetCandidateStart(writer, step, options.identity.taskId, rootBudgetWake.stepStartedCausationId)
            await persistAgenda()
          }
          answerEvidenceBindingMap = preparedRequest.bindingMap
          const reservation = budget.reserveModel()
          if (canonicalRootTurn && planSchemaRepair?.retryPending) planSchemaRepair = { ...planSchemaRepair, retryPending: false }
          output = await runTurnExecutionModelStep({ options, writer: terminalBinding?.writer ?? writer, stepId: step.id, request: preparedRequest.request, reservation,
            classifyRootPlanSchemaRejection: canonicalRootTurn, now: now(),
            onUsageAccepted: accepted => { stepOutput = accepted } })
        }
        output = toolCallProjection ? { ...output, toolCalls: normalizeProjectedToolCallIds(output.toolCalls, toolCallProjection) } : output; stepOutput = output; continuation = output.continuation ?? undefined
        if (rootTerminalEvaluation && output.toolCalls.length > 0) throw new TurnEngineError("budget_exhausted", "Root all-terminal evaluation has no additional tool Step budget")
        if (output.planSchemaRejection === "invalid_arguments") {
          planSchemaRepair = await schedulePlanSchemaRepair({ identity: options.identity, store: options.store, writer, step, output,
            now: now(), alreadyUsed: !canonicalRootTurn || planSchemaRepair !== undefined && !planSchemaRepair.retryPending, onStepClosed: () => closedSteps.add(step.id) }); continue
        }
        await publishReasoningSummary(writer, options, step, resolveTurnFinalAnswerMarkers(output.reasoningSummary, null).text, now)
        let actionableOutput = output
        let generatedDependencyWait = false
        if (output.toolCalls.length === 0 && output.finishReason === "stop" && output.provider !== "recovered" && options.identity.kind === "task" && options.prepareFinalDependencyWait) {
          assertExecutionAlive(options, signal)
          const waitRequest = await options.prepareFinalDependencyWait({ identity: options.identity, step, context, snapshot, signal,
            ...(toolCallProjection ? { toolCallAliases: toolCallProjection.aliasToCanonical } : {}) })
          assertExecutionAlive(options, signal)
          const waitCall = prepareFinalDependencyWaitCall(options.identity, step, waitRequest)
          if (waitCall) {
            assertFinalDependencyWaitAvailable(options, waitCall)
            actionableOutput = { ...output, toolCalls: [waitCall] }
            generatedDependencyWait = true
          }
        }
        if (actionableOutput.toolCalls.length > 0) {
          const questionCallId = nativeQuestionCallId(actionableOutput, options.identity)
          if (questionCallId && (!executionOptions.store.stageQuestionUsage || !executionOptions.store.cancelPausedQuestion)) throw new TurnEngineError("invalid_output", "Native question store is unavailable")
          questionIntentCallId = questionCallId
          denialProgress.clear(); progress.observe({ snapshot, toolCalls: actionableOutput.toolCalls }, progressCheckpointFromStepContext(context))
          budget.reserveToolCalls(actionableOutput.toolCalls.length)
          if (!generatedDependencyWait && output.text) await publishCommentary(writer, options, step, resolveTurnFinalAnswerMarkers(output.text, null).text, now)
          const toolStep = await executeTurnToolStep({
            options, executeOptions: generatedDependencyWait ? withServerGeneratedFinalDependencyWait(executionOptions, step.id, actionableOutput.toolCalls[0]!.id) : executionOptions,
            writer, step, output: actionableOutput, snapshot, seenCallIds, signal, now, steeringMarkerState,
            questionIntentCallId, closedSteps, resetContinuation: () => { continuation = undefined },
            excludedToolCallIds: new Set(toolCallProjection ? [...toolCallProjection.aliasToReceipt.values()].map(receipt => receipt.toolCallId) : []),
            onToolCallsSettled: persisted => { budget.accountToolCalls(actionableOutput.toolCalls.length); toolCalls += persisted },
            onOutcome: outcome => {
              if (toolCallProjection && options.identity.kind === "task") {
                [childToolReplayReceipts, childWaitReplayReceipts] = scopeChildExecutionReceipts(
                  childToolReplayReceipts, childWaitReplayReceipts, outcome.receipts, options.identity, step.id,
                )
              }
              snapshot = outcome.snapshot
              if (hasAcceptedAgentPlan(actionableOutput, snapshot)) snapshot = retireScheduledPostGateRecovery(snapshot)
              steeringMarkerState = outcome.steeringMarkerState
            },
          })
          if (toolStep.kind === "question_wait") return { ...toolStep.wait, stepCount: steps, toolCallCount: toolCalls }
          if (toolStep.wait) return { ...toolStep.wait, stepCount: steps, toolCallCount: toolCalls }
          continue
        }
        const outcome = await completeTurnExecutionFinalAnswer({ options, writer, step, output, bindingMap: answerEvidenceBindingMap,
          snapshot, stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), signal, now, onStepClosed: kind => {
            closedSteps.add(step.id)
            if (kind === "native_semantic_receipt") receiptClosedSteps.add(step.id)
          } })
        if (outcome.kind === "wait" || outcome.kind === "completed") return outcome.result
        snapshot = applyVerifiedScheduledPostGateRecovery(denialProgress.replan(snapshot, step.id, outcome.feedback, outcome.taskGraphDenialCheckpoint, context), outcome.feedback, outcome[SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]); continuation = undefined; continue
      } catch (error: unknown) {
        await handleTurnExecutionStepError({ error, options, writer, step, stepOutput, questionIntentCallId, executionOptions, signal, now, closedSteps, receiptClosedSteps })
      }
    }
  } catch (error: unknown) {
    return terminalizeTurnExecutionError({ error, options, writer, signal, lastStep, stepOpen: !!lastStep && !closedSteps.has(lastStep.id),
      stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), now, inputThroughSequence, consumedInputIds })
  }
}
