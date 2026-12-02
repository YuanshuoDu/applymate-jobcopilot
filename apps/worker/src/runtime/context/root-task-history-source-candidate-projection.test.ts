import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  readRootTaskHistorySourceCandidateRow, rootTaskHistoryCandidateProjectionSql,
} from "./root-task-history-source-candidate-projection.js"

const source = {
  userId: "owner", sessionId: "source-session", turnId: "source-turn", rootTaskId: "source-root",
  terminalEventId: "terminal", witnessEventId: "witness", xid8: "18446744073709551614",
  semanticsVersion: 1, scopeKey: "scope",
}
const bound = {
  boundTerminalEventId: source.terminalEventId, boundWitnessEventId: source.witnessEventId,
  boundXid8: source.xid8, boundWitnessCount: "1",
}
const projected = {
  ...bound, candidatePresent: true, sessionId: source.sessionId, turnId: source.turnId, rootTaskId: source.rootTaskId,
  terminalEventId: source.terminalEventId, terminalWitnessEventId: source.witnessEventId, terminalWitnessXid8: source.xid8,
  terminalSequence: "9007199254740993", turnExecutionMode: "canonical_task_graph",
}

function fixture(rows: readonly Record<string, unknown>[]) {
  const query = vi.fn(async (_sql: string, _args: readonly unknown[]) => ({ rows }))
  const client = { query } as unknown as pg.PoolClient
  return { query, read: () => readRootTaskHistorySourceCandidateRow(client, source, "current-turn") }
}

describe("root history lifecycle projection", () => {
  it("preserves the separate same-Session sequence and indexed locator guards", () => {
    const ordinary = rootTaskHistoryCandidateProjectionSql("same")
    const indexed = rootTaskHistoryCandidateProjectionSql("indexed")
    const cross = rootTaskHistoryCandidateProjectionSql("cross")
    expect(ordinary).toContain('WHERE terminal."sequence" < $4::bigint')
    expect(indexed).toContain('WHERE terminal."sequence" < $4::bigint')
    expect(indexed).toContain('terminal."sequence" = roots."indexedTerminalSequence"')
    expect(indexed).toContain('terminal."createdAt" = roots."indexedTerminalAt"')
    expect(cross).toContain('WHERE terminal."id" = roots."windowTerminalEventId"')
    expect(ordinary).not.toContain('roots."indexedTerminalSequence"')
    expect(cross).not.toContain('roots."indexedTerminalSequence"')
  })

  it("seeds the shared projection with only the exact persisted binding", async () => {
    const { query, read } = fixture([projected])
    await expect(read()).resolves.toEqual(projected)
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, args] = query.mock.calls[0]!
    expect(args).toEqual([source.sessionId, source.userId, "current-turn", source.turnId, source.rootTaskId,
      source.terminalEventId, source.witnessEventId, source.xid8])
    expect(sql).toContain('WHERE event."id" = $6 AND event."sessionId" = $1 AND event."turnId" = $4')
    expect(sql).toContain('event."turnId" <> $3 AND event."taskId" = $5')
    expect(sql).toContain('witness."id" = $7 AND witness."sessionId" = event."sessionId"')
    expect(sql).toContain('witness."causationId" = event."id"')
    expect(sql).toContain('witness."payload"->>\'xid8\' = $8::text')
    expect(sql).toContain('AND turn."userId" = $2 AND turn."rootTaskId" = event."taskId"')
    expect(sql).toContain('session."userId" = $2 AND session."status" NOT IN')
    expect(sql).toContain(rootTaskHistoryCandidateProjectionSql("cross"))
    expect(sql).toContain('turn."executionMode" AS "turnExecutionMode"')
    expect(sql).not.toContain("page_meta")
    expect(sql).not.toContain('event."sessionId" <> $1')
    const exactTerminalFilter = sql.indexOf('WHERE terminal."id" = roots."windowTerminalEventId"')
    for (const count of ["terminalEventCount", "startEventCount", "stepCompletedEventCount"]) {
      expect(sql.indexOf(`COUNT(*) OVER () AS "${count}"`)).toBeGreaterThan(0)
      expect(sql.indexOf(`COUNT(*) OVER () AS "${count}"`)).toBeLessThan(exactTerminalFilter)
    }
    const terminalLateral = sql.slice(sql.indexOf("JOIN LATERAL"), sql.indexOf(") AS terminal ON true"))
    expect(terminalLateral).not.toContain('event."id" =')
  })

  it("distinguishes a bound source rejected by the lifecycle join from vanished proof", async () => {
    await expect(fixture([{ ...bound, candidatePresent: false }]).read()).resolves.toBeUndefined()
    await expect(fixture([]).read()).rejects.toThrow("root_task_history_certified_source_mismatch")
  })

  it.each([
    [projected, projected],
    [{ ...projected, boundWitnessCount: "2" }],
    [{ ...projected, boundWitnessCount: true }],
    [{ ...projected, boundXid8: "8" }],
    [{ ...projected, terminalEventId: "another-event" }],
    [{ ...projected, candidatePresent: null }],
  ])("rejects malformed, duplicate or drifted projections %#", async (...rows) => {
    await expect(fixture(rows).read()).rejects.toThrow("root_task_history_certified_source_mismatch")
  })
})
