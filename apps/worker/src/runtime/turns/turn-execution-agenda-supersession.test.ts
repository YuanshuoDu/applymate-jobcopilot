import { describe, expect, it, vi } from "vitest"
import { appendAfterAgendaAdmission, appendAgendaSuccessorStart } from "./turn-execution-agenda-supersession.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool } from "./turn-engine-owner-sql.js"

const mocks = vi.hoisted(() => ({ append: vi.fn(), witness: vi.fn() }))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: mocks.append }))
vi.mock("./turn-orphan-model-step-recovery.js", () => ({ prepareOrphanModelStartWitness: mocks.witness }))

const owner = { kind: "turn" as const, userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root",
  taskId: "root", ownerId: "lease", leaseVersion: 2, leaseExpiresAt: new Date("2026-09-10T00:01:00Z") }
const retirement = { stepId: "step-b", eventId: "retired-b", agendaEventId: "agenda-b" }

describe("post-supersession Step start", () => {
  it("uses the actual physical ordinal and exact retired Step cause in the existing event contract", async () => {
    const append = vi.fn(async (input: TurnEngineEventInput) => ({ id: input.id }))
    const started = await appendAgendaSuccessorStart({ owner, stepId: "step-c", ordinal: 6, retirement, append })
    expect(started).toEqual({ stepId: "step-c", startEventId: expect.any(String), retirement })
    expect(append).toHaveBeenCalledExactlyOnceWith({ owner, id: started.startEventId, type: "step.started", itemId: null,
      correlationId: "step-c", causationId: "retired-b", idempotencyKey: "turn:turn:event:step-started:step-c",
      payload: { stepId: "step-c", ordinal: 6, taskId: owner.rootTaskId } })
  })

  it("rejects a conflicting stored start identity so the allocating transaction can roll back", async () => {
    await expect(appendAgendaSuccessorStart({ owner, stepId: "step-c", ordinal: 6, retirement, append: async () => ({ id: "others-start" }) }))
      .rejects.toMatchObject({ code: "persistence_conflict" })
  })
})

describe("fresh Objective model-start witness transaction", () => {
  const event: TurnEngineEventInput = { owner, id: "model-start", type: "model.started", itemId: null,
    correlationId: "step-c", causationId: "agenda-c", idempotencyKey: "turn:turn:event:model-started:step-c",
    payload: { taskId: "root", provider: "fixture", model: "fixture" } }
  function fixture() {
    const timeline: string[] = []
    const client = { query: vi.fn(async (sql: string) => { timeline.push(sql); return { rows: [] } }), release: vi.fn() }
    const pool = { connect: vi.fn(async () => client) } as unknown as TurnEnginePool
    mocks.append.mockReset().mockImplementation(async (_pool, _events, target) => {
      expect(target).toBe(client); timeline.push("append"); return [{ id: event.id }]
    })
    mocks.witness.mockReset().mockImplementation(async (target, observed) => {
      expect(target).toBe(client); expect(observed).toBe(event); timeline.push("prepare")
      return async (eventId: string) => { expect(eventId).toBe(event.id); timeline.push("witness") }
    })
    return { client, pool, timeline }
  }
  it("writes the exact admitted event and witness before committing the same transaction", async () => {
    const f = fixture()
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true)).resolves.toEqual({ id: event.id })
    expect(f.timeline).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "prepare", "append", "witness", "COMMIT"])
    expect(f.client.release).toHaveBeenCalledOnce()
  })
  it("rolls back the event when witness persistence fails", async () => {
    const f = fixture()
    mocks.witness.mockResolvedValueOnce(async () => { throw new Error("unavailable") })
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true)).rejects.toThrow("unavailable")
    expect(f.timeline).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "append", "ROLLBACK"])
  })
  it("preserves event replay without issuing a witness when preparation finds no new authority", async () => {
    const f = fixture()
    mocks.witness.mockResolvedValueOnce(undefined)
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true)).resolves.toEqual({ id: event.id })
    expect(f.timeline).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "append", "COMMIT"])
  })
  it("does not append or witness when admission rejects", async () => {
    const f = fixture()
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => { throw new Error("denied") }, true)).rejects.toThrow("denied")
    expect(mocks.append).not.toHaveBeenCalled()
    expect(mocks.witness).not.toHaveBeenCalled()
    expect(f.timeline.at(-1)).toBe("ROLLBACK")
  })
  it("does not write a witness for an unrelated admission", async () => {
    const f = fixture()
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null)).resolves.toEqual({ id: event.id })
    expect(mocks.witness).not.toHaveBeenCalled()
    expect(f.timeline.at(-1)).toBe("COMMIT")
  })
})
