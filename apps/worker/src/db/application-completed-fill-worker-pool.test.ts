import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Pool, PoolClient } from "pg"

const fakePg = vi.hoisted(() => ({
  constructorOptions: [] as unknown[],
  connectWorker: vi.fn<() => Promise<unknown>>(),
  endWorker: vi.fn<() => Promise<void>>(),
}))

vi.mock("pg", () => ({
  Pool: class {
    constructor(options: unknown) { fakePg.constructorOptions.push(options) }
    connect() { return fakePg.connectWorker() }
    end() { return fakePg.endWorker() }
  },
}))

import { preflightCompletedFillWorkerPoolIsolation } from "./application-completed-fill-worker-pool.js"

type Identity = Record<string, unknown>
interface FakeClientState {
  databaseId: string
  identity: Identity
  roleRelations?: Record<string, unknown>
  txOpen: boolean
  held: Set<string>
  fail?: (sql: string) => boolean
  capability?: Record<string, unknown>
  queries?: string[]
  releaseErrorOnce?: boolean
  releaseCalls: Array<unknown>
}

function client(state: FakeClientState, locks: Map<string, FakeClientState>): PoolClient {
  const value = {
    processID: state.identity.backend_pid,
    async query(sql: string, values?: unknown[]) {
      state.queries?.push(sql)
      if (state.fail?.(sql)) throw new Error("synthetic query failure")
      if (sql === "BEGIN READ ONLY") { state.txOpen = true; return { command: "BEGIN", rows: [], rowCount: null } }
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        for (const key of state.held) locks.delete(key)
        state.held.clear(); state.txOpen = false
        return { command: sql, rows: [], rowCount: null }
      }
      if (sql.includes("current_database()")) return { command: "SELECT", rows: [state.identity], rowCount: 1 }
      if (sql.includes("applymate_completed_fill_capability")) {
        const worker = state.identity.login_name === "worker_login"
        return { command: "SELECT", rows: [{
          capability_member: worker, capability_usage: worker, direct_table_privilege: false,
          direct_column_privilege: false, private_functions_available: worker, ...state.capability,
        }], rowCount: 1 }
      }
      if (sql.includes("pg_has_role(")) return { command: "SELECT", rows: [{
        left_member: false, left_inherits: false, right_member: false, right_inherits: false, ...state.roleRelations,
      }], rowCount: 1 }
      if (sql.includes("pg_try_advisory_xact_lock")) {
        if (!state.txOpen) throw new Error("lock query outside transaction")
        const key = `${state.databaseId}:${String(values?.[0])}`
        const heldBy = locks.get(key)
        if (heldBy) return { command: "SELECT", rows: [{ acquired: false }], rowCount: 1 }
        locks.set(key, state); state.held.add(key)
        return { command: "SELECT", rows: [{ acquired: true }], rowCount: 1 }
      }
      throw new Error("unexpected fake query")
    },
    release(destroy?: unknown) {
      state.releaseCalls.push(destroy)
      if (destroy === true) {
        for (const key of state.held) locks.delete(key)
        state.held.clear(); state.txOpen = false
      }
      if (state.releaseErrorOnce) { state.releaseErrorOnce = false; throw new Error("synthetic release failure") }
    },
  }
  return value as unknown as PoolClient
}

function identity(login: string, pid: number): Identity {
  return { database_name: "applymate", login_name: login, current_role_name: login, backend_pid: pid,
    can_login: true, is_superuser: false, bypasses_rls: false }
}

function state(databaseId: string, login: string, pid: number, extra: Partial<FakeClientState> = {}): FakeClientState {
  return { databaseId, identity: identity(login, pid), txOpen: false, held: new Set(), releaseCalls: [], queries: [], ...extra }
}

function setup(reference: FakeClientState, worker: FakeClientState, locks = new Map<string, FakeClientState>()) {
  const referenceClient = client(reference, locks)
  const workerClient = client(worker, locks)
  const referenceOwner = { connect: vi.fn(async () => referenceClient), end: vi.fn() }
  const referencePool = referenceOwner as unknown as Pick<Pool, "connect">
  fakePg.connectWorker.mockResolvedValue(workerClient)
  fakePg.endWorker.mockResolvedValue()
  return { referenceClient, workerClient, referencePool, referenceOwner, reference, worker, locks }
}

describe("completed Fill Worker pool isolation preflight", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fakePg.constructorOptions.length = 0
    fakePg.connectWorker.mockReset()
    fakePg.endWorker.mockReset().mockResolvedValue()
  })

  it("does not construct or connect when disabled", async () => {
    const ref = { connect: vi.fn() } as unknown as Pick<Pool, "connect">
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: false, referencePool: ref,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "disabled" })
    expect(fakePg.constructorOptions).toHaveLength(0)
    expect(ref.connect).not.toHaveBeenCalled()
  })

  it("requires both explicitly supplied pool references before constructing the Worker pool", async () => {
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, workerURL: "postgresql://worker.invalid/appmate" }))
      .resolves.toEqual({ status: "unavailable", reason: "configuration_unavailable" })
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: { connect: vi.fn() } as never, workerURL: "" }))
      .resolves.toEqual({ status: "unavailable", reason: "configuration_unavailable" })
    expect(fakePg.constructorOptions).toHaveLength(0)
  })

  it("checks identity and both lock directions, then still returns unavailable and closes its pool", async () => {
    const fixture = setup(state("db-one", "web_login", 101), state("db-one", "worker_login", 202))
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({
      status: "unavailable", reason: "runtime_capability_not_ready",
    })
    expect(fakePg.constructorOptions).toEqual([{ connectionString: "postgresql://worker.invalid/appmate", max: 1, connectionTimeoutMillis: 2_000 }])
    expect(fixture.referencePool.connect).toHaveBeenCalledOnce()
    expect(fakePg.connectWorker).toHaveBeenCalledOnce()
    expect(fixture.reference.releaseCalls).toEqual([undefined])
    expect(fixture.worker.releaseCalls).toEqual([undefined])
    expect(fixture.reference.queries?.some(sql => sql.includes("completed_fill_execution_publish_v2"))).toBe(true)
    expect(fixture.worker.queries?.some(sql => sql.includes("completed_fill_execution_private_source_lock_v1"))).toBe(true)
    expect(fixture.locks.size).toBe(0)
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
    expect(fixture.referenceOwner.end).not.toHaveBeenCalled()
  })

  it("rejects a Worker login missing any private capability function", async () => {
    const worker = state("db-one", "worker_login", 202, { capability: { private_functions_available: false } })
    const fixture = setup(state("db-one", "web_login", 101), worker)
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({
      status: "unavailable", reason: "isolation_not_proven",
    })
    expect(fixture.reference.releaseCalls).toEqual([true])
    expect(worker.releaseCalls).toEqual([true])
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
  })

  it("rejects direct ledger table grants and capability access on the reference login", async () => {
    for (const [reference, worker] of [
      [state("db-one", "web_login", 101, { capability: { capability_member: true } }), state("db-one", "worker_login", 202)],
      [state("db-one", "web_login", 101, { capability: { private_functions_available: true } }), state("db-one", "worker_login", 202)],
      [state("db-one", "web_login", 101), state("db-one", "worker_login", 202, { capability: { direct_table_privilege: true } })],
      [state("db-one", "web_login", 101), state("db-one", "worker_login", 202, { capability: { direct_column_privilege: true } })],
    ] as const) {
      const fixture = setup(reference, worker)
      await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
        workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({
        status: "unavailable", reason: "isolation_not_proven",
      })
      expect(reference.releaseCalls).toEqual([true])
      expect(worker.releaseCalls).toEqual([true])
    }
  })

  it("does not treat equal database names as proof when the cross-connection locks are separate", async () => {
    const fixture = setup(state("database-a", "web_login", 101), state("database-b", "worker_login", 202))
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
    expect(fixture.locks.size).toBe(0)
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
  })

  it("discards both checked out connections after a failed role isolation query", async () => {
    const failedReference = state("db-one", "web_login", 101, { fail: sql => sql.includes("pg_has_role(") })
    const fixture = setup(failedReference, state("db-one", "worker_login", 202))
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
    expect(failedReference.releaseCalls).toEqual([true])
    expect(fixture.locks.size).toBe(0)
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
  })

  it("rejects superuser, BYPASSRLS, role switching, and mutual membership/inheritance", async () => {
    for (const unsafeIdentity of [
      { ...identity("web_login", 101), is_superuser: true },
      { ...identity("web_login", 101), bypasses_rls: true },
      { ...identity("web_login", 101), current_role_name: "changed_role" },
    ]) {
      const unsafeReference = state("db-one", "web_login", 101, { identity: unsafeIdentity })
      const fixture = setup(unsafeReference, state("db-one", "worker_login", 202))
      await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
        workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
      expect(unsafeReference.releaseCalls).toEqual([true])
    }

    const related = state("db-one", "web_login", 101, {
      roleRelations: { left_member: false, left_inherits: true, right_member: false, right_inherits: false },
    })
    const relatedFixture = setup(related, state("db-one", "worker_login", 202))
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: relatedFixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
    expect(related.releaseCalls).toEqual([true])
    expect(relatedFixture.locks.size).toBe(0)
  })

  it("destroys a reference connection if release is uncertain and still closes the new pool", async () => {
    const reference = state("db-one", "web_login", 101, { releaseErrorOnce: true })
    const fixture = setup(reference, state("db-one", "worker_login", 202))
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: fixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
    expect(reference.releaseCalls).toEqual([undefined, true])
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
  })

  it("destroys checked out clients when rollback cannot be confirmed", async () => {
    const reference = state("db-one", "web_login", 101, { fail: sql => sql === "ROLLBACK" })
    const invalidWorker = state("db-two", "worker_login", 202)
    const failedFixture = setup(reference, invalidWorker)
    await expect(preflightCompletedFillWorkerPoolIsolation({ enabled: true, referencePool: failedFixture.referencePool,
      workerURL: "postgresql://worker.invalid/appmate" })).resolves.toEqual({ status: "unavailable", reason: "isolation_not_proven" })
    expect(reference.releaseCalls).toEqual([true])
    expect(invalidWorker.releaseCalls).toEqual([undefined])
    expect(failedFixture.locks.size).toBe(0)
    expect(fakePg.endWorker).toHaveBeenCalledOnce()
  })
})
