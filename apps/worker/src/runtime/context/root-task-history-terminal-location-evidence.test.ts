import { formatObjectiveLocationSteerMessage, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE,
  OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT } from "../subagents/task-graph-analyst-location-binding.js"
import { readTaskGraphConfirmedLocationSteerAtSequence } from "../subagents/task-graph-confirmed-location-steer.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE } from "../turns/turn-question-contract.js"
import { appendQuestionPauseEvents } from "../turns/turn-question-store-events.js"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "../turns/turn-question-store-guards.js"
import type { RootTaskHistoryEligibleSourceTuple } from "./root-task-history-eligible-window-source.js"
import { terminalHistorySourcePreservesLocationScope } from "./root-task-history-terminal-location-evidence.js"

const owner = { userId: "owner", sessionId: "prior-session", turnId: "prior-turn", rootTaskId: "prior-root" }
const source: RootTaskHistoryEligibleSourceTuple = { ...owner, terminalEventId: "source-terminal", witnessEventId: "source-witness",
  xid8: "298", semanticsVersion: 3, scopeKey: "indexed-starter" }
const terminalSequence = 32n
const goal = "Discover and analyze roles in the selected locations"
const requirements = (locations: string[]) => ({ schemaVersion: "agent-harness.v2.objective-requirements.v2",
  requirements: [{ id: "where", check: { kind: "candidate_location_in", locations } }] })
const turnInput = { goal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, verificationRequirements: requirements(["Dublin", "Berlin"]) }
const oldAskStep = "ask-step", toolCallId = "ask-call", waitId = questionId(owner, oldAskStep, toolCallId)
const itemId = questionItemId(waitId)
const openMark = { ...owner, attemptCount: 1, expected: true, stepId: oldAskStep, toolCallId,
  askAttempt: 1, askStatus: "waiting_for_user", issued: true, late: false }
const noMark = { ...owner, expected: null, stepId: null, toolCallId: null }
type Row = Record<string, unknown>

function acceptedSteer(locations: string[], inputSequence = 10, eventSequence = 20) {
  const inputId = `input-${inputSequence}`, acceptedEventId = `accepted-${inputSequence}`, stepId = `step-${inputSequence}`
  const parts = [{ type: "text", text: formatObjectiveLocationSteerMessage(locations) }]
  const event: Row = { id: `scope-${inputSequence}`, ...owner, taskId: owner.rootTaskId, sequence: String(eventSequence),
    type: OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, actor: "user", correlationId: owner.turnId, causationId: acceptedEventId,
    itemId: null, payload: { schemaVersion: OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, acceptedInputSequence: inputSequence, locations },
    turnRootTaskId: owner.rootTaskId, turnUserId: owner.userId, sessionUserId: owner.userId,
    turnSource: "user", turnExecutionMode: "canonical_task_graph" }
  const input: Row = { inputId, inputSessionId: owner.sessionId, inputTurnId: owner.turnId, inputUserId: owner.userId, clientMessageId: "client",
    delivery: "steer", status: "consumed", inputContent: parts, acceptedSequence: String(inputSequence), consumedByStepId: stepId,
    consumedAt: new Date(20), cancelledAt: null, acceptedEventId, acceptedSessionId: owner.sessionId, acceptedTurnId: owner.turnId,
    acceptedEventSequence: String(inputSequence),
    acceptedType: "input.accepted", acceptedActor: "user", acceptedTaskId: null, acceptedCorrelationId: owner.turnId, acceptedCausationId: null,
    acceptedItemId: "item", acceptedPayload: { clientMessageId: "client", delivery: "steer", disposition: "steered", inputId, source: "user" },
    acceptedItemJoinedId: "item", acceptedItemSessionId: owner.sessionId, acceptedItemTurnId: owner.turnId, acceptedItemType: "user_message",
    acceptedItemTaskId: null, acceptedItemStepId: null, acceptedItemStatus: "completed", acceptedItemPhase: "commentary", acceptedItemRevision: 0,
    acceptedItemContent: { clientMessageId: "client", disposition: "steered", parts, source: "user" } }
  const step = { stepId, ...owner, taskId: owner.rootTaskId, ordinal: 3, attempt: 1, status: "completed", inputThroughSequence: String(inputSequence),
    consumedInputIds: [inputId], turnRootTaskId: owner.rootTaskId, turnUserId: owner.userId, sessionUserId: owner.userId }
  const marker = { sequence: String(eventSequence), inputSequence: String(inputSequence) }
  return { event, input, step, marker }
}

function fixture() {
  const state = { marks: [noMark] as Row[], items: [] as Row[], pauseEvents: [] as Row[], waitEvents: [] as Row[],
    steers: [] as ReturnType<typeof acceptedSteer>[], cutoff: "24" as string | null }
  let sequence = 10
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.startsWith("WITH owned_terminal AS")) {
      expect(values.slice(0, 12)).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, source.terminalEventId,
        source.witnessEventId, source.xid8, terminalSequence.toString(), OBJECTIVE_ANALYST_LOCATION_PURPOSE,
        "agent.plan.objective_location_question", OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, 9])
      return { rows: state.marks.map(mark => ({ ...mark, terminalInputThroughSequence: state.cutoff,
        locationSteers: state.steers.map(steer => steer.marker) })) }
    }
    if (sql.includes('AS "turnSource"')) {
      expect(values.slice(0, 4)).toEqual([owner.sessionId, owner.turnId, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, owner.userId])
      return { rows: state.steers.filter(steer => steer.marker.inputSequence === values[4]).map(steer => steer.event) }
    }
    if (sql.includes('event."causationId" = $4')) return { rows: [] }
    if (sql.includes('FROM "agent_events" AS accepted_event')) {
      return { rows: state.steers.filter(steer => steer.event.causationId === values[0]).map(steer => steer.input) }
    }
    if (sql.includes('FROM "agent_steps" AS step')) {
      return { rows: state.steers.filter(steer => steer.step.stepId === values[0]).map(steer => steer.step) }
    }
    if (sql.startsWith('SELECT "id", "stepId", "taskId"')) {
      expect(values.slice(0, 7)).toEqual([owner.sessionId, owner.turnId, itemId, oldAskStep, toolCallId, waitId, owner.rootTaskId])
      return { rows: state.items }
    }
    if (sql.startsWith('SELECT "id", "sequence", "itemId"')) {
      expect(values.slice(0, 3)).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId])
      return { rows: state.pauseEvents }
    }
    if (sql.includes('"idempotencyKey" = $2 FOR UPDATE') || sql.includes('ORDER BY "sequence" DESC LIMIT 1')) return { rows: [] }
    if (sql.startsWith('SELECT "id" FROM "agent_events"')) {
      expect(values.slice(0, 5)).toEqual([owner.sessionId, owner.turnId, itemId, waitId, toolCallId])
      return { rows: state.waitEvents }
    }
    if (sql.startsWith('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: String(++sequence) }] }
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      const [id, , , itemId, , sequence, type, correlationId, causationId, idempotencyKey, payload] = values
      state.pauseEvents.push({ id, itemId, sequence, type, actor: "orchestrator", correlationId, causationId, idempotencyKey,
        payload: JSON.parse(String(payload)) })
      return { rows: [] }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
    throw new Error("Unexpected terminal source fixture query")
  })
  const client = { query } as unknown as TurnQuestionQueryClient
  return { state, query, client, read: (input: unknown = turnInput) => terminalHistorySourcePreservesLocationScope(client, source, terminalSequence, input) }
}

async function preIssuancePause() {
  const f = fixture()
  const lease: TurnExecutionOwnerFence = { ...owner, taskId: owner.rootTaskId, kind: "turn", ownerId: "historical-worker", leaseVersion: 1,
    leaseExpiresAt: new Date(30) }
  const callItemId = "paused-call", resultItemId = "paused-result"
  const input = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }
  f.state.marks = [{ ...openMark, askStatus: "interrupted", askError: "session_pause_requested", issued: false }]
  f.state.items = [
    { id: callItemId, stepId: oldAskStep, taskId: owner.rootTaskId, type: "tool_call", status: "interrupted",
      content: { toolCallId, toolName: "agent.ask_user", toolVersion: "1", status: "cancelled", errorCode: null, input } },
    { id: resultItemId, stepId: oldAskStep, taskId: owner.rootTaskId, type: "tool_result", status: "interrupted",
      content: { toolCallId, output: null, status: "cancelled", errorCode: null } },
  ]
  await appendQuestionPauseEvents(f.client, { owner: lease, stepId: oldAskStep, toolCallId, callItemId, resultItemId, digest: waitId })
  f.query.mockClear()
  return f
}

describe("terminal Objective source location evidence", () => {
  it("preserves the certified scope when the owned source has no relevant question", async () => {
    const f = fixture()
    await expect(f.read()).resolves.toBe(true)
    const sql = f.query.mock.calls[0]?.[0]
    expect(sql).toContain('session."userId" = $2')
    expect(sql).toContain('turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" = $3 AND root."id" = $4')
    expect(sql).toContain('turn."terminalWitnessEventId" = $6 AND turn."terminalWitnessXid8" = $7::xid8')
    expect(sql).toContain('event."turnId" = $3 AND event."type" = $11')
    expect(f.query).toHaveBeenCalledOnce()
  })

  it("accepts scope without location steers even if the starter has zero or one location", async () => {
    const f = fixture()
    await expect(f.read({ goal })).resolves.toBe(true)
    await expect(f.read({ ...turnInput, verificationRequirements: requirements(["Dublin"]) })).resolves.toBe(true)
    await expect(f.read({ ...turnInput, verificationRequirements: { schemaVersion: "invalid" } })).resolves.toBe(false)
  })

  it("excludes a genuine consumed Dublin steer with no native Question or binding", async () => {
    const f = fixture()
    f.state.steers = [acceptedSteer(["dublin"])]
    await expect(readTaskGraphConfirmedLocationSteerAtSequence(f.client, owner, 24n, 10n))
      .resolves.toMatchObject({ kind: "confirmed", locations: ["dublin"] })
    await expect(f.read()).resolves.toBe(false)
  })

  it("retains a provably identical accepted steer without borrowing authority from a native Question", async () => {
    const f = fixture()
    f.state.steers = [acceptedSteer(["berlin", "dublin"])]
    await expect(f.read()).resolves.toBe(true)
    expect(f.query.mock.calls[0]?.[1].at(-1)).toBe(OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE)
    expect(f.query).toHaveBeenCalledTimes(5)
  })

  it("excludes a new location restriction if the starter never carried location criteria", async () => {
    const f = fixture()
    f.state.steers = [acceptedSteer(["dublin"])]
    await expect(f.read({ goal })).resolves.toBe(false)
  })

  it("excludes the source even if the most recent steer restores the original locations", async () => {
    const f = fixture()
    f.state.steers = [acceptedSteer(["dublin"]), acceptedSteer(["berlin", "dublin"], 21, 22)]
    await expect(f.read()).resolves.toBe(false)
  })

  it.each(["late steer", "missing terminal Step", "past terminal checkpoint", "foreign input", "pending steer", "ambiguous receipt", "too many steers"])(
    "excludes an insufficiently proved source with %s", async damage => {
      const f = fixture()
      const a = acceptedSteer(["berlin", "dublin"])
      f.state.steers = [a]
      if (damage === "late steer") a.marker.sequence = terminalSequence.toString()
      if (damage === "missing terminal Step") f.state.cutoff = null
      if (damage === "past terminal checkpoint") f.state.cutoff = "8"
      if (damage === "foreign input") a.input.inputUserId = "other-owner"
      if (damage === "pending steer") a.input.status = "queued"
      if (damage === "ambiguous receipt") f.state.steers.push(a)
      if (damage === "too many steers") f.state.steers = Array.from({ length: 9 }, (_, i) => acceptedSteer(["berlin", "dublin"], i + 1, i + 13))
      await expect(f.read()).resolves.toBe(false)
    },
  )

  it.each([
    ["no exact terminal", []],
    ["foreign owner", [{ ...noMark, userId: "other-owner" }]],
    ["foreign Session", [{ ...noMark, sessionId: "other-session" }]],
    ["foreign Turn", [{ ...noMark, turnId: "other-turn" }]],
    ["foreign Root", [{ ...noMark, rootTaskId: "other-root" }]],
    ["orphaned binding", [{ ...openMark, stepId: null, toolCallId: null }]],
    ["late issuance", [{ ...openMark, late: true }]],
    ["different source attempt", [{ ...openMark, askAttempt: 2 }]],
    ["ambiguous Step", [openMark, { ...openMark, toolCallId: "another" }]],
    ["over the readback budget", Array.from({ length: 9 }, (_, i) => ({ ...openMark, stepId: `another-${i}` }))],
  ])("excludes unproved source evidence with %s", async (_label, marks) => {
    const f = fixture()
    f.state.marks = marks
    await expect(f.read()).resolves.toBe(false)
    expect(f.query).toHaveBeenCalledOnce()
  })

  it("excludes an unresolved location Question even if the terminal source is certified", async () => {
    const f = fixture()
    f.state.marks = [openMark]
    f.state.items = [{ id: itemId, stepId: oldAskStep, taskId: owner.rootTaskId, type: "question", status: "started",
      revision: 0, content: { answerAvailable: false, answer: null } }]
    await expect(f.read()).resolves.toBe(false)
    expect(f.query).toHaveBeenCalledTimes(2)
  })

  it("preserves scope after a proven pre-issuance cancellation", async () => {
    const f = await preIssuancePause()
    expect(f.state.pauseEvents).toHaveLength(4)
    await expect(f.read()).resolves.toBe(true)
    expect(f.query.mock.calls.every(([sql]) => !/\b(INSERT|UPDATE|DELETE)\b/u.test(sql))).toBe(true)
  })

  it.each(["missing cancellation", "late cancellation", "surviving Question", "answer event"])("excludes a cancellation with %s", async damage => {
    const f = await preIssuancePause()
    if (damage === "missing cancellation") f.state.pauseEvents.pop()
    if (damage === "late cancellation") f.state.pauseEvents.at(-1)!.sequence = terminalSequence.toString()
    if (damage === "surviving Question") f.state.items.push({ id: itemId, type: "question" })
    if (damage === "answer event") f.state.waitEvents.push({ id: "answer-event" })
    await expect(f.read()).resolves.toBe(false)
  })
})
