import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import type { TurnExecutionOptions } from "./turn-execution-options.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { TurnEngineError, type TurnEngineStep } from "./turn-engine-types.js"
import type { RootBudgetWakeCandidate } from "./root-budget-wait-wake-store.js"
import type { RootStepOrWaitResult } from "./root-budget-wait-step-store.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import { prepareTurnExecutionModelRequest } from "./turn-execution-model-step.js"
import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import { rootTerminalResultsProjectionDigest, type RootTerminalResultsContextInput } from "./root-budget-terminal-result-model-request.js"
import type { RootTerminalEvaluationBindingResult, RootTerminalEvaluationStartResult } from "./root-budget-terminal-result-store.js"
import { RootBudgetWaitOrdinalRefreshRequiredError } from "./root-budget-wait-ordinal-refresh.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"

export type RootTerminalEvaluationLoopStart = Readonly<{ kind: "terminal_evaluation"; step: TurnEngineStep; projection: RootAllTerminalResultProjection;
  startedEventId: string; startedCausationId: string; remainingTurnSteps: number }>
export type RootBudgetLoopStartResult = RootStepOrWaitResult | RootBudgetWakeCandidate | Readonly<{
  kind: "blocked"; errorCode: "root_budget_wait_all_terminal_evidence_unavailable"
}> | RootTerminalEvaluationLoopStart
type StepIntent = Readonly<{ stepId: string; ordinal: number; attempt: number; inputThroughSequence: bigint; consumedInputIds: readonly string[];
  modelProfileSnapshot: RepositoryJsonValue; now: Date }>
export type RootBudgetStepSelection = Readonly<{ kind: "waiting"; step: TurnEngineStep; waitId: string }> | Readonly<{
  kind: "step"; step: TurnEngineStep; remainingTurnSteps?: number; terminalEvaluation?: RootTerminalEvaluationLoopStart; wakeCandidate?: RootBudgetWakeCandidate
}>

/** Starts only canonical Root work; compatibility callers keep their existing store path. */
export async function startRootBudgetLoopStep(options: TurnExecutionOptions, writer: TurnExecutionEventWriter,
  input: StepIntent): Promise<RootBudgetLoopStartResult | null> {
  const owner = options.identity
  if (!rootChildSharedStepBudgetEnabled() || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return null
  if (!options.store.startRootTerminalEvaluation) throw new Error("root_budget_terminal_store_unavailable")
  let terminal: RootTerminalEvaluationStartResult
  try { terminal = await options.store.startRootTerminalEvaluation({ identity: owner, inputThroughSequence: input.inputThroughSequence,
    consumedInputIds: input.consumedInputIds, modelProfileSnapshot: input.modelProfileSnapshot, now: input.now, causationId: writer.currentCausationId() }) }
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
    if (error instanceof RootBudgetWaitOrdinalRefreshRequiredError) throw new TurnStateRefreshRetryError()
    if (error instanceof Error && error.message === "root_budget_wait_all_terminal_evidence_unavailable") {
      return { kind: "blocked", errorCode: "root_budget_wait_all_terminal_evidence_unavailable" }
    }
    if (error instanceof Error && error.message === "root_budget_wait_child_pending") {
      throw new TurnEngineError("business_precondition_failed", "child_tasks_pending")
    }
    throw error
  }
  if (result.kind === "terminal_recheck_required") {
    let rechecked: RootTerminalEvaluationStartResult
    try { rechecked = await options.store.startRootTerminalEvaluation({ identity: owner, inputThroughSequence: input.inputThroughSequence,
      consumedInputIds: input.consumedInputIds, modelProfileSnapshot: input.modelProfileSnapshot, now: input.now, causationId: writer.currentCausationId() }) }
    catch (error: unknown) {
      if (error instanceof Error && error.message === "root_budget_terminal_projection_unavailable") {
        return { kind: "blocked", errorCode: "root_budget_wait_all_terminal_evidence_unavailable" }
      }
      throw error
    }
    if (rechecked.kind !== "started") throw new TurnEngineError("business_precondition_failed", "child_tasks_pending")
    if (!rechecked.startedCausationId.trim()) throw new Error("root_budget_terminal_step_cause_invalid")
    writer.seedCausationId(rechecked.startedCausationId)
    await replayStepStarted(writer, owner.taskId, rechecked.step)
    return { ...rechecked, kind: "terminal_evaluation" }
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
    ?? (start?.kind === "started" ? start.remainingTurnSteps : (step as TurnEngineStep & { readonly remainingTurnSteps?: unknown }).remainingTurnSteps)
  const remainingTurnSteps = typeof remaining === "number" && Number.isSafeInteger(remaining) && remaining >= 0 ? remaining : undefined
  return { kind: "step", step, remainingTurnSteps, ...(terminalEvaluation ? { terminalEvaluation } : {}), ...(wakeCandidate ? { wakeCandidate } : {}) }
}

export async function replayRootBudgetCandidateStart(writer: TurnExecutionEventWriter, step: TurnEngineStep, taskId: string, causeId: string): Promise<void> {
  if (!causeId.trim()) throw new Error("root_budget_wait_step_cause_invalid")
  writer.seedCausationId(causeId)
  await replayStepStarted(writer, taskId, step)
}

export async function prepareRootBudgetWakeModelRequest(input: {
  options: TurnExecutionOptions; context: StepContext; snapshot: StepContextSnapshot; stepId: string; signal: AbortSignal
  continuation?: HarnessModelRequest["continuation"]; freshSteering: boolean; cognitiveAgendaReceipt: unknown; waitId: string
}): Promise<ReturnType<typeof prepareTurnExecutionModelRequest>> {
  const { options } = input, owner = options.identity
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || !options.store.bindRootBudgetWakeCandidate) {
    throw new Error("root_budget_wait_binding_store_unavailable")
  }
  const prepared = prepareTurnExecutionModelRequest(input)
  const binding = await options.store.bindRootBudgetWakeCandidate({ identity: owner, waitId: input.waitId,
    context: input.context, preparedRequest: prepared.request })
  if (binding.step.id !== input.stepId || binding.waitId !== input.waitId || !binding.preparedRequest) {
    throw new Error("root_budget_wait_binding_result_invalid")
  }
  return { ...prepared, request: binding.preparedRequest }
}

export function rootTerminalResultsContextInput(input: RootTerminalEvaluationLoopStart): RootTerminalResultsContextInput {
  const projectionDigest = rootTerminalResultsProjectionDigest(input.projection)
  if (!projectionDigest) throw new Error("root_budget_terminal_projection_unavailable")
  return { stepId: input.step.id, projectionDigest, projection: input.projection }
}

export async function bindRootTerminalModelRequest(input: {
  options: TurnExecutionOptions; writer: TurnExecutionEventWriter; stepId: string; context: StepContext; preparedRequest: HarnessModelRequest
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
