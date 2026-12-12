import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { commitProviderResultUnknownWithClient } from "./turn-provider-result-unknown-terminal.js"

const mocks = vi.hoisted(() => ({
  evidence: vi.fn(),
  chronology: vi.fn(),
  appendWitness: vi.fn(),
  cleanup: vi.fn(),
  contextDigest: vi.fn(),
}))
vi.mock("./turn-pre-agenda-model-failure.js", () => ({ readPreAgendaModelFailureEvidence: mocks.evidence }))
vi.mock("../context/root-task-history-chronology-witness.js", () => ({
  assertRootTaskHistoryChronologyTransaction: mocks.chronology,
  appendRootTaskHistoryChronologyWitness: mocks.appendWitness,
}))
vi.mock("../subagents/task-graph-pg-root-failure-cleanup.js", () => ({ cleanupFailedRootTaskGraph: mocks.cleanup }))
vi.mock("./turn-agenda-context-binding.js", () => ({ readAgendaContextBindingDigest: mocks.contextDigest }))

const owner = Object.freeze({ kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  taskId: "root-1", rootTaskId: "root-1", ownerId: "terminal-owner", leaseVersion: 7,
  leaseExpiresAt: new Date("2026-10-20T12:01:00.000Z") })
const now = new Date("2026-10-20T12:00:10.000Z")
const chronologyLock = { userId: owner.userId, xid8: "77" } as never
const evidence = { kind: "started_unresolved" as const, startEventId: "model-start-1", failureEventId: null }
const contextDigest = "a".repeat(64)

function fixture(input: { existingTerminal?: boolean; stepRows?: number; turnRows?: number; rootRows?: number } = {}) {
  const order: string[] = []
  let appended = false
  const client = { query: vi.fn(async (sql: string) => {
    order.push(sql)
    if (sql.includes("idempotencyKey")) return { rows: input.existingTerminal || appended ? [{ id: "old-terminal" }] : [], rowCount: input.existingTerminal || appended ? 1 : 0 }
    if (sql.startsWith('UPDATE "agent_steps"')) return { rows: [{ id: "step-1" }], rowCount: input.stepRows ?? 1 }
    if (sql.startsWith('UPDATE "agent_turns"')) return { rows: [], rowCount: input.turnRows ?? 1 }
    if (sql.startsWith('UPDATE "sub_agent_tasks"')) return { rows: [], rowCount: input.rootRows ?? 1 }
    if (sql.startsWith('UPDATE "agent_inputs"')) return { rows: [], rowCount: 0 }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  const appendEvents = vi.fn(async (inputs: readonly TurnEngineEventInput[], usedClient: TurnEngineQueryClient) => {
    expect(usedClient).toBe(client)
    order.push("append")
    appended = true
    return inputs.map((_, index) => ({ id: `saved-${index + 1}` }))
  })
  return { client: client as unknown as TurnEngineQueryClient, appendEvents, order }
}

beforeEach(() => {
  mocks.evidence.mockReset().mockResolvedValue(evidence)
  mocks.chronology.mockReset().mockResolvedValue(undefined)
  mocks.appendWitness.mockReset().mockResolvedValue({ eventId: "witness", xid8: "77" })
  mocks.cleanup.mockReset().mockResolvedValue(undefined)
  mocks.contextDigest.mockReset().mockResolvedValue(contextDigest)
})

describe("provider result unknown terminal writer", () => {
  it("writes a fixed public failure and private unknown-usage receipt on the same client", async () => {
    const fake = fixture()
    const result = await commitProviderResultUnknownWithClient(fake.client, owner, "step-1", "agenda-1", contextDigest, now, chronologyLock, fake.appendEvents)
    const inputs = fake.appendEvents.mock.calls[0]?.[0] ?? []
    const receipt = inputs[2]?.payload as Record<string, unknown>

    expect(result).toMatchObject({ status: "provider_result_unknown", errorCode: "provider_result_unknown", receiptEventId: "saved-3" })
    expect(inputs.map(event => event.type)).toEqual(["step.completed", "turn.failed", "agent.plan.provider_result_unknown_receipt"])
    expect(inputs[0]?.payload).toEqual({ stepId: "step-1", status: "failed", errorCode: "provider_result_unknown", taskId: owner.rootTaskId })
    expect(inputs[1]?.payload).toEqual({ turnId: owner.turnId, taskId: owner.rootTaskId, errorCode: "provider_result_unknown", finalItemId: null })
    expect(receipt).toEqual({ schemaVersion: "agent-harness.v2.provider-result-unknown.v1", userId: owner.userId,
      sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: "step-1",
      terminalOwnerId: owner.ownerId, terminalLeaseVersion: owner.leaseVersion, agendaEventId: "agenda-1",
      contextDigest, modelStartedEventId: evidence.startEventId, modelFailedEventId: null, usage: "unknown" })
    expect(inputs[2]?.idempotencyKey).toBe(`turn:${owner.turnId}:event:provider-result-unknown:step-1`)
    const stepUpdate = fake.order.find(value => value.startsWith('UPDATE "agent_steps"'))
    expect(stepUpdate).toContain('"providerResponseId" IS NULL')
    expect(stepUpdate).toContain('"providerConversationId" IS NULL')
    expect(stepUpdate).not.toMatch(/"(?:inputTokens|outputTokens|estimatedCostUsd)"\s*=/)
    expect(fake.order.indexOf("append")).toBeLessThan(fake.order.indexOf(stepUpdate!))
    const rootUpdate = fake.order.find(value => value.startsWith('UPDATE "sub_agent_tasks"'))
    expect(rootUpdate).toContain('("leaseOwner"=$4 AND "leaseExpiresAt">clock_timestamp())')
    expect(rootUpdate).toContain('"leaseOwner" IS NOT NULL AND "leaseExpiresAt"<=clock_timestamp()')
    expect(fake.order.some(value => ["BEGIN", "COMMIT", "ROLLBACK"].includes(value))).toBe(false)
    expect(mocks.chronology).toHaveBeenCalledWith(fake.client, owner.userId, chronologyLock)
    expect(mocks.cleanup).toHaveBeenCalledWith(fake.client, expect.objectContaining({ id: owner.rootTaskId }),
      { kind: "terminal-failed-turn-recovery" }, now)
    expect(mocks.appendWitness).toHaveBeenCalledWith(fake.client, expect.objectContaining({ boundary: "root_terminal",
      boundaryEventId: "saved-2" }), chronologyLock)
  })

  it("binds an optional exact model.failed event without exposing it in turn.failed", async () => {
    mocks.evidence.mockResolvedValueOnce({ kind: "failed", startEventId: "model-start-2", failureEventId: "model-failed-2" })
    const fake = fixture()
    await commitProviderResultUnknownWithClient(fake.client, owner, "step-2", "agenda-2", contextDigest, now, chronologyLock, fake.appendEvents)
    const inputs = fake.appendEvents.mock.calls[0]?.[0] ?? []
    expect(inputs[2]?.payload).toMatchObject({ modelStartedEventId: "model-start-2", modelFailedEventId: "model-failed-2", usage: "unknown" })
    expect(inputs[1]?.payload).toEqual({ turnId: owner.turnId, taskId: owner.rootTaskId, errorCode: "provider_result_unknown", finalItemId: null })
  })

  it.each(["missing evidence", "stop or owner fence", "existing terminal receipt"])("does not write for %s", async reason => {
    const fake = fixture({ existingTerminal: reason === "existing terminal receipt" })
    if (reason === "missing evidence") mocks.evidence.mockResolvedValueOnce(null)
    if (reason === "stop or owner fence") mocks.evidence.mockRejectedValueOnce(new Error("session_pause_requested"))
    await expect(commitProviderResultUnknownWithClient(fake.client, owner, "step-1", "agenda-1", contextDigest, now, chronologyLock, fake.appendEvents))
      .rejects.toThrow()
    expect(fake.appendEvents).not.toHaveBeenCalled()
    expect(fake.order.some(value => value.startsWith("UPDATE "))).toBe(false)
    expect(mocks.cleanup).not.toHaveBeenCalled()
  })

  it.each(["step", "turn", "root"] as const)("rejects a failed %s compare-and-set for caller rollback", async target => {
    const fake = fixture({ stepRows: target === "step" ? 0 : 1, turnRows: target === "turn" ? 0 : 1, rootRows: target === "root" ? 0 : 1 })
    await expect(commitProviderResultUnknownWithClient(fake.client, owner, "step-1", "agenda-1", contextDigest, now, chronologyLock, fake.appendEvents))
      .rejects.toThrow(`provider_result_unknown_terminal_${target}_conflict`)
    expect(fake.appendEvents).toHaveBeenCalledTimes(1)
    expect(mocks.appendWitness).not.toHaveBeenCalled()
    expect(mocks.cleanup).not.toHaveBeenCalled()
    expect(fake.order.some(value => ["COMMIT", "ROLLBACK"].includes(value))).toBe(false)
  })
})
