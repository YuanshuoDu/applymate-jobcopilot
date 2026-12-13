import {
  MODEL_USAGE_OBSERVATION_SCHEMA_VERSION,
  projectModelUsageObservation,
  type ModelUsageObservation,
} from "@jobcopilot/agent-model"

export type StoredAiUsageEvent = {
  inputTokens: number
  outputTokens: number
  estimatedCostUsd: number
  usageObservationSchemaVersion: string | null
  usageObservation: unknown
  /** Must come from SQL `usage_observation IS NULL`, not from decoded JSON. */
  usageObservationIsSqlNull: boolean
}

export type ObservedUsageMetric =
  | { kind: "known"; value: number }
  | { kind: "unknown" }

export type ProjectedAiUsageEvent = {
  inputTokens: ObservedUsageMetric
  outputTokens: ObservedUsageMetric
  cost: ObservedUsageMetric
}

export type UsageMetricAggregate = { knownTotal: number; unknownCount: number }

export type AiUsageAggregate = {
  calls: number
  inputTokens: UsageMetricAggregate
  outputTokens: UsageMetricAggregate
  totalTokens: UsageMetricAggregate
  cost: UsageMetricAggregate
}

const unknownMetric = (): ObservedUsageMetric => ({ kind: "unknown" })

function unknownEvent(): ProjectedAiUsageEvent {
  return { inputTokens: unknownMetric(), outputTokens: unknownMetric(), cost: unknownMetric() }
}

function finiteNonNegative(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? value : null
}

function safeTokenCount(value: number): number | null {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function legacyMetric(value: number, integer: boolean): ObservedUsageMetric {
  const known = integer ? safeTokenCount(value) : finiteNonNegative(value)
  return known === null ? unknownMetric() : { kind: "known", value: known }
}

function publicMetric(metric: ModelUsageObservation["inputTokens"]): ObservedUsageMetric {
  return metric.kind === "known" ? { kind: "known", value: metric.value } : unknownMetric()
}

/** Projects stored columns without treating compatibility zeroes as evidence for v1 unknowns. */
export function projectStoredAiUsageEvent(input: StoredAiUsageEvent): ProjectedAiUsageEvent {
  const hasDecodedPayload = input.usageObservation !== null && input.usageObservation !== undefined
  if (
    input.usageObservationSchemaVersion === null && input.usageObservationIsSqlNull === true &&
    input.usageObservation === null
  ) {
    return {
      inputTokens: legacyMetric(input.inputTokens, true),
      outputTokens: legacyMetric(input.outputTokens, true),
      cost: legacyMetric(input.estimatedCostUsd, false),
    }
  }

  if (
    input.usageObservationSchemaVersion !== MODEL_USAGE_OBSERVATION_SCHEMA_VERSION ||
    input.usageObservationIsSqlNull !== false || !hasDecodedPayload
  ) return unknownEvent()

  try {
    const observation = projectModelUsageObservation(input.usageObservation).usageObservation
    if (observation.schemaVersion !== input.usageObservationSchemaVersion) return unknownEvent()
    return {
      inputTokens: publicMetric(observation.inputTokens),
      outputTokens: publicMetric(observation.outputTokens),
      cost: publicMetric(observation.cost),
    }
  } catch {
    return unknownEvent()
  }
}

function emptyMetric(): UsageMetricAggregate { return { knownTotal: 0, unknownCount: 0 } }

function emptyAggregate(): AiUsageAggregate {
  return {
    calls: 0,
    inputTokens: emptyMetric(),
    outputTokens: emptyMetric(),
    totalTokens: emptyMetric(),
    cost: emptyMetric(),
  }
}

function checkedSum(left: number, right: number, integer: boolean): number {
  const sum = left + right
  if (!Number.isFinite(sum) || sum < 0 || (integer && !Number.isSafeInteger(sum))) {
    throw new AiUsageReadModelError()
  }
  return sum
}

function addMetric(target: UsageMetricAggregate, value: ObservedUsageMetric, integer: boolean): void {
  if (value.kind === "unknown") {
    target.unknownCount = checkedSum(target.unknownCount, 1, true)
  } else {
    target.knownTotal = checkedSum(target.knownTotal, value.value, integer)
  }
}

/** Aggregates only values with known evidence; unknown rows remain visible as counts. */
export function aggregateStoredAiUsageEvents(rows: Iterable<StoredAiUsageEvent>): AiUsageAggregate {
  const result = emptyAggregate()
  for (const row of rows) {
    result.calls = checkedSum(result.calls, 1, true)
    const projected = projectStoredAiUsageEvent(row)
    addMetric(result.inputTokens, projected.inputTokens, true)
    addMetric(result.outputTokens, projected.outputTokens, true)
    addMetric(result.cost, projected.cost, false)
    if (projected.inputTokens.kind === "known" && projected.outputTokens.kind === "known") {
      addMetric(result.totalTokens, {
        kind: "known",
        value: checkedSum(projected.inputTokens.value, projected.outputTokens.value, true),
      }, true)
    } else {
      addMetric(result.totalTokens, unknownMetric(), true)
    }
  }
  return result
}

export class AiUsageReadModelError extends Error {
  constructor() {
    super("AI usage aggregate exceeds the supported numeric range")
    this.name = "AiUsageReadModelError"
  }
}
