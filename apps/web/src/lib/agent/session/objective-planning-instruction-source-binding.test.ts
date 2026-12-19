import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ listInputs: vi.fn(), readInput: vi.fn(), listMailbox: vi.fn(), readMailbox: vi.fn() }))
vi.mock("./objective-planning-instruction-source", () => ({
  listObjectivePlanningInstructionSources: mocks.listInputs, readObjectivePlanningInstructionSource: mocks.readInput,
}))
vi.mock("./objective-planning-instruction-mailbox", () => ({
  listObjectivePlanningTaskMailboxSources: mocks.listMailbox, readObjectivePlanningTaskMailboxSource: mocks.readMailbox,
}))

import {
  listObjectivePlanningInstructionSources, objectivePlanningEvidenceMatchesSource, objectivePlanningInstructionEvidence,
  objectivePlanningInstructionSourceRef, objectivePlanningInstructionSourceRefs, parseObjectivePlanningInstructionBinding,
  readObjectivePlanningInstructionSource,
} from "./objective-planning-instruction-source-binding"

const id = "123e4567-e89b-42d3-a456-426614174000", requestId = "123e4567-e89b-42d3-a456-426614174001"
const input = { sourceKind: "agent_input" as const, sourceId: id, inputId: id, sourceSessionId: "session-1", turnId: "turn-1",
  delivery: "steer" as const, text: "Prefer concise plans", acceptedSequence: "9", createdAt: "2026-10-24T12:00:00.000Z" }
const mailbox = { sourceKind: "task_mailbox" as const, sourceId: id, sourceSessionId: "session-1", turnId: "turn-1",
  taskId: "child-task", attempt: 2, delivery: "follow_up" as const, text: "Check the main result", acceptedSequence: "10",
  createdAt: "2026-10-24T12:00:01.000Z" }

describe("objective planning instruction source binding", () => {
  it.each([input, mailbox])("creates an exact v2 proof for $sourceKind sources", source => {
    const selector = { sourceKind: source.sourceKind, sourceId: source.sourceId }
    const ref = objectivePlanningInstructionSourceRef(selector), evidence = objectivePlanningInstructionEvidence(source, requestId)
    const binding = parseObjectivePlanningInstructionBinding(evidence, ref)
    expect(binding).toMatchObject({ selector, sourceSessionId: "session-1", sourceTurnId: "turn-1",
      delivery: source.delivery, acceptedSequence: source.acceptedSequence, requestId })
    expect(objectivePlanningEvidenceMatchesSource(evidence, ref, source)).toBe(true)
  })

  it("keeps v1 AgentInput instructions readable and binds their original source row", () => {
    const legacy = { schemaVersion: "applymate.objective-planning-instruction.v1", label: "Objective planning instruction",
      sourceSessionId: "session-1", sourceTurnId: "turn-1", sourceInputId: id, requestId }
    expect(parseObjectivePlanningInstructionBinding(legacy, id)).toMatchObject({
      selector: { sourceKind: "agent_input", sourceId: id }, sourceSessionId: "session-1", sourceTurnId: "turn-1",
    })
    expect(objectivePlanningEvidenceMatchesSource(legacy, id, input)).toBe(true)
    expect(objectivePlanningEvidenceMatchesSource(legacy, id, { ...input, turnId: "other-turn" })).toBe(false)
  })

  it.each([
    ["unknown version", { ...objectivePlanningInstructionEvidence(input, requestId), schemaVersion: "v99" }, objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })],
    ["extra fields", { ...objectivePlanningInstructionEvidence(input, requestId), extra: "ignored" }, objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })],
    ["array source ID", { ...objectivePlanningInstructionEvidence(input, requestId), sourceId: [id] }, objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })],
    ["wrong source kind reference", objectivePlanningInstructionEvidence(mailbox, requestId), objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })],
    ["wrong message ID", objectivePlanningInstructionEvidence(mailbox, requestId), objectivePlanningInstructionSourceRef({ sourceKind: "task_mailbox", sourceId: "223e4567-e89b-42d3-a456-426614174000" })],
  ])("rejects %s without treating a different source as an AgentInput", (_label, evidence, ref) => {
    expect(parseObjectivePlanningInstructionBinding(evidence, ref)).toBeNull()
  })

  it("uses namespaced refs for writes and only checks legacy raw refs for old AgentInput rows", () => {
    expect(objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: id })).toBe(`objective-planning-source:agent_input:${id}`)
    expect(objectivePlanningInstructionSourceRefs({ sourceKind: "agent_input", sourceId: id })).toEqual([
      `objective-planning-source:agent_input:${id}`, id,
    ])
    expect(objectivePlanningInstructionSourceRefs({ sourceKind: "task_mailbox", sourceId: id })).toEqual([
      `objective-planning-source:task_mailbox:${id}`,
    ])
  })

  it("lists both real source variants and dispatches reads by the explicit discriminator", async () => {
    mocks.listInputs.mockResolvedValue([input]); mocks.listMailbox.mockResolvedValue([mailbox])
    mocks.readInput.mockResolvedValue(input); mocks.readMailbox.mockResolvedValue(mailbox)
    const tx = {} as never
    await expect(listObjectivePlanningInstructionSources(tx, "owner-1", "session-1")).resolves.toEqual([mailbox, input])
    await expect(readObjectivePlanningInstructionSource(tx, "owner-1", "session-1",
      { sourceKind: "agent_input", sourceId: id })).resolves.toEqual(input)
    await expect(readObjectivePlanningInstructionSource(tx, "owner-1", "session-1",
      { sourceKind: "task_mailbox", sourceId: id })).resolves.toEqual(mailbox)
    await expect(readObjectivePlanningInstructionSource(tx, "owner-1", "session-1",
      { sourceKind: "task_mailbox", sourceId: id }, { historical: true, lockRows: false })).resolves.toEqual(mailbox)
    expect(mocks.readInput).toHaveBeenCalledWith(tx, "owner-1", "session-1", id, false)
    expect(mocks.readMailbox).toHaveBeenCalledWith(tx, "owner-1", "session-1", id, { historical: false, lockRows: true })
    expect(mocks.readMailbox).toHaveBeenCalledWith(tx, "owner-1", "session-1", id, { historical: true, lockRows: false })
  })
})
