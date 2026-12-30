import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { hasExactConsumedStepInputs, preAgendaProfileKey, readPreAgendaSuccessor } from "./turn-pre-agenda-resume.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const previous = { id: "step-a", ordinal: 4, cursor: 9n, inputIds: ["original"] }
const latest = { id: "step-b", ordinal: 6, cursor: 13n, inputIds: ["steer"] }
const snapshot = { provider: "fixture", model: "model-a", nativeTools: true }
const start = { ...scope, id: "started-b", taskId: scope.rootTaskId, actor: "orchestrator", itemId: null,
  correlationId: latest.id, idempotencyKey: "turn:turn:event:step-started:step-b", sequence: "12",
  payload: { stepId: latest.id, ordinal: latest.ordinal, taskId: scope.rootTaskId }, modelProfileSnapshot: snapshot }

const objectiveScope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const priorObjectiveStep = { id: "objective-step-a", ordinal: 1, cursor: 4n, inputIds: ["objective-input", "prior-steer"] }
const freshObjectiveStep = { id: "objective-step-b", ordinal: 2, cursor: 4n, inputIds: ["objective-input"] }
const originalObjectiveInput = {
  id: "objective-input", userId: objectiveScope.userId, sessionId: objectiveScope.sessionId, targetTurnId: objectiveScope.turnId,
  delivery: "follow_up", status: "consumed", consumedByStepId: priorObjectiveStep.id, consumedAt: new Date(0), cancelledAt: null,
  acceptedSequence: "2", clientMessageId: "objective-start", acceptedEventId: "objective-accepted", acceptedItemId: "objective-message",
  acceptedUserMessage: true, acceptedPayload: { clientMessageId: "objective-start", delivery: "follow_up", disposition: "started",
    inputId: "objective-input", source: "user" }, liveConsumption: true, originalContentMatches: true, consumingRootStepOrdinal: 0,
}

function inputClient(rows: readonly Record<string, unknown>[]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("private pre-agenda successor proof", () => {
  it("keeps the original accepted follow-up bound to the first fresh Root Step", async () => {
    const first = { ...freshObjectiveStep, id: "objective-step-first", ordinal: 0, cursor: 2n }
    const { client } = inputClient([{ ...originalObjectiveInput, consumedByStepId: first.id, consumingRootStepOrdinal: 0 }])
    await expect(hasExactConsumedStepInputs(client, objectiveScope, undefined, first, "objective-start")).resolves.toBe(true)
  })

  it("binds the persisted profile and original causal event while allowing a child ordinal between Root Steps", async () => {
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [start] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toEqual({
      eventId: start.id, sequence: 12n, profileKey: preAgendaProfileKey(snapshot),
    })
    expect(query.mock.calls[0]?.[0]).toContain('step."modelProfileSnapshot"')
    expect(query.mock.calls[0]?.[0]).toContain('AND (other."taskId" IS NULL OR other."taskId" = $3)')
    expect(query.mock.calls[0]?.[1]?.slice(0, 7)).toEqual(["session", "turn", "root", latest.id, 6, "13", '["steer"]'])
  })

  it.each([{ ...start, sequence: "11" }, { ...start, actor: "user" }, { ...start, modelProfileSnapshot: null }])(
    "rejects a stale start, incorrect actor or missing model snapshot", async row => {
      const client = { query: vi.fn(async () => ({ rows: [row] })) } as unknown as Pick<pg.PoolClient, "query">
      await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toBeNull()
    },
  )

  it("requires the same-Step model-start key to be absent even without a committed agenda", async () => {
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toBeNull()
    const sql = query.mock.calls[0]?.[0] ?? ""
    expect(sql).toContain(`(later."type" = 'model.started' AND later."idempotencyKey" = 'turn:' || $2 || ':event:model-started:' || $4) OR`)
    expect(sql.indexOf(`later."type" = 'model.started'`)).toBeLessThan(sql.indexOf('($15::text IS NOT NULL AND (later."causationId"'))
    expect(sql.indexOf(`later."payload"->'payload'->>'stepId' = $4`)).toBeLessThan(sql.indexOf('($15::text IS NOT NULL AND (later."causationId"'))
    expect(query.mock.calls[0]?.[1]?.[14]).toBeNull()
  })

  it("only exempts an exact observed marker for an input consumed by the successor Step", async () => {
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [start] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toMatchObject({ eventId: start.id })
    const sql = query.mock.calls[0]?.[0] ?? ""
    expect(sql).toContain(`later."type" = 'agent.steering.marker' AND later."actor" = 'system'`)
    expect(sql).toContain(`later."id" = 'steering-marker-event:' || later."idempotencyKey"`)
    expect(sql).toContain("'steering-marker:' || $1 || ':' || $2 || ':' || (later.\"payload\"->>'inputId')")
    expect(sql).toContain(`CASE WHEN jsonb_typeof(later."payload") = 'object' THEN (SELECT COUNT(*) = 13 FROM jsonb_object_keys(later."payload")) ELSE FALSE END`)
    expect(sql).not.toContain("jsonb_object_length")
    expect(sql).toContain(`later."payload"->>'idempotencyKey' = later."idempotencyKey"`)
    expect(sql).toContain(`marker_input."delivery" = 'steer' AND marker_input."status" = 'consumed' AND marker_input."consumedByStepId" = $4`)
    expect(sql).toContain(`marker_input."acceptedSequence"::text = later."payload"->>'acceptedSequence'`)
    expect(sql).toContain(`root-task-history-session-authorization:' || $1 || ':v1`)
    expect(sql).toContain(`objective-planning-persona-snapshot:' || $1 || ':v1`)
    expect(sql).toContain(`context_outbox."payload" = jsonb_build_object`)
    expect(sql).toContain(`'payload',later."payload"))`)
    expect(query.mock.calls[0]?.[1]?.[6]).toBe(JSON.stringify(latest.inputIds))
  })

  it.each([{ rows: [], reason: "missing" }, { rows: [start, start], reason: "ambiguous" }])(
    "reports a closed reason for $reason successor rows", async ({ rows, reason }) => {
      const report = vi.fn()
      const client = { query: vi.fn(async () => ({ rows })) } as unknown as Pick<pg.PoolClient, "query">
      await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n, undefined, undefined, undefined, report)).resolves.toBeNull()
      expect(report).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(reason)
    },
  )

  it("inherits only the exact original ObjectiveStart input already fenced by the prior Root Step", async () => {
    const { client, query } = inputClient([originalObjectiveInput])
    await expect(hasExactConsumedStepInputs(client, objectiveScope, priorObjectiveStep, freshObjectiveStep, "objective-start"))
      .resolves.toBe(true)
    expect(query.mock.calls[0]?.[0]).toContain('source_turn."rootTaskId" = source_step."taskId"')
    expect(query.mock.calls[0]?.[0]).toContain('AS "consumingRootStepOrdinal"')
    expect(query.mock.calls[0]?.[1]).toEqual(["session", "turn", "owner", freshObjectiveStep.id, ["objective-input"], 2])
  })

  it.each([
    { previous: { ...priorObjectiveStep, inputIds: [] }, row: originalObjectiveInput, clientMessageId: "objective-start" },
    { previous: { ...priorObjectiveStep, cursor: 1n }, row: originalObjectiveInput, clientMessageId: "objective-start" },
    { previous: priorObjectiveStep, row: { ...originalObjectiveInput, consumingRootStepOrdinal: 2 }, clientMessageId: "objective-start" },
    { previous: priorObjectiveStep, row: { ...originalObjectiveInput, consumingRootStepOrdinal: null }, clientMessageId: "objective-start" },
    { previous: priorObjectiveStep, row: { ...originalObjectiveInput, originalContentMatches: false }, clientMessageId: "objective-start" },
    { previous: priorObjectiveStep, row: { ...originalObjectiveInput, liveConsumption: false }, clientMessageId: "objective-start" },
    { previous: priorObjectiveStep, row: originalObjectiveInput, clientMessageId: undefined },
  ])("rejects missing or drifted inherited ObjectiveStart authority", async ({ previous, row, clientMessageId }) => {
    await expect(hasExactConsumedStepInputs(inputClient([row]).client, objectiveScope, previous, freshObjectiveStep, clientMessageId))
      .resolves.toBe(false)
  })

  it("preserves a newer exact steer while excluding inherited input from cursor advancement", async () => {
    const steer = {
      ...originalObjectiveInput, id: "objective-steer", delivery: "steer", consumedByStepId: freshObjectiveStep.id,
      acceptedSequence: "6", clientMessageId: "objective-steer-command", acceptedEventId: "steer-accepted", acceptedItemId: "steer-message",
      acceptedPayload: { clientMessageId: "objective-steer-command", delivery: "steer", disposition: "steered",
        inputId: "objective-steer", source: "user" }, originalContentMatches: false, consumingRootStepOrdinal: null,
    }
    const prior = { ...priorObjectiveStep, cursor: 4n }
    const current = { ...freshObjectiveStep, cursor: 6n, inputIds: ["objective-input", "objective-steer"] }
    await expect(hasExactConsumedStepInputs(inputClient([originalObjectiveInput, steer]).client, objectiveScope, prior, current,
      "objective-start")).resolves.toBe(true)
  })
})
