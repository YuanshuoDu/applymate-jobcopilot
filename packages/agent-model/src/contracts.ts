import {
  schemaVersion,
  getValidator,
  MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
  ModelUsageObservationSchema,
  ModelUsageSchema,
  type ModelCapabilities,
  type ModelMessage,
  type ModelResponse,
  type ModelToolCall,
  type ModelUsage,
  type ModelUsageObservation,
} from "@jobcopilot/agent-protocol"

export { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION }

export const MODEL_SCHEMA_VERSION = schemaVersion

export type ModelFinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "error"
export type ModelToolChoice = "auto" | "none" | { name: string }
export type ModelCostClass = "low" | "medium" | "high" | "unknown"

export interface ModelCallMetadata {
  sessionId: string
  turnId: string
  stepId: string
  taskId: string
  userId?: string
  featureId?: string
  traceId?: string
}

export interface ModelContinuation {
  cursor?: string
  providerResponseId?: string
  providerConversationId?: string
}

export interface ModelCapabilityProfile extends ModelCapabilities {
  provider: string
  model: string
  supportsParallelTools: boolean
  supportsStreamingToolArgs: boolean
  supportsReasoningSummary: boolean
  supportsResponseContinuation: boolean
  supportsProviderConversation: boolean
  supportsBackgroundResponse: boolean
  /** Declared total input-plus-output context capacity, or null when unknown. */
  maxContextTokens: number | null
  /** Known model output capability maximum; this is not the adapter's default cap. */
  maxOutputTokens: number | null
  /** Effective completion cap when a request omits maxOutputTokens; absent/null means unknown or unbounded. */
  defaultMaxOutputTokens?: number | null
  costClass: ModelCostClass
}

export type ModelCapabilityRequirement = Partial<Pick<
  ModelCapabilityProfile,
  | "nativeTools"
  | "structuredOutput"
  | "streaming"
  | "continuationCursor"
  | "supportsParallelTools"
  | "supportsStreamingToolArgs"
  | "supportsReasoningSummary"
  | "supportsResponseContinuation"
  | "supportsProviderConversation"
  | "supportsBackgroundResponse"
>>

export type ModelUsageUnknownReason = "provider_omitted" | "usage_not_reported" | "settlement_unobserved"

export function unknownModelUsageObservation(reason: ModelUsageUnknownReason): ModelUsageObservation {
  const unknown = { kind: "unknown" as const, reason }
  return {
    schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
    inputTokens: unknown,
    outputTokens: unknown,
    cost: unknown,
  }
}

export function modelUsageObservationFromStreamEvent(
  event: Extract<ModelStreamEvent, { type: "usage" | "usage_observation" }>,
): ModelUsageObservation {
  if (event.type === "usage_observation") return parseModelUsageObservation(event.usageObservation)
  return modelUsageObservationFromMetrics(event.inputTokens, event.outputTokens, event.estimatedCostUsd)
}

export function modelUsageObservationFromMetrics(
  inputTokens?: number,
  outputTokens?: number,
  estimatedCostUsd?: number,
): ModelUsageObservation {
  return parseModelUsageObservation({
    schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
    inputTokens: inputTokens === undefined
      ? { kind: "unknown", reason: "provider_omitted" }
      : { kind: "known", value: inputTokens },
    outputTokens: outputTokens === undefined
      ? { kind: "unknown", reason: "provider_omitted" }
      : { kind: "known", value: outputTokens },
    cost: estimatedCostUsd === undefined
      ? { kind: "unknown", reason: "provider_omitted" }
      : { kind: "known", value: estimatedCostUsd, source: "adapter_estimate" },
  })
}

export function normalizeModelUsage(
  usage: ModelUsage | null,
  usageObservation?: unknown,
  missingReason: ModelUsageUnknownReason = "usage_not_reported",
): { usage: ModelUsage | null; usageObservation: ModelUsageObservation } {
  if (usage !== null && !validLegacyModelUsage(usage)) throw new ModelUsageObservationError()
  if (usageObservation === undefined) {
    if (usage === null) return { usage: null, usageObservation: unknownModelUsageObservation(missingReason) }
    return {
      usage,
      usageObservation: parseModelUsageObservation({
        schemaVersion: MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
        inputTokens: { kind: "known", value: usage.inputTokens },
        outputTokens: { kind: "known", value: usage.outputTokens },
        cost: { kind: "known", value: usage.estimatedCostUsd, source: "adapter_estimate" },
      }),
    }
  }

  const observation = parseModelUsageObservation(usageObservation)
  const projected = projectKnownModelUsage(observation)
  if (!sameModelUsage(usage, projected)) throw new ModelUsageObservationError()
  return { usage: projected, usageObservation: observation }
}

export function projectModelUsageObservation(value: unknown): { usage: ModelUsage | null; usageObservation: ModelUsageObservation } {
  const usageObservation = parseModelUsageObservation(value)
  return { usage: projectKnownModelUsage(usageObservation), usageObservation }
}

export class ModelUsageObservationError extends Error {
  constructor() {
    super("Model usage observation is invalid or inconsistent")
    this.name = "ModelUsageObservationError"
  }
}

function parseModelUsageObservation(value: unknown): ModelUsageObservation {
  if (getValidator(ModelUsageObservationSchema)(value) !== true) throw new ModelUsageObservationError()
  return value as ModelUsageObservation
}

function projectKnownModelUsage(observation: ModelUsageObservation): ModelUsage | null {
  if (observation.inputTokens.kind !== "known" || observation.outputTokens.kind !== "known" || observation.cost.kind !== "known") return null
  return {
    inputTokens: observation.inputTokens.value,
    outputTokens: observation.outputTokens.value,
    estimatedCostUsd: observation.cost.value,
  }
}

function validLegacyModelUsage(value: ModelUsage): boolean {
  return getValidator(ModelUsageSchema)(value) === true
    && Number.isSafeInteger(value.inputTokens) && value.inputTokens >= 0
    && Number.isSafeInteger(value.outputTokens) && value.outputTokens >= 0
    && Number.isFinite(value.estimatedCostUsd) && value.estimatedCostUsd >= 0
}

function sameModelUsage(left: ModelUsage | null, right: ModelUsage | null): boolean {
  return left === null ? right === null : right !== null
    && left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.estimatedCostUsd === right.estimatedCostUsd
}

export interface HarnessModelRequest {
  schemaVersion: typeof schemaVersion
  provider: string
  model: string
  messages: readonly ModelMessage[]
  tools: readonly unknown[]
  capabilities: ModelCapabilities
  outputSchema?: unknown
  toolChoice?: ModelToolChoice
  continuation?: ModelContinuation
  maxOutputTokens?: number
  signal: AbortSignal
  metadata: ModelCallMetadata
}

export type ModelStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_summary_delta"; text: string }
  | { type: "tool_call_started"; callId: string; name: string }
  | { type: "tool_arguments_delta"; callId: string; delta: string }
  | { type: "tool_call_completed"; callId: string; name: string; arguments: unknown }
  | { type: "usage"; inputTokens: number; outputTokens: number; estimatedCostUsd?: number; provider?: string; model?: string }
  | { type: "usage_observation"; usageObservation: ModelUsageObservation; provider?: string; model?: string }
  | { type: "continuation"; continuation: ModelContinuation }
  | { type: "completed"; finishReason: ModelFinishReason }

export interface ModelAdapter {
  readonly id: string
  readonly profile: ModelCapabilityProfile
  stream(request: HarnessModelRequest): AsyncIterable<ModelStreamEvent>
  complete?(request: HarnessModelRequest): Promise<ModelResponse>
}

export type { ModelCapabilities, ModelMessage, ModelResponse, ModelToolCall, ModelUsage, ModelUsageObservation }
