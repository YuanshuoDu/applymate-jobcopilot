import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { objectivePlanningInstructionEvidence, objectivePlanningInstructionSourceRef } from "./objective-planning-instruction-source-binding"

const mocks = vi.hoisted(() => ({ sourceFence: vi.fn(), lock: vi.fn(), listInputs: vi.fn(), readInput: vi.fn(), listMailbox: vi.fn(), readMailbox: vi.fn() }))
vi.mock("@/lib/db", () => ({ db: {} }))
vi.mock("@/lib/agent/source-material-fence", () => ({ acquireSourceMaterialFence: mocks.sourceFence }))
vi.mock("./objective-planning-instruction-source", () => ({
  listObjectivePlanningInstructionSources: mocks.listInputs, readObjectivePlanningInstructionSource: mocks.readInput,
}))
vi.mock("./objective-planning-instruction-mailbox", () => ({
  listObjectivePlanningTaskMailboxSources: mocks.listMailbox, readObjectivePlanningTaskMailboxSource: mocks.readMailbox,
}))

import { editObjectivePlanningInstruction, listObjectivePlanningInstructions, revokeObjectivePlanningInstruction, saveObjectivePlanningInstruction } from "./objective-planning-instruction"

const inputId = "123e4567-e89b-42d3-a456-426614174000", requestId = "123e4567-e89b-42d3-a456-426614174001"
const createdAt = new Date("2026-10-24T12:00:00.000Z")
const sourceInput = { sourceKind: "agent_input" as const, sourceId: inputId, inputId, sourceSessionId: "session-1", turnId: "turn-1",
  delivery: "steer" as const, text: "Prefer concise plans", acceptedSequence: "9", createdAt: createdAt.toISOString() }
const sourceMailbox = { sourceKind: "task_mailbox" as const, sourceId: "123e4567-e89b-42d3-a456-426614174002",
  sourceSessionId: "session-1", turnId: "turn-1", taskId: "child-task", attempt: 2, delivery: "follow_up" as const,
  text: "Check the main result", acceptedSequence: "10", createdAt: createdAt.toISOString() }
const row = { id: "fact-1", userId: "owner-1", key: "objective_planning_instruction:123e4567-e89b-42d3-a456-426614174002",
  category: "planning_instruction", value: "Prefer concise plans", normalizedValue: "prefer concise plans", source: "manual",
  sourceRef: objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: inputId }),
  evidence: objectivePlanningInstructionEvidence({ ...sourceInput, turnId: "turn-wrong" }, requestId),
  allowedUses: ["objective_planning"], status: "confirmed", revokedAt: null, expiresAt: null, consentAt: createdAt,
  createdAt, updatedAt: createdAt }
function objectiveFact(index: number, value = `preference-${index}`) {
  return { id: `base-fact-${index}`, key: `base-key-${index}`, category: "preference", value,
    normalizedValue: value.trim().toLowerCase(), source: "manual", evidence: { label: `Preference ${index}` }, updatedAt: createdAt,
    userId: "owner-1", allowedUses: ["objective_planning"], status: "confirmed", revokedAt: null, expiresAt: null }
}

function transaction() {
  const tx = {
    $queryRaw: mocks.lock,
    agentSession: { findFirst: vi.fn().mockResolvedValue({ id: "session-1" }) },
    personaFact: { findMany: vi.fn().mockResolvedValue([row]), updateMany: vi.fn().mockResolvedValue({ count: 1 }), create: vi.fn() },
  }
  mocks.lock.mockImplementation((strings: TemplateStringsArray) => {
    const sql = strings.join("")
    return Promise.resolve(sql.includes("clock_timestamp") ? [{ now: createdAt }]
      : sql.includes('FROM "agent_inputs"') ? [{ id: inputId }] : [])
  })
  return tx
}
function database(tx: ReturnType<typeof transaction>) {
  return { $transaction: vi.fn(async (callback: (value: unknown) => unknown) => callback(tx)) } as never
}

describe("objective planning instruction source binding", () => {
  afterEach(() => vi.useRealTimers())
  beforeEach(() => {
    mocks.sourceFence.mockReset().mockResolvedValue(undefined); mocks.lock.mockReset()
    mocks.listInputs.mockReset().mockResolvedValue([sourceInput]); mocks.readInput.mockReset().mockResolvedValue(sourceInput)
    mocks.listMailbox.mockReset().mockResolvedValue([]); mocks.readMailbox.mockReset().mockResolvedValue(sourceMailbox)
  })

  it("rejects replaying a stored instruction whose evidence names another source Turn", async () => {
    const tx = transaction()
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: row.value, requestId,
    })).rejects.toMatchObject({ code: "planning_instruction_unavailable" })
    expect(tx.personaFact.create).not.toHaveBeenCalled()
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("rejects a listed instruction whose durable source Turn differs from its stored evidence", async () => {
    const tx = transaction()
    mocks.readInput.mockResolvedValueOnce({ ...sourceInput, turnId: "turn-1" })
    await expect(listObjectivePlanningInstructions(database(tx), { userId: "owner-1", sessionId: "session-1" }))
      .rejects.toMatchObject({ code: "planning_instruction_unavailable" })
  })

  it("rejects a new instruction when the prospective fact count reaches the shared limit", async () => {
    const tx = transaction()
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce(Array.from({ length: 32 }, (_, index) => objectiveFact(index)))
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "Prefer concise plans", requestId,
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(tx.personaFact.create).not.toHaveBeenCalled()
  })

  it.each([
    { name: "missing", rows: [] }, { name: "string", rows: [{ now: "invalid-database-time" }] },
    { name: "invalid Date", rows: [{ now: new Date(Number.NaN) }] },
  ])("fails closed when the database clock is $name", async ({ rows: clockRows }) => {
      const tx = transaction()
      tx.personaFact.findMany.mockReset().mockResolvedValueOnce([])
      mocks.lock.mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join("")
        return Promise.resolve(sql.includes("clock_timestamp") ? [...clockRows]
          : sql.includes('FROM "agent_inputs"') ? [{ id: inputId }] : [])
      })
      await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
        sourceKind: "agent_input", sourceId: inputId, text: "Prefer concise plans", requestId,
      })).rejects.toMatchObject({ code: "planning_instruction_unavailable", status: 503 })
      expect(tx.personaFact.create).not.toHaveBeenCalled()
    })

  it("uses the transaction's PostgreSQL clock for expiry-based capacity projection", async () => {
    const tx = transaction(), databaseNow = new Date("2030-01-02T03:04:05.000Z")
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([])
    tx.personaFact.create.mockResolvedValue({ ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId) })
    mocks.lock.mockImplementation((strings: TemplateStringsArray) => Promise.resolve(strings.join("").includes("clock_timestamp") ? [{ now: databaseNow }] : []))
    await saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "Prefer concise plans", requestId,
    })
    expect(tx.personaFact.findMany.mock.calls[1]?.[0]).toMatchObject({ where: {
      OR: [{ expiresAt: null }, { expiresAt: { gt: databaseNow } }],
    } })
  })

  it("uses the PostgreSQL clock for instruction visibility and replay when the app clock is ahead", async () => {
    const tx = transaction(), expiresAt = new Date(createdAt.getTime() + 2)
    const current = { ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId), expiresAt }
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(createdAt.getTime() + 3))
    tx.personaFact.findMany.mockResolvedValue([current])
    const listed = await listObjectivePlanningInstructions(database(tx), { userId: "owner-1", sessionId: "session-1" })
    expect(listed.instructions[0]?.enabled).toBe(true)

    const replay = await saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: current.value, requestId,
    })
    expect(replay.enabled).toBe(true)
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("allows owner-version revocation of an instruction regardless of app clock expiry", async () => {
    const tx = transaction(), expiresAt = new Date(createdAt.getTime() + 2)
    const current = { ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId), expiresAt }
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(createdAt.getTime() + 3))
    tx.personaFact.findMany.mockResolvedValueOnce([current])
    const revoked = await revokeObjectivePlanningInstruction(database(tx), "owner-1", {
      instructionId: current.id, expectedVersion: current.updatedAt.toISOString(),
    })
    expect(revoked.enabled).toBe(false)
    expect(tx.personaFact.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: current.id, userId: current.userId, updatedAt: current.updatedAt }),
      data: expect.objectContaining({ allowedUses: [], updatedAt: new Date(current.updatedAt.getTime() + 1) }),
    }))
  })

  it("rejects an oversized UTF-8 snapshot before storing a long instruction", async () => {
    const tx = transaction(), base = objectiveFact(0, "x".repeat(3_200))
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([base])
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "y".repeat(1_200), requestId,
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(tx.personaFact.create).not.toHaveBeenCalled()
  })

  it("rejects re-enabling a stored instruction when it would exceed the shared fact limit", async () => {
    const tx = transaction(), disabled = { ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId), allowedUses: [] }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([disabled]).mockResolvedValueOnce([])
      .mockResolvedValueOnce(Array.from({ length: 32 }, (_, index) => objectiveFact(index)))
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: row.value, requestId: "123e4567-e89b-42d3-a456-426614174003",
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("rejects an edit before writing when its prospective projection exceeds the byte limit", async () => {
    const tx = transaction(), enabled = { ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId) }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([enabled]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([objectiveFact(0, "x".repeat(3_200)), objectiveFact(1), enabled])
    await expect(editObjectivePlanningInstruction(database(tx), "owner-1", {
      instructionId: enabled.id, expectedVersion: createdAt.toISOString(), text: "y".repeat(1_200),
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it.each(["edit", "revoke"] as const)("rejects %s before writing when evidence names another source Turn", async operation => {
    const tx = transaction(), databaseClient = database(tx), input = { instructionId: row.id, expectedVersion: createdAt.toISOString() }
    const result = operation === "edit"
      ? editObjectivePlanningInstruction(databaseClient, "owner-1", { ...input, text: row.value })
      : revokeObjectivePlanningInstruction(databaseClient, "owner-1", input)
    await expect(result).rejects.toMatchObject({ code: "planning_instruction_unavailable" })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("keeps mailbox and AgentInput IDs distinct in stored refs and idempotent lookup", async () => {
    const tx = transaction(), mailboxId = sourceMailbox.sourceId
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([])
    tx.personaFact.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data,
      createdAt, updatedAt: createdAt, status: "confirmed", revokedAt: null, expiresAt: null, consentAt: createdAt }) as never)
    const saved = await saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "task_mailbox", sourceId: mailboxId, text: sourceMailbox.text, requestId,
    })
    const expectedRef = objectivePlanningInstructionSourceRef({ sourceKind: "task_mailbox", sourceId: mailboxId })
    expect(tx.personaFact.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { sourceRef: { in: [expectedRef] } } })
    expect(tx.personaFact.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sourceRef: expectedRef,
      evidence: expect.objectContaining({ sourceKind: "task_mailbox", sourceId: mailboxId, sourceTaskId: sourceMailbox.taskId,
        sourceAttempt: sourceMailbox.attempt, acceptedSequence: sourceMailbox.acceptedSequence }) }) }))
    expect(saved).toMatchObject({ sourceKind: "task_mailbox", sourceId: mailboxId, sourceText: sourceMailbox.text })
  })

  it("lets a fresh confirmed request reauthorize an inactive source with edited text", async () => {
    const tx = transaction(), oldRequestId = requestId, newRequestId = "123e4567-e89b-42d3-a456-426614174003"
    const disabled = { ...row, value: "Prefer short plans", normalizedValue: "prefer short plans",
      evidence: objectivePlanningInstructionEvidence(sourceInput, oldRequestId), allowedUses: [] }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([disabled]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const saved = await saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "Use a concise plan", requestId: newRequestId,
    })
    expect(saved).toMatchObject({ id: disabled.id, text: "Use a concise plan", enabled: true, sourceText: sourceInput.text })
    expect(tx.personaFact.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: disabled.id, userId: "owner-1", sourceRef: disabled.sourceRef,
        value: disabled.value, normalizedValue: disabled.normalizedValue, updatedAt: disabled.updatedAt }),
      data: expect.objectContaining({ value: "Use a concise plan", normalizedValue: "use a concise plan",
        allowedUses: ["objective_planning"], evidence: expect.objectContaining({ requestId: newRequestId }) }),
    }))
  })

  it.each([
    { name: "same text", text: "Prefer short plans", errorCode: null },
    { name: "changed text", text: "Use a concise plan", errorCode: "planning_instruction_source_conflict" },
  ])("does not let the old request replay reauthorize an inactive source with $name", async ({ text, errorCode }) => {
    const tx = transaction(), oldRequestId = requestId
    const disabled = { ...row, value: "Prefer short plans", normalizedValue: "prefer short plans",
      evidence: objectivePlanningInstructionEvidence(sourceInput, oldRequestId), allowedUses: [] }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([disabled])
    const save = saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text, requestId: oldRequestId,
    })
    if (errorCode) await expect(save).rejects.toMatchObject({ code: errorCode })
    else await expect(save).resolves.toMatchObject({ id: disabled.id, enabled: false, text: disabled.value })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("does not reauthorize a nonconfirmed source fact through POST", async () => {
    const tx = transaction(), superseded = { ...row, status: "superseded", allowedUses: [],
      evidence: objectivePlanningInstructionEvidence(sourceInput, requestId) }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([superseded])
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "A newly confirmed instruction", requestId: "123e4567-e89b-42d3-a456-426614174003",
    })).rejects.toMatchObject({ code: "planning_instruction_stale", status: 409 })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })

  it("rejects inactive-source reauthorization at the shared fact limit before CAS", async () => {
    const tx = transaction(), disabled = { ...row, evidence: objectivePlanningInstructionEvidence(sourceInput, requestId), allowedUses: [] }
    tx.personaFact.findMany.mockReset().mockResolvedValueOnce([disabled]).mockResolvedValueOnce([])
      .mockResolvedValueOnce(Array.from({ length: 32 }, (_, index) => objectiveFact(index)))
    await expect(saveObjectivePlanningInstruction(database(tx), { userId: "owner-1", sessionId: "session-1" }, {
      sourceKind: "agent_input", sourceId: inputId, text: "A newly confirmed instruction", requestId: "123e4567-e89b-42d3-a456-426614174003",
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(tx.personaFact.updateMany).not.toHaveBeenCalled()
  })
})
