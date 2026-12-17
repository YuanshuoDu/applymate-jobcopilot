import { describe, expect, it, vi } from "vitest"
import {
  createSettledFillWakeupOptions, selectSettledFillWakeHints,
  type SettledFillWakeHint,
} from "./settled-fill-hold.js"
import { isPotentialReviewedSubmitWake, isReviewedSubmitWakeCandidate, parseWakeup } from "./types.js"
import type pg from "pg"

function scopedPool(rowsByOwner: Record<string, SettledFillWakeHint[]>) {
  const calls: Array<{ sql: string; params?: unknown[]; owner?: string }> = []
  let owner: string | undefined
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params, owner })
      if (sql === "BEGIN") owner = undefined
      if (sql.includes("set_config")) owner = String(params?.[1])
      if (sql.includes('FROM "agent_outbox" AS wake') && sql.includes('JOIN "agent_sessions" AS session')) {
        const all = (rowsByOwner[String(params?.[0])] ?? []).map((row, index) => ({
          ...row, createdAt: row.createdAt ?? new Date(Date.UTC(2026, 0, index + 1)), nominatedOwnerUserId: owner,
        }))
        const cursorDate = params?.[2] ? Date.parse(String(params[2])) : null
        const cursorId = String(params?.[3] ?? "")
        const millis = (value: Date | string | undefined) => value instanceof Date ? value.getTime() : Date.parse(String(value))
        const pending = all.filter(row => cursorDate === null || millis(row.createdAt) > cursorDate
          || (millis(row.createdAt) === cursorDate && row.id > cursorId))
        const selected = pending.slice(0, Number(params?.[4]))
        return { rows: selected, rowCount: selected.length }
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") owner = undefined
      return { rows: [], rowCount: 0 }
    }),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool
  return { pool, client, calls }
}

describe("settled reviewed-Fill wake scope", () => {
  it("requires a nonempty unique owner nomination bound to the exact pool", async () => {
    const first = scopedPool({})
    const other = scopedPool({})
    expect(() => createSettledFillWakeupOptions(first.pool, [])).toThrow("owner_scope_invalid")
    expect(() => createSettledFillWakeupOptions(first.pool, ["u1", "u1"])).toThrow("owner_scope_invalid")
    expect(() => createSettledFillWakeupOptions(first.pool, [" "])).toThrow("owner_scope_invalid")
    const options = createSettledFillWakeupOptions(first.pool, ["u1"])
    await expect(selectSettledFillWakeHints(other.pool, options, 2)).rejects.toThrow("owner_scope_unavailable")
    await expect(selectSettledFillWakeHints(first.pool, { settledFillWakeHold: options.settledFillWakeHold }, 2))
      .rejects.toThrow("owner_scope_unavailable")
    expect(first.calls).toEqual([])
  })

  it("sets tenant RLS context before owner-joined discovery and rotates owners fairly", async () => {
    const fixture = scopedPool({
      user_a: [
        { id: "a1", aggregateId: "session_a", payload: {} },
        { id: "a2", aggregateId: "session_a", payload: {} },
      ],
      user_b: [
        { id: "b1", aggregateId: "session_b", payload: {} },
        { id: "b2", aggregateId: "session_b", payload: {} },
      ],
    })
    const options = createSettledFillWakeupOptions(fixture.pool, ["user_a", "user_b"])

    const first = await selectSettledFillWakeHints(fixture.pool, options, 2)
    const second = await selectSettledFillWakeHints(fixture.pool, options, 2)
    const wrapped = await selectSettledFillWakeHints(fixture.pool, options, 2)
    expect(first.map(row => row.id)).toEqual(["a1", "b1"])
    expect(second.map(row => row.id)).toEqual(["b2", "a2"])
    expect(wrapped.map(row => row.id)).toEqual(["a1", "b1"])
    const discoveries = fixture.calls.filter(call => call.sql.includes('FROM "agent_outbox" AS wake'))
    expect(discoveries).toHaveLength(8)
    expect(discoveries.every(call => call.sql.includes('JOIN "agent_sessions" AS session')
      && call.sql.includes('session."userId"=$1') && call.sql.includes('(wake."createdAt",wake."id")>($3::timestamp,$4::text)')
      && call.sql.includes('wake."createdAt"::text AS "createdAt"')
      && !call.sql.includes("FOR UPDATE"))).toBe(true)
    for (const call of discoveries) {
      const prior = fixture.calls[fixture.calls.indexOf(call) - 1]
      expect(prior?.sql).toContain("set_config")
      expect(prior?.params).toEqual(["app.user_id", call.params?.[0]])
      expect(call.owner).toBe(call.params?.[0])
    }
    expect(first.every(row => ["user_a", "user_b"].includes(String(row.nominatedOwnerUserId)))).toBe(true)
  })

  it("separates exact submit candidates from ordinary, review, and rejected wakes", () => {
    const approved = { type: "turn.wakeup", eventId: "e", sessionId: "s", turnId: "t", itemId: "i",
      payload: { waitKind: "approval", waitId: "application-fill:app:t", toolCallId: "application-submit:app",
        status: "approved", nextTurnRevision: 7, itemId: "i" } }
    const parsed = parseWakeup(approved)
    expect(parsed && isReviewedSubmitWakeCandidate(parsed)).toBe(true)
    expect(isPotentialReviewedSubmitWake(approved)).toBe(true)
    expect(isPotentialReviewedSubmitWake({ ...approved, payload: { ...approved.payload, status: "rejected" } })).toBe(false)
    expect(isPotentialReviewedSubmitWake({ ...approved, payload: { ...approved.payload, waitId: "review_application:t",
      toolCallId: "review_application:t" } })).toBe(false)
    expect(isPotentialReviewedSubmitWake({ ...approved, payload: { waitKind: "question", status: "answered", waitId: "q1" } })).toBe(false)
  })
})
