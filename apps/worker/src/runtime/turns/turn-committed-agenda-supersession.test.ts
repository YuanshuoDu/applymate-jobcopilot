import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { committedAgendaRetirement, readCommittedAgendaRetirement, retireCommittedAgendaStep } from "./turn-committed-agenda-supersession.js"
import { readBoundAgendaSteer } from "./turn-pre-agenda-resume.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

const owner = { kind: "turn" as const, userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root",
  taskId: "root", ownerId: "lease-owner", leaseVersion: 3, leaseExpiresAt: new Date("2026-09-10T00:01:00Z") }
const step = { id: "step-b", ordinal: 1, cursor: 9n, inputIds: ["old-steer"] }
const agenda = { eventId: "agenda-b", startEventId: "start-b", sequence: 10n, receiptJson: "{}" }
const row = { id: "steer-11", userId: owner.userId, sessionId: owner.sessionId, targetTurnId: owner.turnId, delivery: "steer",
  status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: null, acceptedSequence: "11", clientMessageId: "steer-command",
  acceptedEventId: "input-accepted", acceptedItemId: "input-message", acceptedUserMessage: true, liveConsumption: false,
  acceptedPayload: { clientMessageId: "steer-command", delivery: "steer", disposition: "steered", inputId: "steer-11", source: "user" } }
const steer = { id: row.id, eventId: row.acceptedEventId, itemId: row.acceptedItemId, sequence: 11n }

function fakeRows(rows: readonly unknown[]) {
  const query = vi.fn(async (_sql: string, _args?: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("exact committed agenda supersession", () => {
  it("binds the later input, accepted event and user message through the common owned relation", async () => {
    const { client, query } = fakeRows([row])
    await expect(readBoundAgendaSteer(client, owner, step.cursor)).resolves.toEqual(steer)
    expect(query.mock.calls[0]?.[0]).toContain('input."targetTurnId" = $2 AND input."userId" = $3')
    expect(query.mock.calls[0]?.[0]).toContain('message."content"->\'parts\' = input."content"')
    expect(query.mock.calls[0]?.[0]).toContain('input."delivery" = \'steer\' AND input."acceptedSequence" > $4')
    expect(query.mock.calls[0]?.[1]).toEqual([owner.sessionId, owner.turnId, owner.userId, "9", null])
  })

  it.each([
    { ...row, acceptedUserMessage: false },
    { ...row, userId: "another-user" },
    { ...row, acceptedItemId: null },
    { ...row, acceptedPayload: { ...row.acceptedPayload, disposition: "interrupted" } },
    { ...row, status: "consumed", consumedByStepId: "older-step" },
    { ...row, cancelledAt: "2026-10-10" },
  ])("returns a conflict for a detached or non-pending nomination", async candidate => {
    await expect(readBoundAgendaSteer(fakeRows([candidate]).client, owner, step.cursor)).resolves.toBe("conflict")
  })

  it("allows replay only through the exact accepted event and known successor consumption", async () => {
    const consumer = { id: "step-c", ordinal: 3, cursor: 11n, inputIds: [row.id] }
    const consumed = { ...row, status: "consumed", consumedByStepId: consumer.id, liveConsumption: true }
    const { client, query } = fakeRows([consumed])
    const replay = { eventId: steer.eventId, closedBefore: 12n, successor: consumer }
    await expect(readBoundAgendaSteer(client, owner, step.cursor, replay)).resolves.toEqual(steer)
    expect(query.mock.calls[0]?.[1]).toEqual([owner.sessionId, owner.turnId, owner.userId, "9", steer.eventId])
    await expect(readBoundAgendaSteer(client, owner, step.cursor, { ...replay, closedBefore: 11n })).resolves.toBe("conflict")
    await expect(readBoundAgendaSteer(client, owner, step.cursor, { ...replay, successor: undefined })).resolves.toBe("conflict")
  })

  it("closes only the owned Step and writes a bounded causal event", async () => {
    const { client, query } = fakeRows([{ id: step.id }])
    const append = vi.fn(async (input: TurnEngineEventInput) => ({ id: input.id }))
    const retired = await retireCommittedAgendaStep(client, { owner, step, agenda, steer, append })
    expect(query.mock.calls[0]?.[0]).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(query.mock.calls[0]?.[0]).toContain('root."interruptRequestedAt" IS NULL')
    expect(query.mock.calls[0]?.[1]?.slice(0, 7)).toEqual([step.id, owner.sessionId, owner.turnId, owner.rootTaskId, 1, "9", '["old-steer"]'])
    expect(append).toHaveBeenCalledExactlyOnceWith({ owner, id: retired.eventId, type: "step.completed", itemId: null, correlationId: step.id,
      causationId: steer.eventId, idempotencyKey: "turn:turn:event:step-agenda-superseded:step-b",
      payload: { stepId: step.id, taskId: owner.rootTaskId, status: "interrupted", errorCode: "agenda_superseded_by_steer" } })
    expect(readCommittedAgendaRetirement(committedAgendaRetirement(retired))).toEqual(retired)
    expect(readCommittedAgendaRetirement(new Error("agenda_superseded_by_steer"))).toBeUndefined()
    append.mockClear()
    await expect(retireCommittedAgendaStep(fakeRows([]).client, { owner, step, agenda, steer, append })).rejects.toThrow("agenda_supersession_fenced")
    expect(append).not.toHaveBeenCalled()
  })
})
