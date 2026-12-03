import type pg from "pg"
import type { ContextHistoryEntry } from "./context/step-context-builder.js"
import { recoverAnsweredQuestionLineage, type QuestionAnswerLineage, type RecoveryInput } from "./question-answer-recovery-lineage.js"
import { recoverPriorRootQuestionHistory } from "./question-answer-prior-history.js"
import type { TurnQuestionPlanningSummary } from "./turns/turn-question-planning-contract.js"
import { readAnsweredObjectiveLocationRenewal, readTurnQuestionPlanningHistory, readTurnQuestionPlanningRenewal } from "./turns/turn-question-planning-history.js"
import { readObjectiveLocationRenewalLink, type LocationRenewalOwner } from "./turns/turn-question-objective-location-renewal.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, parseTurnQuestionArguments } from "./turns/turn-question-contract.js"
import { questionConflict, questionId, questionItemId } from "./turns/turn-question-store-guards.js"
import type { PlanningClarificationHistoryPair } from "./context/planning-clarification-context.js"
import { steeringReconciliationId, steeringReconciliationSequence } from "./subagents/steering-reconciliation-contract.js"

type RecoveryClient = Pick<pg.PoolClient, "query">

export type AnsweredQuestionContext = Readonly<{
  history: ContextHistoryEntry[]
  planningClarifications: readonly TurnQuestionPlanningSummary[]
  planningClarificationHistoryPair?: PlanningClarificationHistoryPair
  unverifiedLocationQuestionItemId?: string
  unverifiedLocationAnswerSequence?: string
  awaitingLocationRenewal?: PendingLocationRenewal
}>

export type PendingLocationRenewal = Readonly<{ nextOrdinal: number | null; stepId?: string; toolCallId?: string }>

function nativeLocationCallId(item: Record<string, unknown>, rootTaskId: string): string | undefined {
  if (item.taskId !== rootTaskId || item.type !== "tool_call" || !item.content
    || typeof item.content !== "object" || Array.isArray(item.content)) return undefined
  const content = item.content as Record<string, unknown>
  return content.toolName === "agent.ask_user" && parseTurnQuestionArguments(content.input)?.purpose === OBJECTIVE_ANALYST_LOCATION_PURPOSE
    && steeringReconciliationId(content.toolCallId) ? content.toolCallId : undefined
}

function pendingLocationRenewal(input: RecoveryInput, rootTaskId: string, nextOrdinal: number, stepId?: string): PendingLocationRenewal {
  if (!stepId) return { nextOrdinal }
  const calls = input.toolItems.filter(item => item.taskId === rootTaskId && item.stepId === stepId && item.type === "tool_call")
  const [call] = calls
  if (!call) return { nextOrdinal }
  const toolCallId = nativeLocationCallId(call, rootTaskId)
  if (calls.length !== 1 || !toolCallId) throw questionConflict("planning clarification renewal attempt")
  return { nextOrdinal, stepId, toolCallId }
}

function latestQuestionByDurableOrder(lineage: readonly QuestionAnswerLineage[], input: RecoveryInput): QuestionAnswerLineage | undefined {
  const stepOrder = new Map(input.steps.map((step, index) => [step.id, index]))
  const callOrder = new Map(input.toolItems.filter(item => item.type === "tool_call")
    .map((item, index) => {
      const content = item.content && typeof item.content === "object" && !Array.isArray(item.content)
        ? item.content as Record<string, unknown> : {}
      return [content.toolCallId, index] as const
    }))
  return lineage.reduce<QuestionAnswerLineage | undefined>((latest, candidate) => {
    const candidateStep = stepOrder.get(candidate.stepId)
    const candidateCall = callOrder.get(candidate.toolCallId)
    if (candidateStep === undefined || candidateCall === undefined) throw new Error("question_recovery_order_invalid")
    if (!latest) return candidate
    const latestStep = stepOrder.get(latest.stepId)
    const latestCall = callOrder.get(latest.toolCallId)
    if (latestStep === undefined || latestCall === undefined) throw new Error("question_recovery_order_invalid")
    return candidateStep > latestStep || (candidateStep === latestStep && candidateCall > latestCall) ? candidate : latest
  }, undefined)
}

/** Keeps safe planning metadata separate and linked only to the latest answered Q/A lineage. */
export async function recoverAnsweredQuestionContext(
  client: RecoveryClient,
  input: RecoveryInput & { locationRenewalLease?: Pick<LocationRenewalOwner, "ownerId" | "leaseVersion"> },
): Promise<AnsweredQuestionContext> {
  const lineage = await recoverAnsweredQuestionLineage(client, input)
  const current = lineage.flatMap(item => item.entries)
  const prior = await recoverPriorRootQuestionHistory(client, { ...input, existingHistory: [...input.existingHistory, ...current] })
  const latest = latestQuestionByDurableOrder(lineage, input)
  let planningClarifications: readonly TurnQuestionPlanningSummary[] = []
  let planningClarificationHistoryPair: PlanningClarificationHistoryPair | undefined
  let unverifiedLocationQuestionItemId: string | undefined, unverifiedLocationAnswerSequence: string | undefined
  let awaitingLocationRenewal: PendingLocationRenewal | undefined
  if (latest && input.rootTaskId) {
    const latestItemId = latest.item.id
    if (typeof latestItemId !== "string" || !latestItemId.trim()) throw new Error("question_recovery_item_id_invalid")
    const owner = { userId: input.lease.userId, sessionId: input.lease.sessionId,
      turnId: input.lease.turnId, rootTaskId: input.rootTaskId }
    const wait = { stepId: latest.stepId, toolCallId: latest.toolCallId, waitId: latest.questionId, questionItemId: latestItemId }
    const nativeCalls = new Map(input.toolItems.flatMap(item => {
      const callId = nativeLocationCallId(item, owner.rootTaskId)
      return callId ? [[callId, item.stepId] as const] : []
    }))
    const link = input.locationRenewalLease && nativeCalls.size > 0 ? await readObjectiveLocationRenewalLink(client, owner) : undefined
    if (link === null) throw questionConflict("planning clarification renewal link")
    let summaries: readonly TurnQuestionPlanningSummary[]
    if (link) {
      const old = lineage.find(item => item.item.id === link.source.sourceQuestionItemId)
      if (!old || old.stepId !== link.source.sourceStepId || old.toolCallId !== link.source.sourceCallId
        || old.answeredEvent.id !== link.source.answerEventId
        || steeringReconciliationSequence(old.answeredEvent.sequence)?.toString() !== link.source.sourceAnswerSequence) {
        throw questionConflict("planning clarification renewal history")
      }
      unverifiedLocationQuestionItemId = link.source.sourceQuestionItemId
      unverifiedLocationAnswerSequence = link.source.sourceAnswerSequence
      const newItemId = questionItemId(questionId(owner, link.stepId, link.toolCallId))
      if (lineage.some(item => item.item.id === newItemId)) {
        const confirmed = await readAnsweredObjectiveLocationRenewal(client, owner, link, input.locationRenewalLease)
        if (latestItemId === unverifiedLocationQuestionItemId) throw questionConflict("planning clarification renewal order")
        summaries = latestItemId === newItemId ? [confirmed] : await readTurnQuestionPlanningHistory(client, owner, [wait])
      } else {
        if (latest !== old) throw questionConflict("planning clarification renewal pending")
        awaitingLocationRenewal = { nextOrdinal: null, stepId: link.stepId, toolCallId: link.toolCallId }
        summaries = []
      }
    } else {
      const earlier = input.locationRenewalLease ? lineage.flatMap(entry => entry !== latest && nativeCalls.get(entry.toolCallId) === entry.stepId
        && typeof entry.item.id === "string" ? [{ stepId: entry.stepId, toolCallId: entry.toolCallId,
          waitId: entry.questionId, questionItemId: entry.item.id }] : []) : []
      if (earlier.length && (await readTurnQuestionPlanningHistory(client, owner, earlier)).length !== earlier.length) {
        throw questionConflict("earlier planning clarification history")
      }
      if (input.locationRenewalLease && nativeCalls.get(latest.toolCallId) === latest.stepId) {
        const next = input.steps.at(-1), nextStep = next?.id
        const nextStepId = next?.status === "streaming" && typeof nextStep === "string" && nextStep !== latest.stepId ? nextStep : undefined
        const renewal = await readTurnQuestionPlanningRenewal(client, { ...owner, ...input.locationRenewalLease }, wait, nextStepId)
        if (!renewal.summary && !renewal.source) throw questionConflict("planning clarification renewal source")
        if (renewal.source) {
          unverifiedLocationQuestionItemId = renewal.source.sourceQuestionItemId
          unverifiedLocationAnswerSequence = renewal.source.sourceAnswerSequence
          awaitingLocationRenewal = pendingLocationRenewal(input, owner.rootTaskId, renewal.source.sourceStepOrdinal + 1, nextStepId)
        }
        summaries = renewal.summary ? [renewal.summary] : []
      } else summaries = await readTurnQuestionPlanningHistory(client, owner, [wait])
    }
    if (summaries.length > 1) throw new Error("question_recovery_planning_summary_ambiguous")
    planningClarifications = summaries
    if (summaries.length === 1) planningClarificationHistoryPair = {
      questionEntryId: `agent-question:${latestItemId}:question`,
      answerEntryId: `agent-question:${latestItemId}:answer`,
    }
  }
  return { history: [...prior, ...current], planningClarifications,
    ...(planningClarificationHistoryPair ? { planningClarificationHistoryPair } : {}),
    ...(unverifiedLocationQuestionItemId ? { unverifiedLocationQuestionItemId, unverifiedLocationAnswerSequence } : {}),
    ...(awaitingLocationRenewal ? { awaitingLocationRenewal } : {}) }
}

/** Compatibility projection for callers that need only the historical Q/A blocks. */
export async function recoverAnsweredQuestionHistory(
  client: RecoveryClient,
  input: RecoveryInput,
): Promise<ContextHistoryEntry[]> {
  return (await recoverAnsweredQuestionContext(client, input)).history
}
