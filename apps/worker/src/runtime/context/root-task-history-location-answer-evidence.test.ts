import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { redactAgentEvent } from "@jobcopilot/shared"
import { describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { issueNativeQuestionControlReceipt } from "../turns/native-question-attestation.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, parseTurnQuestionArguments } from "../turns/turn-question-contract.js"
import { issueObjectiveLocationQuestion } from "../turns/turn-question-objective-location-choice.js"
import { appendQuestionPauseEvents } from "../turns/turn-question-store-events.js"
import { TURN_QUESTION_PLANNING_SCHEMA_VERSION, type TurnQuestionPlanningReceipt } from "../turns/turn-question-planning-contract.js"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "../turns/turn-question-store-guards.js"
import { readRootTaskHistoryLocationAnswerEvidence } from "./root-task-history-location-answer-evidence.js"

const owner = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const now = new Date("2026-12-01T10:00:00.000Z")
const lease = { ...owner, ownerId: "new-worker", leaseVersion: 4, leaseStartedAt: now,
  leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z") }
const scope = { lease, rootTaskId: owner.rootTaskId, rootAttemptCount: 1, stepId: "resumed-step" }
const askStepId = "ask-step", toolCallId = "ask-call", waitId = questionId(owner, askStepId, toolCallId)
const itemId = questionItemId(waitId)
const wait = { waitId, questionItemId: itemId, stepId: askStepId, toolCallId }
const plan: TurnQuestionPlanningReceipt = { ...wait, schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION,
  sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteers: [], inputCheckpoint: { throughSequence: "8", consumedInputIds: [] } }
const mark = { expected: true, stepId: askStepId, toolCallId, askOrdinal: 1, askAttempt: 1,
  askStatus: "waiting_for_user", currentOrdinal: 2, turnRevision: 6 }
const noMark = { expected: null, currentOrdinal: 0, turnRevision: 1 }
const goal = "Discover and analyze roles in the selected locations"
const turnInput = { goal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, verificationRequirements: {
  schemaVersion: "agent-harness.v2.objective-requirements.v2",
  requirements: [{ id: "where", check: { kind: "candidate_location_in", locations: ["Dublin", "Berlin"] } }],
} }
type Row = Record<string, unknown>

async function fixture(answered = true) {
  const request = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }, intent = parseTurnQuestionArguments(request)!
  const attestation = issueNativeQuestionControlReceipt({ identity: { ...owner, taskId: owner.rootTaskId, stepId: askStepId },
    actorRole: "orchestrator", capabilities: ["canManageChildren"], toolName: "agent.ask_user", toolVersion: "1",
    toolCallId, requestInput: request, effectiveInput: request, toolOutput: intent })!.attestation
  const state = {
    marks: [mark] as Row[], items: [] as Row[], issuances: [] as Row[], lineage: [] as Row[],
    calls: [{ id: "call-item", userId: owner.userId, status: "completed", content: { toolCallId, toolName: "agent.ask_user",
      toolVersion: "1", status: "completed", errorCode: null, input: request } }] as Row[],
    results: [{ id: "result-item", status: "completed", content: { toolCallId, output: { question: "[REDACTED]", choices: [] },
      errorCode: null, nativeQuestionAttestation: attestation } }] as Row[],
  }
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.includes("WITH current_step AS")) {
      const current = [owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId, scope.stepId, lease.ownerId, lease.leaseVersion]
      return { rows: current.every((value, index) => value === values[index]) ? state.marks : [] }
    }
    if (sql.includes('SELECT "id", "stepId", "taskId"')) return { rows: state.items }
    if (sql.includes("AND \"type\" = 'tool_call'")) return { rows: state.calls }
    if (sql.includes("AND \"type\" = 'tool_result'")) return { rows: state.results }
    if (sql.includes('SELECT turn."input"')) return { rows: [{ input: turnInput, goal, successCriteria: [],
      attemptCount: 1, inputThroughSequence: "8" }] }
    if (sql.includes('UPDATE "agent_sessions" AS session')) return { rows: [{ eventSequence: "10" }] }
    if (sql.includes('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, item, taskId, sequence, type, actor, causationId, idempotencyKey, payload] = values
      state.issuances.push({ id, sessionId, turnId, itemId: item, taskId, sequence, type, actor, correlationId: turnId,
        causationId, idempotencyKey, payload: JSON.parse(String(payload)), planning: plan, planningSequence: "11", published: false })
      return { rows: [] }
    }
    if (sql.includes('AS "planningSequence"')) return { rows: state.issuances }
    if (sql.includes("ORDER BY \"sequence\" LIMIT 7")) return { rows: state.lineage }
    if (sql.includes('AS "turnSource"')) return { rows: [] }
    throw new Error(`Unexpected fixture query: ${sql}`)
  })
  const client = { query } as unknown as TurnQuestionQueryClient
  const oldLease: TurnExecutionOwnerFence = { ...lease, kind: "turn", taskId: owner.rootTaskId, ownerId: "old-worker", leaseVersion: 3 }
  const projection = await issueObjectiveLocationQuestion(client, oldLease, plan,
    { callItemId: "call-item", resultItemId: "result-item", intent })
  const dublin = projection.options.find(option => option.label === "dublin")!
  state.items = [{ id: itemId, stepId: askStepId, taskId: owner.rootTaskId, type: "question",
    status: answered ? "completed" : "started", revision: answered ? 1 : 0,
    content: { ...projection, waitKind: "question", questionId: waitId, toolCallId, stage: "user_input",
      answer: answered ? dublin.value : null, answerAvailable: answered, ...(answered ? { answeredAt: now.toISOString() } : {}) } }]
  const identity = { waitKind: "question", waitId, itemId, turnId: owner.turnId, toolCallId, status: "answered" },
    payload = { ...identity, nextTurnRevision: 4, answerAvailable: true }
  const routing = { ...owner, itemId, actor: "user" as const, taskId: null, correlationId: owner.turnId,
    causationId: "answered", outboxTopic: "agent.turn.wakeup" }
  const start = { ...owner, id: "question-started", sequence: "12", type: "item.started", actor: "orchestrator",
    taskId: owner.rootTaskId, itemId, correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
    payload: { itemId, waitKind: "question", questionId: waitId, toolCallId } }
  const answer = { ...owner, id: "answered", sequence: "13", type: "question.answered", actor: "user", taskId: null, itemId,
    correlationId: waitId, causationId: itemId, idempotencyKey: "agent-wait-command:answer", payload }
  const wake = { ...routing, id: "wakeup", sequence: "14", type: "turn.wakeup", idempotencyKey: `${answer.idempotencyKey}:wakeup`,
    payload: redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing }).data }
  const resume = { ...owner, id: "resumed", sequence: "15", type: "turn.resumed", actor: "system", taskId: null, itemId,
    correlationId: owner.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`,
    payload: { ...identity, resumedFromEventId: wake.id } }
  const step = { ...owner, id: "step-started", sequence: "16", type: "step.started", actor: "orchestrator",
    taskId: owner.rootTaskId, itemId: null, correlationId: scope.stepId, idempotencyKey: `turn:${owner.turnId}:event:step-started:${scope.stepId}`,
    payload: { stepId: scope.stepId, ordinal: 2, taskId: owner.rootTaskId } }
  state.lineage = [state.issuances[0]!, start, ...(answered ? [answer, wake, resume] : []), step]
  query.mockClear()
  return { state, query, client }
}

describe("cross-session Task History location answer evidence", () => {
  it("recognizes the issued answer and exact resumed Step under a new lease before any agent.plan call", async () => {
    const f = await fixture()
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("location_answer_resumed")
    const [sql, values] = f.query.mock.calls[0]!
    expect(sql).toContain('session."userId" = $4')
    expect(sql).toContain('turn."rootTaskId" = $3')
    expect(sql).toContain('turn."leaseOwnerId" = $6 AND turn."leaseVersion" = $7')
    expect(sql).toContain('item."content"->\'input\'->>\'purpose\' = $8')
    expect(sql).toContain(`event."payload"->>'stepId', event."payload"->>'toolCallId'`)
    expect(sql).toContain('event."type" = $9')
    expect(values).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId, scope.stepId,
      lease.ownerId, lease.leaseVersion, OBJECTIVE_ANALYST_LOCATION_PURPOSE, "agent.plan.objective_location_question", 9])
    expect(f.query.mock.calls.every(([call]) => !/\b(INSERT|UPDATE|DELETE|FOR SHARE)\b/u.test(call))).toBe(true)
    await expect(readRootTaskHistoryLocationAnswerEvidence({ query: f.client.query }, scope)).resolves.toBe("location_answer_resumed")
  })

  it("keeps memory available before the question and when exact native proof shows no accepted answer", async () => {
    const f = await fixture(false)
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("no_location_answer")
    f.state.marks = [noMark]
    f.query.mockClear()
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("no_location_answer")
    expect(f.query).toHaveBeenCalledOnce()
  })

  it("does not nominate plain answers, even with text that is the label of a native option", async () => {
    const f = await fixture()
    f.state.marks = [noMark]
    f.state.items[0] = { ...f.state.items[0], content: { question: "Where should I look?", answer: "Dublin", answerAvailable: true } }
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("no_location_answer")
    expect(f.query).toHaveBeenCalledOnce()
    expect(f.query.mock.calls[0]?.[0]).not.toMatch(/answerAvailable|->>'answer'/u)
  })

  it.each([
    ["missing issuance", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.issuances = [] }],
    ["missing tool call", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.calls = [] }],
    ["ambiguous issue receipts", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.issuances.push({ ...f.state.issuances[0], id: "another" }) }],
    ["wrong Question Root", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.items[0]!.taskId = "another-root" }],
    ["wrong Question item", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.items[0]!.id = "another-question" }],
    ["duplicate matching Question", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.items.push({ ...f.state.items[0], id: "another" }) }],
    ["different Root attempt", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.marks[0] = { ...mark, askAttempt: 2 } }],
    ["ambiguous same-Step call", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.marks.push({ ...mark, toolCallId: "another" }) }],
    ["missing resumed event", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.lineage.splice(4, 1) }],
    ["mismatched wakeup", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.lineage[3]!.causationId = "another-answer" }],
    ["foreign resume", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.lineage[4]!.sessionId = "another-session" }],
    ["out-of-order Step", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.lineage[5]!.sequence = "14" }],
    ["invalid future receipt range", (f: Awaited<ReturnType<typeof fixture>>) => { f.state.marks[0] = { ...mark, turnRevision: 4 } }],
  ])("returns unavailable for %s", async (_label, damage) => {
    const f = await fixture()
    damage(f)
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("unavailable")
  })

  it("binds the evidence read to the exact original Turn and the current owner and lease", async () => {
    const f = await fixture()
    for (const change of [{ userId: "other-owner" }, { turnId: "other-turn" }, { leaseVersion: 3 }]) {
      await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, { ...scope, lease: { ...lease, ...change } })).resolves.toBe("unavailable")
    }
    expect(f.query).toHaveBeenCalledTimes(3)
  })
})


async function pausedBeforeIssuance() {
  const resumeOwner: TurnExecutionOwnerFence = { ...lease, kind: "turn", taskId: owner.rootTaskId }
  const callItemId = "paused-call", resultItemId = "paused-result"
  const callInput = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }
  const state = {
    mark: { ...mark, askStatus: "interrupted", askError: "session_pause_requested", issued: false },
    items: [
      { id: callItemId, stepId: askStepId, taskId: owner.rootTaskId, type: "tool_call", status: "interrupted",
        content: { toolCallId, toolName: "agent.ask_user", toolVersion: "1", status: "cancelled", errorCode: null, input: callInput } },
      { id: resultItemId, stepId: askStepId, taskId: owner.rootTaskId, type: "tool_result", status: "interrupted",
        content: { toolCallId, output: null, status: "cancelled", errorCode: null } },
    ] as Row[],
    pauseEvents: [] as Row[],
    lineage: [{ ...owner, id: "after-pause-step", sequence: "20", type: "step.started", actor: "orchestrator",
      taskId: owner.rootTaskId, itemId: null, correlationId: scope.stepId,
      idempotencyKey: `turn:${owner.turnId}:event:step-started:${scope.stepId}`,
      payload: { stepId: scope.stepId, ordinal: 2, taskId: owner.rootTaskId } }] as Row[],
  }
  let sequence = 10
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.includes("WITH current_step AS")) return { rows: [state.mark] }
    if (sql.startsWith('SELECT "id", "stepId", "taskId"')) {
      expect(values.slice(0, 7)).toEqual([owner.sessionId, owner.turnId, itemId, askStepId, toolCallId, waitId, owner.rootTaskId])
      return { rows: state.items }
    }
    if (sql.includes('ORDER BY "sequence" LIMIT 7')) return { rows: state.lineage }
    if (sql.includes('"idempotencyKey" = ANY($4::text[]) FOR SHARE')) {
      expect(values.slice(0, 3)).toEqual([owner.sessionId, owner.turnId, owner.rootTaskId])
      return { rows: state.pauseEvents }
    }
    if (sql.startsWith('SELECT "id"') && sql.includes('FROM "agent_events"')) return { rows: [] }
    if (sql.startsWith('UPDATE "agent_sessions"')) return { rows: [{ eventSequence: String(++sequence) }] }
    if (sql.startsWith('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, itemId, taskId, sequence, type, correlationId, causationId, idempotencyKey, payload] = values
      state.pauseEvents.push({ id, sessionId, turnId, itemId, taskId, sequence, type, actor: "orchestrator",
        correlationId, causationId, idempotencyKey, payload: JSON.parse(String(payload)) })
      return { rows: [] }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
    throw new Error("Unexpected query in pre-issuance pause fixture")
  })
  const client = { query } as unknown as TurnQuestionQueryClient
  await appendQuestionPauseEvents(client, { owner: resumeOwner, stepId: askStepId, toolCallId, callItemId, resultItemId, digest: waitId })
  query.mockClear()
  return { client, query, state }
}

describe("pre-issuance location question cancellation", () => {
  it("preserves existing memory after a durable pause cancelled only an unissued native call", async () => {
    const f = await pausedBeforeIssuance()
    expect(f.state.pauseEvents).toHaveLength(4)
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("no_location_answer")
    expect(f.query.mock.calls.every(([sql]) => !/\b(INSERT|UPDATE|DELETE)\b/u.test(sql))).toBe(true)
  })

  it.each([
    ["a surviving issuance", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.mark.issued = true }],
    ["an issuance whose absence is unproved", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { Object.assign(f.state.mark, { issued: null }) }],
    ["a non-pause Step failure", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.mark.askError = "storage_error" }],
    ["a remaining Question", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.items.push({ id: itemId, type: "question" }) }],
    ["a duplicate Tool Call", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.items.push({ ...f.state.items[0]!, id: "duplicate" }) }],
    ["a foreign result", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.items[1]!.taskId = "foreign-root" }],
    ["a remaining Question event", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.lineage.push({ id: "asserted-answer" }) }],
    ["a missing cancellation event", (f: Awaited<ReturnType<typeof pausedBeforeIssuance>>) => { f.state.pauseEvents.pop() }],
  ])("keeps memory closed with %s", async (_label, damage) => {
    const f = await pausedBeforeIssuance()
    damage(f)
    await expect(readRootTaskHistoryLocationAnswerEvidence(f.client, scope)).resolves.toBe("unavailable")
  })
})
