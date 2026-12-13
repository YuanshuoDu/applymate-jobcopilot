import { describe, expect, it } from "vitest"
import { MODEL_USAGE_OBSERVATION_SCHEMA_VERSION } from "@jobcopilot/agent-model"
import {
  aggregateStoredAiUsageEvents,
  AiUsageReadModelError,
  projectStoredAiUsageEvent,
  type StoredAiUsageEvent,
} from "./ai-usage-read-model"

const version = MODEL_USAGE_OBSERVATION_SCHEMA_VERSION

function legacy(overrides: Partial<StoredAiUsageEvent> = {}): StoredAiUsageEvent {
  return {
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    usageObservationSchemaVersion: null,
    usageObservation: null,
    usageObservationIsSqlNull: true,
    ...overrides,
  }
}

function observed(
  observation: unknown,
  overrides: Partial<StoredAiUsageEvent> = {},
): StoredAiUsageEvent {
  return {
    ...legacy(),
    usageObservationSchemaVersion: version,
    usageObservation: observation,
    usageObservationIsSqlNull: false,
    ...overrides,
  }
}

function fullObservation(input: number, output: number, cost: number) {
  return {
    schemaVersion: version,
    inputTokens: { kind: "known", value: input },
    outputTokens: { kind: "known", value: output },
    cost: { kind: "known", value: cost, source: "adapter_estimate" },
  }
}

function unknownObservation() {
  return {
    schemaVersion: version,
    inputTokens: { kind: "unknown", reason: "provider_omitted" },
    outputTokens: { kind: "unknown", reason: "usage_not_reported" },
    cost: { kind: "unknown", reason: "settlement_unobserved" },
  }
}

function expectAllUnknown(event: StoredAiUsageEvent) {
  expect(projectStoredAiUsageEvent(event)).toEqual({
    inputTokens: { kind: "unknown" },
    outputTokens: { kind: "unknown" },
    cost: { kind: "unknown" },
  })
}

function withRawSqlNullMarker(event: StoredAiUsageEvent, marker: unknown): StoredAiUsageEvent {
  return { ...event, usageObservationIsSqlNull: marker } as unknown as StoredAiUsageEvent
}

function withoutSqlNullMarker(event: StoredAiUsageEvent): StoredAiUsageEvent {
  const row: Record<string, unknown> = { ...event }
  delete row.usageObservationIsSqlNull
  return row as unknown as StoredAiUsageEvent
}

describe("AI usage read model", () => {
  it("preserves legacy values and known zero only when both observation columns are SQL NULL", () => {
    expect(projectStoredAiUsageEvent(legacy({ inputTokens: 9, outputTokens: 4, estimatedCostUsd: 0.25 }))).toEqual({
      inputTokens: { kind: "known", value: 9 },
      outputTokens: { kind: "known", value: 4 },
      cost: { kind: "known", value: 0.25 },
    })
    expect(projectStoredAiUsageEvent(legacy())).toEqual({
      inputTokens: { kind: "known", value: 0 },
      outputTokens: { kind: "known", value: 0 },
      cost: { kind: "known", value: 0 },
    })
  })

  it("fails closed when SQL-null metadata is omitted for either schema", () => {
    expectAllUnknown(withoutSqlNullMarker(legacy({ inputTokens: 9, outputTokens: 4, estimatedCostUsd: 0.25 })))
    expectAllUnknown(withoutSqlNullMarker(observed(fullObservation(5, 6, 0.5))))
  })

  it("accepts legacy columns only with the literal true SQL-null marker", () => {
    const event = legacy({ inputTokens: 9, outputTokens: 4, estimatedCostUsd: 0.25 })
    for (const marker of [undefined, null, false, 0, 1, "true", "false"]) {
      expectAllUnknown(withRawSqlNullMarker(event, marker))
    }
  })

  it("uses valid v1 per-dimension evidence, including known zero", () => {
    expect(projectStoredAiUsageEvent(observed({
      ...fullObservation(0, 7, 0),
      outputTokens: { kind: "unknown", reason: "provider_omitted" },
    }, { inputTokens: 999, outputTokens: 888, estimatedCostUsd: 777 }))).toEqual({
      inputTokens: { kind: "known", value: 0 },
      outputTokens: { kind: "unknown" },
      cost: { kind: "known", value: 0 },
    })
  })

  it("accepts v1 observations only with the literal false SQL-null marker", () => {
    const event = observed(fullObservation(5, 6, 0.5), {
      inputTokens: 999, outputTokens: 888, estimatedCostUsd: 777,
    })
    for (const marker of [undefined, null, true, 0, 1, "true", "false"]) {
      expectAllUnknown(withRawSqlNullMarker(event, marker))
    }
  })

  it.each([
    ["JSON null with a null marker", legacy({ usageObservation: null, usageObservationIsSqlNull: false })],
    ["a non-null payload without its marker", legacy({ usageObservation: unknownObservation(), usageObservationIsSqlNull: false })],
    ["a marker without a SQL-NULL payload", observed(null, { usageObservationIsSqlNull: true })],
    ["a marker and JSON payload with mismatched versions", observed({ ...unknownObservation(), schemaVersion: "future-version" })],
    ["an unsupported stored version", observed(unknownObservation(), { usageObservationSchemaVersion: "future-version" })],
    ["a malformed observation object", observed({ ...fullObservation(1, 2, 0), extra: "ignored by no reader" })],
  ])("fails closed for %s without using numeric compatibility values", (_name, event) => {
    expectAllUnknown({ ...event, inputTokens: 101, outputTokens: 202, estimatedCostUsd: 303 })
  })

  it("fails closed when the SQL-NULL marker contradicts a decoded payload", () => {
    expectAllUnknown(legacy({ usageObservation: unknownObservation() }))
  })

  it("aggregates known values and unknown counts without counting a token row twice", () => {
    const result = aggregateStoredAiUsageEvents([
      legacy({ inputTokens: 5, outputTokens: 10, estimatedCostUsd: 0.25 }),
      observed({
        schemaVersion: version,
        inputTokens: { kind: "unknown", reason: "provider_omitted" },
        outputTokens: { kind: "known", value: 2 },
        cost: { kind: "unknown", reason: "usage_not_reported" },
      }, { inputTokens: 0, outputTokens: 2, estimatedCostUsd: 0 }),
      observed(fullObservation(0, 0, 0)),
    ])

    expect(result).toEqual({
      calls: 3,
      inputTokens: { knownTotal: 5, unknownCount: 1 },
      outputTokens: { knownTotal: 12, unknownCount: 0 },
      totalTokens: { knownTotal: 15, unknownCount: 1 },
      cost: { knownTotal: 0.25, unknownCount: 1 },
    })
  })

  it("does not return event, owner, provider, or unknown-reason data", () => {
    const source = {
      ...observed(unknownObservation()),
      eventId: "private-event-id",
      userId: "private-owner-id",
      provider: "private-provider",
    }
    const serialized = JSON.stringify(aggregateStoredAiUsageEvents([source]))
    expect(serialized).not.toContain("private-")
    expect(serialized).not.toContain("provider_omitted")
    expect(serialized).not.toContain("usage_not_reported")
    expect(serialized).not.toContain("settlement_unobserved")
  })

  it("fails closed on token and cost aggregate overflow", () => {
    expect(() => aggregateStoredAiUsageEvents([
      legacy({ inputTokens: Number.MAX_SAFE_INTEGER }),
      legacy({ inputTokens: 1 }),
    ])).toThrow(AiUsageReadModelError)
    expect(() => aggregateStoredAiUsageEvents([
      legacy({ estimatedCostUsd: Number.MAX_VALUE }),
      legacy({ estimatedCostUsd: Number.MAX_VALUE }),
    ])).toThrow(AiUsageReadModelError)
  })
})
