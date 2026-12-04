import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnEnginePool } from "./turn-engine-owner-sql.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { appendWithOrphanModelEffect, bindOrphanModelEffectStore, closeOrphanModelEffectForStep,
  inheritOrphanModelEffectStore, invalidateOrphanModelEffectPending, isOrphanModelEffectFence,
  isOrphanModelEffectPending, prepareOrphanModelEffectWriter } from "./turn-orphan-model-effect-close.js"

const mocks = vi.hoisted(() => ({ consume: vi.fn(), lock: vi.fn(), locator: vi.fn(), verify: vi.fn(), retirement: vi.fn(), refresh: vi.fn() }))
vi.mock("./turn-orphan-model-start-authority.js", () => ({ consumeCommittedOrphanModelStart: mocks.consume }))
vi.mock("../subagents/task-graph-pg-state.js", () => ({ lockTaskGraphScope: mocks.lock }))
vi.mock("./turn-orphan-model-start-binding.js", () => ({ orphanModelStartWitnessLocator: mocks.locator, verifyOrphanModelStartWitness: mocks.verify }))
vi.mock("./turn-committed-agenda-supersession.js", () => ({ readCommittedAgendaRetirement: mocks.retirement }))
vi.mock("./turn-execution-question.js", () => ({ isTurnStateRefreshRetryError: mocks.refresh }))
const startedAt = new Date("2026-12-01T10:00:00Z"), expiresAt = new Date("2026-12-01T10:01:00Z")
const identity: TurnExecutionOwnerFence = { kind: "turn", userId: "user", sessionId: "session", turnId: "turn", taskId: "root", rootTaskId: "root", ownerId: "worker", leaseVersion: 4, leaseExpiresAt: expiresAt }
const lease = { userId: "user", sessionId: "session", turnId: "turn", ownerId: "worker", leaseVersion: 4, leaseStartedAt: startedAt, leaseExpiresAt: expiresAt }
const facts = { schemaVersion: "applymate.orphan-model-start-binding.v1" as const, userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root", rootAttempt: 1 as const, stepId: "step", modelStartedEventId: "event", leaseOwnerId: "worker", leaseVersion: 4, leaseStartedAt: startedAt.toISOString() }
function fixture() {
  const state = { xid: "12", live: true, root: true, mode: true, command: "COMMIT" }, calls: string[] = []
  const query = vi.fn(async (sql: string) => {
    calls.push(sql)
    if (sql === "COMMIT") return { rows: [], command: state.command }
    if (sql === "ROLLBACK") return { rows: [], command: "ROLLBACK" }
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid: state.xid, userId: "user" }] }
    if (sql.includes('FROM "agent_turns"')) return { rows: state.live && state.root && state.mode ? [{ leaseStartedAt: startedAt }] : [] }
    if (sql.includes('FROM "agent_outbox"')) return { rows: [{}] }
    return { rows: [] }
  })
  const client = { query, release: vi.fn() }, pool = { connect: vi.fn(async () => client) } as unknown as TurnEnginePool
  const close = vi.fn(async () => true), receipt = Object.freeze({ id: "event" })
  mocks.consume.mockImplementation(value => value === receipt ? { pool, facts, close } : undefined)
  const store = { appendEvent: async () => receipt }, writer = {}, signal = new AbortController()
  bindOrphanModelEffectStore(store, pool, true)
  prepareOrphanModelEffectWriter(writer, store, identity, signal.signal)
  return { state, calls, client, pool, close, receipt, store, writer, signal }
}

describe("private orphan model effect close", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("AGENT_WORKER_SECRET", "synthetic"); mocks.lock.mockResolvedValue({}); mocks.locator.mockReturnValue({ id: "witness", idempotencyKey: "key" }); mocks.verify.mockReturnValue(true); mocks.retirement.mockReturnValue(undefined); mocks.refresh.mockReturnValue(false) })
  afterEach(() => vi.unstubAllEnvs())
  it("leaves unconfigured writers unchanged", async () => {
    const writer = {}, operation = vi.fn(async () => ({ id: "plain" }))
    prepareOrphanModelEffectWriter(writer, { appendEvent: operation }, identity)
    await expect(appendWithOrphanModelEffect(writer, "model.started", "step", operation)).resolves.toEqual({ id: "plain" })
    await expect(closeOrphanModelEffectForStep(writer, "step")).resolves.toBeUndefined()
    expect(mocks.consume).not.toHaveBeenCalled()
  })
  it("survives store spreads and closes the exact committed start under the same tenant transaction", async () => {
    const f = fixture(), spread = { ...f.store }, bound = inheritOrphanModelEffectStore({ appendEvent: () => undefined }, spread), writer = {}
    prepareOrphanModelEffectWriter(writer, bound, identity, f.signal.signal)
    await expect(appendWithOrphanModelEffect(writer, "model.started", "step", async () => f.receipt)).resolves.toBe(f.receipt)
    expect(isOrphanModelEffectPending(f.pool, lease)).toBe(true)
    await closeOrphanModelEffectForStep(writer, "step")
    expect(f.close).toHaveBeenCalledOnce(); expect(mocks.lock).toHaveBeenCalledTimes(2)
    expect(f.calls.at(-1)).toBe("COMMIT"); expect(isOrphanModelEffectPending(f.pool, lease)).toBe(false)
    await expect(closeOrphanModelEffectForStep(writer, "step")).rejects.toSatisfy(isOrphanModelEffectFence)
  })
  it("marks pending before start returns and fails closed if invalidated", async () => {
    const f = fixture(); let release!: () => void, entered!: () => void
    const hold = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
    const pending = appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => { entered(); await hold; return f.receipt })
    await started; expect(isOrphanModelEffectPending(f.pool, lease)).toBe(true)
    invalidateOrphanModelEffectPending(f.pool, lease); release()
    expect(isOrphanModelEffectPending(f.pool, lease)).toBe(false)
    await expect(pending).rejects.toSatisfy(isOrphanModelEffectFence)
    expect(f.close).not.toHaveBeenCalled()
  })
  it("consumes the close capability before awaiting, rejecting a simultaneous second close", async () => {
    const f = fixture(); let release!: () => void, entered!: () => void
    const hold = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
    f.close.mockImplementationOnce(async () => { entered(); await hold; return true })
    await appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => f.receipt)
    const closing = closeOrphanModelEffectForStep(f.writer, "step")
    try { await started; await expect(closeOrphanModelEffectForStep(f.writer, "step")).rejects.toSatisfy(isOrphanModelEffectFence) }
    finally { release(); await closing }
    expect(f.close).toHaveBeenCalledOnce()
    const sql = f.calls.find(value => value.includes('JOIN "agent_steps" AS step'))
    expect(sql).toContain('step."taskId"=turn."rootTaskId"')
    expect(sql).toContain('step."attempt"=1')
    expect(sql).toContain('step."status"=\'streaming\'')
    expect(sql).toContain('JOIN "sub_agent_tasks" AS root')
    expect(sql).toContain('root."id"=root."rootTaskId"')
    expect(sql).toContain('root."parentTaskId" IS NULL')
    expect(sql).toContain('turn."source"=\'user\'')
    expect(sql).toContain('turn."executionMode"=\'canonical_task_graph\'')
  })
  it("consumes the capability on a wrong Step and refuses a later retry", async () => {
    const f = fixture()
    await appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => f.receipt)
    await expect(closeOrphanModelEffectForStep(f.writer, "other")).rejects.toSatisfy(isOrphanModelEffectFence)
    await expect(closeOrphanModelEffectForStep(f.writer, "step")).rejects.toSatisfy(isOrphanModelEffectFence)
    expect(f.close).not.toHaveBeenCalled()
  })
  it.each(["no-receipt", "wrong-identity", "close-false", "close-throw", "expired", "wrong-root", "wrong-mode", "different-xid", "rollback-tag"])("keeps %s fenced", async mode => {
    const f = fixture()
    if (mode === "no-receipt") mocks.consume.mockReturnValue(undefined)
    if (mode === "wrong-identity") mocks.consume.mockReturnValue({ pool: f.pool, facts: { ...facts, stepId: "other" }, close: f.close })
    if (mode === "no-receipt" || mode === "wrong-identity") {
      await expect(appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => f.receipt)).rejects.toSatisfy(isOrphanModelEffectFence)
      expect(f.close).not.toHaveBeenCalled(); return
    }
    await appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => f.receipt)
    if (mode === "close-false") f.close.mockResolvedValueOnce(false)
    if (mode === "close-throw") f.close.mockRejectedValueOnce(new Error("unavailable"))
    if (mode === "expired") f.state.live = false
    if (mode === "wrong-root") f.state.root = false
    if (mode === "wrong-mode") f.state.mode = false
    if (mode === "different-xid") f.close.mockImplementationOnce(async () => { f.state.xid = "13"; return true })
    if (mode === "rollback-tag") f.state.command = "ROLLBACK"
    await expect(closeOrphanModelEffectForStep(f.writer, "step")).rejects.toSatisfy(isOrphanModelEffectFence)
    expect(isOrphanModelEffectPending(f.pool, lease)).toBe(true)
  })
  it("preserves proven agenda retirement without retaining pending state", async () => {
    const f = fixture(), error = new Error("retired")
    mocks.retirement.mockReturnValueOnce({ stepId: "step" })
    await expect(appendWithOrphanModelEffect(f.writer, "model.started", "step", async () => { throw error })).rejects.toBe(error)
    expect(isOrphanModelEffectPending(f.pool, lease)).toBe(false)
  })
})
