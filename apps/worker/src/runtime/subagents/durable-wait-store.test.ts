import { describe, expect, it, vi } from "vitest"

import { createPgDurableWaitPort, DurableWaitStoreError, type DurableWaitResolveInput } from "./durable-wait-store.js"
import type { DurableWaitControlInvocation, DurableWaitPort, DurableWaitScheduledGateInvocation } from "../tools/coordination-types.js"

const gateMatcher = vi.hoisted(() => ({ disposition: "pending" as "pending" | "matched" | "stale" | null, calls: [] as unknown[] }))
vi.mock("./scheduled-gate-wait-match.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./scheduled-gate-wait-match.js")>()
  return { ...actual, matchScheduledGateWaitTarget: vi.fn(async (_client: unknown, scope: unknown) => {
    gateMatcher.calls.push(scope)
    return gateMatcher.disposition
  }) }
})

type Row = Record<string, unknown>
type Response = { rows: Row[]; rowCount?: number }
const now = new Date("2026-09-09T12:00:00.000Z")
const base: Parameters<DurableWaitPort["wait"]>[0] = {
  userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "parent-a", rootTaskId: "root-a",
  targetTaskIds: ["child-a", "child-b"], mode: "all", timeoutMs: 10_000, idempotencyKey: "wait-key",
}
const SESSION_FENCE = 'session."status" NOT IN (\'aborted\', \'archived\')'

function parent(status = "running", id = "parent-a", rootTaskId: string | null = "root-a"): Row { return { id, rootTaskId, turnId: "turn-a", sessionId: "session-a", status, userId: "user-a" } }
function session(status = "running", userId = "user-a"): Row { return { id: "session-a", userId, status } }
function turn(status = "in_progress"): Row { return { id: "turn-a", sessionId: "session-a", userId: "user-a", rootTaskId: "root-a", status } }
function step(taskId = "parent-a"): Row { return { id: "step-a", taskId } }
function targets(statuses: readonly string[], rootTaskId = "root-a"): Row[] { return statuses.map((status, index) => ({ id: `child-${String.fromCharCode(97 + index)}`, rootTaskId, turnId: "turn-a", sessionId: "session-a", status, userId: "user-a" })) }
function waitRow(status: string, matchedTaskIds: readonly string[] = [], options: { mode?: "any" | "all"; targetTaskIds?: readonly string[]; scheduledGate?: { gateTaskId: string; requestAttemptCount: number } } = {}): Row {
  const createdAt = new Date(now); const deadlineAt = new Date(now.getTime() + base.timeoutMs)
  const targetTaskIds = options.targetTaskIds ?? base.targetTaskIds
  const mode = options.mode ?? base.mode
  return { id: "wait-a", userId: "user-a", sessionId: "session-a", turnId: "turn-a", parentTaskId: "parent-a", stepId: "step-a", idempotencyKey: base.idempotencyKey,
    targetTaskIds: [...targetTaskIds], mode, status, deadlineAt, matchedTaskIds: [...matchedTaskIds], createdAt,
    result: { request: { targetTaskIds: [...targetTaskIds], mode, timeoutMs: base.timeoutMs, ...(options.scheduledGate ? { scheduledGate: options.scheduledGate } : {}) } } }
}
function fixture(responses: Response[], options: { sessionStatus?: string; sessionUserId?: string } = {}) {
  const calls: Array<{ sql: string; params: readonly unknown[] }> = []
  const client = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<Response> => {
      calls.push({ sql, params })
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim()) || sql.includes("set_config")) return { rows: [], rowCount: 0 }
      const sessionScopedRead = sql.includes('JOIN "agent_sessions"') || sql.includes('FROM "agent_sessions"') || sql.includes('FROM "agent_wait_conditions"') || sql.includes('FROM "agent_turns"')
      if ((options.sessionStatus === "aborted" || options.sessionStatus === "archived") && sessionScopedRead) {
        if (!sql.includes(SESSION_FENCE)) throw new Error("missing session-state fence")
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM "agent_sessions" AS session') && sql.includes("FOR UPDATE")
        && options.sessionUserId && options.sessionUserId !== base.userId) return { rows: [], rowCount: 0 }
      const response = responses.shift()
      if (!response) throw new Error(`Unexpected query: ${sql}`)
      return response
    }),
    release: vi.fn(),
  }
  return { calls, pool: { connect: vi.fn(async () => client) } }
}
function validation(targetRows: Row[], existing?: Row, parentRow = parent()): Response[] {
  return [{ rows: [session()] }, { rows: [parentRow] }, { rows: [turn()] }, { rows: [step(parentRow.id as string)] }, { rows: targetRows }, ...(existing ? [{ rows: [existing] }] : [])]
}
function inserted(row: Row): Response { return { rows: [row] } }

describe("durable PostgreSQL wait port", () => {
  it("passes the private Scheduled Gate matcher through the restricted capability transaction", async () => {
    gateMatcher.disposition = "pending"
    gateMatcher.calls = []
    const input: DurableWaitScheduledGateInvocation = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a",
      taskId: "root-a", rootTaskId: "root-a", timeoutMs: 10_000, idempotencyKey: "gate-key", gateTaskId: "gate-a", requestAttemptCount: 0 }
    const lease = { userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, ownerId: "owner-a", leaseVersion: 1,
      leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000) }
    const calls: string[] = [], client = { release: vi.fn(), query: vi.fn(async (sql: string) => {
      calls.push(sql)
      if (["BEGIN ISOLATION LEVEL REPEATABLE READ", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SET LOCAL search_path")) return { rows: [] }
      if (sql.includes("pg_current_xact_id")) return { rows: [{ databaseName: "test", backendPid: 12, transactionId: "9123" }] }
      if (sql.includes("agent_durable_wait_create_v1")) return { rows: [{ id: "wait-a", status: "waiting",
        deadlineAt: new Date(now.getTime() + input.timeoutMs), matchedTaskIds: [] }] }
      throw new Error("unexpected_query")
    }) }
    const restricted = { connect: vi.fn(async () => client) }, ordinary = fixture([])
    const port = createPgDurableWaitPort(ordinary.pool as never, { pool: restricted as never, lease, key: new Uint8Array(32) })
    await expect(port.waitScheduledGate(input)).resolves.toMatchObject({ status: "waiting", waitId: "wait-a" })
    expect(restricted.connect).toHaveBeenCalledOnce()
    expect(ordinary.pool.connect).not.toHaveBeenCalled()
    expect(gateMatcher.calls).toEqual([{ userId: input.userId, sessionId: input.sessionId, turnId: input.turnId, rootTaskId: input.rootTaskId,
      stepId: input.stepId, gateTaskId: input.gateTaskId, requestAttemptCount: input.requestAttemptCount }])
    expect(calls[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ")
    expect(calls[calls.length - 1]).toBe("COMMIT")
  })

  it("registers the server-only Gate matcher with its derived target and persists its private replay marker", async () => {
    vi.setSystemTime(now)
    gateMatcher.disposition = "pending"
    gateMatcher.calls = []
    const input: DurableWaitScheduledGateInvocation = {
      userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
      timeoutMs: 10_000, idempotencyKey: "gate-key", gateTaskId: "gate-a", requestAttemptCount: 0,
    }
    const gateTarget = { ...targets(["queued"])[0], id: "gate-a" }
    const row = waitRow("waiting", [], { mode: "any", targetTaskIds: ["gate-a"], scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 0 } })
    const test = fixture([...validation([gateTarget], undefined, parent("running", "root-a", null)), { rows: [] }, inserted(row)])
    await expect(createPgDurableWaitPort(test.pool as never).waitScheduledGate(input)).resolves.toMatchObject({ status: "waiting", waitId: "wait-a" })
    expect(gateMatcher.calls).toEqual([{
      userId: "user-a", sessionId: "session-a", turnId: "turn-a", rootTaskId: "root-a", stepId: "step-a", gateTaskId: "gate-a", requestAttemptCount: 0,
    }])
    const insert = test.calls.find(call => call.sql.includes('INSERT INTO "agent_wait_conditions"'))
    expect(insert?.params[7]).toBe(JSON.stringify(["gate-a"]))
    expect(insert?.params[8]).toBe("any")
    expect(JSON.parse(String(insert?.params[12]))).toEqual({ request: {
      targetTaskIds: ["gate-a"], mode: "any", timeoutMs: 10_000, scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 0 },
    } })
    vi.useRealTimers()
  })

  it("does not allow generic wait input to activate Gate matching and rejects cross-kind replays", async () => {
    gateMatcher.calls = []
    const genericInput = { ...base, taskId: "root-a", rootTaskId: "root-a", targetTaskIds: ["gate-a"], mode: "any" as const }
    const gateTarget = { ...targets(["queued"])[0], id: "gate-a" }
    const genericRow = waitRow("waiting", [], { mode: "any", targetTaskIds: ["gate-a"] })
    const generic = fixture([...validation([gateTarget], genericRow, parent("running", "root-a", null))])
    await expect(createPgDurableWaitPort(generic.pool as never).wait({ ...genericInput, scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 0 } } as never))
      .resolves.toMatchObject({ waitId: "wait-a", status: "waiting" })
    expect(gateMatcher.calls).toHaveLength(0)

    const specializedRow = waitRow("waiting", [], { mode: "any", targetTaskIds: ["gate-a"], scheduledGate: { gateTaskId: "gate-a", requestAttemptCount: 0 } })
    const genericReplay = fixture([...validation([gateTarget], specializedRow, parent("running", "root-a", null))])
    await expect(createPgDurableWaitPort(genericReplay.pool as never).wait(genericInput)).rejects.toMatchObject({ code: "wait_conflict" })

    gateMatcher.disposition = "pending"
    const specializedReplay = fixture([...validation([gateTarget], genericRow, parent("running", "root-a", null))])
    await expect(createPgDurableWaitPort(specializedReplay.pool as never).waitScheduledGate({
      userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
      timeoutMs: 10_000, idempotencyKey: "wait-key", gateTaskId: "gate-a", requestAttemptCount: 0,
    })).rejects.toMatchObject({ code: "wait_conflict" })
  })

  it("uses the store replay contract for an exact archived-control invocation", async () => {
    const createReaderPool = () => {
      const calls: string[] = []
      const client = {
        query: vi.fn(async (sql: string): Promise<Response> => {
          calls.push(sql)
          if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim()) || sql.includes("set_config")) return { rows: [] }
          if (sql.includes('FROM "agent_sessions"') && sql.includes('SELECT "id"')) return { rows: [session()] }
          if (sql.includes('FROM "agent_turns"')) return { rows: [{ rootTaskId: "root-a" }] }
          if (sql.includes('FROM "agent_steps"')) return { rows: [{ taskId: "root-a" }] }
          if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes('WHERE task."id" = $1')) {
            return { rows: [{ id: "root-a", rootTaskId: null, turnId: "turn-a", status: "running" }] }
          }
          if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("ANY($1::text[])")) {
            return { rows: [{ id: "child-a", rootTaskId: "root-a", turnId: "turn-a" }] }
          }
          if (sql.includes('FROM "agent_wait_conditions"')) return { rows: [{
            id: "wait-00000000-0000-4000-8000-000000000009", userId: "user-a", sessionId: "session-a", turnId: "turn-a",
            parentTaskId: "root-a", stepId: "step-a", idempotencyKey: "archived-wait-key", targetTaskIds: ["child-a"], mode: "all",
            status: "ready", createdAt: now, deadlineAt: new Date(now.getTime() + 10_000),
            request: { targetTaskIds: ["child-a"], mode: "all", timeoutMs: 10_000 },
          }] }
          throw new Error("Unexpected query")
        }),
        release: vi.fn(),
      }
      return { calls, pool: { connect: vi.fn(async () => client) } }
    }
    const exact: DurableWaitControlInvocation = {
      userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "root-a", rootTaskId: "root-a",
      ownerId: "worker-a", leaseVersion: 3, now, targetTaskIds: ["child-a"], mode: "all", timeoutMs: 10_000, idempotencyKey: "archived-wait-key",
    }
    const exactPool = createReaderPool()
    await expect(createPgDurableWaitPort(exactPool.pool as never).readByInvocation(exact, "restored_inflight_root")).resolves.toEqual({
      waitId: "wait-00000000-0000-4000-8000-000000000009", status: "ready",
    })
    const mismatchPool = createReaderPool()
    await expect(createPgDurableWaitPort(mismatchPool.pool as never).readByInvocation({ ...exact, timeoutMs: 11_000 }, "restored_inflight_root")).resolves.toBeNull()
    expect(exactPool.calls.some(sql => sql.includes('wait."result"->\'request\''))).toBe(true)
    expect(exactPool.calls.some(sql => sql.includes(`"status" IN ('running', 'waiting_for_tool')`))).toBe(true)
  })

  it("registers a first wait as waiting and sets the tenant inside the transaction", async () => {
    vi.setSystemTime(now)
    const row = waitRow("waiting")
    const test = fixture([...validation(targets(["running", "queued"])), { rows: [] }, inserted(row)])
    const result = await createPgDurableWaitPort(test.pool as never).wait(base)

    expect(result).toMatchObject({ waitId: "wait-a", status: "waiting", matchedTaskIds: [] })
    expect(test.calls.some(call => call.sql.includes("set_config('app.user_id'"))).toBe(true)
    expect(test.calls.some(call => call.sql.includes("ON CONFLICT"))).toBe(true)
    expect(test.calls.some(call => call.sql.includes('session."status" NOT IN (\'aborted\', \'archived\')'))).toBe(true)
    const sessionLock = test.calls.findIndex(call => call.sql.includes('FROM "agent_sessions" AS session') && call.sql.includes("FOR UPDATE"))
    const parentLock = test.calls.findIndex(call => call.sql.includes('FROM "sub_agent_tasks" AS task') && call.sql.includes("FOR UPDATE OF task"))
    expect(sessionLock).toBeGreaterThanOrEqual(0)
    expect(parentLock).toBeGreaterThan(sessionLock)
    expect(test.calls[parentLock]?.sql).toContain("FOR UPDATE OF task")
    const insert = test.calls.find(call => call.sql.includes('INSERT INTO "agent_wait_conditions"'))
    expect(insert?.sql).toMatch(/"matchedTaskIds", "result", "createdAt", "updatedAt"\)\s+SELECT \$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8::jsonb, \$9, \$10, \$11, \$12::jsonb, \$13::jsonb, \$14, \$14/)
    vi.useRealTimers()
  })

  it.each([
    ["any", ["completed", "running"], "ready", ["child-a"]],
    ["all", ["completed", "failed"], "ready", ["child-a", "child-b"]],
  ] as const)("computes %s readiness before registration", async (mode, statuses, expectedStatus, matched) => {
    vi.setSystemTime(now)
    const input = { ...base, mode, targetTaskIds: ["child-a", "child-b"] as const }
    const test = fixture([...validation(targets(statuses)), { rows: [] }, inserted(waitRow(expectedStatus, matched, { mode }))])
    await expect(createPgDurableWaitPort(test.pool as never).wait(input)).resolves.toMatchObject({ status: expectedStatus, matchedTaskIds: matched })
    vi.useRealTimers()
  })

  it("resolves a still-running wait as timed_out after its deadline", async () => {
    const test = fixture([
      { rows: [waitRow("waiting")] },
      { rows: targets(["running", "queued"]) },
      { rows: [waitRow("timed_out")] },
    ])
    const input: DurableWaitResolveInput = { userId: base.userId, sessionId: base.sessionId, waitId: "wait-a", now: new Date(now.getTime() + base.timeoutMs + 1) }
    await expect(createPgDurableWaitPort(test.pool as never).resolve(input)).resolves.toMatchObject({ status: "timed_out", matchedTaskIds: [] })
    expect(test.calls.some(call => call.sql.includes("FOR UPDATE SKIP LOCKED"))).toBe(true)
    expect(test.calls.find(call => call.sql.includes('UPDATE "agent_wait_conditions"'))?.sql).toContain(SESSION_FENCE)
  })

  it("replays the same payload and rejects an idempotency conflict", async () => {
    const existing = waitRow("waiting")
    const replayTest = fixture([...validation(targets(["running", "queued"])), { rows: [existing] }])
    await expect(createPgDurableWaitPort(replayTest.pool as never).wait(base)).resolves.toMatchObject({ waitId: "wait-a", status: "waiting" })

    const conflict = fixture([...validation(targets(["running", "queued"])), { rows: [existing] }])
    await expect(createPgDurableWaitPort(conflict.pool as never).wait({ ...base, mode: "any" })).rejects.toMatchObject({ code: "wait_conflict" })
  })

  it("rejects duplicate, self, foreign target and cross-tree targets", async () => {
    await expect(createPgDurableWaitPort(fixture([]).pool as never).wait({ ...base, targetTaskIds: ["child-a", "child-a"] })).rejects.toMatchObject({ code: "wait_invalid" })
    await expect(createPgDurableWaitPort(fixture([]).pool as never).wait({ ...base, targetTaskIds: ["parent-a"] })).rejects.toMatchObject({ code: "wait_invalid" })

    const missing = fixture([...validation([])])
    await expect(createPgDurableWaitPort(missing.pool as never).wait(base)).rejects.toMatchObject({ code: "wait_scope_error" })
    const foreign = fixture([...validation(targets(["running", "queued"], "other-root"))])
    await expect(createPgDurableWaitPort(foreign.pool as never).wait(base)).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it("returns ready without consuming it and fences foreign resolution", async () => {
    const ready = waitRow("ready", ["child-a"])
    const readyTest = fixture([{ rows: [] }, { rows: [ready] }])
    await expect(createPgDurableWaitPort(readyTest.pool as never).resolve({ userId: base.userId, sessionId: base.sessionId, waitId: "wait-a" })).resolves.toMatchObject({ status: "ready", matchedTaskIds: ["child-a"] })
    expect(readyTest.calls.some(call => call.sql.includes("FOR UPDATE SKIP LOCKED"))).toBe(true)

    const foreignTest = fixture([{ rows: [] }, { rows: [] }])
    await expect(createPgDurableWaitPort(foreignTest.pool as never).resolve({ userId: "other-user", sessionId: base.sessionId, waitId: "wait-a" })).resolves.toBeNull()
    expect(foreignTest.calls.every(call => !call.sql.includes("UPDATE \"agent_wait_conditions\""))).toBe(true)
  })

  it.each(["aborted", "archived"])("rejects wait creation for a %s session before inserting", async sessionStatus => {
    const test = fixture([], { sessionStatus })
    await expect(createPgDurableWaitPort(test.pool as never).wait(base)).rejects.toMatchObject({ code: "wait_scope_error" })
    expect(test.calls.some(call => call.sql.includes('INSERT INTO "agent_wait_conditions"'))).toBe(false)
    expect(test.calls.find(call => call.sql.includes('FROM "agent_sessions" AS session'))?.sql).toContain(SESSION_FENCE)
    expect(test.calls.some(call => call.sql.includes('FROM "sub_agent_tasks" AS task') && call.sql.includes("FOR UPDATE OF task"))).toBe(false)
  })

  it("rejects a foreign session before locking its parent task", async () => {
    const test = fixture([], { sessionUserId: "user-b" })
    await expect(createPgDurableWaitPort(test.pool as never).wait(base)).rejects.toMatchObject({ code: "wait_scope_error" })
    const sessionLock = test.calls.find(call => call.sql.includes('FROM "agent_sessions" AS session') && call.sql.includes("FOR UPDATE"))
    expect(sessionLock?.params).toEqual([base.sessionId, base.userId])
    expect(test.calls.some(call => call.sql.includes('FROM "sub_agent_tasks" AS task') && call.sql.includes("FOR UPDATE OF task"))).toBe(false)
  })

  it.each(["aborted", "archived"])("returns no resolution for a %s session", async sessionStatus => {
    const test = fixture([{ rows: [waitRow("waiting")] }, { rows: [waitRow("waiting")] }], { sessionStatus })
    await expect(createPgDurableWaitPort(test.pool as never).resolve({ userId: base.userId, sessionId: base.sessionId, waitId: "wait-a" })).resolves.toBeNull()
    expect(test.calls.every(call => !call.sql.includes("UPDATE \"agent_wait_conditions\""))).toBe(true)
    expect(test.calls.find(call => call.sql.includes('FROM "agent_wait_conditions"'))?.sql).toContain(`'${sessionStatus}'`)
  })

  it.each(["aborted", "archived"])("rejects cancellation for a %s session without updating waits", async sessionStatus => {
    const test = fixture([{ rows: [{ id: "parent-a", rootTaskId: "root-a" }] }], { sessionStatus })
    await expect(createPgDurableWaitPort(test.pool as never).cancel?.({ userId: base.userId, sessionId: base.sessionId, taskId: "parent-a", reason: "interrupted" })).rejects.toMatchObject({ code: "wait_scope_error" })
    expect(test.calls.every(call => !call.sql.includes("UPDATE \"agent_wait_conditions\""))).toBe(true)
    expect(test.calls.find(call => call.sql.includes('JOIN "agent_sessions"'))?.sql).toContain(SESSION_FENCE)
  })

  it.each(["running", "paused", "waiting_for_user"])("keeps %s sessions compatible with wait creation", async sessionStatus => {
    vi.setSystemTime(now)
    const row = waitRow("waiting")
    const test = fixture([...validation(targets(["running", "queued"])), { rows: [] }, inserted(row)], { sessionStatus })
    await expect(createPgDurableWaitPort(test.pool as never).wait(base)).resolves.toMatchObject({ status: "waiting" })
    expect(test.calls.some(call => call.sql.includes("INSERT INTO \"agent_wait_conditions\""))).toBe(true)
    vi.useRealTimers()
  })

  it("rolls back when the wait insert is fenced and produces no row", async () => {
    const test = fixture([...validation(targets(["running", "queued"])), { rows: [] }, { rows: [] }, { rows: [] }])
    await expect(createPgDurableWaitPort(test.pool as never).wait(base)).rejects.toMatchObject({ code: "wait_conflict" })
    expect(test.calls.some(call => call.sql.includes("ROLLBACK"))).toBe(true)
  })

  it("cancels only waits in the scoped task or its root tree", async () => {
    const test = fixture([{ rows: [{ id: "parent-a", rootTaskId: "root-a", path: "/root-a/parent-a" }] }, { rows: [], rowCount: 1 }])
    await expect(createPgDurableWaitPort(test.pool as never).cancel?.({ userId: base.userId, sessionId: base.sessionId, taskId: "parent-a", reason: "interrupted" })).resolves.toBeUndefined()
    const update = test.calls.find(call => call.sql.includes("UPDATE \"agent_wait_conditions\""))
    expect(update?.sql).toContain('"status" IN (\'waiting\', \'ready\')')
    expect(update?.params).toContain("interrupted")
    expect(update?.sql).toContain(SESSION_FENCE)
    expect(update?.sql).toContain('scope_task."path" = $6 OR scope_task."path" LIKE $6 || \'/%\'')

    const foreign = fixture([{ rows: [] }])
    await expect(createPgDurableWaitPort(foreign.pool as never).cancel?.({ userId: base.userId, sessionId: base.sessionId, taskId: "foreign", reason: "closed" })).rejects.toMatchObject({ code: "wait_scope_error" })
  })

  it("keeps root cancellation covering every wait owner in the root tree", async () => {
    const test = fixture([{ rows: [{ id: "root-a", rootTaskId: "root-a", path: "/root-a" }] }, { rows: [], rowCount: 2 }])
    await expect(createPgDurableWaitPort(test.pool as never).cancel?.({ userId: base.userId, sessionId: base.sessionId, taskId: "root-a", reason: "interrupted" })).resolves.toBeUndefined()
    const update = test.calls.find(call => call.sql.includes("UPDATE \"agent_wait_conditions\""))
    expect(update?.sql).toContain('"parentTaskId" IN (SELECT "id" FROM "sub_agent_tasks" WHERE "sessionId" = $3 AND "rootTaskId" = $4)')
  })
})
