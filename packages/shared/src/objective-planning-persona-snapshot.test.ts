import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { canonicalJson, utf8ByteLength } from "./index.js"
import {
  OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT,
  OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA,
  OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT,
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT,
  OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA,
  OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  canonicalObjectivePlanningPersonaProjection,
  parseObjectivePlanningPersonaOverflowPayload,
  parseObjectivePlanningPersonaSnapshotPayload,
  projectObjectivePlanningPersonaFacts,
  type ObjectivePlanningPersonaFactRow,
} from "./objective-planning-persona-snapshot.js"

function fact(id: string, key = id, value = `value-${id}`): ObjectivePlanningPersonaFactRow {
  return { id, key, category: "preference", value, normalizedValue: value.trim().toLowerCase(),
    source: "confirmed_persona", evidence: { label: `Label ${key}` }, updatedAt: new Date("2026-10-24T12:00:00.000Z") }
}
function accepted(rows: readonly ObjectivePlanningPersonaFactRow[] = [fact("b", "target_location", "Dublin"), fact("a", "role", "Engineer")]) {
  const result = projectObjectivePlanningPersonaFacts(rows)
  if (result.kind !== "accepted") throw new Error("Expected accepted objective-planning snapshot")
  return result.payload
}

describe("shared objective-planning Persona snapshot contract", () => {
  it("preserves event schema, canonical ordering, byte count and digest", () => {
    const payload = accepted()
    const canonical = canonicalJson({ schemaVersion: payload.projection.schemaVersion,
      purpose: payload.projection.purpose, facts: payload.projection.facts })
    expect(OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA).toBe("applymate.objective-planning-persona.v1")
    expect(OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA).toBe("applymate.objective-planning-persona-projection.v1")
    expect(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT).toBe("agent.plan.objective_planning_persona_snapshot")
    expect(OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT).toBe("agent.plan.objective_planning_persona_overflow")
    expect(payload.projection.facts.map(value => value.key)).toEqual(["role", "target_location"])
    expect(canonicalObjectivePlanningPersonaProjection(payload.projection)).toBe(canonical)
    expect(payload.canonicalUtf8Bytes).toBe(utf8ByteLength(canonical))
    expect(payload.digest).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"))
    expect(parseObjectivePlanningPersonaSnapshotPayload(payload)).toEqual(payload)
  })

  it("retains a valid empty captured projection", () => {
    const payload = accepted([])
    expect(payload).toMatchObject({ status: "accepted", purpose: "objective_planning", factCount: 0,
      projection: { schemaVersion: OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA, facts: [] } })
    expect(parseObjectivePlanningPersonaSnapshotPayload(payload)).toEqual(payload)
  })

  it.each([
    ["fact limit", Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(`f-${index}`))],
    ["byte limit", [fact("large", "profile", "x".repeat(OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT + 64))]],
  ] as const)("keeps %s overflow metadata bounded", (_name, rows) => {
    const result = projectObjectivePlanningPersonaFacts(rows)
    expect(result.kind).toBe("overflow")
    if (result.kind !== "overflow") return
    expect(parseObjectivePlanningPersonaOverflowPayload(result.payload)).toEqual(result.payload)
    expect(JSON.stringify(result.payload)).not.toContain("large")
    expect(JSON.stringify(result.payload)).not.toContain("profile")
  })

  it("keeps arbitrary pure-projector overflow but accepts only the persisted SQL sentinel count", () => {
    const persistedRows = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1 }, (_, index) => fact(`p-${index}`))
    const pureRows = Array.from({ length: OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 2 }, (_, index) => fact(`x-${index}`))
    const persisted = projectObjectivePlanningPersonaFacts(persistedRows)
    const pure = projectObjectivePlanningPersonaFacts(pureRows)
    expect(persisted.kind).toBe("overflow")
    expect(pure.kind).toBe("overflow")
    if (persisted.kind !== "overflow" || pure.kind !== "overflow") return
    expect(persisted.payload.observedFactCount).toBe(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1)
    expect(parseObjectivePlanningPersonaOverflowPayload(persisted.payload)).toEqual(persisted.payload)
    expect(pure.payload.observedFactCount).toBe(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 2)
    expect(parseObjectivePlanningPersonaOverflowPayload(pure.payload)).toBeNull()
  })

  it("rejects malformed, changed, unsorted, duplicate and unknown-version payloads", () => {
    const payload = accepted()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, schemaVersion: "future.v2" })).toBeNull()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, extra: true })).toBeNull()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, digest: "0".repeat(64) })).toBeNull()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, canonicalUtf8Bytes: payload.canonicalUtf8Bytes + 1 })).toBeNull()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, projection: { ...payload.projection,
      facts: [...payload.projection.facts].reverse() } })).toBeNull()
    expect(parseObjectivePlanningPersonaSnapshotPayload({ ...payload, projection: { ...payload.projection,
      facts: [payload.projection.facts[0], payload.projection.facts[0]] } })).toBeNull()
    expect(parseObjectivePlanningPersonaOverflowPayload({ ...payload, status: "overflow" })).toBeNull()
  })

  it("rejects malformed current facts before projecting", () => {
    expect(() => projectObjectivePlanningPersonaFacts([{ ...fact("stale"), normalizedValue: "other" }])).toThrow()
    expect(() => projectObjectivePlanningPersonaFacts([fact("same"), fact("same", "other")])).toThrow()
  })
})
