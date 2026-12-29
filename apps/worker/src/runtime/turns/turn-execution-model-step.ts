import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import type { BudgetReservation } from "../budget.js"
import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import { canRefreshRootSettings, refreshRootModelAfterConflict, rememberConfirmedRootSettingsFailure } from "../root-model-settings-refresh.js"
import { isUnstartedRootSettingsDenial } from "../model-usage-settings-version.js"

import { runAdmittedModelStep } from "./admitted-model-step.js"
import { settleAndPersistModelUsage } from "./turn-execution-budget-overrun.js"
import { prepareTurnFinalAnswerEvidenceRequest } from "./turn-execution-evidence.js"
import { buildModelRequest } from "./turn-engine-messages.js"
import { runModelStep, type ModelStepResult } from "./turn-engine-model.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import { READ_TASK_GRAPH_DENIAL_CHECKPOINT, type TurnExecutionOptions } from "./turn-execution-types.js"
import { commitUnknownAfterProviderFailure, ProviderResultUnknownTerminalError } from "./turn-provider-result-unknown-terminal.js"
import { retirePreAgendaStep } from "./turn-engine-helpers.js"

export async function prepareTurnExecutionModelRequest(input: {
  readonly options: Pick<TurnExecutionOptions, "identity" | "model" | "tools" | "outputSchema" | "completionGate" | "resume">
  readonly context: StepContext
  readonly snapshot: StepContextSnapshot
  readonly stepId: string
  readonly signal: AbortSignal
  readonly continuation?: HarnessModelRequest["continuation"]
  readonly freshSteering: boolean
  readonly cognitiveAgendaReceipt: unknown
  readonly recoveryOrdinal?: number
}): Promise<{ readonly request: HarnessModelRequest; readonly bindingMap: ReturnType<typeof prepareTurnFinalAnswerEvidenceRequest>["bindingMap"] }> {
  const identity = input.options.identity
  let request = buildModelRequest({ context: input.context, model: input.options.model, tools: input.options.tools,
    sessionId: identity.sessionId, turnId: identity.turnId, stepId: input.stepId, taskId: identity.taskId, userId: identity.userId,
    signal: input.signal, continuation: input.continuation, freshSteering: input.freshSteering,
    outputSchema: input.options.outputSchema, cognitiveAgendaReceipt: input.cognitiveAgendaReceipt,
    rootTaskId: identity.kind === "turn" ? identity.rootTaskId : undefined })
  const readCurrent = input.options.completionGate?.[READ_TASK_GRAPH_DENIAL_CHECKPOINT]
  if (readCurrent && input.recoveryOrdinal !== undefined && !input.freshSteering) {
    const guidance = await input.options.resume?.taskGraphRepairRecovery?.({
      identity, context: input.context, stepId: input.stepId, ordinal: input.recoveryOrdinal,
      signal: input.signal, tools: request.tools, readCurrent,
    })
    if (guidance) {
      const messages = [...request.messages]
      const firstNonSystem = messages.findIndex(message => message.role !== "system")
      messages.splice(firstNonSystem < 0 ? messages.length : firstNonSystem, 0, guidance)
      request = { ...request, messages }
    }
  }
  const prepared = prepareTurnFinalAnswerEvidenceRequest(request, input.snapshot, { userId: identity.userId,
    sessionId: identity.sessionId, turnId: identity.turnId, taskId: identity.taskId, stepId: input.stepId })
  return { request: prepared.request, bindingMap: prepared.bindingMap }
}

export async function runTurnExecutionModelStep(input: {
  readonly options: TurnExecutionOptions
  readonly writer: Pick<TurnExecutionEventWriter, "append">
  readonly stepId: string
  readonly request: HarnessModelRequest
  readonly reservation: BudgetReservation
  readonly classifyRootPlanSchemaRejection: boolean
  readonly now: Date
  readonly agendaEventId?: string
  readonly contextDigest?: string | null
  readonly contextBindingRequired?: boolean
  readonly onUsageAccepted: (output: ModelStepResult) => void
}): Promise<ModelStepResult> {
  const identity = input.options.identity
  const classifyRootPlanSchemaRejection = input.classifyRootPlanSchemaRejection
    && identity.kind === "turn" && identity.taskId === identity.rootTaskId
  let modelFailureConfirmed = false
  const writer: Pick<TurnExecutionEventWriter, "append"> = canRefreshRootSettings(input.options.model) ? {
    async append(...args) {
      const id = await input.writer.append(...args)
      if (args[0] === "model.failed" && args[1] === input.stepId && typeof id === "string" && id.trim()) modelFailureConfirmed = true
      return id
    },
  } : input.writer
  const output = await runAdmittedModelStep({ writer, stepId: input.stepId, taskId: identity.taskId,
    provider: input.request.provider, model: input.request.model, invoke: async () => {
      const result = await runModelStep(input.options.model, input.request, input.options.validateToolArguments, { classifyRootPlanSchemaRejection })
      if (classifyRootPlanSchemaRejection && result.planSchemaRejection === "invalid_arguments"
        && result.finishReason === "tool_calls" && result.toolCalls.length === 0) await persistPlanSchemaRejectionUsageCheckpoint(input, identity, result)
      return result
    },
    ...(input.contextBindingRequired ? { onInvocationFailure: (error: unknown) =>
      isUnstartedRootSettingsDenial(error, input.options.model, input.request) ? undefined
        : commitUnknownAfterProviderFailure({ store: input.options.store, identity, stepId: input.stepId,
          agendaEventId: input.agendaEventId, contextDigest: input.contextDigest, contextBindingRequired: true, now: input.now }) } : {}),
    onStartDenied: () => input.reservation.settle({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }) }).catch((error: unknown) => {
    if (modelFailureConfirmed) rememberConfirmedRootSettingsFailure(error, input)
    throw error
  })
  await settleAndPersistModelUsage({ reservation: input.reservation, output, stepId: input.stepId,
    taskId: input.options.identity.taskId, writer: input.writer, onUsageAccepted: () => input.onUsageAccepted(output) })
  return output
}

export async function recoverTurnExecutionModelStepFailure(input: {
  readonly error: unknown
  readonly options: TurnExecutionOptions
  readonly stepId: string
  readonly writer: Pick<TurnExecutionEventWriter, "append">
  readonly signal: AbortSignal
  readonly now: () => Date
  readonly protectingReopen: boolean
  readonly canRetireReopenedStep: boolean
  readonly onClosed: () => void
}): Promise<{ readonly kind: "terminal"; readonly errorCode: "provider_result_unknown" }
  | { readonly kind: "refreshed"; readonly model: ModelAdapter }
  | { readonly kind: "retired"; readonly eventId: string } | undefined> {
  const { error, options, stepId, writer, signal, now, protectingReopen, canRetireReopenedStep } = input
  if (error instanceof ProviderResultUnknownTerminalError) {
    if (!error.commit) throw error
    input.onClosed()
    return { kind: "terminal", errorCode: error.commit.errorCode }
  }
  const model = await refreshRootModelAfterConflict({ error, options, stepId, writer, signal, now, onClosed: input.onClosed })
  if (model) return { kind: "refreshed", model }
  if (!protectingReopen) return undefined
  if (!canRetireReopenedStep || signal.aborted || options.isOwnershipLost?.(error, signal)
    || error instanceof Error && error.message === "pre_agenda_commit_unconfirmed") throw error
  const retirement = await retirePreAgendaStep(options)
  if (!retirement) throw error
  input.onClosed()
  return { kind: "retired", eventId: retirement.eventId }
}

async function persistPlanSchemaRejectionUsageCheckpoint(
  input: Parameters<typeof runTurnExecutionModelStep>[0],
  identity: TurnExecutionOptions["identity"],
  output: ModelStepResult,
): Promise<void> {
  const usage = output.usage ?? { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
  await input.options.store.updateStep({ identity, stepId: input.stepId, status: "streaming", finishReason: "tool_calls", errorCode: null,
    inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, estimatedCostUsd: usage.estimatedCostUsd, now: input.now })
}
