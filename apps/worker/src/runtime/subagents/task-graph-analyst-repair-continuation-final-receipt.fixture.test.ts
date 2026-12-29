import type { PoolClient } from "pg"
import { describe, expect, it, vi } from "vitest"
import { readRepairContinuationFinalReceipt, resolveRepairContinuationFinalItemId } from "./task-graph-analyst-repair-continuation-final-receipt.fixture.js"

describe("protected continuation final receipt", () => {
  const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
  const result = { status: "completed", finalItemId: "final-item" }
  const receipt = { id: "terminal-event", sessionId: "session", turnId: "turn", taskId: "root",
    type: "turn.completed", itemId: "final-item", actor: "orchestrator",
    sequence: "42",
    payload: { turnId: "turn", taskId: "root", finalItemId: "final-item", usage: { inputTokens: 2, outputTokens: 1, estimatedCostUsd: 0 } } }

  it("returns only the final item shared by the completed Root result and its exact terminal receipt", () => {
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, "terminal-event", "42")).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, null, "42")).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], scope, undefined, "42")).toBe("final-item")
    expect(resolveRepairContinuationFinalItemId(result, [receipt], { ...scope, finalItemId: "final-item" }, "terminal-event", "42")).toBe("final-item")
  })

  it("rejects duplicate, stale, cross-root, or differently bound completion receipts", () => {
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt, receipt], scope, "terminal-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...result, finalItemId: "other-item" }, [receipt], scope, "terminal-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId({ ...result, status: "failed" }, [receipt], scope, "terminal-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, actor: "user" }], scope, "terminal-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, sessionId: "foreign-session" }], scope, null, "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, turnId: "foreign-turn" }], scope, null, "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, taskId: "foreign-root" }], scope, null, "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, payload: { ...receipt.payload, taskId: "foreign-root" } }], scope, "terminal-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, "other-event", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, "", "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, id: "" }], scope, null, "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], { ...scope, finalItemId: "other-item" }, "terminal-event", "42")).toThrow()
  })

  it("requires a present, canonical matching stored terminal sequence", () => {
    for (const sequence of [null, undefined, 42, "0", "042", "-1", "1.5", "9223372036854775808"]) {
      expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, null, sequence)).toThrow()
    }
    expect(() => resolveRepairContinuationFinalItemId(result, [{ ...receipt, sequence: undefined }], scope, null, "42")).toThrow()
    expect(() => resolveRepairContinuationFinalItemId(result, [receipt], scope, null, "43")).toThrow()
  })

  it("reads the Turn and event sequences without prefiltering duplicate terminal events", async () => {
    const parents = [{ userId: "owner", id: "turn", sessionId: "session", rootTaskId: "root", status: "completed",
      finalResponse: "done", terminalEventId: null, terminalEventSequence: "42", rootStatus: "completed", rootRole: "orchestrator",
      rootTaskType: "root", rootResult: result }]
    const replies: unknown[][] = [parents, [receipt]]
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values })
      return { rows: replies.shift() ?? [] }
    })
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(readRepairContinuationFinalReceipt(client, scope)).resolves.toMatchObject({ finalItemId: "final-item" })
    expect(calls[0]?.sql).toContain('turn."terminalEventSequence"::text AS "terminalEventSequence"')
    expect(calls[1]?.sql).toContain('"sequence"::text AS "sequence"')
    expect(calls[1]?.sql).toContain('ORDER BY "sequence" LIMIT 2')
    expect(calls[1]?.sql).not.toMatch(/AND\s+"sequence"\s*=/)
    expect(calls.map(call => call.values)).toEqual([
      ["session", "owner", "turn", "root"], ["session", "turn", "root"],
    ])

    const duplicateReplies: unknown[][] = [parents, [receipt, { ...receipt, id: "other-terminal" }]]
    query.mockImplementation(async (sql, values) => {
      calls.push({ sql, values })
      return { rows: duplicateReplies.shift() ?? [] }
    })
    await expect(readRepairContinuationFinalReceipt(client, scope)).rejects.toThrow()
  })
})
