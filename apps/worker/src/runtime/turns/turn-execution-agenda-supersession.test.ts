import { describe, expect, it, vi } from "vitest"
import { appendAfterAgendaAdmission, appendAgendaSuccessorStart } from "./turn-execution-agenda-supersession.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool } from "./turn-engine-owner-sql.js"
import { prepareOrphanModelStartAuthority } from "./turn-orphan-model-start-authority.js"

const mocks = vi.hoisted(() => ({ append: vi.fn(), witness: vi.fn(), begin: vi.fn(), register: vi.fn(), confirm: vi.fn(), revoke: vi.fn(), retire: vi.fn() }))
vi.mock("./turn-engine-event-batch.js", () => ({ appendTurnEngineEventBatch: mocks.append }))
vi.mock("./turn-orphan-model-start-binding.js", () => ({ prepareOrphanModelStartWitness: mocks.witness }))
vi.mock("./turn-committed-agenda-supersession.js", async importOriginal => ({
  ...await importOriginal<typeof import("./turn-committed-agenda-supersession.js")>(), retireCommittedAgendaStep: mocks.retire,
}))
vi.mock("./turn-orphan-model-start-authority.js", async importOriginal => ({
  ...await importOriginal<typeof import("./turn-orphan-model-start-authority.js")>(), beginOrphanModelStartAuthority: mocks.begin,
  registerOrphanModelStartAuthority: mocks.register, confirmOrphanModelStartCommitted: mocks.confirm, revokeOrphanModelStartAuthority: mocks.revoke,
}))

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
    const state = { commitError: false, commitCommand: "COMMIT" }
    const client = { query: vi.fn(async (sql: string) => { timeline.push(sql); if (sql === "COMMIT" && state.commitError) throw new Error("connection lost")
      return { rows: [], command: sql === "COMMIT" ? state.commitCommand : sql === "ROLLBACK" ? "ROLLBACK" : "SELECT" } }), release: vi.fn() }
    const pool = { connect: vi.fn(async () => client) } as unknown as TurnEnginePool
    mocks.append.mockReset().mockImplementation(async (_pool, _events, target) => {
      expect(target).toBe(client); timeline.push("append"); return [{ id: event.id }]
    })
    mocks.witness.mockReset().mockImplementation(async (target, observed) => {
      expect(target).toBe(client); expect(observed).toBe(event); timeline.push("prepare")
      return async (eventId: string) => { expect(eventId).toBe(event.id); timeline.push("witness") }
    })
    const scope = Object.freeze({}), pending = Object.freeze({})
    mocks.begin.mockReset().mockImplementation(async (_pool, _authority, target, observed) => {
      expect(target).toBe(client); expect(observed).toBe(event); timeline.push("scope"); return scope
    })
    mocks.revoke.mockReset().mockImplementation(observed => { expect(observed).toBe(scope) })
    mocks.register.mockReset().mockImplementation(async (observedScope, target, observed) => {
      expect(observedScope).toBe(scope)
      expect(target).toBe(client); expect(observed).toBe(event); timeline.push("register"); return pending
    })
    mocks.confirm.mockReset().mockImplementation((observed, receipt) => {
      expect(observed).toBe(pending); expect(receipt).toEqual({ id: event.id }); timeline.push("confirm")
    })
    mocks.retire.mockReset().mockImplementation(async () => { timeline.push("retire"); return retirement })
    return { client, pool, timeline, state, scope }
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
  it("registers the new signed start on the same client before a confirmed commit", async () => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true, authority)).resolves.toEqual({ id: event.id })
    expect(f.timeline).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "prepare", "scope", "append", "witness", "register", "COMMIT", "confirm"])
    expect(mocks.append).toHaveBeenCalledWith(f.pool, [event], f.client, { requireNewModelStart: true })
    expect(mocks.register).toHaveBeenCalledWith(f.scope, f.client, event, expect.objectContaining({ id: event.id }))
    expect(mocks.revoke).toHaveBeenCalledWith(f.scope)
  })
  it("does not append a replay or unavailable origin in the configured lane", async () => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    mocks.witness.mockResolvedValueOnce(undefined)
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true, authority)).rejects.toThrow("authority_unavailable")
    expect(mocks.append).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
    expect(f.timeline.at(-1)).toBe("ROLLBACK")
  })
  it("rolls back a rejected registration and rejects a mismatched pool", async () => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    mocks.register.mockRejectedValueOnce(new Error("denied"))
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true, authority)).rejects.toThrow("denied")
    expect(f.timeline.at(-1)).toBe("ROLLBACK")
    const foreign = { connect: vi.fn() } as unknown as TurnEnginePool
    await expect(appendAfterAgendaAdmission(foreign, event, async () => null, true, authority)).rejects.toThrow("authority_unavailable")
    expect(foreign.connect).not.toHaveBeenCalled()
  })
  it("retires an earlier agenda without registering or appending a new model start", async () => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => ({ step: {}, agenda: {}, steer: {} } as never), true, authority)).rejects.toThrow()
    expect(f.timeline).toEqual(["BEGIN", "SELECT set_config($1, $2, true)", "retire", "COMMIT"])
    expect(mocks.witness).not.toHaveBeenCalled()
    expect(mocks.append).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
  })
  it("does not turn an unconfirmed retirement commit into an ordinary refresh", async () => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    f.state.commitError = true
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => ({ step: {}, agenda: {}, steer: {} } as never), true, authority))
      .rejects.toMatchObject({ name: "TurnEngineCommitUnconfirmedError" })
    expect(mocks.witness).not.toHaveBeenCalled()
    expect(mocks.register).not.toHaveBeenCalled()
  })
  it.each(["ROLLBACK", "missing", "connection-lost"])("does not confirm a start when COMMIT is %s", async failure => {
    const f = fixture(), authority = prepareOrphanModelStartAuthority(f.pool, async () => true, async () => true)
    f.state.commitCommand = failure === "missing" ? "" : failure
    f.state.commitError = failure === "connection-lost"
    await expect(appendAfterAgendaAdmission(f.pool, event, async () => null, true, authority)).rejects.toMatchObject({ name: "TurnEngineCommitUnconfirmedError" })
    expect(f.client.release).toHaveBeenCalledWith(expect.any(Error))
    expect(mocks.confirm).not.toHaveBeenCalled()
  })
})
