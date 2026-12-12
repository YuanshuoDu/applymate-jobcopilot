import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { inspectPreAgendaModelFailure, readPreAgendaModelFailure, readPreAgendaModelFailureEvidence } from "./turn-pre-agenda-model-failure.js"

const mocks = vi.hoisted(() => ({ agenda: vi.fn() }))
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

function fixture(events: readonly unknown[] = [start, failure], rows: readonly unknown[] = [step], scope: {
  session?: boolean; turn?: boolean; root?: boolean; turnLeaseValid?: boolean; rootLeaseRecoverable?: boolean
} = {}) {
  mocks.agenda.mockReset().mockResolvedValue({ eventId: "agenda", sequence: 9n })
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM "agent_sessions"')) return { rows: scope.session === false ? [] : [{ id: owner.sessionId }] }
    if (sql.includes('FROM "agent_turns"')) return { rows: scope.turn === false ? [] : [{ id: owner.turnId }] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: scope.root === false ? [] : [{ id: owner.rootTaskId }] }
    if (sql.includes('WITH wall_clock AS MATERIALIZED')) return { rows: [{ turnLeaseValid: scope.turnLeaseValid !== false,
      rootLeaseRecoverable: scope.rootLeaseRecoverable !== false }] }
    if (sql.includes('FROM "agent_steps" WHERE')) return { rows }
    return { rows: events }
  })
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query }
}

describe("pre-agenda model failure proof", () => {
  it("recognizes only the owned committed start and subsequent exact failure", async () => {
    const { client, query } = fixture()
    await expect(readPreAgendaModelFailure(client, owner, step.id, "agenda")).resolves.toBe(true)
    expect(query.mock.calls[0]?.[0]).toContain('"status" NOT IN (\'aborted\',\'archived\') FOR UPDATE')
    expect(query.mock.calls[1]?.[0]).toContain('"leaseOwnerId"=$5 AND "leaseVersion"=$6')
    expect(query.mock.calls[2]?.[0]).toContain('"attemptCount"=1')
    expect(query.mock.calls[2]?.[0]).toContain('"interruptRequestedAt" IS NULL FOR UPDATE OF task')
    expect(query.mock.calls[3]?.[0]).toContain('"finishReason" IS NULL')
    expect(query.mock.calls[3]?.[0]).toContain('"providerResponseId" IS NULL')
    expect(query.mock.calls[4]?.[0]).toContain('"rootLeaseRecoverable"')
    expect(query.mock.calls[5]?.[0]).toContain('LIMIT 3')
    expect(query.mock.calls[5]?.[0]).not.toMatch(/event\."taskId"\s+(?:IS|=)/)
    expect(query.mock.calls[5]?.[0]).toContain('event."causationId" IN (SELECT candidate."id"')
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
    await expect(readPreAgendaModelFailure(client, owner, step.id, "foreign-agenda")).resolves.toBe(false)
  })

  it("recovers only the exact expired Root while the current Turn lease remains live", async () => {
    const { client, query } = fixture([start], [step], { rootLeaseRecoverable: true, turnLeaseValid: true })
    await expect(readPreAgendaModelFailureEvidence(client, owner, step.id, "agenda")).resolves.toEqual({
      kind: "started_unresolved", startEventId: "start", failureEventId: null,
    })
    const rootLock = query.mock.calls[2]?.[0]
    const leaseCheck = query.mock.calls[4]?.[0]
    expect(rootLock).toContain('task."turnId"=$3')
    expect(rootLock).toContain('task."rootTaskId"=$1 AND task."parentTaskId" IS NULL')
    expect(rootLock).toContain('task."attemptCount"=1')
    expect(leaseCheck).toContain('(root."leaseOwner"=$4 AND root."leaseExpiresAt" > wall_clock."at")')
    expect(leaseCheck).toContain('(root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" <= wall_clock."at")')
  })

  it.each([
    ["foreign active Root", { rootLeaseRecoverable: false }],
    ["expired Turn", { turnLeaseValid: false }],
    ["missing Root", { root: false }],
    ["foreign Turn lease", { turn: false }],
  ])("fails closed for %s", async (_label, scope) => {
    const { client } = fixture([start], [step], scope)
    await expect(readPreAgendaModelFailureEvidence(client, owner, step.id, "agenda")).resolves.toBeNull()
    expect(mocks.agenda).not.toHaveBeenCalled()
  })
})
