import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { commitAgendaRetirement, committedAgendaRetirement, readCommittedAgendaRetirement, readStoredAgendaPredecessor, retireCommittedAgendaStep } from "./turn-committed-agenda-supersession.js"
import * as preAgenda from "./turn-committed-agenda-resume.js"
import { readBoundAgendaSteer } from "./turn-pre-agenda-resume.js"
import * as retirementReadback from "./turn-committed-agenda-retirement-readback.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"
import { buildCognitiveAgendaReceipt, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { canonicalJson } from "@jobcopilot/shared"

const owner = { kind: "turn" as const, userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root",
  taskId: "root", ownerId: "lease-owner", leaseVersion: 3, leaseExpiresAt: new Date("2026-09-10T00:01:00Z") }
const step = { id: "step-b", ordinal: 1, cursor: 9n, inputIds: ["old-steer"] }
const context = { schemaVersion: "agent-harness.v2" as const, sessionId: owner.sessionId, turnId: owner.turnId,
  stepId: step.id, inputThroughSequence: step.cursor, consumedInputIds: step.inputIds, blocks: [], canonicalJson: "{}" }
const receipt = buildCognitiveAgendaReceipt({ sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  stepId: step.id, inputThroughSequence: step.cursor, consumedInputIds: step.inputIds, agenda: buildCognitiveActionAgenda(context) })!
const agenda = { eventId: "agenda-b", startEventId: "start-b", sequence: 10n, receiptJson: canonicalJson(receipt) }
const agendaRow = { id: agenda.eventId, userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId,
  actor: "orchestrator", itemId: null, correlationId: step.id, causationId: agenda.startEventId, sequence: "10", type: "cognitive.agenda",
  idempotencyKey: `turn:${owner.turnId}:event:${cognitiveAgendaReceiptIdempotencyKey(step.id)}`, payload: receipt }
const startRow = { ...agendaRow, id: agenda.startEventId, type: "step.started", sequence: "8",
  idempotencyKey: `turn:${owner.turnId}:event:step-started:${step.id}`, payload: { stepId: step.id, ordinal: step.ordinal, taskId: owner.rootTaskId },
  modelProfileSnapshot: { provider: "fixture", model: "fixture" } }
const row = { id: "steer-11", userId: owner.userId, sessionId: owner.sessionId, targetTurnId: owner.turnId, delivery: "steer",
  status: "accepted", consumedByStepId: null, consumedAt: null, cancelledAt: null, acceptedSequence: "11", clientMessageId: "steer-command",
  acceptedEventId: "input-accepted", acceptedItemId: "input-message", acceptedUserMessage: true, liveConsumption: false,
  acceptedPayload: { clientMessageId: "steer-command", delivery: "steer", disposition: "steered", inputId: "steer-11", source: "user" } }
const steer = { id: row.id, eventId: row.acceptedEventId, itemId: row.acceptedItemId, sequence: 11n }

function fakeRows(rows: readonly unknown[]) {
  const query = vi.fn(async (_sql: string, _args?: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

function retirementClient(options: { agendaRows?: readonly unknown[]; steerRows?: readonly unknown[]; startRows?: readonly unknown[]; updateRows?: readonly unknown[] } = {}) {
  const query = vi.fn(async (sql: string, _args?: readonly unknown[]) => ({ rows:
    sql.includes('FROM "agent_events" AS event JOIN "agent_sessions"') ? options.agendaRows ?? [agendaRow]
      : sql.includes('FROM "agent_inputs" AS input') ? options.steerRows ?? [row]
        : sql.includes('FROM "agent_steps" AS step JOIN "agent_events" AS started') ? options.startRows ?? [startRow]
          : sql.includes('UPDATE "agent_steps"') ? options.updateRows ?? [{ id: step.id }] : [] }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("exact committed agenda supersession", () => {
  it.each(["COMMIT", "ROLLBACK", "unknown", "throw"] as const)("exposes a retirement only after %s", async tag => {
    const proof = {} as preAgenda.PreAgendaStepResume, base = retirementClient()
    const query = vi.fn(async (sql: string, args?: readonly unknown[]) => {
      if (sql === "COMMIT") {
        if (tag === "throw") throw new Error("lost commit acknowledgement")
        return { rows: [], command: tag === "unknown" ? undefined : tag }
      }
      if (sql === "BEGIN") return { rows: [], command: "BEGIN" }
      if (sql === "ROLLBACK") return { rows: [], command: "ROLLBACK" }
      if (sql.includes("set_config")) return { rows: [] }
      return base.query(sql, args)
    })
    const client = { query, release: vi.fn() }, pool = { connect: async () => client } as unknown as Pick<pg.Pool, "connect">
    const resolve = vi.spyOn(preAgenda, "resolveCommittedAgendaRetirement").mockResolvedValueOnce({ step, agenda, steer }).mockResolvedValue(null)
    const revoke = vi.spyOn(preAgenda, "revokeCommittedAgendaProof").mockImplementation(() => undefined)
    const readback = vi.spyOn(retirementReadback, "readCommittedAgendaRetirementAfterLostAck")
      .mockImplementation(async () => {
        expect(client.release).toHaveBeenCalledOnce()
        expect(revoke).not.toHaveBeenCalled()
        return tag === "throw" ? { stepId: step.id, eventId: "retirement-event", agendaEventId: agenda.eventId } : undefined
      })
    const append = vi.fn(async (_client: Pick<pg.PoolClient, "query">, input: TurnEngineEventInput) => ({ id: input.id }))
    try {
      if (tag === "COMMIT") {
        const committed = await commitAgendaRetirement(pool, owner, proof, append)
        expect(readCommittedAgendaRetirement(committed)).toMatchObject({ stepId: step.id, agendaEventId: agenda.eventId })
        expect(append).toHaveBeenCalledWith(client, expect.anything())
        expect(await commitAgendaRetirement(pool, owner, proof, append)).toBeUndefined()
        expect(append).toHaveBeenCalledTimes(1)
      } else if (tag === "throw") {
        const committed = await commitAgendaRetirement(pool, owner, proof, append)
        expect(readCommittedAgendaRetirement(committed)).toMatchObject({ stepId: step.id, agendaEventId: agenda.eventId })
        expect(client.release).toHaveBeenCalledWith(expect.any(Error))
        expect(readback).toHaveBeenCalledOnce()
        expect(append).toHaveBeenCalledOnce()
        expect(revoke).toHaveBeenCalledOnce()
      } else {
        await expect(commitAgendaRetirement(pool, owner, proof, append)).rejects.toThrow()
        expect(client.release).toHaveBeenCalledWith(expect.any(Error))
        expect(readback).toHaveBeenCalledOnce()
      }
      expect(resolve).toHaveBeenCalledWith(client, proof, owner)
      if (tag !== "throw") expect(revoke).toHaveBeenCalledTimes(tag === "COMMIT" ? 1 : 0)
    } finally { resolve.mockRestore(); revoke.mockRestore(); readback.mockRestore() }
  })
  it("rejects a conflicting predecessor event from another task in the same Turn", async () => {
    const closed = { ...agendaRow, id: "closed", type: "step.completed", sequence: "12",
      idempotencyKey: `turn:${owner.turnId}:event:step-completed:${step.id}`,
      payload: { stepId: step.id, taskId: owner.rootTaskId, status: "completed" } }
    const conflicting = { ...closed, id: "conflicting", taskId: "another-task", sequence: "13" }
    const stepRow = { ...step, taskId: owner.rootTaskId, attempt: 1, inputThroughSequence: "9", consumedInputIds: step.inputIds,
      status: "completed", errorCode: null }
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_steps" WHERE') ? [stepRow] : [agendaRow, closed, conflicting] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(readStoredAgendaPredecessor(client, owner, step.id)).resolves.toBeNull()
    expect(query.mock.calls[1]?.[0]).not.toMatch(/event\."taskId"\s+(?:IS|=)/)
    expect(query.mock.calls[1]?.[0]).toContain(`event."payload"->'payload'->>'stepId' = $3`)
  })

  it("accepts a waiting predecessor only with its exact consumed ready Root wait", async () => {
    const deadlineAt = new Date("2026-12-01T00:00:30.000Z")
    const waitingStep = { ...step, taskId: owner.rootTaskId, attempt: 1, inputThroughSequence: "9", consumedInputIds: step.inputIds,
      status: "waiting_for_tool", errorCode: null, finishReason: "tool_calls", inputTokens: 17, outputTokens: 4, estimatedCostUsd: 0 }
    const close = { ...agendaRow, id: "wait-close", type: "step.completed", sequence: "12",
      idempotencyKey: `turn:${owner.turnId}:event:step-completed:${step.id}`,
      payload: { stepId: step.id, taskId: owner.rootTaskId, status: "waiting_for_dependency", toolCallCount: 1 } }
    const wait = {
      id: "wait-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, parentTaskId: owner.rootTaskId,
      stepId: step.id, idempotencyKey: "root-wait-call", targetTaskIds: ["scout-a"], mode: "all", status: "ready",
      createdAt: new Date("2026-12-01T00:00:00.000Z"), deadlineAt,
      matchedTaskIds: ["scout-a"], result: { request: { targetTaskIds: ["scout-a"], mode: "all", timeoutMs: 30_000 }, outcome: {
        waitId: "wait-1", status: "ready", targetTaskIds: ["scout-a"], matchedTaskIds: ["scout-a"],
        tasks: [{ taskId: "scout-a", status: "completed", role: "scout", result: null, failureReason: null }],
      } }, suspendedAt: new Date("2026-12-01T00:00:00.000Z"), resolvedAt: new Date("2026-12-01T00:00:10.000Z"),
      consumedAt: new Date("2026-12-01T00:00:11.000Z"),
    }
    const load = async (waitRows: readonly unknown[], closeEvent = close) => {
      const query = vi.fn(async (sql: string, _values?: unknown[]) => ({ rows: sql.includes('FROM "agent_steps" WHERE') ? [waitingStep]
        : sql.includes('FROM "agent_events" AS event') ? [agendaRow, closeEvent]
          : sql.includes('FROM "agent_wait_conditions"') ? waitRows : [] }))
      return { result: await readStoredAgendaPredecessor({ query } as unknown as Pick<pg.PoolClient, "query">, owner, step.id), query }
    }
    const exact = await load([wait])
    expect(exact.result?.closure).toMatchObject({ agendaId: agenda.eventId, closeId: close.id, wait: { id: wait.id } })
    const waitRead = exact.query.mock.calls.find(([sql]) => sql.includes('FROM "agent_wait_conditions"'))
    expect(waitRead?.[0]).toContain("LIMIT 2 FOR SHARE")
    expect(waitRead?.[0]).toContain('"createdAt"')
    expect(waitRead?.[1]).toEqual([owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId, step.id])
    for (const waitRows of [[], [wait, { ...wait, id: "duplicate" }], [{ ...wait, consumedAt: null }],
      [{ ...wait, consumedAt: new Date("2026-12-01T00:00:09.000Z") }],
      [{ ...wait, userId: "foreign" }], [{ ...wait, sessionId: "foreign" }], [{ ...wait, turnId: "foreign" }],
      [{ ...wait, parentTaskId: "foreign" }], [{ ...wait, stepId: "foreign" }],
      [{ ...wait, result: { ...wait.result, outcome: { ...wait.result.outcome, waitId: "other" } } }],
      [{ ...wait, deadlineAt: new Date("2026-12-01T00:00:31.000Z") }],
      [{ ...wait, result: { ...wait.result, outcome: { ...wait.result.outcome, deadlineAt: "2026-12-01T00:00:30.000Z" } } }]]) {
      expect((await load(waitRows)).result).toBeNull()
    }
    expect((await load([wait], { ...close, payload: { ...close.payload, status: "completed" } })).result).toBeNull()
  })

  it("reconstructs only the exact retired Step and its pending accepted steer", async () => {
    const retiredStep = { ...step, taskId: owner.rootTaskId, attempt: 1, inputThroughSequence: "9", consumedInputIds: step.inputIds,
      status: "interrupted", errorCode: "agenda_superseded_by_steer", finishReason: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    const close = { ...agendaRow, id: "retired-close", type: "step.completed", sequence: "12", causationId: steer.eventId,
      idempotencyKey: `turn:${owner.turnId}:event:step-agenda-superseded:${step.id}`,
      payload: { stepId: step.id, taskId: owner.rootTaskId, status: "interrupted", errorCode: "agenda_superseded_by_steer" } }
    const load = (events: readonly unknown[], persistedStep = retiredStep, inputRows: readonly unknown[] = [row]) => {
      const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM "agent_steps" WHERE') ? [persistedStep]
        : sql.includes('FROM "agent_events" AS event') ? events
          : sql.includes('FROM "agent_steps" AS step JOIN "agent_events" AS started') ? [startRow]
            : sql.includes('FROM "agent_inputs" AS input') ? inputRows : [] }))
      return readStoredAgendaPredecessor({ query } as unknown as Pick<pg.PoolClient, "query">, owner, step.id)
    }
    const exact = await load([agendaRow, close])
    expect(exact?.step).toEqual(step)
    expect(exact?.closure).toMatchObject({ agendaId: agenda.eventId, closeId: close.id, steer })
    for (const events of [[agendaRow], [agendaRow, close, { ...close, id: "duplicate" }],
      [agendaRow, { ...close, userId: "foreign" }], [agendaRow, { ...close, causationId: "wrong" }]]) {
      expect(await load(events)).toBeNull()
    }
    expect(await load([agendaRow, close], { ...retiredStep, inputTokens: 1 })).toBeNull()
    expect(await load([agendaRow, close], retiredStep, [{ ...row, userId: "foreign" }])).toBeNull()
  })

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
    const { client, query } = retirementClient()
    const append = vi.fn(async (input: TurnEngineEventInput) => ({ id: input.id }))
    const retired = await retireCommittedAgendaStep(client, { owner, step, agenda, steer, append })
    expect(query.mock.calls[3]?.[0]).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(query.mock.calls[3]?.[0]).toContain('root."interruptRequestedAt" IS NULL')
    expect(query.mock.calls[2]?.[0]).toContain("model.started")
    expect(query.mock.calls[2]?.[1]?.[17]).toBeNull()
    expect(query.mock.calls[3]?.[1]?.slice(0, 7)).toEqual([step.id, owner.sessionId, owner.turnId, owner.rootTaskId, 1, "9", '["old-steer"]'])
    expect(append).toHaveBeenCalledExactlyOnceWith({ owner, id: retired.eventId, type: "step.completed", itemId: null, correlationId: step.id,
      causationId: steer.eventId, idempotencyKey: "turn:turn:event:step-agenda-superseded:step-b",
      payload: { stepId: step.id, taskId: owner.rootTaskId, status: "interrupted", errorCode: "agenda_superseded_by_steer" } })
    expect(readCommittedAgendaRetirement(committedAgendaRetirement(retired))).toEqual(retired)
    expect(readCommittedAgendaRetirement(new Error("agenda_superseded_by_steer"))).toBeUndefined()
    append.mockClear()
    await expect(retireCommittedAgendaStep(retirementClient({ updateRows: [] }).client, { owner, step, agenda, steer, append })).rejects.toThrow("agenda_supersession_fenced")
    expect(append).not.toHaveBeenCalled()
  })

  it.each([{ agendaRows: [] }, { steerRows: [] }, { startRows: [] }, { steerRows: [{ ...row, acceptedSequence: "12" }] }])(
    "rejects stale or unavailable evidence before updating the Step", async options => {
      const { client, query } = retirementClient(options)
      const append = vi.fn(async (input: TurnEngineEventInput) => ({ id: input.id }))
      await expect(retireCommittedAgendaStep(client, { owner, step, agenda, steer, append })).rejects.toThrow("agenda_supersession_fenced")
      expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_steps"'))).toBe(false)
      expect(append).not.toHaveBeenCalled()
    },
  )
})
