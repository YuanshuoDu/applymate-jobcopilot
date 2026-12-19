import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { canonicalJson } from "./canonical-json.js"
import {
  OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA,
  createObjectivePlanningPersonaInstructionOrigins,
  parseObjectivePlanningPersonaInstructionOrigins,
  type ObjectivePlanningPersonaInstructionOrigin,
} from "./objective-planning-persona-origin.js"

const sourceId = "123e4567-e89b-42d3-a456-426614174000"
const input: ObjectivePlanningPersonaInstructionOrigin = {
  factId: "fact-a", selector: { sourceKind: "agent_input", sourceId }, sourceSessionId: "session-a", sourceTurnId: "turn-a",
  delivery: "steer", acceptedSequence: "8",
}
const mailbox: ObjectivePlanningPersonaInstructionOrigin = {
  factId: "fact-b", selector: { sourceKind: "task_mailbox", sourceId: "223e4567-e89b-42d3-a456-426614174000" },
  sourceSessionId: "session-a", sourceTurnId: "turn-a", delivery: "follow_up", acceptedSequence: "9",
  sourceTaskId: "child-a", sourceAttempt: 2,
}

describe("bounded objective planning Persona instruction origins", () => {
  it("creates a separate deterministic digest for exact AgentInput and mailbox selectors", () => {
    const result = createObjectivePlanningPersonaInstructionOrigins([mailbox, input])
    expect(result.entries).toEqual([input, mailbox])
    expect(result.schemaVersion).toBe(OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA)
    expect(result.digest).toBe(createHash("sha256").update(canonicalJson({ schemaVersion: result.schemaVersion, entries: result.entries })).digest("hex"))
    expect(parseObjectivePlanningPersonaInstructionOrigins(result, ["fact-b", "fact-a"])).toEqual(result)
  })

  it("keeps legacy v1 AgentInput origins verifiable without fabricating missing delivery metadata", () => {
    const legacy = createObjectivePlanningPersonaInstructionOrigins([{ ...input, delivery: null, acceptedSequence: null }])
    expect(legacy.entries[0]).toMatchObject({ selector: input.selector, delivery: null, acceptedSequence: null })
    expect(parseObjectivePlanningPersonaInstructionOrigins(legacy, ["fact-a"])).toEqual(legacy)
  })

  it.each([
    ["extra envelope field", { ...createObjectivePlanningPersonaInstructionOrigins([input]), extra: true }],
    ["unknown version", { ...createObjectivePlanningPersonaInstructionOrigins([input]), schemaVersion: "future.v2" }],
    ["tampered digest", { ...createObjectivePlanningPersonaInstructionOrigins([input]), digest: "0".repeat(64) }],
    ["wrong fact binding", createObjectivePlanningPersonaInstructionOrigins([input])],
    ["duplicate source", { ...createObjectivePlanningPersonaInstructionOrigins([input, mailbox]),
      entries: [input, { ...mailbox, selector: input.selector }] }],
    ["malformed mailbox", { ...createObjectivePlanningPersonaInstructionOrigins([mailbox]),
      entries: [{ ...mailbox, sourceAttempt: 0 }] }],
  ])("rejects %s", (label, value) => {
    const ids = label === "wrong fact binding" ? ["other"] : label === "duplicate source" ? ["fact-a", "fact-b"]
      : label === "malformed mailbox" ? ["fact-b"] : ["fact-a"]
    expect(parseObjectivePlanningPersonaInstructionOrigins(value, ids)).toBeNull()
  })

  it("rejects accessors and sparse origin arrays without evaluating them", () => {
    let getterCalls = 0
    const accessor = { ...createObjectivePlanningPersonaInstructionOrigins([input]) }
    Object.defineProperty(accessor, "digest", { enumerable: true, get: () => { getterCalls += 1; return input.factId } })
    expect(parseObjectivePlanningPersonaInstructionOrigins(accessor, ["fact-a"])).toBeNull()
    const sparse = createObjectivePlanningPersonaInstructionOrigins([input])
    const entries = [...sparse.entries]
    Object.defineProperty(entries, "0", { enumerable: true, get: () => { getterCalls += 1; return input } })
    expect(parseObjectivePlanningPersonaInstructionOrigins({ ...sparse, entries }, ["fact-a"])).toBeNull()
    expect(getterCalls).toBe(0)
  })
})
