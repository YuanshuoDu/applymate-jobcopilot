import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { loadWorkerAiConfig } from "@jobcopilot/shared/llm"

import { defaultAuthorization, isHarnessRoutedAdapter, modelWithUsage, type UsageAuthorizer } from "./canonical-turn-runtime-model.js"
import type { CanonicalTurnRuntimeOptions } from "./canonical-turn-runtime.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import { createHarnessModelRuntime } from "./harness-model.js"
import { armRefreshedRootOutputFit } from "./harness-model-admission.js"
import { isUnstartedRootSettingsDenial, modelUsageSettingsVersionInput } from "./model-usage-settings-version.js"
import { isExactObjectiveTaskGraphIntent } from "./subagents/objective-task-graph-child-authority.js"
import type { BudgetReservation } from "./budget.js"
import type { TurnLease } from "./turns/lease.js"
import { assertExecutionAlive, updateExecutionStep } from "./turns/turn-engine-helpers.js"
import type { TurnExecutionEventWriter } from "./turns/turn-execution-events.js"
import type { TurnExecutionOptions } from "./turns/turn-execution-types.js"

type RootSettingsReload = Readonly<{
  lease: TurnLease
  rootTaskId: string
  load: () => Promise<ModelAdapter | undefined>
}>
const reloads = new WeakMap<ModelAdapter, RootSettingsReload>()
const confirmedFailures = new WeakMap<object, Readonly<{
  options: TurnExecutionOptions
  stepId: string
  reservation: BudgetReservation
}>>()
const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }

function ordinaryUserObjective(state: CanonicalTurnState): boolean {
  const envelope = state.turnInput
  return state.source === "user" && state.automationRunMode === undefined && isExactObjectiveTaskGraphIntent(envelope)
    && Object.keys(envelope as object).every(key => ["goal", "content", "clientMessageId", "intent", "verificationRequirements", "retryLineage"].includes(key))
}

function preservesModelPin(snapshot: CanonicalTurnState["modelProfileSnapshot"], initial: ModelAdapter, latest: ModelAdapter): boolean {
  if (snapshot === undefined || snapshot === null) return true
  if (typeof snapshot !== "object" || Array.isArray(snapshot) || Object.hasOwn(snapshot, "apiKey") || Object.hasOwn(snapshot, "apiBase")) return false
  return (["provider", "model"] as const).every(key =>
    !Object.hasOwn(snapshot, key) || snapshot[key] === initial.profile[key] && snapshot[key] === latest.profile[key])
}

export async function createCanonicalRootModel(input: Readonly<{
  lease: TurnLease
  state: CanonicalTurnState
  rootTaskId: string
  factory?: CanonicalTurnRuntimeOptions["modelRuntimeFactory"]
  authorize?: UsageAuthorizer
  ordinaryObjective: boolean
  pendingLocationRenewal?: boolean
}>): Promise<ModelAdapter> {
  const { lease, state, rootTaskId, factory, authorize = defaultAuthorization } = input
  const { turnInput, ...modelState } = state; void turnInput
  const config = factory ? undefined : await loadWorkerAiConfig(lease.userId)
  const createRuntime = () => factory?.({ userId: lease.userId, config, state: modelState })
    ?? createHarnessModelRuntime({ primary: config, fallbacks: [], allowEnvironmentFallbacks: false })
  const runtime = await createRuntime()
  const model = modelWithUsage(runtime, lease, authorize)
  const { modelSettingsVersion } = modelUsageSettingsVersionInput(runtime.adapter)
  if (input.ordinaryObjective && !input.pendingLocationRenewal && ordinaryUserObjective(state) && factory && isHarnessRoutedAdapter(runtime.adapter)
    && modelSettingsVersion !== undefined) {
    reloads.set(model, {
      lease, rootTaskId,
      async load() {
        const latest = await createRuntime()
        const version = modelUsageSettingsVersionInput(latest.adapter).modelSettingsVersion
        if (version === undefined || version === modelSettingsVersion || !isHarnessRoutedAdapter(latest.adapter)
          || !latest.adapter.profile.nativeTools || !latest.adapter.profile.streaming
          || !preservesModelPin(state.modelProfileSnapshot, runtime.adapter, latest.adapter)) return undefined
        return modelWithUsage(latest, lease, authorize)
      },
    })
  }
  return model
}

export function canRefreshRootSettings(model: ModelAdapter): boolean { return reloads.has(model) }

export function rememberConfirmedRootSettingsFailure(error: unknown, input: Readonly<{
  options: TurnExecutionOptions
  request: HarnessModelRequest
  stepId: string
  reservation: BudgetReservation
}>): void {
  const { options, request, stepId, reservation } = input
  const reload = reloads.get(options.model), identity = options.identity
  if (!reload || identity.kind !== "turn" || identity.taskId !== reload.rootTaskId || identity.rootTaskId !== reload.rootTaskId
    || identity.userId !== reload.lease.userId || identity.sessionId !== reload.lease.sessionId || identity.turnId !== reload.lease.turnId
    || identity.ownerId !== reload.lease.ownerId || identity.leaseVersion !== reload.lease.leaseVersion
    || request.metadata.taskId !== reload.rootTaskId || request.metadata.stepId !== stepId
    || !isUnstartedRootSettingsDenial(error, options.model, request)) return
  confirmedFailures.set(error, { options, stepId, reservation })
}

/** Advance only after both existing owner-fenced writes confirm the rejected Step's closure. */
export async function refreshRootModelAfterConflict(input: Readonly<{
  error: unknown
  options: TurnExecutionOptions
  stepId: string
  writer: Pick<TurnExecutionEventWriter, "append">
  signal: AbortSignal
  now: () => Date
  onClosed: () => void
}>): Promise<ModelAdapter | undefined> {
  const { error, options, stepId, writer, signal, now } = input
  if (!error || typeof error !== "object") return undefined
  const pending = confirmedFailures.get(error), reload = reloads.get(options.model)
  if (!pending || pending.options !== options || pending.stepId !== stepId || !reload) return undefined

  confirmedFailures.delete(error); reloads.delete(options.model)
  assertExecutionAlive(options, signal)
  const errorCode = "model_settings_version_conflict"
  await updateExecutionStep(options, { stepId, status: "failed", errorCode, finishReason: null, ...ZERO_USAGE, now: now() })
  const event = await writer.append("step.completed", stepId, null, { stepId, status: "failed", errorCode, taskId: options.identity.taskId },
    `step-failed:${stepId}`)
  if (typeof event !== "string" || !event.trim()) throw new Error("model_settings_step_close_unconfirmed")
  input.onClosed()
  pending.reservation.settle(ZERO_USAGE)
  assertExecutionAlive(options, signal)
  const next = await reload.load().catch(() => undefined)
  assertExecutionAlive(options, signal)
  if (!next) throw error
  const { userId, sessionId, turnId, rootTaskId: taskId } = options.identity
  armRefreshedRootOutputFit(next, { userId, sessionId, turnId, taskId, rejectedStepId: stepId })
  return next
}
