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
import { assertExecutionAlive, assertModelAllowance, assertPreAgendaContext, discoveryReplayOverflowStepIds, hasAcceptedAgentPlan, makeExecutionId, reopenOrRetirePreAgendaStep, resumedBudgetLimits, retiredPriorAgendaReceipt, retirePreAgendaStep, withRemainingTurnStepBudget, type ObjectiveProgressContextBuilder } from "./turn-engine-helpers.js"
import { excludeUnconsumedRootReferenceFromAgenda } from "./cognitive-action-agenda.js"
import { hasFreshSteering, recoverPersistedToolCalls, rememberSteeringMarkers, withServerGeneratedFinalDependencyWait } from "./turn-execution-tools.js"
import { stopForRepeatedTaskGraphDenial } from "./turn-execution-final-candidate.js"
import { assertTurnLocationRenewalSteering, enforceLocationRenewalOutput, locationRenewalModelRequest, nativeQuestionCallId, readTurnLocationRenewal, recoverPendingNativeQuestion } from "./turn-execution-question.js"
import { hasNewlyAcceptedInput } from "../context/step-context-support.js"
import { handoffRecoveredArchivedWait } from "./turn-execution-wait.js"
import { assertFinalDependencyWaitAvailable, prepareFinalDependencyWaitCall } from "./turn-execution-final-dependency-wait.js"
import { executeTurnToolStep } from "./turn-execution-tool-step.js"
import { createTaskGraphDenialProgressTracker } from "./task-graph-denial-progress.js"
import { applyVerifiedScheduledPostGateRecovery, retireScheduledPostGateRecovery, SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY } from "./completion-recovery-context.js"
import { takeRecoveredScheduledPipelineCandidate } from "../subagents/scheduled-pipeline-candidate-store.js"
import { resolveTurnFinalAnswerMarkers } from "./turn-execution-evidence.js"
import { completeTurnExecutionFinalAnswer, replayScheduledFinalAnswer } from "./turn-execution-final-answer.js"
import { scheduledPipelineRecoveryStepMarker, withScheduledPipelineRecoveryStepProfile } from "../subagents/scheduled-pipeline-recovery-step.js"
import { bindRootTerminalModelRequest, resolveTurnExecutionAgenda, rootTerminalResultsContextInput, runRootBudgetWakeModelStep, startOrResumeRootBudgetStep } from "./turn-execution-root-budget-wait.js"
import { handleTurnExecutionStepError, matchedTaskGraphDenialCheckpoint, terminalizeTurnExecutionError, withTaskGraphDenialCheckpoint } from "./turn-engine-no-progress-terminalization.js"
import { digestProviderResultUnknownContext, ProviderResultUnknownTerminalError } from "./turn-provider-result-unknown-terminal.js"
const DEFAULT_MAX_STEPS = 32
export async function runTurnExecutionLoop(options: TurnExecutionOptions): Promise<TurnEngineResult> {
  const signal = options.signal ?? new AbortController().signal, now = options.now ?? (() => new Date()), writer = new TurnExecutionEventWriter({ ...options, signal, now })
  const baseBudget: TurnBudgetLimits = { ...options.budget, maxSteps: options.budget?.maxSteps ?? options.maxSteps ?? DEFAULT_MAX_STEPS }, budget = createTurnBudgetLedger(resumedBudgetLimits(baseBudget, options.resume) ?? {})
  let sharedRemainingTurnSteps: number | undefined; const executionOptions = withRemainingTurnStepBudget(options, budget, () => sharedRemainingTurnSteps)
  const progress = createProgressDetector(options.noProgressRepeatLimit ?? 2), denialProgress = createTaskGraphDenialProgressTracker(options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId ? options.resume?.taskGraphDenialProgress : undefined)
  let snapshot = options.snapshot, inputThroughSequence = options.resume?.inputThroughSequence ?? 0n, consumedInputIds: readonly string[] = options.resume?.consumedInputIds ?? []
  let steps = options.resume?.stepCount ?? 0, toolCalls = options.resume?.toolCallCount ?? 0
  let continuation: ModelContinuation | undefined, childToolReplayReceipts = options.childToolReplayReceipts ?? [], childWaitReplayReceipts = options.childWaitReplayReceipts ?? []
  const canonicalRootTurn = options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId; let planSchemaRepair = canonicalRootTurn ? options.resume?.planSchemaRepair : undefined
  let recoveredCandidate = options.recoveredFinalCandidate, recoveredScheduledCandidate: ReturnType<typeof takeRecoveredScheduledPipelineCandidate> = undefined; if (options.identity.kind === "turn" && options.identity.taskId === options.identity.rootTaskId && recoveredCandidate !== undefined) recoveredScheduledCandidate = takeRecoveredScheduledPipelineCandidate({ owner: options.identity, candidateText: recoveredCandidate })
  let steeringMarkerState = options.steeringMarkerState, priorAgendaReceipt = options.resume?.cognitiveAgendaReceipt; const seenCallIds = new Set<string>(), renewal = readTurnLocationRenewal(options), locationRenewal = renewal !== undefined
  let lastStep: TurnEngineStep | null = null, closedSteps = new Set<string>(), receiptClosedSteps = new Set<string>(), protectingReopen = !!(options.resume?.preAgendaStep || options.resume?.retiredAgendaStep)
  try {
    const recovered = await reopenOrRetirePreAgendaStep(options, signal, now)
    let preAgendaStep = recovered.step; const retired = recovered.retired
    if (retired) { protectingReopen = false; closedSteps.add(retired.stepId) }
    let nextOrdinal = options.resume?.nextOrdinal ?? 0, retiredContinuation = options.resume?.retiredAgendaStep
    if (retiredContinuation && (preAgendaStep || options.toolCallRecovery?.length || options.recoveredWaitControl || options.childWaitClaimRecovery
      || options.childWaitOrphanRecovery || options.recoveredFinalCandidate !== undefined)) throw new TurnEngineError("persistence_conflict", "Retired agenda recovery is inconsistent")
    await writer.append("turn.started", options.identity.turnId, null, { goal: options.goal, taskId: options.identity.taskId, rootTaskId: options.identity.rootTaskId }, "turn-started")
    if (retired) writer.seedCausationId(retired.eventId)
    if (options.recoveredWaitControl) {
      if (locationRenewal) throw new TurnEngineError("persistence_conflict", "Objective location renewal has another archived wait")
      const recoveredWait = await handoffRecoveredArchivedWait(options, writer, options.recoveredWaitControl, { stepCount: steps, toolCallCount: toolCalls }, now); if (recoveredWait) return recoveredWait
    }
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
    const recoveredQuestion = await recoverPendingNativeQuestion(executionOptions, now, steps, toolCalls); if (recoveredQuestion) return recoveredQuestion
    if (recoveredScheduledCandidate && (!options.resume || renewal)) {
      throw new TurnEngineError("persistence_conflict", "Scheduled candidate recovery does not match the next durable step")
    }
    for (;;) {
      assertExecutionAlive(options, signal)
      const reuse = preAgendaStep, retiredProof = retiredContinuation, retiredStep = retiredProof?.successor, ordinal = reuse?.step.ordinal ?? retiredStep?.ordinal ?? nextOrdinal++; preAgendaStep = undefined; retiredContinuation = undefined
      if (renewal && ordinal !== renewal.nextOrdinal) throw new TurnEngineError("persistence_conflict", "Objective location renewal does not match the next durable step")
      if (!reuse && !retiredProof) protectingReopen = false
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
      if (!reuse && !retiredStep && !replayScheduled) budget.reserveStep(); if (!reuse && !retiredStep && (!replayScheduled || !existingRecovery)) steps += 1
      const stepId = reuse?.step.id ?? retiredStep?.stepId ?? recoveryStepId ?? makeExecutionId(options, `step:${ordinal}`)
      const recoveryInputThroughSequence = recoveryMarker ? BigInt(recoveryMarker.inputThroughSequence) : inputThroughSequence
      const modelProfileSnapshot = recoveryMarker ? existingRecovery?.modelProfileSnapshot ?? withScheduledPipelineRecoveryStepProfile(toRepositoryJson(options.model.profile), recoveryMarker) : toRepositoryJson(options.model.profile)
      const stepIntent = { stepId, ordinal: existingRecovery?.ordinal ?? ordinal, attempt: options.identity.kind === "task" ? options.identity.attemptCount ?? 1 : 1,
        inputThroughSequence: reuse?.proof.inputThroughSequence ?? retiredStep?.inputThroughSequence ?? recoveryInputThroughSequence,
        consumedInputIds: reuse?.proof.consumedInputIds ?? retiredStep?.consumedInputIds ?? [], modelProfileSnapshot, now: now() }
      const selectedStep = await startOrResumeRootBudgetStep({ options, writer, intent: stepIntent, replayScheduled, reuseStep: reuse?.step, retiredProof, locationRenewal })
      if (selectedStep.kind === "waiting") {
        lastStep = selectedStep.step; return { status: "waiting_for_dependency", waitId: selectedStep.waitId, waitKind: "root_budget", stepCount: steps, toolCallCount: toolCalls }
      }
      const { step, terminalEvaluation: rootTerminalEvaluation, wakeCandidate: rootBudgetWake } = selectedStep
      if (locationRenewal && (rootBudgetWake || rootTerminalEvaluation)) throw new TurnEngineError("persistence_conflict", "Objective location renewal cannot use a Root budget-bound Step")
      sharedRemainingTurnSteps = typeof selectedStep.remainingTurnSteps === "number" && Number.isSafeInteger(selectedStep.remainingTurnSteps) && selectedStep.remainingTurnSteps >= 0 ? selectedStep.remainingTurnSteps : undefined
      if (retiredProof && !retiredStep) writer.seedCausationId(retiredProof.closeId)
      lastStep = step
      let stepOutput: ModelStepResult | null = null, questionIntentCallId: string | null = null
      try {
        if (renewal && step.ordinal !== renewal.nextOrdinal) throw new TurnEngineError("persistence_conflict", "Objective location renewal Step changed")
        if (replayCandidate) {
          recoveredCandidate = undefined
          const replay = await replayScheduledFinalAnswer({ options, writer, step, candidate: replayCandidate, recoveryMarker, snapshot,
            stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), signal, now, inputThroughSequence, consumedInputIds,
            onSnapshot: next => { snapshot = next }, onOutput: output => { stepOutput = output }, onStepClosed: kind => { closedSteps.add(step.id); if (kind === "native_semantic_receipt") receiptClosedSteps.add(step.id) } })
          const { outcome, replayContext } = replay
          if (outcome.kind === "wait" || outcome.kind === "completed") return outcome.result
          snapshot = applyVerifiedScheduledPostGateRecovery(denialProgress.replan(snapshot, step.id, outcome.feedback, outcome.taskGraphDenialCheckpoint, replayContext), outcome.feedback, outcome[SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]); continuation = undefined; continue
        }
        if (!rootBudgetWake && !rootTerminalEvaluation) {
          if (retiredStep) writer.seedCausationId(retiredStep.committedAgenda?.eventId ?? retiredStep.startEventId)
          else if (reuse?.proof.committedAgenda) writer.seedCausationId(reuse.proof.committedAgenda.eventId)
          else await writer.append("step.started", step.id, null, { stepId: step.id, ordinal: step.ordinal, taskId: options.identity.taskId }, `step-started:${step.id}`)
        }
        if (options.identity.kind === "turn" && options.refreshTaskGraphBeforeStep) snapshot = await options.refreshTaskGraphBeforeStep(snapshot)
        const toolCallProjection = options.identity.kind === "task" && options.identity.taskId !== options.identity.rootTaskId ? projectChildToolCallIdsForModelContext(snapshot, options.identity, step.id, childToolReplayReceipts, childWaitReplayReceipts) : undefined
        const context = await options.contextBuilder.build({ scope: options.scope, identity: options.identity, stepId: step.id,
          snapshot: toolCallProjection?.snapshot ?? (canonicalRootTurn && planSchemaRepair?.retryPending ? withPlanSchemaRepairSnapshot(snapshot, step.id) : snapshot),
          rootInputId: step.ordinal === 0 ? options.rootInputId : undefined, now: now(), rootContextInputId: options.rootContextInputId,
          taskId: options.identity.taskId, steeringMarkerState,
          ...(rootBudgetWake ? { rootBudgetWait: { waitId: rootBudgetWake.waitId, outcomeDigest: rootBudgetWake.outcomeDigest, projection: rootBudgetWake.projection } } : {}),
          ...(rootTerminalEvaluation ? { rootTerminalResults: rootTerminalResultsContextInput(rootTerminalEvaluation) } : {}),
        })
        if (reuse || retiredStep) assertPreAgendaContext(context, reuse?.proof ?? retiredStep!, options.identity)
        const freshSteering = hasFreshSteering(context, reuse?.proof.priorConsumedInputIds ?? retiredStep?.priorConsumedInputIds ?? consumedInputIds), acceptedInput = hasNewlyAcceptedInput(context, reuse?.proof.priorConsumedInputIds ?? retiredStep?.priorConsumedInputIds ?? consumedInputIds)
        assertTurnLocationRenewalSteering(options, freshSteering); if (acceptedInput) { options.completionGate?.[RESET_NATIVE_SEMANTIC_PROGRESS]?.(); denialProgress.clear(); snapshot = retireScheduledPostGateRecovery(snapshot) }
        const newlyObservedMarkers = context.steeringMarkerControl?.newlyObservedMarkers ?? []
        if (newlyObservedMarkers.length > 0) steeringMarkerState = rememberSteeringMarkers(steeringMarkerState, newlyObservedMarkers)
        inputThroughSequence = context.inputThroughSequence
        consumedInputIds = context.consumedInputIds
        // The model sees the durable root background, but later agenda receipts must not turn it into actionable pending input.
        const agendaContext = excludeUnconsumedRootReferenceFromAgenda(context, ordinal > 0 ? options.rootContextInputId : undefined)
        const readCheckpoint = options.completionGate?.[READ_TASK_GRAPH_DENIAL_CHECKPOINT]
        const checkpoint = await matchedTaskGraphDenialCheckpoint(denialProgress.shouldStop, context, options.identity.rootTaskId, readCheckpoint)
        if (checkpoint && !locationRenewal) {
          const terminal = await stopForRepeatedTaskGraphDenial({ options: withTaskGraphDenialCheckpoint(options, checkpoint, readCheckpoint), writer, step, context, stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), now })
          closedSteps.add(step.id); return terminal
        }
        const agendaPlan = await resolveTurnExecutionAgenda({ options, writer, step, context, agendaContext, freshSteering, acceptedInput, reuse, retiredProof, priorAgendaReceipt, inputThroughSequence, consumedInputIds, rootBudgetWake: Boolean(rootBudgetWake) })
        const { agenda, wakeAgenda, persistedAgenda, contextBindingRequired } = agendaPlan; priorAgendaReceipt = agenda.receipt
        const { receipt, goalChanged, requestContext } = agenda
        if (goalChanged) snapshot = retireScheduledPostGateRecovery(snapshot)
        if (freshSteering) recoveredCandidate = undefined
        let answerEvidenceBindingMap: Awaited<ReturnType<typeof prepareTurnExecutionModelRequest>>["bindingMap"] = null
        let output: ModelStepResult
        if (recoveredCandidate !== undefined && !locationRenewal) {
          if (rootBudgetWake) throw new TurnEngineError("persistence_conflict", "Root wait recovery cannot reuse a prior final candidate")
          output = { text: recoveredCandidate, reasoningSummary: "", toolCalls: [], provider: "recovered", model: "recovered", finishReason: "stop", usage: null, continuation: null }
          recoveredCandidate = undefined
        } else {
          assertModelAllowance(budget.snapshot())
          if (canonicalRootTurn && planSchemaRepair?.retryPending) planSchemaRepair = { ...planSchemaRepair, retryPending: false }
          if (rootBudgetWake) {
            const recovered = await runRootBudgetWakeModelStep({ options, writer, step, wakeCandidate: rootBudgetWake, agenda: wakeAgenda!,
              snapshot, signal, continuation, freshSteering: options.identity.kind === "turn" && freshSteering, reserveModel: () => budget.reserveModel(), classifyRootPlanSchemaRejection: canonicalRootTurn, now: now(), onUsageAccepted: accepted => { stepOutput = accepted } })
            answerEvidenceBindingMap = recovered.bindingMap; priorAgendaReceipt = recovered.agenda.receipt; output = recovered.output
          } else {
            const preparedRequest = await prepareTurnExecutionModelRequest({ options, context: requestContext, snapshot, stepId: step.id, signal,
              continuation, freshSteering: options.identity.kind === "turn" && freshSteering, cognitiveAgendaReceipt: receipt, recoveryOrdinal: !acceptedInput && !goalChanged && ordinal === options.resume?.nextOrdinal ? ordinal : undefined })
            assertExecutionAlive(options, signal)
            const terminalBinding = rootTerminalEvaluation ? await bindRootTerminalModelRequest({ options, writer, stepId: step.id, context: requestContext, preparedRequest: preparedRequest.request }) : undefined
            const modelRequest = terminalBinding?.request ?? preparedRequest.request; answerEvidenceBindingMap = preparedRequest.bindingMap
            output = await runTurnExecutionModelStep({ options, writer: terminalBinding?.writer ?? writer, stepId: step.id, request: locationRenewalModelRequest(locationRenewal, modelRequest),
              reservation: budget.reserveModel(), classifyRootPlanSchemaRejection: canonicalRootTurn, now: now(), agendaEventId: persistedAgenda!.agendaEventId,
              contextDigest: contextBindingRequired ? digestProviderResultUnknownContext(requestContext, options.identity, step.id) : null, contextBindingRequired,
              onUsageAccepted: accepted => { stepOutput = accepted } })
          }
        }
        if (retiredProof) protectingReopen = false
        output = enforceLocationRenewalOutput(locationRenewal, output, options.identity)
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
          const toolStep = await executeTurnToolStep({ options,
            executeOptions: generatedDependencyWait ? withServerGeneratedFinalDependencyWait(executionOptions, step.id, actionableOutput.toolCalls[0]!.id) : executionOptions,
            writer, step, output: actionableOutput, snapshot, seenCallIds, signal, now, steeringMarkerState, questionIntentCallId, closedSteps,
            resetContinuation: () => { continuation = undefined },
            excludedToolCallIds: new Set(toolCallProjection ? [...toolCallProjection.aliasToReceipt.values()].map(receipt => receipt.toolCallId) : []),
            onToolCallsSettled: persisted => { budget.accountToolCalls(actionableOutput.toolCalls.length); toolCalls += persisted },
            onOutcome: outcome => {
              if (toolCallProjection && options.identity.kind === "task") [childToolReplayReceipts, childWaitReplayReceipts] = scopeChildExecutionReceipts(childToolReplayReceipts, childWaitReplayReceipts, outcome.receipts, options.identity, step.id)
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
          snapshot, stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), signal, now, onStepClosed: kind => { closedSteps.add(step.id); if (kind === "native_semantic_receipt") receiptClosedSteps.add(step.id) } })
        if (outcome.kind === "wait" || outcome.kind === "completed") return outcome.result
        snapshot = applyVerifiedScheduledPostGateRecovery(denialProgress.replan(snapshot, step.id, outcome.feedback, outcome.taskGraphDenialCheckpoint, context), outcome.feedback, outcome[SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]); continuation = undefined; continue
      } catch (error: unknown) {
        if (error instanceof ProviderResultUnknownTerminalError) {
          if (!error.commit) throw error
          protectingReopen = false; closedSteps.add(step.id)
          return { status: "failed", stepCount: steps, toolCallCount: toolCalls, errorCode: error.commit.errorCode }
        }
        if (protectingReopen) {
          if (!reuse || signal.aborted || options.isOwnershipLost?.(error, signal) || error instanceof Error && error.message === "pre_agenda_commit_unconfirmed") throw error
          const retirement = await retirePreAgendaStep(options)
          if (!retirement) throw error
          protectingReopen = false; closedSteps.add(step.id); writer.seedCausationId(retirement.eventId); continue
        }
        await handleTurnExecutionStepError({ error, options, writer, step, stepOutput, questionIntentCallId, executionOptions, signal, now, closedSteps, receiptClosedSteps })
      }
    }
  } catch (error: unknown) {
    if (protectingReopen) throw error
    return terminalizeTurnExecutionError({ error, options, writer, signal, lastStep, stepOpen: !!lastStep && !closedSteps.has(lastStep.id),
      stepCount: steps, toolCallCount: toolCalls, usage: budget.usage(), now, inputThroughSequence, consumedInputIds })
  }
}
