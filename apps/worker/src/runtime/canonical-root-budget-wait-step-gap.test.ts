import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { hasCanonicalRootBudgetWaitRootStepOrder, matchesCanonicalRootBudgetWaitRootStepReadback,
  provesCanonicalRootBudgetWaitChildStepGaps } from "./canonical-root-budget-wait-step-gap.js"

const scope = { sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const childOnly = { stepCount: "1", ordinalCount: "1", onlyChildSteps: true }

function client(result: Record<string, unknown> = childOnly) {
  const calls: { sql: string; values: readonly unknown[] }[] = []
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values })
    return { rows: [result] }
  })
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, calls, query }
}

describe("canonical Root budget Wait Child Step ordinal gap", () => {
  it("requires safe, unique, strictly increasing Root Step identities", () => {
    expect(hasCanonicalRootBudgetWaitRootStepOrder([
      { id: "root-1", attempt: 2, ordinal: 5 }, { id: "root-2", attempt: 1, ordinal: 7 },
    ])).toBe(true)
    expect(hasCanonicalRootBudgetWaitRootStepOrder([{ id: "root-1", attempt: 1, ordinal: 5 }, { id: "root-2", attempt: 1, ordinal: 5 }])).toBe(false)
    expect(hasCanonicalRootBudgetWaitRootStepOrder([{ id: "root-1", attempt: 1, ordinal: Number.MAX_SAFE_INTEGER + 1 }])).toBe(false)
  })

  it("rebinds the persisted Root Step pair to the exact input scope and ordinals", () => {
    const previous = { id: "root-step-1", ...scope, taskId: scope.rootTaskId, ordinal: 5, attempt: 1 }
    const wait = { id: "root-step-2", ...scope, taskId: scope.rootTaskId, ordinal: 7, attempt: 1 }
    const base = { previous, wait, expectedPrevious: previous, expectedWait: wait, ...scope }
    expect(matchesCanonicalRootBudgetWaitRootStepReadback(base)).toBe(true)
    expect(matchesCanonicalRootBudgetWaitRootStepReadback({ ...base, previous: { ...previous, sessionId: "other" } })).toBe(false)
    expect(matchesCanonicalRootBudgetWaitRootStepReadback({ ...base, wait: { ...wait, turnId: "other" } })).toBe(false)
    expect(matchesCanonicalRootBudgetWaitRootStepReadback({ ...base, previous: { ...previous, taskId: "other" } })).toBe(false)
    expect(matchesCanonicalRootBudgetWaitRootStepReadback({ ...base, wait: { ...wait, ordinal: 8 } })).toBe(false)
    expect(matchesCanonicalRootBudgetWaitRootStepReadback({ ...base, wait: { ...wait, attempt: 2 } })).toBe(false)
  })

  it("accepts adjacent Root Steps without an extra query", async () => {
    const db = client()
    await expect(provesCanonicalRootBudgetWaitChildStepGaps({ client: db.client, ...scope, ordinals: [5, 6], stepLimit: 32 })).resolves.toBe(true)
    expect(db.query).not.toHaveBeenCalled()
  })

  it("accepts exactly one persisted Child Step in the scoped Turn and Root gap", async () => {
    const db = client()
    await expect(provesCanonicalRootBudgetWaitChildStepGaps({ client: db.client, ...scope, ordinals: [5, 7], stepLimit: 32 })).resolves.toBe(true)
    expect(db.calls).toHaveLength(1)
    expect(db.calls[0]?.values).toEqual([scope.sessionId, scope.turnId, 5, 7, scope.rootTaskId])
    expect(db.calls[0]?.sql).toContain('LEFT JOIN "sub_agent_tasks" AS child')
    expect(db.calls[0]?.sql).toContain('child."sessionId" = step."sessionId" AND child."turnId" = step."turnId"')
    expect(db.calls[0]?.sql.replace(/\s+/g, " ")).toContain('child."id" <> $5 AND child."rootTaskId" = $5 AND child."parentTaskId" IS NOT NULL')
    expect(db.calls[0]?.sql).toContain('COUNT(DISTINCT step."ordinal")')
  })

  it.each([
    { stepCount: "0", ordinalCount: "0", onlyChildSteps: false },
    { stepCount: "2", ordinalCount: "1", onlyChildSteps: true },
    { stepCount: "1", ordinalCount: "1", onlyChildSteps: false },
  ])("rejects missing, duplicate, or foreign/Root rows in an ordinal gap", async proof => {
    const db = client(proof)
    await expect(provesCanonicalRootBudgetWaitChildStepGaps({ client: db.client, ...scope, ordinals: [5, 7], stepLimit: 32 })).resolves.toBe(false)
  })

  it.each([
    { ordinals: [-1, 2], stepLimit: 32 },
    { ordinals: [1, 1], stepLimit: 32 },
    { ordinals: [1, Number.MAX_SAFE_INTEGER + 1], stepLimit: 32 },
    { ordinals: [1, 4], stepLimit: 1 },
    { ordinals: [1, 4], stepLimit: Number.NaN },
  ])("rejects invalid bounds before querying", async bounds => {
    const db = client()
    await expect(provesCanonicalRootBudgetWaitChildStepGaps({ client: db.client, ...scope, ...bounds })).resolves.toBe(false)
    expect(db.query).not.toHaveBeenCalled()
  })
})
