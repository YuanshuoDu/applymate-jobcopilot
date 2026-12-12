import type { StepContext } from "../context/step-context-builder.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { COGNITIVE_AGENDA_EVENT_TYPE, cognitiveAgendaReceiptIdempotencyKey, type CognitiveAgendaReceipt } from "./cognitive-agenda-receipt.js"
import { isScheduledPostGateRecoveryBlock } from "./completion-recovery-context.js"
import { TurnEngineError } from "./turn-engine-output.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { resolveCommittedAgendaReceipt, type ObjectiveProgressContextBuilder } from "./turn-engine-helpers.js"
import type { CommittedAgendaResume } from "./turn-committed-agenda-resume.js"
import type { TurnExecutionOptions } from "./turn-execution-types.js"

type AgendaWriter = Pick<TurnExecutionEventWriter, "append" | "bindAgendaStepContext">
export type PersistedTurnExecutionAgenda = Readonly<{
  agendaEventId: string
  goalChanged: boolean
  contextBindingRequired: boolean
  receipt: CognitiveAgendaReceipt
  requestContext: StepContext
}>

/** Bind and persist one step's exact agenda before any model request can use its context. */
export async function persistTurnExecutionAgenda(input: Readonly<{
  identity: TurnExecutionOptions["identity"]
  stepId: string
  ordinal: number
  rootTaskId: string
  context: StepContext
  agendaContext: StepContext
  freshSteering: boolean
  acceptedInput: boolean
  committed?: CommittedAgendaResume
  retiredPrior?: CognitiveAgendaReceipt
  reusePreviousReceipt?: CognitiveAgendaReceipt
  priorAgendaReceipt?: CognitiveAgendaReceipt
  objectiveProgressGoalRevision?: ObjectiveProgressContextBuilder["objectiveProgressGoalRevision"]
  inputThroughSequence: bigint
  consumedInputIds: readonly string[]
  contextBindingRequired: boolean
  writer: AgendaWriter
}>): Promise<PersistedTurnExecutionAgenda> {
  const previousGoalRevision = input.committed
    ? input.committed.previousGoalRevision ?? input.retiredPrior?.goalRevision
    : input.priorAgendaReceipt?.goalRevision
  const receipt = resolveCommittedAgendaReceipt(input.committed, {
    scope: { sessionId: input.identity.sessionId, turnId: input.identity.turnId, taskId: input.identity.taskId, stepId: input.stepId },
    rootTaskId: input.rootTaskId,
    context: input.agendaContext,
    agenda: buildCognitiveActionAgenda(input.agendaContext, { freshSteering: input.freshSteering }),
    previousReceipt: input.reusePreviousReceipt ?? input.retiredPrior ?? input.priorAgendaReceipt,
    objectiveProgressGoalRevision: input.objectiveProgressGoalRevision,
    inputThroughSequence: input.inputThroughSequence,
    consumedInputIds: input.consumedInputIds,
  })
  const key = cognitiveAgendaReceiptIdempotencyKey(input.stepId)
  if (!receipt || !key) throw new TurnEngineError("invalid_output", "Cognitive agenda receipt could not be built")
  const goalChanged = previousGoalRevision !== undefined && previousGoalRevision !== receipt.goalRevision
  const requestContext = input.acceptedInput || goalChanged
    ? { ...input.context, blocks: input.context.blocks.filter(block => !isScheduledPostGateRecoveryBlock(block)) }
    : input.context
  input.writer.bindAgendaStepContext(requestContext, input.contextBindingRequired)
  let agendaEventId: string
  try {
    agendaEventId = input.committed?.eventId ?? await input.writer.append(COGNITIVE_AGENDA_EVENT_TYPE, input.stepId, null, receipt, key)
  } catch {
    throw new TurnEngineError("persistence_conflict", "Cognitive agenda receipt could not be persisted")
  }
  return { agendaEventId, goalChanged, contextBindingRequired: input.contextBindingRequired, receipt, requestContext }
}
