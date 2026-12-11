import { describe, expect, it, vi } from "vitest"

import { createPgDurableWaitCreateCapability, DurableWaitCreateCapabilityError } from "./durable-wait-create-capability.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"

const lease: TurnLease = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "worker-a", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-11T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-11T10:01:00.000Z") }
const request: DurableWaitInvocation = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
  targetTaskIds: ["child-b", "child-a"], mode: "all", timeoutMs: 30_000, idempotencyKey: "wait-key-a" }
const context = { databaseName: "agent-test", backendPid: 1234, transactionId: "9123" }
const wait = { id: "wait-a", status: "waiting", deadlineAt: new Date("2026-12-11T10:00:30.000Z"), matchedTaskIds: [] }

function fixture(created: unknown = { rows: [wait] }) {
  const query = vi.fn(async (sql: string) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] }
    if (sql.includes("pg_current_xact_id")) return { rows: [context] }
    if (sql.includes("agent_durable_wait_create_v1")) return created
    throw new Error("unexpected_query")
  })
  const release = vi.fn()
  const pool = { connect: vi.fn(async () => ({ query, release })) }
  return { pool, query, release }
}

describe("durable Wait create capability", () => {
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
})
