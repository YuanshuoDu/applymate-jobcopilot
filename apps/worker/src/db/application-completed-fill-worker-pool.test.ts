import type { Pool } from "pg"
import { describe, expect, it, vi } from "vitest"
import { openCompletedFillWorkerPool } from "./application-completed-fill-worker-pool.js"

const start = new Date("2026-12-05T00:00:00.000Z")
type Query = ReturnType<typeof vi.fn>
type FakePool = Readonly<{ query: Query; end: ReturnType<typeof vi.fn> }>

function fakePool(row: Record<string, unknown> | Error): FakePool & Pool {
  const query = vi.fn(async () => {
    if (row instanceof Error) throw row
    return { rowCount: 1, rows: [row] }
  })
  return { query, end: vi.fn(async () => undefined) } as unknown as FakePool & Pool
}

function identity(login: string, changes: Record<string, unknown> = {}) {
  return {
    sessionUser: login, currentUser: login, database: "applymate_agent_brain_ci", serverAddress: "127.0.0.1",
    serverPort: 5432, serverStartedAt: start, capabilityMember: login === "private_worker",
    exactCapabilityMembership: login === "private_worker", unsafeRole: false, directLedgerAccess: false, ...changes,
  }
}

function configured(ordinary: FakePool & Pool, isolated: FakePool & Pool, enabled = "1") {
  return openCompletedFillWorkerPool({
    enabled, connectionString: "postgresql://private:secret@127.0.0.1:5432/applymate_agent_brain_ci",
    ordinaryPool: ordinary, createPool: () => isolated,
  })
}

describe("private completed Fill Worker pool", () => {
  it("stays unopened by default and rejects a malformed opt-in", async () => {
    const ordinary = fakePool(identity("ordinary"))
    const createPool = vi.fn()
    await expect(openCompletedFillWorkerPool({ enabled: "", ordinaryPool: ordinary, createPool })).resolves.toBeUndefined()
    await expect(openCompletedFillWorkerPool({ enabled: "true", ordinaryPool: ordinary, createPool }))
      .rejects.toThrow("completed_fill_worker_pool_unavailable")
    expect(createPool).not.toHaveBeenCalled()
    expect(ordinary.query).not.toHaveBeenCalled()
  })

  it("requires the dedicated URL and never opens a partial resource", async () => {
    const ordinary = fakePool(identity("ordinary")), createPool = vi.fn()
    await expect(openCompletedFillWorkerPool({ enabled: "1", ordinaryPool: ordinary, createPool }))
      .rejects.toThrow("completed_fill_worker_pool_unavailable")
    expect(createPool).not.toHaveBeenCalled()
  })

  it("accepts only a separate login with exact capability and same live database, then closes once", async () => {
    const ordinary = fakePool(identity("ordinary")), isolated = fakePool(identity("private_worker"))
    const resource = await configured(ordinary, isolated)
    expect(resource?.pool).toBe(isolated)
    expect(ordinary.query).toHaveBeenCalledOnce()
    expect(isolated.query).toHaveBeenCalledOnce()
    expect(isolated.query.mock.calls[0]?.[0]).toContain("pg_postmaster_start_time()")
    await resource?.close()
    await resource?.close()
    expect(isolated.end).toHaveBeenCalledOnce()
  })

  it.each([
    ["same login", identity("ordinary")],
    ["different database", identity("private_worker", { database: "other" })],
    ["different server address", identity("private_worker", { serverAddress: "127.0.0.2" })],
    ["different server port", identity("private_worker", { serverPort: 5433 })],
    ["different server start", identity("private_worker", { serverStartedAt: new Date(start.getTime() + 1) })],
    ["missing capability", identity("private_worker", { capabilityMember: false })],
    ["indirect or extra membership", identity("private_worker", { exactCapabilityMembership: false })],
    ["unsafe login", identity("private_worker", { unsafeRole: true })],
    ["direct ledger access", identity("private_worker", { directLedgerAccess: true })],
    ["role switched", identity("private_worker", { currentUser: "other_role" })],
    ["missing server identity", identity("private_worker", { serverAddress: null })],
  ])("closes and rejects %s", async (_label, privateIdentity) => {
    const ordinary = fakePool(identity("ordinary")), isolated = fakePool(privateIdentity as Record<string, unknown>)
    await expect(configured(ordinary, isolated)).rejects.toThrow("completed_fill_worker_pool_unavailable")
    expect(isolated.end).toHaveBeenCalledOnce()
  })

  it.each([
    ["capability membership", { capabilityMember: true }],
    ["unexpected membership", { exactCapabilityMembership: true }],
    ["unsafe role", { unsafeRole: true }],
    ["direct ledger access", { directLedgerAccess: true }],
  ])("rejects an ordinary pool with %s", async (_label, changes) => {
    const ordinary = fakePool(identity("ordinary", changes as Record<string, unknown>))
    const isolated = fakePool(identity("private_worker"))
    await expect(configured(ordinary, isolated)).rejects.toThrow("completed_fill_worker_pool_unavailable")
    expect(isolated.end).toHaveBeenCalledOnce()
  })

  it("closes on query errors without exposing connection data", async () => {
    const ordinary = fakePool(identity("ordinary"))
    const isolated = fakePool(new Error("secret connection details"))
    const failure = await configured(ordinary, isolated).then(() => null, (error: unknown) =>
      error instanceof Error ? error.message : "unexpected_error")
    expect(failure).toBe("completed_fill_worker_pool_unavailable")
    expect(failure).not.toContain("secret")
    expect(isolated.end).toHaveBeenCalledOnce()
  })

  it.each([
    ["missing identity", { rowCount: 0, rows: [] }],
    ["duplicate identity", { rowCount: 2, rows: [identity("private_worker"), identity("private_worker")] }],
    ["malformed identity", { rowCount: 1, rows: [{ ...identity("private_worker"), serverPort: null }] }],
  ])("closes on %s", async (_label, response) => {
    const ordinary = fakePool(identity("ordinary")), isolated = fakePool(identity("private_worker"))
    isolated.query.mockResolvedValue(response)
    await expect(configured(ordinary, isolated)).rejects.toThrow("completed_fill_worker_pool_unavailable")
    expect(isolated.end).toHaveBeenCalledOnce()
  })
})
