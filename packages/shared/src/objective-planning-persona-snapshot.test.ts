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
  OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA,
  canonicalObjectivePlanningPersonaProjection,
  parseObjectivePlanningPersonaOverflowPayload,
  parseObjectivePlanningPersonaSnapshotPayload,
  projectObjectivePlanningPersonaFacts,
  projectObjectivePlanningPersonaSnapshot,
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

  it("captures v2 AgentInput and mailbox origins separately from the byte-identical model projection", () => {
    const requestId = "123e4567-e89b-42d3-a456-426614174001"
    const inputId = "123e4567-e89b-42d3-a456-426614174002"
    const mailboxId = "123e4567-e89b-42d3-a456-426614174003"
    const sourceSessionId = "source-session", sourceTurnId = "source-turn"
    const rows: ObjectivePlanningPersonaFactRow[] = [
      { ...fact("instruction-input", "objective_planning_instruction:input", "Prefer concise plans"), category: "planning_instruction",
        sourceRef: `objective-planning-source:agent_input:${inputId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
          label: "Objective planning instruction", sourceKind: "agent_input", sourceId: inputId, sourceSessionId, sourceTurnId,
          delivery: "steer", acceptedSequence: "9", requestId } },
      { ...fact("instruction-mailbox", "objective_planning_instruction:mailbox", "Check the main result"), category: "planning_instruction",
        sourceRef: `objective-planning-source:task_mailbox:${mailboxId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
          label: "Objective planning instruction", sourceKind: "task_mailbox", sourceId: mailboxId, sourceSessionId, sourceTurnId,
          delivery: "follow_up", acceptedSequence: "10", requestId, sourceTaskId: "task-child", sourceAttempt: 2 } },
      fact("ordinary", "target_country", "Ireland"),
    ]
    const base = projectObjectivePlanningPersonaFacts(rows), result = projectObjectivePlanningPersonaSnapshot(rows)
    expect(base.kind).toBe("accepted"); expect(result.kind).toBe("accepted")
    if (base.kind !== "accepted" || result.kind !== "accepted") return
    expect(result.payload.schemaVersion).toBe(OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA)
    expect(result.payload.projection).toEqual(base.payload.projection)
    expect(result.payload.digest).toBe(base.payload.digest)
    expect(result.payload.instructionOrigins.entries).toEqual([
      { factId: "instruction-input", selector: { sourceKind: "agent_input", sourceId: inputId }, sourceSessionId, sourceTurnId,
        delivery: "steer", acceptedSequence: "9" },
      { factId: "instruction-mailbox", selector: { sourceKind: "task_mailbox", sourceId: mailboxId }, sourceSessionId, sourceTurnId,
        delivery: "follow_up", acceptedSequence: "10", sourceTaskId: "task-child", sourceAttempt: 2 },
    ])
    expect(JSON.stringify(result.payload.instructionOrigins)).not.toContain(requestId)
    expect(JSON.stringify(result.payload.instructionOrigins)).not.toContain("Prefer concise plans")
    expect(parseObjectivePlanningPersonaSnapshotPayload(result.payload)).toEqual(result.payload)
  })

  it("captures legacy v1 AgentInput identity without inventing its absent accepted sequence", () => {
    const inputId = "123e4567-e89b-42d3-a456-426614174002"
    const legacyRow = { ...fact("legacy-instruction", "objective_planning_instruction:legacy", "Prefer async updates"), category: "planning_instruction",
      sourceRef: inputId, evidence: { schemaVersion: "applymate.objective-planning-instruction.v1", label: "Objective planning instruction",
        sourceSessionId: "legacy-session", sourceTurnId: "legacy-turn", sourceInputId: inputId,
        requestId: "123e4567-e89b-42d3-a456-426614174001" } }
    const result = projectObjectivePlanningPersonaSnapshot([legacyRow])
    expect(result.kind).toBe("accepted")
    if (result.kind !== "accepted") return
    expect(result.payload.instructionOrigins.entries).toEqual([{ factId: "legacy-instruction",
      selector: { sourceKind: "agent_input", sourceId: inputId }, sourceSessionId: "legacy-session", sourceTurnId: "legacy-turn",
      delivery: null, acceptedSequence: null }])
  })

  it.each(["sourceRef mismatch", "extra evidence", "missing instruction evidence"])("fails closed on %s", scenario => {
    const inputId = "123e4567-e89b-42d3-a456-426614174002"
    const row: ObjectivePlanningPersonaFactRow = { ...fact("instruction", "objective_planning_instruction:one", "Be concise"), category: "planning_instruction",
      sourceRef: `objective-planning-source:agent_input:${inputId}`, evidence: { schemaVersion: "applymate.objective-planning-instruction.v2",
        label: "Objective planning instruction", sourceKind: "agent_input", sourceId: inputId, sourceSessionId: "session-a", sourceTurnId: "turn-a",
        delivery: "steer", acceptedSequence: "4", requestId: "123e4567-e89b-42d3-a456-426614174001" } }
    if (scenario === "sourceRef mismatch") row.sourceRef = inputId
    if (scenario === "extra evidence") row.evidence = { ...row.evidence, extra: true }
    if (scenario === "missing instruction evidence") row.evidence = { label: "Objective planning instruction" }
    expect(() => projectObjectivePlanningPersonaSnapshot([row])).toThrow()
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
