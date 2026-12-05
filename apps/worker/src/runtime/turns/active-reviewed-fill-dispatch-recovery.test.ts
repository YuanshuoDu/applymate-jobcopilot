import { describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT } from "../../db/active-reviewed-fill-submit-generation.js"
import { hasActiveReviewedFillSubmitGenerationCapture } from "./active-reviewed-fill-dispatch-recovery.js"

const owner = { userId: "user-a", sessionId: "session-a", turnId: "turn-a" }

describe("active reviewed Fill captured-origin routing", () => {
  it("recognizes only an event attached to the exact owned Fill Turn", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("current_setting")) return { rows: [{ value: "previous-user" }] }
      if (sql.includes("set_config")) return { rows: [] }
      return { rows: [{ found: true }] }
    })
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, owner)).resolves.toBe(true)

    expect(query).toHaveBeenCalledTimes(4)
    expect(query.mock.calls[1]?.[1]).toEqual([owner.userId])
    expect(query.mock.calls[3]?.[1]).toEqual(["previous-user"])
    expect(query.mock.calls[2]?.[1]).toEqual([owner.turnId, owner.sessionId, owner.userId, ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT])
    const sql = String(query.mock.calls[2]?.[0])
    expect(sql).toContain('app."fillTurnId"=$1')
    expect(sql).toContain('app."fillTurnSessionId"=$2')
    expect(sql).toContain('app."fillTurnUserId"=$3')
    expect(sql).toContain('event."taskId"=app."id"')
    expect(sql).not.toContain('"data"')
    expect(sql).not.toContain('"body"')
  })

  it("treats a missing marker as no capture and malformed scope as unavailable", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("current_setting")) return { rows: [{ value: null }] }
      if (sql.includes("set_config")) return { rows: [] }
      return { rows: [{ found: false }] }
    })
    const client = { query } as unknown as Pick<PoolClient, "query">
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, owner)).resolves.toBe(false)
    const calls = query.mock.calls.length
    await expect(hasActiveReviewedFillSubmitGenerationCapture(client, { ...owner, userId: " user-a" })).resolves.toBe(false)
    expect(query).toHaveBeenCalledTimes(calls)
  })
})
