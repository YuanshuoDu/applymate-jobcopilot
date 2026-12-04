import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { inspectPreAgendaModelFailure, readPreAgendaModelFailure, readPreAgendaModelFailureEvidence } from "./turn-pre-agenda-model-failure.js"

const mocks = vi.hoisted(() => ({ lock: vi.fn(), agenda: vi.fn() }))
vi.mock("../subagents/task-graph-pg-state.js", () => ({ lockTaskGraphScope: mocks.lock }))
vi.mock("./turn-committed-agenda-resume.js", () => ({ readStoredInputBoundStepAgenda: mocks.agenda }))

const owner = { kind: "turn" as const, userId: "user", sessionId: "session", turnId: "turn", taskId: "root", rootTaskId: "root",
  ownerId: "worker", leaseVersion: 2, leaseExpiresAt: new Date(500000) }
const step = { id: "step", taskId: "root", ordinal: 1, attempt: 1, inputThroughSequence: "3", consumedInputIds: ["input"],
  modelProfileSnapshot: { provider: "fixture", model: "model" } }
const start = { id: "start", type: "model.started", actor: "orchestrator", taskId: "root", itemId: null, sequence: "10",
  correlationId: "step", causationId: "agenda", idempotencyKey: "turn:turn:event:model-started:step",
  payload: { provider: "fixture", model: "model", taskId: "root" } }
const failure = { ...start, id: "failed", type: "model.failed", sequence: "11", causationId: "start",
  idempotencyKey: "turn:turn:event:model-failed:step", payload: { ...start.payload, errorCode: "model_execution_failed" } }

function fixture(events: readonly unknown[] = [start, failure], rows: readonly unknown[] = [step]) {
  mocks.lock.mockReset().mockResolvedValue({}); mocks.agenda.mockReset().mockResolvedValue({ eventId: "agenda", sequence: 9n })
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_steps" WHERE') ? rows : events }))
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query }
}

describe("pre-agenda model failure proof", () => {
  it("recognizes only the owned committed start and subsequent exact failure", async () => {
    const { client, query } = fixture()
    await expect(readPreAgendaModelFailure(client, owner, step.id, "agenda")).resolves.toBe(true)
    expect(mocks.lock).toHaveBeenCalledOnce()
    expect(query.mock.calls[0]?.[0]).toContain('"finishReason" IS NULL')
    expect(query.mock.calls[0]?.[0]).toContain('"providerResponseId" IS NULL')
    expect(query.mock.calls[1]?.[0]).toContain('LIMIT 3')
    expect(query.mock.calls[1]?.[0]).not.toMatch(/event\."taskId"\s+(?:IS|=)/)
    expect(query.mock.calls[1]?.[0]).toContain('event."causationId" IN (SELECT candidate."id"')
  })

  it("classifies a lone exact start as unresolved, never as a proven failure or safe retry", async () => {
    await expect(inspectPreAgendaModelFailure(fixture([start]).client, owner, step.id, "agenda")).resolves.toBe("started_unresolved")
    await expect(readPreAgendaModelFailure(fixture([start]).client, owner, step.id, "agenda")).resolves.toBe(false)
    await expect(inspectPreAgendaModelFailure(fixture([{ ...start, causationId: "foreign" }]).client, owner, step.id, "agenda")).resolves.toBeNull()
    await expect(inspectPreAgendaModelFailure(fixture([start, { ...failure, type: "model.usage" }]).client, owner, step.id, "agenda")).resolves.toBeNull()
  })

  it("returns only the exact committed start and optional failure identity", async () => {
    await expect(readPreAgendaModelFailureEvidence(fixture().client, owner, step.id, "agenda"))
      .resolves.toEqual({ kind: "failed", startEventId: "start", failureEventId: "failed" })
    await expect(readPreAgendaModelFailureEvidence(fixture([start]).client, owner, step.id, "agenda"))
      .resolves.toEqual({ kind: "started_unresolved", startEventId: "start", failureEventId: null })
  })

  it.each([
    [start], [start, failure, { ...failure, id: "duplicate" }], [start, { ...failure, causationId: "other" }],
    [start, { ...failure, taskId: "foreign" }], [start, { ...failure, sequence: "9" }],
    [start, { ...failure, payload: { ...failure.payload, errorCode: "raw details!" } }],
    [start, { ...failure, type: "model.completed" }],
    [start, failure, { ...failure, id: "usage", type: "model.usage" }],
  ])("rejects missing, ambiguous or mismatched effects", async (...events) => {
    await expect(readPreAgendaModelFailure(fixture(events).client, owner, step.id, "agenda")).resolves.toBe(false)
  })

  it("does not grant authority for a foreign Root or changed agenda", async () => {
    const { client } = fixture()
    await expect(readPreAgendaModelFailure(client, { ...owner, rootTaskId: "foreign" }, step.id, "agenda")).resolves.toBe(false)
    expect(mocks.lock).not.toHaveBeenCalled()
    await expect(readPreAgendaModelFailure(client, owner, step.id, "foreign-agenda")).resolves.toBe(false)
  })
})
