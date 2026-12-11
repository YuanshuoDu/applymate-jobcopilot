import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { taskGraphItemId } from "../subagents/task-graph-receipt-keys.js"
import { lockLinkedRootTerminalGraph, sealRootTerminalChronologyLocator } from "./root-task-history-chronology-locator.js"
import type { VerifiedRootTerminalChronologyReceipt } from "./root-task-history-chronology-witness.js"

const receipt = {
  userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", status: "failed",
  terminalEventId: "terminal", witness: { eventId: "witness", xid8: "18446744073709551615" },
} as VerifiedRootTerminalChronologyReceipt
const empty = { terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null }
const exact = { terminalEventId: receipt.terminalEventId, terminalWitnessEventId: receipt.witness.eventId,
  terminalWitnessXid8: receipt.witness.xid8 }

function database(rows: readonly Record<string, string | null>[], updated = 1) {
  const query = vi.fn<(sql: string, values: readonly unknown[]) => Promise<unknown>>()
    .mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rowCount: updated })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("private Root terminal chronology locator", () => {
  it("locks only the exact linked graph using columns present before the locator migration", async () => {
    const graphId = taskGraphItemId(receipt.rootTaskId)
    const db = database([{ id: graphId }])
    await expect(lockLinkedRootTerminalGraph(db.client, receipt)).resolves.toBe(true)
    const [[select, scope]] = db.query.mock.calls
    expect(scope).toEqual(["turn", "session", "owner", "root", "failed", graphId])
    expect(select).toMatch(/^SELECT graph\."id"/)
    expect(select).toContain('FOR UPDATE OF turn FOR SHARE OF session, root, graph')
    expect(select).not.toMatch(/terminalEventId|terminalWitnessEventId|terminalWitnessXid8/)
    for (const rows of [[], [{ id: "foreign" }], [{ id: graphId }, { id: graphId }]]) {
      await expect(lockLinkedRootTerminalGraph(database(rows).client, receipt)).resolves.toBe(false)
    }
  })

  it("locks exact ownership, terminal states and graph linkage, then writes the native XID8 losslessly", async () => {
    const db = database([empty])
    await expect(sealRootTerminalChronologyLocator(db.client, receipt, true)).resolves.toBe("written")
    const [[select, scope], [write, parameters]] = db.query.mock.calls
    expect(scope).toEqual(["turn", "session", "owner", "root", "failed", taskGraphItemId("root")])
    for (const predicate of [
      'turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3 AND turn."rootTaskId" = $4',
      'session."userId" = $3',
      'root."turnId" = turn."id" AND root."rootTaskId" = root."id"',
      'graph."id" = $6 AND graph."sessionId" = turn."sessionId"',
      'graph."turnId" = turn."id" AND graph."taskId" = root."id" AND graph."type" = \'task_graph\'',
      'turn."status" = $5 AND root."status" = $5',
      'FOR UPDATE OF turn FOR SHARE OF session, root, graph',
    ]) expect(select).toContain(predicate)
    expect(write).toContain('"terminalWitnessXid8" = $8::xid8')
    expect(write).toContain('"terminalEventId" IS NULL AND "terminalWitnessEventId" IS NULL AND "terminalWitnessXid8" IS NULL')
    expect(parameters).toEqual(["turn", "session", "owner", "root", "failed", "terminal", "witness", "18446744073709551615"])
  })

  it("accepts an exact replay without updating and leaves an old unsealed witness alone", async () => {
    const existing = database([exact]), legacy = database([empty])
    await expect(sealRootTerminalChronologyLocator(existing.client, receipt, false)).resolves.toBe("exact")
    await expect(sealRootTerminalChronologyLocator(legacy.client, receipt, false)).resolves.toBe("conflict")
    expect(existing.query).toHaveBeenCalledTimes(1)
    expect(legacy.query).toHaveBeenCalledTimes(1)
  })

  it("refuses an unavailable scope, ambiguous scope and each type of conflicting locator", async () => {
    for (const rows of [[], [empty, empty], [
      { ...exact, terminalEventId: "other-terminal" },
    ], [{ ...exact, terminalWitnessEventId: "other-witness" }], [{ ...exact, terminalWitnessXid8: "42" }]]) {
      const db = database(rows)
      await expect(sealRootTerminalChronologyLocator(db.client, receipt, true)).resolves.toBe("conflict")
      expect(db.query).toHaveBeenCalledTimes(1)
    }
  })

  it("refuses a failed empty-tuple compare-and-set", async () => {
    const db = database([empty], 0)
    await expect(sealRootTerminalChronologyLocator(db.client, receipt, true)).resolves.toBe("conflict")
  })
})
