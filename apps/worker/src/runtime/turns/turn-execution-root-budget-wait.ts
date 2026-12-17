import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type { BudgetReservation } from "../budget.js"
import { rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import type { TurnExecutionOptions } from "./turn-execution-options.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { TurnEngineError, type TurnEngineStep } from "./turn-engine-types.js"
import type { RootBudgetWakeCandidate } from "./root-budget-wait-wake-store.js"
import type { RootStepOrWaitResult } from "./root-budget-wait-step-store.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { prepareTurnExecutionModelRequest, runTurnExecutionModelStep } from "./turn-execution-model-step.js"
import type { ModelStepResult } from "./turn-engine-model.js"
import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import type { CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { isScheduledPostGateRecoveryBlock } from "./completion-recovery-context.js"
import { assertExecutionAlive, resolveCommittedAgendaReceipt, retiredPriorAgendaReceipt, type ObjectiveProgressContextBuilder } from "./turn-engine-helpers.js"
import { persistTurnExecutionAgenda, type PersistedTurnExecutionAgenda } from "./turn-execution-agenda.js"
import { digestProviderResultUnknownContext } from "./turn-provider-result-unknown-terminal.js"
import { rootTerminalResultsProjectionDigest, type RootTerminalResultsContextInput } from "./root-budget-terminal-result-model-request.js"
import type { RootTerminalEvaluationBindingResult, RootTerminalEvaluationStartResult } from "./root-budget-terminal-result-store.js"
import type { PreAgendaStepResume } from "./turn-committed-agenda-resume.js"

export type RootTerminalEvaluationLoopStart = Readonly<{ kind: "terminal_evaluation"; step: TurnEngineStep; projection: RootAllTerminalResultProjection;
  startedEventId: string; startedCausationId: string; remainingTurnSteps: number }>
export type RootBudgetLoopStartResult = RootStepOrWaitResult | RootBudgetWakeCandidate
  | Readonly<{ kind: "blocked"; errorCode: "root_budget_wait_all_terminal_evidence_unavailable" }> | RootTerminalEvaluationLoopStart
type StepIntent = Readonly<{ stepId: string; ordinal: number; attempt: number; inputThroughSequence: bigint; consumedInputIds: readonly string[];
  modelProfileSnapshot: RepositoryJsonValue; now: Date }>
export type RootBudgetStepSelection = Readonly<{ kind: "waiting"; step: TurnEngineStep; waitId: string }> | Readonly<{
  kind: "step"; step: TurnEngineStep; remainingTurnSteps?: number; terminalEvaluation?: RootTerminalEvaluationLoopStart; wakeCandidate?: RootBudgetWakeCandidate }>
function safeRemainingTurnSteps(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function stepRemainingTurnSteps(step: TurnEngineStep): unknown { return Object.getOwnPropertyDescriptor(step, "remainingTurnSteps")?.value }

/** Starts only canonical Root work; compatibility callers keep their existing store path. */
export async function startRootBudgetLoopStep(options: TurnExecutionOptions, writer: TurnExecutionEventWriter,
  input: StepIntent, locationRenewal = false): Promise<RootBudgetLoopStartResult | null> {
  const owner = options.identity
  if (!rootChildSharedStepBudgetEnabled() || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return null
  if (!options.store.startRootTerminalEvaluation) throw new Error("root_budget_terminal_store_unavailable")
  let terminal: RootTerminalEvaluationStartResult
  const terminalInput = Object.assign({ identity: owner, inputThroughSequence: input.inputThroughSequence,
    consumedInputIds: input.consumedInputIds, modelProfileSnapshot: input.modelProfileSnapshot, now: input.now, causationId: writer.currentCausationId() },
  locationRenewal ? { locationRenewal: true as const } : {})
  try { terminal = await options.store.startRootTerminalEvaluation(terminalInput) }
  catch (error: unknown) {
    if (error instanceof Error && error.message === "root_budget_terminal_projection_unavailable") {
      return { kind: "blocked", errorCode: "root_budget_wait_all_terminal_evidence_unavailable" }
    }
    throw error
  }
  if (terminal.kind === "started") {
    if (!terminal.startedCausationId.trim()) throw new Error("root_budget_terminal_step_cause_invalid")
    writer.seedCausationId(terminal.startedCausationId)
    await replayStepStarted(writer, owner.taskId, terminal.step)
    return { ...terminal, kind: "terminal_evaluation" }
  }
  if (!options.store.startRootStepOrWait) throw new Error("root_budget_wait_store_unavailable")
  let result: RootStepOrWaitResult
  try {
    result = await options.store.startRootStepOrWait({ identity: owner, ...input, attempt: 1, causationId: writer.currentCausationId() })
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "root_budget_wait_all_terminal_evidence_unavailable") {
      return { kind: "blocked", errorCode: "root_budget_wait_all_terminal_evidence_unavailable" }
    }
    throw error
  }
  if (locationRenewal && (result.kind === "wake_candidate_required" || result.kind === "candidate_replay_required")) {
    throw new TurnEngineError("persistence_conflict", "Objective location renewal cannot use a Root wait wake")
  }
  if (result.kind === "waiting") {
    if (!result.stepStartedCausationId.trim()) throw new Error("root_budget_wait_step_cause_invalid")
    writer.seedCausationId(result.stepStartedCausationId)
    await replayStepStarted(writer, owner.taskId, result.step)
    return result
  }
  if (result.kind !== "wake_candidate_required" && result.kind !== "candidate_replay_required") return result
  if (!options.store.startRootBudgetWakeCandidate) throw new Error("root_budget_wait_candidate_store_unavailable")
  const candidate = await options.store.startRootBudgetWakeCandidate({ identity: owner, waitId: result.waitId,
    inputThroughSequence: input.inputThroughSequence, modelProfileSnapshot: input.modelProfileSnapshot })
  if (!candidate.resumeEventId.trim() || candidate.stepStartedCausationId !== candidate.resumeEventId) throw new Error("root_budget_wait_resume_cause_invalid")
  return candidate
}

export async function selectRootBudgetStep(options: TurnExecutionOptions, start: RootBudgetLoopStartResult | null,
  intent: StepIntent): Promise<RootBudgetStepSelection> {
  if (start?.kind === "blocked") throw Object.assign(new Error(start.errorCode), { code: start.errorCode })
  if (start?.kind === "waiting") return { kind: "waiting", step: start.step, waitId: start.waitId }
  const terminalEvaluation = start?.kind === "terminal_evaluation" ? start : undefined
  const wakeCandidate = start?.kind === "candidate" ? start : undefined
  const step = terminalEvaluation?.step ?? wakeCandidate?.step ?? (start?.kind === "started" ? start.step
    : await options.store.startStep({ identity: options.identity, ...intent }))
  const remaining = terminalEvaluation?.remainingTurnSteps ?? wakeCandidate?.remainingTurnSteps
    ?? (start?.kind === "started" ? start.remainingTurnSteps : stepRemainingTurnSteps(step))
  const remainingTurnSteps = safeRemainingTurnSteps(remaining)
  return { kind: "step", step, remainingTurnSteps, ...(terminalEvaluation ? { terminalEvaluation } : {}), ...(wakeCandidate ? { wakeCandidate } : {}) }
}

export async function selectRootBudgetExecutionStep(options: TurnExecutionOptions, writer: TurnExecutionEventWriter,
  intent: StepIntent, replayScheduled: boolean, locationRenewal = false): Promise<RootBudgetStepSelection> {
  const start = replayScheduled ? null : await startRootBudgetLoopStep(options, writer, intent, locationRenewal)
  return selectRootBudgetStep(options, start, intent)
}

type RetiredAgendaStepProof = NonNullable<NonNullable<TurnExecutionOptions["resume"]>["retiredAgendaStep"]>
export async function startOrResumeRootBudgetStep(input: {
  options: TurnExecutionOptions; writer: TurnExecutionEventWriter; intent: StepIntent; replayScheduled: boolean
  reuseStep?: TurnEngineStep; retiredProof?: RetiredAgendaStepProof; locationRenewal?: boolean
}): Promise<RootBudgetStepSelection> {
  if (input.reuseStep && input.retiredProof) throw new TurnEngineError("persistence_conflict", "Root Step recovery proof is ambiguous")
  const preStarted = input.reuseStep ?? (input.retiredProof
    ? await input.options.store.startStep({ identity: input.options.identity, ...input.intent, retiredAgendaStep: input.retiredProof }) : undefined)
  const selected = preStarted
    ? { kind: "step" as const, step: preStarted, remainingTurnSteps: safeRemainingTurnSteps(stepRemainingTurnSteps(preStarted)) }
    : await selectRootBudgetExecutionStep(input.options, input.writer, input.intent, input.replayScheduled, input.locationRenewal)
  if (selected.kind === "waiting") {
    if (preStarted) throw new TurnEngineError("persistence_conflict", "A started Step cannot become a Root budget wait")
    return selected
  }
  if (preStarted && selected.step.id !== preStarted.id) throw new TurnEngineError("persistence_conflict", "Root budget selected a different recovered Step")
  return selected
}

export async function replayRootBudgetCandidateStart(writer: TurnExecutionEventWriter, step: TurnEngineStep, taskId: string, causeId: string): Promise<void> {
  if (!causeId.trim()) throw new Error("root_budget_wait_step_cause_invalid")
  writer.seedCausationId(causeId)
  await replayStepStarted(writer, taskId, step)
}

export async function prepareRootBudgetWakeModelRequest(input: { options: TurnExecutionOptions; context: StepContext; snapshot: StepContextSnapshot; stepId: string; signal: AbortSignal
  continuation?: HarnessModelRequest["continuation"]; freshSteering: boolean; cognitiveAgendaReceipt: unknown; waitId: string
}): Promise<Awaited<ReturnType<typeof prepareTurnExecutionModelRequest>>> {
  const { options } = input, owner = options.identity
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !options.store.bindRootBudgetWakeCandidate) {
    throw new Error("root_budget_wait_binding_store_unavailable")
  }
  const prepared = await prepareTurnExecutionModelRequest(input)
  const binding = await options.store.bindRootBudgetWakeCandidate({ identity: owner, waitId: input.waitId,
    context: input.context, preparedRequest: prepared.request })
  if (binding.step.id !== input.stepId || binding.waitId !== input.waitId || !binding.preparedRequest) {
    throw new Error("root_budget_wait_binding_result_invalid")
  }
  return { ...prepared, request: binding.preparedRequest }
}

type RootBudgetWakeAgendaInput = Omit<Parameters<typeof persistTurnExecutionAgenda>[0], "writer">
type PreAgendaStepReuse = Readonly<{ proof: PreAgendaStepResume; step: TurnEngineStep }>
export type RootBudgetWakeAgendaPlan = Readonly<{ input: RootBudgetWakeAgendaInput; receipt: CognitiveAgendaReceipt;
  requestContext: StepContext; goalChanged: boolean }>

export function prepareRootBudgetWakeAgenda(input: RootBudgetWakeAgendaInput): RootBudgetWakeAgendaPlan {
  const previousGoalRevision = input.committed
    ? input.committed.previousGoalRevision ?? input.retiredPrior?.goalRevision : input.priorAgendaReceipt?.goalRevision
  const receipt = resolveCommittedAgendaReceipt(input.committed, {
    scope: { sessionId: input.identity.sessionId, turnId: input.identity.turnId, taskId: input.identity.taskId, stepId: input.stepId },
    rootTaskId: input.rootTaskId, context: input.agendaContext,
    agenda: buildCognitiveActionAgenda(input.agendaContext, { freshSteering: input.freshSteering }),
    previousReceipt: input.reusePreviousReceipt ?? input.retiredPrior ?? input.priorAgendaReceipt,
    objectiveProgressGoalRevision: input.objectiveProgressGoalRevision, inputThroughSequence: input.inputThroughSequence,
    consumedInputIds: input.consumedInputIds,
  })
  if (!receipt) throw new TurnEngineError("invalid_output", "Cognitive agenda receipt could not be built")
  const goalChanged = previousGoalRevision !== undefined && previousGoalRevision !== receipt.goalRevision
  const requestContext = input.acceptedInput || goalChanged
    ? { ...input.context, blocks: input.context.blocks.filter(block => !isScheduledPostGateRecoveryBlock(block)) }
    : input.context
  return { input, receipt, requestContext, goalChanged }
}

export async function resolveTurnExecutionAgenda(input: { options: TurnExecutionOptions; writer: TurnExecutionEventWriter; step: TurnEngineStep; context: StepContext; agendaContext: StepContext
  freshSteering: boolean; acceptedInput: boolean; reuse?: PreAgendaStepReuse; retiredProof?: RetiredAgendaStepProof; priorAgendaReceipt?: CognitiveAgendaReceipt
  inputThroughSequence: bigint; consumedInputIds: readonly string[]; rootBudgetWake: boolean }) {
  const { options, step, context, agendaContext, reuse, retiredProof } = input, retiredStep = retiredProof?.successor
  const contextBuilder: ObjectiveProgressContextBuilder = options.contextBuilder
  const retiredPrior = retiredStep?.committedAgenda && retiredProof
    ? retiredPriorAgendaReceipt(retiredStep.previousReceiptJson, retiredProof.stepId, options.identity) : undefined
  const agendaInput: RootBudgetWakeAgendaInput = { identity: options.identity, stepId: step.id, ordinal: step.ordinal,
    rootTaskId: options.identity.rootTaskId, context, agendaContext, freshSteering: input.freshSteering, acceptedInput: input.acceptedInput,
    committed: reuse?.proof.committedAgenda ?? retiredStep?.committedAgenda, retiredPrior, reusePreviousReceipt: reuse?.proof.previousReceipt,
    priorAgendaReceipt: input.priorAgendaReceipt,
    objectiveProgressGoalRevision: contextBuilder.objectiveProgressGoalRevision,
    inputThroughSequence: input.inputThroughSequence, consumedInputIds: input.consumedInputIds,
    contextBindingRequired: options.ordinaryObjectiveContextBinding === true || Boolean(reuse || retiredProof || input.rootBudgetWake) }
  const wakeAgenda = input.rootBudgetWake ? prepareRootBudgetWakeAgenda(agendaInput) : undefined
  const persistedAgenda = wakeAgenda ? undefined : await persistTurnExecutionAgenda({ ...agendaInput, writer: input.writer })
  return { agenda: wakeAgenda ?? persistedAgenda!, wakeAgenda, persistedAgenda, contextBindingRequired: agendaInput.contextBindingRequired }
}
export async function runRootBudgetWakeModelStep(input: { options: TurnExecutionOptions; writer: TurnExecutionEventWriter; step: TurnEngineStep; wakeCandidate: RootBudgetWakeCandidate
  agenda: RootBudgetWakeAgendaPlan; snapshot: StepContextSnapshot; signal: AbortSignal; continuation?: HarnessModelRequest["continuation"]
  freshSteering: boolean; reserveModel: () => BudgetReservation; classifyRootPlanSchemaRejection: boolean; now: Date
  onUsageAccepted: (output: ModelStepResult) => void
}): Promise<Readonly<{ output: ModelStepResult; bindingMap: Awaited<ReturnType<typeof prepareTurnExecutionModelRequest>>["bindingMap"]; agenda: PersistedTurnExecutionAgenda }>> {
  const prepared = await prepareRootBudgetWakeModelRequest({ options: input.options, context: input.agenda.requestContext,
    snapshot: input.snapshot, stepId: input.step.id, signal: input.signal, continuation: input.continuation,
    freshSteering: input.freshSteering, cognitiveAgendaReceipt: input.agenda.receipt, waitId: input.wakeCandidate.waitId })
  await replayRootBudgetCandidateStart(input.writer, input.step, input.options.identity.taskId, input.wakeCandidate.stepStartedCausationId)
  const agenda = await persistTurnExecutionAgenda({ ...input.agenda.input, writer: input.writer })
  if (JSON.stringify(agenda.receipt) !== JSON.stringify(input.agenda.receipt)) {
    throw new TurnEngineError("persistence_conflict", "Root wait agenda changed before model admission")
  }
  assertExecutionAlive(input.options, input.signal)
  const contextDigest = input.agenda.input.contextBindingRequired
    ? digestProviderResultUnknownContext(input.agenda.requestContext, input.options.identity, input.step.id) : null
  const output = await runTurnExecutionModelStep({ options: input.options, writer: input.writer, stepId: input.step.id,
    request: prepared.request, reservation: input.reserveModel(), classifyRootPlanSchemaRejection: input.classifyRootPlanSchemaRejection,
    now: input.now, agendaEventId: agenda.agendaEventId, contextDigest,
    contextBindingRequired: input.agenda.input.contextBindingRequired, onUsageAccepted: input.onUsageAccepted })
  return { output, bindingMap: prepared.bindingMap, agenda }
}

export function rootTerminalResultsContextInput(input: RootTerminalEvaluationLoopStart): RootTerminalResultsContextInput {
  const projectionDigest = rootTerminalResultsProjectionDigest(input.projection)
  if (!projectionDigest) throw new Error("root_budget_terminal_projection_unavailable")
  return { stepId: input.step.id, projectionDigest, projection: input.projection }
}

export async function bindRootTerminalModelRequest(input: { options: TurnExecutionOptions; writer: TurnExecutionEventWriter; stepId: string; context: StepContext; preparedRequest: HarnessModelRequest
}): Promise<Readonly<{ binding: RootTerminalEvaluationBindingResult; request: HarnessModelRequest; writer: Pick<TurnExecutionEventWriter, "append"> }>> {
  const { options, writer, stepId, context, preparedRequest } = input, store = options.store.bindRootTerminalEvaluation, identity = options.identity
  if (!store || identity.kind !== "turn" || identity.taskId !== identity.rootTaskId) {
    throw new Error("root_budget_terminal_binding_result_invalid")
  }
  const binding = await store({ identity, stepId, context, preparedRequest })
  if (binding.kind !== "bound" || binding.step.id !== stepId || binding.preparedRequest.metadata.stepId !== stepId) {
    throw new Error("root_budget_terminal_binding_result_invalid")
  }
  let armed = true
  const modelWriter: Pick<TurnExecutionEventWriter, "append"> = { append: (type, correlationId, itemId, payload, key) => {
    if (!armed) return writer.append(type, correlationId, itemId, payload, key)
    if (type !== "model.started" || correlationId !== stepId || itemId !== null || key !== `model-started:${stepId}`) {
      armed = false; throw new Error("root_budget_terminal_model_start_unexpected")
    }
    armed = false
    const gate = options.store.appendRootTerminalEvaluationModelStarted
    if (!gate) throw new Error("root_budget_terminal_model_start_store_unavailable")
    return writer.append(type, correlationId, itemId, payload, key, async event => {
      const saved = await gate({ identity, event, requestProof: binding.requestProof, request: binding.preparedRequest })
      if (!saved) throw new Error("root_budget_terminal_model_start_rejected")
      return saved
    })
  } }
  return { binding, request: binding.preparedRequest, writer: modelWriter }
}

async function replayStepStarted(writer: TurnExecutionEventWriter, taskId: string, step: TurnEngineStep): Promise<void> {
  await writer.append("step.started", step.id, null, { stepId: step.id, ordinal: step.ordinal, taskId }, `step-started:${step.id}`)
}
