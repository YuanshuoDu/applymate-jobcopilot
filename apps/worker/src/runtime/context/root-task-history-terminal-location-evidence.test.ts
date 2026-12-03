import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT } from "../subagents/task-graph-analyst-location-binding.js"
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

function fixture() {
  const state = { marks: [noMark] as Row[], items: [] as Row[], pauseEvents: [] as Row[], waitEvents: [] as Row[] }
  let sequence = 10
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.startsWith("WITH owned_terminal AS")) {
      expect(values).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, source.terminalEventId,
        source.witnessEventId, source.xid8, terminalSequence.toString(), OBJECTIVE_ANALYST_LOCATION_PURPOSE,
        "agent.plan.objective_location_question", OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, 9])
      return { rows: state.marks }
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

  it("avoids a new source query when the starter has no native multiple-choice location", async () => {
    const f = fixture()
    await expect(f.read({ goal })).resolves.toBe(true)
    await expect(f.read({ ...turnInput, verificationRequirements: requirements(["Dublin"]) })).resolves.toBe(true)
    await expect(f.read({ ...turnInput, verificationRequirements: { schemaVersion: "invalid" } })).resolves.toBe(false)
    expect(f.query).not.toHaveBeenCalled()
  })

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
