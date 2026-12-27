import { describe, expect, it, vi } from "vitest"

const graphMocks = vi.hoisted(() => ({ events: [] as string[], prepare: vi.fn(), persist: vi.fn() }))
vi.mock("./task-graph-pg-lifecycle.js", () => ({
  prepareGraphTransition: graphMocks.prepare,
  persistGraphTransition: graphMocks.persist,
}))

import { completeImmediateDurableWaitGraphHandoff } from "./durable-subagent-wait-graph-queue.js"
import { DurableSubagentWaitError } from "./durable-subagent-wait-store.js"

const now = new Date("2026-10-22T10:00:00.000Z")
const input = {
  lease: { id: "parent-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", ownerId: "worker-1", attemptCount: 3, leaseExpiresAt: new Date(now.getTime() + 60_000) },
  waitId: "wait-1", stepId: "step-1", waitStatus: "ready" as const, now,
}

function client(changed = 1) {
  const calls: { sql: string; params: unknown[] }[] = []
  return {
    calls,
    value: { async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params })
      if (sql.includes("UPDATE \"sub_agent_tasks\"")) { graphMocks.events.push("cas"); return { rows: [], rowCount: changed } }
      if (sql.includes("INSERT INTO \"agent_outbox\"")) { graphMocks.events.push("dispatch"); return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    } },
  }
}

describe("completeImmediateDurableWaitGraphHandoff", () => {
  it.each(["ready", "timed_out"] as const)("prepares %s against waiting and commits the exact queue CAS, dispatch, then receipt", async waitStatus => {
    graphMocks.events.length = 0
    const prepared = { event: { type: "task.queued" } }
    graphMocks.prepare.mockReset().mockImplementation(async (_client, request) => {
      expect(request).toEqual({ taskId: "parent-1", sessionId: "session-1", type: "task.queued", attemptCount: 3, waitRowId: "wait-1" })
      graphMocks.events.push("prepare")
      return prepared
    })
    graphMocks.persist.mockReset().mockImplementation(async () => { graphMocks.events.push("persist") })
    const fake = client()

    await completeImmediateDurableWaitGraphHandoff(fake.value as never, { ...input, waitStatus })

    expect(graphMocks.events).toEqual(["prepare", "cas", "dispatch", "persist"])
    const update = fake.calls.find(call => call.sql.includes('UPDATE "sub_agent_tasks"'))!
    expect(update.sql).toContain('"status" = \'waiting\'')
    expect(update.sql).toContain('"leaseOwner" IS NULL AND "leaseExpiresAt" IS NULL')
    expect(update.sql).toContain('"nextAttemptAt" IS NULL AND "completedAt" IS NULL')
    expect(update.sql).toContain('"attemptCount" = $6 AND "interruptRequestedAt" IS NULL')
    expect(update.sql).toContain('wait."id" = $8')
    expect(update.sql).toContain('wait."stepId" = $9 AND wait."status" = $10')
    expect(update.sql).toContain('step."status" = \'waiting_for_tool\'')
    expect(update.sql).toContain('step."ordinal" = (SELECT MAX(current."ordinal")')
    expect(update.params).toEqual([now, "parent-1", "session-1", "turn-1", "root-1", 3, "user-1", "wait-1", "step-1", waitStatus])
    const outbox = fake.calls.find(call => call.sql.includes('INSERT INTO "agent_outbox"'))!
    expect(outbox.params.slice(1, 3)).toEqual(["session-1", "subagent-dispatch:parent-1"])
    expect(graphMocks.persist).toHaveBeenCalledWith(fake.value, prepared, now)
  })

  it("fails closed when the exact waiting attempt no longer matches", async () => {
    graphMocks.events.length = 0
    graphMocks.prepare.mockReset().mockResolvedValue({ event: { type: "task.queued" } })
    graphMocks.persist.mockReset()
    const fake = client(0)

    await expect(completeImmediateDurableWaitGraphHandoff(fake.value as never, input))
      .rejects.toMatchObject({ code: "wait_scope_error" } satisfies Partial<DurableSubagentWaitError>)
    expect(fake.calls.some(call => call.sql.includes("INSERT INTO \"agent_outbox\""))).toBe(false)
    expect(graphMocks.persist).not.toHaveBeenCalled()
  })

  it.each([null, { blocked: true }])("does not queue without an admissible graph receipt (%s)", async receipt => {
    graphMocks.prepare.mockReset().mockResolvedValue(receipt)
    graphMocks.persist.mockReset()
    const fake = client()

    await expect(completeImmediateDurableWaitGraphHandoff(fake.value as never, input)).rejects.toThrow("child_wait_graph_resume_blocked")
    expect(fake.calls.some(call => /^(UPDATE|INSERT)/.test(call.sql))).toBe(false)
    expect(graphMocks.persist).not.toHaveBeenCalled()
  })
})
