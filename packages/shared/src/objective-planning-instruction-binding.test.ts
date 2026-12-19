import { describe, expect, it } from "vitest"
import {
  objectivePlanningEvidenceMatchesSource, objectivePlanningInstructionSourceRef, parseObjectivePlanningInstructionBinding,
  objectivePlanningInstructionOriginMatchesSource,
} from "./objective-planning-instruction-binding.js"

const id = "123e4567-e89b-42d3-a456-426614174000"
const input = { sourceKind: "agent_input" as const, sourceId: id, sourceSessionId: "session-a", turnId: "turn-a",
  delivery: "steer" as const, acceptedSequence: "12" }
const ref = objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })

describe("shared objective planning instruction binding parser", () => {
  it("parses exact v1 and v2 AgentInput bindings and compares their persisted scope", () => {
    const v1 = { schemaVersion: "applymate.objective-planning-instruction.v1", label: "Objective planning instruction",
      sourceSessionId: input.sourceSessionId, sourceTurnId: input.turnId, sourceInputId: id,
      requestId: "123e4567-e89b-42d3-a456-426614174001" }
    const v2 = { schemaVersion: "applymate.objective-planning-instruction.v2", label: "Objective planning instruction",
      sourceKind: "agent_input", sourceId: id, sourceSessionId: input.sourceSessionId, sourceTurnId: input.turnId,
      delivery: input.delivery, acceptedSequence: input.acceptedSequence, requestId: "123e4567-e89b-42d3-a456-426614174001" }
    expect(parseObjectivePlanningInstructionBinding(v1, id)?.delivery).toBeNull()
    expect(objectivePlanningEvidenceMatchesSource(v1, id, input)).toBe(true)
    expect(objectivePlanningEvidenceMatchesSource(v2, ref, input)).toBe(true)
    expect(objectivePlanningEvidenceMatchesSource(v2, ref, { ...input, acceptedSequence: "13" })).toBe(false)
  })

  it("keeps mailbox identity closed to its task, attempt and namespaced ref", () => {
    const source = { sourceKind: "task_mailbox" as const, sourceId: id, sourceSessionId: "session-a", turnId: "turn-a",
      delivery: "follow_up" as const, acceptedSequence: "22", taskId: "task-a", attempt: 2 }
    const mailboxRef = objectivePlanningInstructionSourceRef(source)
    const evidence = { schemaVersion: "applymate.objective-planning-instruction.v2", label: "Objective planning instruction",
      sourceKind: source.sourceKind, sourceId: id, sourceSessionId: source.sourceSessionId, sourceTurnId: source.turnId,
      delivery: source.delivery, acceptedSequence: source.acceptedSequence, requestId: "123e4567-e89b-42d3-a456-426614174001",
      sourceTaskId: source.taskId, sourceAttempt: source.attempt }
    expect(objectivePlanningEvidenceMatchesSource(evidence, mailboxRef, source)).toBe(true)
    expect(objectivePlanningEvidenceMatchesSource({ ...evidence, sourceAttempt: 1 }, mailboxRef, source)).toBe(false)
    expect(parseObjectivePlanningInstructionBinding(evidence, ref)).toBeNull()
    const origin = { factId: "fact-a", selector: { sourceKind: "task_mailbox" as const, sourceId: id },
      sourceSessionId: source.sourceSessionId, sourceTurnId: source.turnId, delivery: source.delivery,
      acceptedSequence: source.acceptedSequence, sourceTaskId: source.taskId, sourceAttempt: source.attempt }
    expect(objectivePlanningInstructionOriginMatchesSource(origin, source)).toBe(true)
    expect(objectivePlanningInstructionOriginMatchesSource({ ...origin, sourceAttempt: 1 }, source)).toBe(false)
  })

  it("rejects extra fields and accessors without evaluating them", () => {
    const v2 = { schemaVersion: "applymate.objective-planning-instruction.v2", label: "Objective planning instruction",
      sourceKind: "agent_input", sourceId: id, sourceSessionId: input.sourceSessionId, sourceTurnId: input.turnId,
      delivery: input.delivery, acceptedSequence: input.acceptedSequence, requestId: "123e4567-e89b-42d3-a456-426614174001" }
    expect(parseObjectivePlanningInstructionBinding({ ...v2, extra: true }, ref)).toBeNull()
    let getterCalls = 0
    const accessor = { ...v2 }
    Object.defineProperty(accessor, "sourceId", { enumerable: true, get: () => { getterCalls += 1; return id } })
    expect(parseObjectivePlanningInstructionBinding(accessor, ref)).toBeNull()
    expect(getterCalls).toBe(0)
  })
})
