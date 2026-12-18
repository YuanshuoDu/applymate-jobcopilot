import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { ClaimSessionUnavailable, establishPrivateDispatchClaimContext, lockClaimSession } from "./lease-claim-session.js"

const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "worker-1" }

describe("Turn lease claim session lock", () => {
  it("locks an open session bound to the requested Turn and returns its owner", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ userId: "user-1" }], rowCount: 1 }))
    await expect(lockClaimSession({ query } as unknown as Pick<pg.PoolClient, "query">, { sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1" }))
      .resolves.toBe("user-1")
    expect(query.mock.calls[0]?.[0]).toContain('turn."id" = $2 AND turn."sessionId" = session."id" AND turn."userId" = session."userId"')
    expect(query.mock.calls[0]?.[1]).toEqual(["session-1", "turn-1"])
  })

  it("fails closed when the session and Turn binding is unavailable", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [], rowCount: 0 }))
    await expect(lockClaimSession({ query } as unknown as Pick<pg.PoolClient, "query">, { sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1" }))
      .rejects.toBeInstanceOf(ClaimSessionUnavailable)
  })

  it("keeps the existing claim path when the private dispatch capability is absent", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ installed: false, enabled: false }], rowCount: 1 }))
    await expect(establishPrivateDispatchClaimContext({ query } as unknown as Pick<pg.PoolClient, "query">, payload)).resolves.toBe(false)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]?.[0]).toContain("has_function_privilege")
  })

  it("sets context only through the installed capability and exact dispatch arguments", async () => {
    const responses = [{ rows: [{ installed: true, enabled: true }], rowCount: 1 }, { rows: [{ authorized: true }], rowCount: 1 }]
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => responses.shift() ?? { rows: [], rowCount: 0 })
    await expect(establishPrivateDispatchClaimContext({ query } as unknown as Pick<pg.PoolClient, "query">, payload)).resolves.toBe(true)
    expect(query.mock.calls).toHaveLength(2)
    expect(query.mock.calls[1]?.[0]).toContain("agent_turn_dispatch_set_claim_context_v1")
    expect(query.mock.calls[1]?.[1]).toEqual([payload.turnId, payload.sessionId, payload.ownerId])
  })

  it("fails closed when the capability privilege check has no single result", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    await expect(establishPrivateDispatchClaimContext({ query } as unknown as Pick<pg.PoolClient, "query">, payload))
      .rejects.toBeInstanceOf(ClaimSessionUnavailable)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("fails closed when the capability is installed but EXECUTE is not granted", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [{ installed: true, enabled: false }], rowCount: 1 }))
    await expect(establishPrivateDispatchClaimContext({ query } as unknown as Pick<pg.PoolClient, "query">, payload))
      .rejects.toBeInstanceOf(ClaimSessionUnavailable)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it.each([false, null])("fails closed when the exact durable dispatch is unavailable (%s)", async authorized => {
    const responses = [{ rows: [{ installed: true, enabled: true }], rowCount: 1 }, {
      rows: authorized === null ? [] : [{ authorized }], rowCount: authorized === null ? 0 : 1,
    }]
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => responses.shift() ?? { rows: [], rowCount: 0 })
    await expect(establishPrivateDispatchClaimContext({ query } as unknown as Pick<pg.PoolClient, "query">, payload))
      .rejects.toBeInstanceOf(ClaimSessionUnavailable)
    expect(query).toHaveBeenCalledTimes(2)
  })
})
