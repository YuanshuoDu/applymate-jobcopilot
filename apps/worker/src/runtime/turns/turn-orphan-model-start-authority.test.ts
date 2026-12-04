import { afterEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import { turnEngineTenantTransaction, type TurnEnginePool, type TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { prepareOrphanModelStartWitness } from "./turn-orphan-model-start-binding.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { appendWithOrphanModelEffect, bindOrphanModelEffectStore, closeOrphanModelEffectForStep,
  prepareOrphanModelEffectWriter } from "./turn-orphan-model-effect-close.js"
import { assertOrphanModelStartAuthority, beginOrphanModelStartAuthority,
  prepareOrphanModelStartAuthority, registerOrphanModelStartAuthority, confirmOrphanModelStartCommitted,
  consumeCommittedOrphanModelStart } from "./turn-orphan-model-start-authority.js"
import "./turn-ordinary-objective-agenda-admission.js"

const secret = "synthetic-only-secret"
const owner = { kind: "turn" as const, userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", taskId: "root",
  ownerId: "worker", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-01T10:01:00Z") }
const event: TurnEngineEventInput = { owner, id: "model-start", type: "model.started", itemId: null,
  correlationId: "step", causationId: "agenda", idempotencyKey: "turn:turn:event:model-started:step",
  payload: { taskId: "root", provider: "fixture", model: "fixture" } }
const startedAt = new Date("2026-12-01T10:00:00Z")
async function fixture() {
  vi.stubEnv("AGENT_WORKER_SECRET", secret)
  let envelope: unknown
  const originClient = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.startsWith("INSERT")) {
      envelope = { id: values?.[0], topic: values?.[1], aggregateId: values?.[2], idempotencyKey: values?.[3], payload: JSON.parse(String(values?.[4])) }
      return { rows: [], rowCount: 1 }
    }
    return { rows: [{ source: "user", executionMode: "canonical_task_graph", rootTaskId: "root", eventExists: false,
      leaseStartedAt: startedAt, input: { goal: "Find work", clientMessageId: "start",
        content: [{ type: "text", text: "Find work" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } }], rowCount: 1 }
  }) } as unknown as TurnEngineQueryClient
  const record = await prepareOrphanModelStartWitness(originClient, event)
  if (!record) throw new Error("fixture witness unavailable")
  await record(event.id)
  const state = { xid: "12", userId: "user", saved: true, witness: envelope, eventExists: false }
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) { if (sql === "ROLLBACK") state.eventExists = false; return { rows: [], command: sql } }
    if (sql.includes("set_config")) return { rows: [] }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid: state.xid, userId: state.userId }] }
    if (sql.includes('SELECT turn."leaseStartedAt"')) return { rows: state.saved ? [{ leaseStartedAt: startedAt }] : [] }
    if (sql.includes('SELECT turn."id"')) return { rows: [{ id: owner.turnId }] }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ id: owner.sessionId }] }
    if (sql.includes('FROM "agent_events"')) return { rows: state.eventExists ? [{ id: event.id }] : [] }
    if (sql.includes('FROM "agent_outbox"')) return { rows: state.witness ? [state.witness] : [] }
    if (sql.includes('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: "1" }] }
    if (sql.includes('INSERT INTO "agent_events"')) { state.eventExists = true; return { rows: [], rowCount: 1 } }
    if (sql.includes('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
    throw new Error("unexpected query")
  })
  const client = { query, release: vi.fn() } as unknown as TurnEngineQueryClient
  const pool = { connect: vi.fn(async () => client) } as unknown as TurnEnginePool
  const register = vi.fn(async (_client: TurnEngineQueryClient, _facts: unknown) => true)
  const close = vi.fn(async (_client: TurnEngineQueryClient, _facts: unknown) => true)
  const authority = prepareOrphanModelStartAuthority(pool, register, close)
  const run = (fn: (scope: object, current: TurnEngineQueryClient, receipt: object) => Promise<void>, append = true) => turnEngineTenantTransaction(pool, "user", async current => {
    const scope = await beginOrphanModelStartAuthority(pool, authority, current, event)
    const receipt = append ? (await appendTurnEngineEventBatch(pool, [event], current, { requireNewModelStart: true }))[0]! : { id: event.id }
    await fn(scope, current, receipt)
  }, { requireCommitAcknowledgement: true })
  return { client, pool, register, close, authority, query, state, run }
}

describe("private orphan model start authority", () => {
  afterEach(() => vi.unstubAllEnvs())
  it("rechecks the real signed origin, original lease and same client before registration", async () => {
    const f = await fixture()
    await f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, event, receipt) })
    expect(f.register).toHaveBeenCalledOnce()
    expect(f.register).toHaveBeenCalledWith(f.client, expect.objectContaining({ userId: "user", sessionId: "session", turnId: "turn",
      rootTaskId: "root", rootAttempt: 1, stepId: "step", modelStartedEventId: event.id, leaseOwnerId: "worker",
      leaseVersion: 4, leaseStartedAt: startedAt.toISOString() }))
    const liveCall = f.query.mock.calls.find(([query]) => query.includes('SELECT turn."leaseStartedAt"'))
    const sql = String(liveCall?.[0])
    expect(sql).toContain('turn."leaseExpiresAt">clock_timestamp()')
    expect(sql).toContain('root."interruptRequestedAt" IS NULL')
    expect(sql).toContain('step."attempt"=1')
    expect(liveCall?.[1]).toEqual(["session", "turn", "user", "root", "worker", 4, owner.leaseExpiresAt, "step", "model-start", event.idempotencyKey])
  })
  it("rejects forged or foreign-pool capabilities before querying", async () => {
    const f = await fixture(), foreign = { connect: vi.fn() } as unknown as TurnEnginePool
    expect(() => assertOrphanModelStartAuthority(foreign, f.authority)).toThrow()
    await expect(beginOrphanModelStartAuthority(f.pool, {} as never, f.client, event)).rejects.toThrow()
    expect(f.query).not.toHaveBeenCalled()
  })
  it("requires a close port even when the start authority is otherwise valid", async () => {
    const f = await fixture(), incomplete = prepareOrphanModelStartAuthority(f.pool, f.register)
    expect(() => assertOrphanModelStartAuthority(f.pool, incomplete)).toThrow("authority_unavailable")
    expect(f.query).not.toHaveBeenCalled()
  })
  it("only binds the exact new frozen event object after COMMIT, and consumes it once", async () => {
    const f = await fixture()
    let pending: object | undefined, admitted: object | undefined
    await f.run(async (scope, client, receipt) => {
      pending = await registerOrphanModelStartAuthority(scope, client, event, receipt)
      admitted = receipt
      expect(consumeCommittedOrphanModelStart(receipt)).toBeUndefined()
    })
    expect(pending).toBeDefined(); expect(admitted).toBeDefined()
    confirmOrphanModelStartCommitted(pending!, admitted)
    expect(consumeCommittedOrphanModelStart({ id: event.id })).toBeUndefined()
    expect(consumeCommittedOrphanModelStart(admitted)).toEqual({ pool: f.pool, facts: expect.objectContaining({
      userId: owner.userId, turnId: owner.turnId, modelStartedEventId: event.id }), close: f.close })
    expect(consumeCommittedOrphanModelStart(admitted)).toBeUndefined()
    expect(() => confirmOrphanModelStartCommitted(pending!, admitted)).toThrow()
  })
  it("carries the committed event through the real one-use effect close and waits for its COMMIT", async () => {
    const f = await fixture(), graph = await import("../subagents/task-graph-pg-state.js")
    const lock = vi.spyOn(graph, "lockTaskGraphScope").mockResolvedValue({})
    try {
      const store = bindOrphanModelEffectStore({ appendEvent: async () => undefined }, f.pool, true), writer = {}
      prepareOrphanModelEffectWriter(writer, store, owner)
      let actual: object | undefined
      const admitted = await appendWithOrphanModelEffect(writer, "model.started", "step", async () => {
        let pending: object | undefined
        await f.run(async (scope, client, receipt) => {
          actual = receipt
          pending = await registerOrphanModelStartAuthority(scope, client, event, receipt)
          expect(consumeCommittedOrphanModelStart(receipt)).toBeUndefined()
        })
        confirmOrphanModelStartCommitted(pending!, actual)
        expect(consumeCommittedOrphanModelStart(Object.freeze({ id: event.id }))).toBeUndefined()
        return actual!
      })
      expect(admitted).toBe(actual)
      expect(consumeCommittedOrphanModelStart(admitted)).toBeUndefined()
      expect(f.query.mock.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(1)
      const originalQuery = f.query.getMockImplementation()!
      let release!: () => void, reached!: () => void, finished = false
      const gate = new Promise<void>(resolve => { release = resolve })
      const atCommit = new Promise<void>(resolve => { reached = resolve })
      f.query.mockImplementation(async (sql, values) => {
        if (sql === "COMMIT") { reached(); await gate }
        return originalQuery(sql, values)
      })
      const closing = closeOrphanModelEffectForStep(writer, "step").then(() => { finished = true })
      await Promise.race([atCommit, closing])
      expect(f.close).toHaveBeenCalledOnce()
      expect(f.close).toHaveBeenCalledWith(f.client, expect.objectContaining({ modelStartedEventId: event.id }))
      expect(lock).toHaveBeenCalledTimes(2)
      expect(lock).toHaveBeenCalledWith(f.client, expect.objectContaining({ userId: owner.userId,
        sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId: "step" }), true)
      expect(finished).toBe(false)
      release(); await closing
      expect(f.query.mock.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(2)
      await expect(closeOrphanModelEffectForStep(writer, "step")).rejects.toThrow("orphan_model_effect_unavailable")
      expect(f.close).toHaveBeenCalledOnce()
    } finally { lock.mockRestore() }
  })
  it("cannot confirm while the transaction is active or bind an untrusted replacement event", async () => {
    const active = await fixture()
    await active.run(async (scope, client, receipt) => {
      const pending = await registerOrphanModelStartAuthority(scope, client, event, receipt)
      expect(() => confirmOrphanModelStartCommitted(pending, receipt)).toThrow()
      expect(consumeCommittedOrphanModelStart(receipt)).toBeUndefined()
    })
    const changed = await fixture()
    let pending: object | undefined, admitted: object | undefined
    await changed.run(async (scope, client, receipt) => {
      pending = await registerOrphanModelStartAuthority(scope, client, event, receipt); admitted = receipt
    })
    expect(() => confirmOrphanModelStartCommitted(pending!, Object.freeze({ id: event.id }))).toThrow()
    expect(() => confirmOrphanModelStartCommitted(pending!, admitted)).toThrow()
    expect(consumeCommittedOrphanModelStart(admitted)).toBeUndefined()
  })
  it.each(["wrong-owner", "missing-event", "missing-witness", "tampered-witness", "foreign-xid"])(
    "fails closed on %s", async failure => {
      const f = await fixture()
      if (failure === "wrong-owner") f.state.userId = "other"
      if (failure === "missing-event") f.state.saved = false
      if (failure === "missing-witness") f.state.witness = null
      if (failure === "tampered-witness") f.state.witness = { ...(f.state.witness as object), aggregateId: "other" }
      if (failure === "foreign-xid") f.register.mockImplementationOnce(async () => { f.state.xid = "13"; return true })
      await expect(f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, event, receipt) })).rejects.toThrow()
      if (failure !== "foreign-xid") expect(f.register).not.toHaveBeenCalled()
    },
  )
  it("rejects a declined registration and a different Step identity", async () => {
    const f = await fixture()
    f.register.mockResolvedValueOnce(false)
    await expect(f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, event, receipt) })).rejects.toThrow()
    await expect(f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, { ...event, correlationId: "other" }, receipt) })).rejects.toThrow()
  })
  it("rejects an unmarked old event and a different transaction client", async () => {
    const f = await fixture(), foreign = { query: vi.fn(), release: vi.fn() } as unknown as TurnEngineQueryClient
    await expect(f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, event, receipt) }, false)).rejects.toThrow()
    await expect(f.run(async (scope, _client, receipt) => { await registerOrphanModelStartAuthority(scope, foreign, event, receipt) })).rejects.toThrow()
    expect(f.register).not.toHaveBeenCalled()
  })
  it("rejects a changed transaction before invoking the registrar", async () => {
    const f = await fixture()
    await expect(f.run(async (scope, client, receipt) => {
      f.state.xid = "13"
      await registerOrphanModelStartAuthority(scope, client, event, receipt)
    })).rejects.toThrow()
    expect(f.register).not.toHaveBeenCalled()
  })
  it("rejects a lease that expires while the registrar is running", async () => {
    const f = await fixture()
    f.register.mockImplementationOnce(async () => { f.state.saved = false; return true })
    await expect(f.run(async (scope, client, receipt) => { await registerOrphanModelStartAuthority(scope, client, event, receipt) })).rejects.toThrow()
  })
})
