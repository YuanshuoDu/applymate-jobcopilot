import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import { rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import type { TurnExecutionOptions } from "./turn-execution-options.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { TurnEngineError, type TurnEngineStep } from "./turn-engine-types.js"
import type { RootBudgetWakeCandidate } from "./root-budget-wait-wake-store.js"
import type { RootStepOrWaitResult } from "./root-budget-wait-step-store.js"
import type { RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"
import type { RootTerminalEvaluationStartResult } from "./root-budget-terminal-result-store.js"
import { RootBudgetWaitOrdinalRefreshRequiredError } from "./root-budget-wait-ordinal-refresh.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"

export type StepIntent = Readonly<{ stepId: string; ordinal: number; attempt: number; inputThroughSequence: bigint;
  consumedInputIds: readonly string[]; modelProfileSnapshot: RepositoryJsonValue; now: Date }>
export type RootTerminalEvaluationLoopStart = Readonly<{ kind: "terminal_evaluation"; step: TurnEngineStep; projection: RootAllTerminalResultProjection;
  startedEventId: string; startedCausationId: string; remainingTurnSteps: number }>
export type RootBudgetLoopStartResult = RootStepOrWaitResult | RootBudgetWakeCandidate | Readonly<{
  kind: "blocked"; errorCode: "root_budget_wait_all_terminal_evidence_unavailable"
}> | RootTerminalEvaluationLoopStart

/** Starts only canonical Root work; compatibility callers keep their existing store path. */
export async function startRootBudgetLoopStep(options: TurnExecutionOptions, writer: TurnExecutionEventWriter,
  input: StepIntent, locationRenewal = false): Promise<RootBudgetLoopStartResult | null> {
  const owner = options.identity
  if (!rootChildSharedStepBudgetEnabled() || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId) return null
  if (!options.store.startRootTerminalEvaluation) throw new Error("root_budget_terminal_store_unavailable")
  let terminal: RootTerminalEvaluationStartResult
  const terminalInput = () => Object.assign({ identity: owner, inputThroughSequence: input.inputThroughSequence,
    consumedInputIds: input.consumedInputIds, modelProfileSnapshot: input.modelProfileSnapshot, now: input.now, causationId: writer.currentCausationId() },
  locationRenewal ? { locationRenewal: true as const } : {})
  try { terminal = await options.store.startRootTerminalEvaluation(terminalInput()) }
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
    try { rechecked = await options.store.startRootTerminalEvaluation(terminalInput()) }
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
  if (locationRenewal && (result.kind === "wake_candidate_required" || result.kind === "candidate_replay_required")) {
    throw new TurnEngineError("persistence_conflict", "Objective location renewal cannot use a Root wait wake")
  }
  if (result.kind !== "wake_candidate_required" && result.kind !== "candidate_replay_required") return result
  if (!options.store.startRootBudgetWakeCandidate) throw new Error("root_budget_wait_candidate_store_unavailable")
  const candidate = await options.store.startRootBudgetWakeCandidate({ identity: owner, waitId: result.waitId,
    inputThroughSequence: input.inputThroughSequence, modelProfileSnapshot: input.modelProfileSnapshot })
  if (!candidate.resumeEventId.trim() || candidate.stepStartedCausationId !== candidate.resumeEventId) throw new Error("root_budget_wait_resume_cause_invalid")
  return candidate
}

async function replayStepStarted(writer: TurnExecutionEventWriter, taskId: string, step: TurnEngineStep): Promise<void> {
  await writer.append("step.started", step.id, null, { stepId: step.id, ordinal: step.ordinal, taskId }, `step-started:${step.id}`)
}
