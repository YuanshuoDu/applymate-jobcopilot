import { resolveRootTaskSponsorshipTargetCountry } from "../context/root-task-objective.js"
import { parseSponsorshipFinalAnswerBinding, SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD } from "../subagents/sponsorship-final-answer-contract.js"
import type { PoolClient } from "pg"
import type { SessionTerminalAdmission } from "../session-gate.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { TurnEngineError, type AtomicTurnCompletionInput, type TurnEngineStep } from "./turn-engine-types.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "../subagents/task-graph-final-summary-binding.js"
import type { TaskGraphFinalSummaryBinding } from "../subagents/task-graph-final-summary-binding.js"
import { canPersistFinalResponse } from "./turn-engine-helpers.js"
import type { TurnEngineCompletionGateResult, TurnExecutionOptions } from "./turn-execution-types.js"

type SponsorshipAnswerCarrier = Readonly<{ sponsorshipFinalAnswer?: unknown }>
type CandidateOptions = Pick<TurnExecutionOptions, "sponsorshipFinalAnswerRequired" | "sponsorshipTargetCountryCode" | "sponsorshipRootAttemptCount">
  & Readonly<{ identity: Pick<TurnExecutionOptions["identity"], "rootTaskId"> }>

/** Checks the exact candidate identity before a final response can be persisted. */
export function sponsorshipFinalAnswerCandidateMatches(options: CandidateOptions, stepId: string,
  candidate?: SponsorshipAnswerCarrier): boolean {
  if (options.sponsorshipFinalAnswerRequired !== true) return true
  const binding = parseSponsorshipFinalAnswerBinding(candidate?.sponsorshipFinalAnswer)
  return binding !== null && binding.rootTaskId === options.identity.rootTaskId && binding.candidateStepId === stepId
    && binding.targetCountryCode === options.sponsorshipTargetCountryCode
    && binding.rootAttemptCount === options.sponsorshipRootAttemptCount
}

/** Records the exact candidate denial before the caller closes its current step. */
export async function rejectSponsorshipFinalAnswerCandidate(input: Readonly<{
  writer: Pick<TurnExecutionEventWriter, "append">
  stepId: string
  taskId: string
  closeStep(): Promise<unknown>
}>): Promise<Readonly<{ kind: "replan"; feedback: string }>> {
  const feedback = "A current source-bound sponsorship result is required before completing this answer."
  await input.writer.append("final.rejected", input.stepId, null, {
    code: "business_precondition_failed", blocker: "task_graph_verification_unverified", feedback, taskId: input.taskId,
  }, `final-rejected:${input.stepId}:sponsorship-binding-required`)
  await input.closeStep()
  return { kind: "replan", feedback }
}

/** Enforces the source proof before the shared TaskGraph final response can be published. */
export async function guardSponsorshipFinalAnswerCandidate(options: TurnExecutionOptions, candidate: TaskGraphFinalSummaryBinding | undefined,
  step: TurnEngineStep, writer: Pick<TurnExecutionEventWriter, "append">, closeStep: () => Promise<unknown>):
  Promise<TaskGraphFinalSummaryBinding | undefined | Readonly<{ kind: "replan"; feedback: string }>> {
  if (!sponsorshipFinalAnswerCandidateMatches(options, step.id, candidate)) return rejectSponsorshipFinalAnswerCandidate({
    writer, stepId: step.id, taskId: options.identity.taskId, closeStep,
  })
  if (candidate && (!canPersistFinalResponse(options) || !options.store.recordFinalResponse)) {
    throw new TurnEngineError("persistence_conflict", "Atomic TaskGraph final source publication is unavailable")
  }
  return candidate
}

/** Must be called with the locked Turn row and branded same-transaction guard result. */
export function sponsorshipFinalAnswerTerminalCommitAllowed(input: Readonly<{
  turnInput: unknown
  terminalInput: unknown
  terminalGuard: unknown
}>): boolean {
  const graphBinding = input.terminalInput && typeof input.terminalInput === "object"
    ? Reflect.get(input.terminalInput, TASK_GRAPH_FINAL_SUMMARY_BINDING) : undefined
  const sponsorshipBinding = graphBinding && typeof graphBinding === "object" ? Reflect.get(graphBinding, "sponsorshipFinalAnswer") : undefined
  const terminalGuardPresent = typeof input.terminalGuard === "function"
    && Reflect.get(input.terminalGuard, SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD) === true
  const country = resolveRootTaskSponsorshipTargetCountry(input.turnInput)
  if (country.status === "invalid") return false
  if (country.status === "valid") {
    const binding = parseSponsorshipFinalAnswerBinding(sponsorshipBinding)
    return binding !== null && binding.targetCountryCode === country.sponsorshipTargetCountry.countryCode
      && terminalGuardPresent
  }
  return sponsorshipBinding === undefined
}

export type SponsorshipTerminalInput = AtomicTurnCompletionInput & Readonly<{
  owner: TurnExecutionOwnerFence; response: string; now: Date; persistedTurnInput?: unknown
}>
export type SponsorshipAwareTurnEngineTerminalGuard = ((client: PoolClient, input: SponsorshipTerminalInput,
  admission?: SessionTerminalAdmission) => Promise<TurnEngineCompletionGateResult>) & {
    readonly [SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD]?: true
  }
export { SPONSORSHIP_FINAL_ANSWER_TERMINAL_GUARD }

/** Validates the locked row before the caller proceeds with any terminal writes. */
export function requireSponsorshipFinalAnswerTerminalTurnRow<T extends Record<string, unknown>>(turnRow: T | undefined,
  turnId: string, terminalInput: unknown, terminalGuard: unknown, conflict: (resource: string) => Error): T {
  if (!turnRow) throw conflict(`turn ${turnId}`)
  if (!sponsorshipFinalAnswerTerminalCommitAllowed({ turnInput: turnRow.input, terminalInput, terminalGuard })) {
    throw conflict(`sponsorship final answer fence ${turnId}`)
  }
  return turnRow
}

/** Limits final-answer terminal work to the exact root Turn owner. */
export function sponsorshipRootTerminalOwnerAvailable(owner: unknown): boolean {
  return !!owner && typeof owner === "object" && Reflect.get(owner, "kind") === "turn"
    && Reflect.get(owner, "taskId") === Reflect.get(owner, "rootTaskId")
}
