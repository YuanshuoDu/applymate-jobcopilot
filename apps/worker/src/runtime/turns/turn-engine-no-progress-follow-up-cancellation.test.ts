import { describe, expect, it, vi } from "vitest"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import type { TurnEnginePool, TurnEngineQueryClient } from "./turn-engine-owner-sql.js"
import { cancelNoProgressFollowUps } from "./turn-engine-no-progress-follow-up-cancellation.js"

const owner: Extract<ExecutionOwnerFence, { kind: "turn" }> = {
  kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-10-20T12:05:00Z"),
}
const now = new Date("2026-10-20T12:00:00Z")
const source = { inputId: "input-1", acceptedEventId: "accepted-event-1", acceptedItemId: "message-item-1" }

function fixture(ids: readonly string[] = [source.inputId], rows: readonly Record<string, unknown>[] = [source],
  existingRows: readonly Record<string, unknown>[] = [], options: { failSourceQuery?: boolean; failAppend?: boolean } = {}) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const client = { query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
    calls.push({ sql, values })
    if (sql.includes('UPDATE "agent_inputs"')) return { rows: ids.map(id => ({ id })), rowCount: ids.length }
    if (sql.includes('FROM "agent_inputs" AS input')) {
      if (options.failSourceQuery) throw new Error("database unavailable")
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM "agent_events"')) return { rows: existingRows, rowCount: existingRows.length }
    throw new Error("unexpected query")
  }), release: vi.fn() } as unknown as TurnEngineQueryClient
  const pool = { connect: vi.fn() } as unknown as TurnEnginePool
  let persisted = 0
  const appendEvents = vi.fn(async (_pool: TurnEnginePool, inputs: readonly TurnEngineEventInput[]) => {
    if (options.failAppend) throw new Error("outbox unavailable")
    return inputs.map(() => ({ id: `persisted-${++persisted}` }))
  })
  return { calls, client, pool, appendEvents }
}

describe("cancelNoProgressFollowUps", () => {
  it("writes one text-free, accepted-event-bound receipt per exact cancelled input", async () => {
    const second = { inputId: "input-2", acceptedEventId: "accepted-event-2", acceptedItemId: "message-item-2" }
    const fake = fixture([source.inputId, second.inputId], [source, second])
    const events = await cancelNoProgressFollowUps({ ...fake, owner, now, appendEvents: fake.appendEvents })

    expect(fake.calls[0]?.values).toEqual([owner.sessionId, owner.userId, owner.turnId, now])
    expect(fake.calls[0]?.sql).toContain(`"status" IN ('accepted','queued','consumed')`)
    expect(fake.calls[0]?.sql).toContain(`"cancelledAt" IS NULL`)
    expect(fake.calls[1]?.values).toEqual([[source.inputId, second.inputId], owner.sessionId, owner.userId, owner.turnId, now])
    for (const fragment of ['input."sessionId"=$2', 'input."userId"=$3', 'input."targetTurnId"=$4',
      'accepted."sequence"=input."acceptedSequence"', 'accepted."actor"=\'user\'', 'accepted."taskId" IS NULL',
      'accepted."payload"->>\'inputId\'=input."id"', 'accepted."payload"->>\'clientMessageId\'=input."clientMessageId"',
      'message."id"=accepted."itemId"', 'message."type"=\'user_message\'', 'ORDER BY input."acceptedSequence", input."id"']) {
      expect(fake.calls[1]?.sql).toContain(fragment)
    }
    expect(fake.appendEvents).toHaveBeenCalledTimes(2)
    expect(fake.appendEvents.mock.calls.map(call => call[1].length)).toEqual([1, 1])
    expect(events).toMatchObject([
      { id: "persisted-1", type: "input.cancelled", itemId: null, correlationId: owner.turnId,
        causationId: source.acceptedEventId, payload: { delivery: "follow_up", reasonCode: "no_progress" } },
      { id: "persisted-2", type: "input.cancelled", itemId: null, correlationId: owner.turnId,
        causationId: second.acceptedEventId, payload: { delivery: "follow_up", reasonCode: "no_progress" } },
    ])
    const written = fake.appendEvents.mock.calls.flatMap(call => call[1])
    expect(written.every(event => event.owner === owner && event.itemId === null && event.type === "input.cancelled")).toBe(true)
    expect(written[0]?.id).toMatch(/^agent-input-cancelled:[a-f0-9]{64}$/)
    expect(written[0]?.idempotencyKey).toMatch(/^agent-input-cancelled:v1:[a-f0-9]{64}$/)
    expect(JSON.stringify({ written, events })).not.toContain("message-item")
    expect(JSON.stringify({ written, events })).not.toContain("client message text")
  })

  it.each([{ rows: [] }, { rows: [{ ...source, inputId: "other-input" }] }, { rows: [source, source] }])
  ("skips a receipt when the accepted source is missing, mismatched, or ambiguous", async ({ rows }) => {
    const fake = fixture([source.inputId], rows)
    await expect(cancelNoProgressFollowUps({ ...fake, owner, now, appendEvents: fake.appendEvents })).resolves.toEqual([])
    expect(fake.appendEvents).not.toHaveBeenCalled()
  })

  it("does not read accepted receipts when no input was transitioned", async () => {
    const fake = fixture([], [])
    await expect(cancelNoProgressFollowUps({ ...fake, owner, now, appendEvents: fake.appendEvents })).resolves.toEqual([])
    expect(fake.calls).toHaveLength(1)
    expect(fake.appendEvents).not.toHaveBeenCalled()
  })

  it("replays only the full deterministic event envelope for an idempotency-key hit", async () => {
    const first = fixture()
    const emitted = await cancelNoProgressFollowUps({ ...first, owner, now, appendEvents: first.appendEvents })
    const input = first.appendEvents.mock.calls[0]![1][0]!
    const existing = { id: input.id, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId: null,
      type: input.type, actor: "orchestrator", correlationId: input.correlationId, causationId: input.causationId, payload: input.payload }
    const replay = fixture([source.inputId], [source], [existing])
    const replayed = await cancelNoProgressFollowUps({ ...replay, owner, now, appendEvents: replay.appendEvents })
    expect(replayed[0]?.causationId).toBe(emitted[0]?.causationId)
    expect(replay.appendEvents).toHaveBeenCalledTimes(1)

    const conflictingEnvelope = fixture([source.inputId], [source], [{ ...existing, id: "different-event-id" }])
    await expect(cancelNoProgressFollowUps({ ...conflictingEnvelope, owner, now, appendEvents: conflictingEnvelope.appendEvents }))
      .rejects.toThrow("no-progress follow-up cancellation idempotency conflict")
    expect(conflictingEnvelope.appendEvents).not.toHaveBeenCalled()

    const duplicateEnvelope = fixture([source.inputId], [source], [existing, existing])
    await expect(cancelNoProgressFollowUps({ ...duplicateEnvelope, owner, now, appendEvents: duplicateEnvelope.appendEvents }))
      .rejects.toThrow("no-progress follow-up cancellation idempotency conflict")
    expect(duplicateEnvelope.appendEvents).not.toHaveBeenCalled()
  })

  it.each([{ failSourceQuery: true }, { failAppend: true }])("does not swallow receipt infrastructure failure: $failSourceQuery/$failAppend", async options => {
    const fake = fixture([source.inputId], [source], [], options)
    await expect(cancelNoProgressFollowUps({ ...fake, owner, now, appendEvents: fake.appendEvents }))
      .rejects.toThrow(options.failSourceQuery ? "database unavailable" : "outbox unavailable")
  })
})
