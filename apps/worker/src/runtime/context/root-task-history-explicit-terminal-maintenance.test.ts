import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  isRelevantExplicitObjectiveTerminal, verifyExplicitObjectiveTerminalMembership,
} from "./root-task-history-explicit-terminal-maintenance.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES, rootTaskHistoryExplicitObjectiveTurnPredicate,
} from "./root-task-history-origin.js"

const owner = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const scope = { userId: owner.userId, semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION,
  sourceGeneration: "9", scopeKey: "a".repeat(64) }
const candidate = { ...owner, ...scope, xid8: "123", terminalEventId: "terminal", witnessEventId: "witness" }
const candidateRow = { ...candidate, candidateId: "5", serverEncoding: "UTF8" }
const runRow = { ...scope, sessionId: owner.sessionId, serverEncoding: "UTF8",
  oldestXid8: candidate.xid8, oldestTurnId: owner.turnId, oldestTerminalEventId: candidate.terminalEventId,
  oldestWitnessEventId: candidate.witnessEventId, oldestCandidateId: candidateRow.candidateId,
  newestXid8: candidate.xid8, newestTurnId: owner.turnId, newestTerminalEventId: candidate.terminalEventId,
  newestWitnessEventId: candidate.witnessEventId, newestCandidateId: candidateRow.candidateId }

function database(...responses: readonly Record<string, unknown>[][]) {
  const pages = [...responses]
  const query = vi.fn(async (_sql: string, _values: readonly unknown[]) => {
    const rows = pages.shift()
    if (!rows) throw new Error("Unexpected explicit terminal query")
    return { rows, rowCount: rows.length }
  })
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("explicit Objective terminal proof", () => {
  it.each([true, false])("classifies only the persisted exact terminal position (%s)", async relevant => {
    const db = database([{ relevant }])
    await expect(isRelevantExplicitObjectiveTerminal(db.client, owner)).resolves.toBe(relevant)
    const [sql, values] = db.query.mock.calls[0]!
    expect(sql).toContain(rootTaskHistoryExplicitObjectiveTurnPredicate("$5", "$6"))
    expect(sql).toContain('turn."rootTaskId"=$4')
    expect(sql).toContain('session."userId"=turn."userId"')
    expect(sql).toContain("turn.\"status\" IN ('completed', 'failed', 'interrupted') LIMIT 2")
    expect(values).toEqual([owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, ...EXPLICIT_OBJECTIVE_TURN_FILTER_VALUES])
  })

  it.each([[], [{ relevant: true }, { relevant: false }], [{ relevant: "unknown" }]].map(rows => ({ rows })))(
    "fails closed for missing, ambiguous or nonboolean authority", async ({ rows }) => {
      const db = database(rows)
      await expect(isRelevantExplicitObjectiveTerminal(db.client, owner)).rejects.toMatchObject({ code: "persistence_conflict" })
    },
  )

  it("re-proves the exact candidate, containing run and bound endpoints at the v3 generation", async () => {
    const db = database([candidateRow], [runRow], [candidateRow])
    await expect(verifyExplicitObjectiveTerminalMembership(db.client, candidate)).resolves.toBeUndefined()
    const exactScope = [owner.userId, scope.semanticsVersion, candidate.sourceGeneration, candidate.scopeKey]
    const key = [candidate.xid8, candidate.turnId, candidate.terminalEventId, candidate.witnessEventId]
    expect(db.query.mock.calls.map(([, values]) => values)).toEqual([
      [...exactScope, ...key], [...exactScope, owner.sessionId, ...key], [...exactScope, owner.sessionId, [candidateRow.candidateId]],
    ])
  })

  it("rejects a matching natural key attached to another Root or to a missing run endpoint", async () => {
    const wrongRoot = database([{ ...candidateRow, rootTaskId: "other-root" }])
    await expect(verifyExplicitObjectiveTerminalMembership(wrongRoot.client, candidate)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(wrongRoot.query).toHaveBeenCalledOnce()
    const missingEndpoint = database([candidateRow], [runRow], [])
    await expect(verifyExplicitObjectiveTerminalMembership(missingEndpoint.client, candidate)).rejects.toMatchObject({ code: "persistence_conflict" })
  })
})
