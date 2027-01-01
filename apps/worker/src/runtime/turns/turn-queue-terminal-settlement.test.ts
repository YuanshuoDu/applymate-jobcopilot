import { describe, expect, it, vi } from "vitest"

import { writeTerminalTurnDlqWithClient, type TerminalTurnDlqEvent } from "./turn-queue-terminal-settlement.js"
import type { TurnLease } from "./lease.js"

const lease: TurnLease = {
  turnId: "turn-1", sessionId: "session-1", ownerId: "owner-1", userId: "user-1", leaseVersion: 4,
  leaseStartedAt: new Date("2026-10-20T12:00:00Z"), leaseExpiresAt: new Date("2026-10-20T12:01:00Z"),
}
const event: TerminalTurnDlqEvent = {
  turnId: lease.turnId, sessionId: lease.sessionId, ownerId: lease.ownerId, attemptsMade: 5,
  reason_code: "max_retries_exhausted", error_code: "turn_execution_error",
}

function client(options: { existing?: { aggregateId: string; payloadMatches: boolean } } = {}) {
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  let inserted = options.existing === undefined
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.startsWith('INSERT INTO "agent_outbox"')) {
      if (options.existing) return { rows: [], rowCount: 0 }
      inserted = true
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('SELECT "id","topic","aggregateId"')) {
      return inserted ? { rows: [{ id: "dlq-1", topic: values?.[1], aggregateId: options.existing?.aggregateId ?? values?.[2],
        idempotencyKey: values?.[0], payloadMatches: options.existing?.payloadMatches ?? true }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    return { rows: [], rowCount: 1 }
  })
  return { client: { query } as never, calls, query }
}

describe("same-transaction terminal DLQ receipt", () => {
  it("uses the owner Session aggregate and confirms the complete stable-key receipt on the same client", async () => {
    const fake = client()
    await writeTerminalTurnDlqWithClient(fake.client, lease, event)
    const insert = fake.calls.find(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))
    expect(insert?.values?.slice(1, 4)).toEqual(["agent.turn.dlq", lease.sessionId, "turn-dlq:turn-1:5:max_retries_exhausted"])
    expect(JSON.parse(String(insert?.values?.[4]))).toEqual(event)
    expect(fake.calls.map(call => call.sql)).not.toContain("BEGIN")
    expect(fake.calls.map(call => call.sql)).not.toContain("COMMIT")
    expect(fake.query).toHaveBeenCalledTimes(2)
    expect(Object.keys(JSON.parse(String(insert?.values?.[4]))).sort()).toEqual([
      "attemptsMade", "error_code", "ownerId", "reason_code", "sessionId", "turnId",
    ])
    const read = fake.calls.find(call => call.sql.startsWith('SELECT "id","topic","aggregateId"'))
    expect(read?.sql).toContain('WHERE "idempotencyKey"=$1 AND "topic"=$2 AND "aggregateId"=$3')
    expect(read?.sql).toContain('("payload"=$4::jsonb)')
    expect(read?.values).toEqual(["turn-dlq:turn-1:5:max_retries_exhausted", "agent.turn.dlq", lease.sessionId, JSON.stringify(event)])
  })

  it("accepts only the bounded resume-fence code actually emitted for an exhausted retry", async () => {
    const safeCodeEvent = { ...event, error_code: "cognitive_agenda_resume_fence_invalid" }
    const fake = client()
    await writeTerminalTurnDlqWithClient(fake.client, lease, safeCodeEvent)
    expect(JSON.parse(String(fake.calls[0]?.values?.[4]))).toEqual(safeCodeEvent)

    const forgedCode = client()
    await expect(writeTerminalTurnDlqWithClient(forgedCode.client, lease, { ...event, error_code: "arbitrary_error" }))
      .rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(forgedCode.query).not.toHaveBeenCalled()
  })

  it("rejects extra fields and toJSON hooks before persistence", async () => {
    const extra = client()
    const privateEvent = { ...event, privateDetail: "not allowed" }
    await expect(writeTerminalTurnDlqWithClient(extra.client, lease, privateEvent))
      .rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(extra.query).not.toHaveBeenCalled()

    const toJSON = vi.fn(() => ({ leaked: "not allowed" }))
    const hooked = client()
    await expect(writeTerminalTurnDlqWithClient(hooked.client, lease, Object.assign({}, event, { toJSON })))
      .rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(toJSON).not.toHaveBeenCalled()
    expect(hooked.query).not.toHaveBeenCalled()
  })

  it("rejects an old Turn aggregate collision instead of treating it as the Session receipt", async () => {
    const fake = client({ existing: { aggregateId: lease.turnId, payloadMatches: true } })
    await expect(writeTerminalTurnDlqWithClient(fake.client, lease, event)).rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(fake.calls).toHaveLength(2)
  })

  it("rejects a same-key row with changed payload and an event from another lease", async () => {
    const conflict = client({ existing: { aggregateId: lease.sessionId, payloadMatches: false } })
    await expect(writeTerminalTurnDlqWithClient(conflict.client, lease, event)).rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    const foreign = client()
    await expect(writeTerminalTurnDlqWithClient(foreign.client, lease, { ...event, ownerId: "other-owner" }))
      .rejects.toMatchObject({ name: "TurnTerminalDlqConflict" })
    expect(foreign.query).not.toHaveBeenCalled()
  })
})
