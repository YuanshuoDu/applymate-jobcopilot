import { describe, expect, it, vi } from "vitest"
import { readFile } from "node:fs/promises"

const gateMatcher = vi.hoisted(() => ({ disposition: "pending" as "pending" | "matched" | "stale" | null, calls: [] as unknown[][] }))
vi.mock("./scheduled-gate-wait-match.js", () => ({
  matchScheduledGateWaitTarget: async (...args: unknown[]) => { gateMatcher.calls.push(args); return gateMatcher.disposition },
}))

import { createPgDurableWaitCreateCapability, DurableWaitCreateCapabilityError } from "./durable-wait-create-capability.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"

const lease: TurnLease = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "worker-a", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-11T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-11T10:01:00.000Z") }
const request: DurableWaitInvocation = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
  targetTaskIds: ["child-b", "child-a"], mode: "all", timeoutMs: 30_000, idempotencyKey: "wait-key-a" }
const gate = { gateTaskId: "gate-a", requestAttemptCount: 0 }
const gateRequest: DurableWaitInvocation = { ...request, targetTaskIds: [gate.gateTaskId], mode: "any" }
const context = { databaseName: "agent-test", backendPid: 1234, transactionId: "9123" }
const wait = { id: "wait-a", status: "waiting", deadlineAt: new Date("2026-12-11T10:00:30.000Z"), matchedTaskIds: [] }

function fixture(created: unknown = { rows: [wait] }, promoted = true) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (["BEGIN", "BEGIN ISOLATION LEVEL REPEATABLE READ", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SET LOCAL search_path")) return { rows: [] }
    if (sql.includes("pg_current_xact_id")) return { rows: [context] }
    if (sql.includes("agent_durable_wait_create_scheduled_gate_ready_v2")) return { rows: [{ ready: promoted }] }
    if (sql.includes("agent_durable_wait_create_v1")) return created
    throw new Error("unexpected_query")
  })
  const release = vi.fn()
  const client = { query, release }
  const pool = { connect: vi.fn(async () => client) }
  return { pool, query, release, client }
}

describe("durable Wait create capability", () => {
  it("creates a Gate Wait in the lease transaction and keeps a pending target unready", async () => {
    gateMatcher.disposition = "pending"
    gateMatcher.calls = []
    const test = fixture()
    const result = await createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(gateRequest, gate)
    const calls = test.query.mock.calls.map(([sql]) => sql)
    expect(result.status).toBe("waiting")
    expect(calls[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    expect(calls.some(sql => sql.startsWith("SET LOCAL search_path TO applymate_durable_wait_create_read_v1"))).toBe(true)
    expect(calls.indexOf("COMMIT")).toBeGreaterThan(calls.findIndex(sql => sql.includes("agent_durable_wait_create_v1")))
    expect(gateMatcher.calls).toEqual([[test.client, { userId: request.userId, sessionId: request.sessionId, turnId: request.turnId,
      rootTaskId: request.rootTaskId, stepId: request.stepId, gateTaskId: gate.gateTaskId, requestAttemptCount: gate.requestAttemptCount }]])
  })

  it("promotes a matched Gate exactly once and returns only its admitted target", async () => {
    gateMatcher.disposition = "matched"
    gateMatcher.calls = []
    const test = fixture()
    const result = await createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(gateRequest, gate)
    expect(result).toMatchObject({ status: "ready", matchedTaskIds: [gate.gateTaskId] })
    expect(test.query.mock.calls.filter(([sql]) => sql.includes("agent_durable_wait_create_scheduled_gate_ready_v2"))).toHaveLength(1)
  })

  it("rolls back stale, unavailable, malformed and unpromotable Gate evidence", async () => {
    for (const disposition of [null, "stale"] as const) {
      gateMatcher.disposition = disposition
      gateMatcher.calls = []
      const test = fixture()
      await expect(createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(gateRequest, gate))
        .rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
      expect(test.query).toHaveBeenCalledWith("ROLLBACK")
      expect(test.query).not.toHaveBeenCalledWith("COMMIT")
    }
    gateMatcher.disposition = "matched"
    const unpromotable = fixture(undefined, false)
    await expect(createPgDurableWaitCreateCapability({ pool: unpromotable.pool as never, lease, key: Buffer.alloc(32, 7) })(gateRequest, gate))
      .rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    expect(unpromotable.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("preserves a terminal replay and rejects a Gate request outside the exact Root scope before connecting", async () => {
    gateMatcher.disposition = "pending"
    const terminal = fixture({ rows: [{ ...wait, status: "interrupted" }] })
    await expect(createPgDurableWaitCreateCapability({ pool: terminal.pool as never, lease, key: Buffer.alloc(32, 7) })(gateRequest, gate))
      .resolves.toMatchObject({ status: "interrupted" })
    const invalid = fixture()
    await expect(createPgDurableWaitCreateCapability({ pool: invalid.pool as never, lease, key: Buffer.alloc(32, 7) })(
      { ...gateRequest, targetTaskIds: ["other-gate"] }, gate)).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    expect(invalid.pool.connect).not.toHaveBeenCalled()
  })

  it("creates through the signed database function in one dedicated transaction", async () => {
    const test = fixture()
    const result = await createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(request)
    expect(result).toEqual({ waitId: "wait-a", status: "waiting", deadlineAt: "2026-12-11T10:00:30.000Z", matchedTaskIds: [] })
    expect(test.query.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining(["BEGIN", "COMMIT"]))
    const signed = test.query.mock.calls.find(([sql]) => sql.includes("agent_durable_wait_create_v1"))
    expect(signed?.[1]).toHaveLength(2)
    expect(JSON.parse(String(signed?.[1]?.[0])).request.targetTaskIds).toEqual(["child-a", "child-b"])
    expect(test.release).toHaveBeenCalledOnce()
  })

  it("rolls back and fails closed when the verifier returns no exact Wait", async () => {
    const test = fixture({ rows: [] })
    await expect(createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(request))
      .rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    expect(test.query).toHaveBeenCalledWith("ROLLBACK")
    expect(test.query).not.toHaveBeenCalledWith("COMMIT")
  })

  it("does not acquire the capability pool for an open-shaped request", async () => {
    const test = fixture()
    await expect(createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(
      { ...request, unexpected: true } as DurableWaitInvocation)).rejects.toBeInstanceOf(DurableWaitCreateCapabilityError)
    expect(test.pool.connect).not.toHaveBeenCalled()
  })

  it("masks verifier exceptions and attempts rollback without returning raw database details", async () => {
    const test = fixture({ rows: [] })
    test.query.mockImplementation(async (sql: string) => {
      if (sql.includes("agent_durable_wait_create_v1")) throw new Error("private database detail")
      return { rows: [] }
    })
    await expect(createPgDurableWaitCreateCapability({ pool: test.pool as never, lease, key: Buffer.alloc(32, 7) })(request))
      .rejects.toMatchObject({ name: "DurableWaitCreateCapabilityError", message: "Durable Wait creation capability was unavailable" })
    expect(test.query).toHaveBeenCalledWith("ROLLBACK")
  })

  it("uses PostgreSQL-supported JSONB object key counts in the versioned transition", async () => {
    const sql = await readFile(new URL("../../../../../apps/web/prisma/rls/durable-wait-create-scheduled-gate-transition.sql", import.meta.url), "utf8")
    expect(sql).not.toContain("jsonb_object_length")
    expect(sql.match(/SELECT count\(\*\) FROM jsonb_object_keys\(/g)).toHaveLength(4)
    expect(sql).toContain("agent_durable_wait_create_scheduled_gate_ready_v2(text)")
  })
})
