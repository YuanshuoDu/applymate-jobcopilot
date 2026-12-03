import { beforeEach, describe, expect, it, vi } from "vitest"

import { recoverAnsweredQuestionContext, recoverAnsweredQuestionHistory } from "./question-answer-recovery.js"
import { readAnsweredObjectiveLocationRenewal, readTurnQuestionPlanningHistory, readTurnQuestionPlanningRenewal } from "./turns/turn-question-planning-history.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, OBJECTIVE_ANALYST_LOCATION_QUESTION } from "./turns/turn-question-contract.js"
import { recoverCanonicalTurnQuestionContext } from "./turns/turn-question-runtime-support.js"
import { questionId, questionItemId } from "./turns/turn-question-store-guards.js"

vi.mock("./turns/turn-question-planning-history.js", () => ({
  readTurnQuestionPlanningHistory: vi.fn(), readAnsweredObjectiveLocationRenewal: vi.fn(), readTurnQuestionPlanningRenewal: vi.fn(),
}))

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-2", leaseVersion: 2,
  leaseStartedAt: new Date("2026-10-02T00:00:00.000Z"), leaseExpiresAt: new Date("2026-10-02T00:01:00.000Z") }

function item(patch: Record<string, unknown> = {}) {
  return {
    id: "question-item", type: "question", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
    stepId: null, status: "completed", content: { waitKind: "question", questionId: "wait-1", toolCallId: "call-1",
      question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: "yes", answerAvailable: true }, ...patch,
  }
}
function events(startPatch: Record<string, unknown> = {}, answerPatch: Record<string, unknown> = {}) {
  return [
    { id: "started", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
      itemId: "question-item", type: "item.started", actor: "orchestrator", sequence: "10", correlationId: "question-item", causationId: "wait-1",
      payload: { itemId: "question-item", waitKind: "question", questionId: "[REDACTED]", toolCallId: "call-1" }, ...startPatch },
    { id: "answered", userId: "user-1", turnUserId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: null,
      itemId: "question-item", type: "question.answered", actor: "user", sequence: "11", correlationId: "wait-1", causationId: "question-item",
      payload: { waitKind: "question", waitId: "wait-1", itemId: "question-item", turnId: "turn-1", toolCallId: "call-1", status: "answered", answerAvailable: "[REDACTED]" }, ...answerPatch },
  ]
}
function questionEvents(itemId: string, waitId: string, callId: string, startSequence: string, answerSequence: string) {
  const [start, answer] = events()
  return [
    { ...start!, id: `started-${itemId}`, itemId, sequence: startSequence, correlationId: itemId, causationId: waitId,
      payload: { itemId, waitKind: "question", questionId: "[REDACTED]", toolCallId: callId } },
    { ...answer!, id: `answered-${itemId}`, itemId, sequence: answerSequence, correlationId: waitId, causationId: itemId,
      payload: { waitKind: "question", waitId, itemId, turnId: "turn-1", toolCallId: callId, status: "answered" } },
  ]
}
function client(itemRows: Record<string, unknown>[] = [item()], eventRows: Record<string, unknown>[] = events(),
  queryLog: string[] = [], renewalRows: Record<string, unknown>[] = []) {
  const value = { query: async (sql: string) => {
    queryLog.push(sql)
    if (sql.includes('SELECT active_turn."createdAt"')) return { rows: [{ createdAt: new Date("2026-10-07T00:00:00.000Z") }] }
    if (sql.includes('SELECT prior."id"')) return { rows: [] }
    if (sql.includes('AS "issuedAt"')) return { rows: renewalRows }
    return { rows: sql.includes('FROM "agent_items"') ? itemRows : eventRows }
  } }
  return value as never
}
function input(patch: Record<string, unknown> = {}) {
  return { lease, rootTaskId: "root-1", steps: [{ id: "step-1", taskId: "root-1" }],
    toolItems: [{ id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } }],
    existingHistory: [], ...patch } as never
}

describe("recoverAnsweredQuestionHistory", () => {
  beforeEach(() => vi.mocked(readTurnQuestionPlanningHistory).mockReset().mockResolvedValue([]))

  it("accepts broker-redacted event fields when the durable item and exact event lineage prove the answer", async () => {
    const redactedEvents = events()
    expect(redactedEvents[0].payload.questionId).toBe("[REDACTED]")
    expect(redactedEvents[1].payload.answerAvailable).toBe("[REDACTED]")
    const history = await recoverAnsweredQuestionHistory(client([item()], redactedEvents), input())
    expect(history).toEqual([
      { id: "agent-question:question-item:question", content: { role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }] } },
      { id: "agent-question:question-item:answer", content: { role: "user", type: "answer", questionId: "wait-1", text: "yes" } },
    ])
  })

  it("rejects a start event whose causation does not exactly match the durable question ID", async () => {
    await expect(recoverAnsweredQuestionHistory(client([item()], events({ causationId: "other-wait" })), input()))
      .rejects.toThrow("question_recovery_start_lineage_invalid")
  })

  it("still requires answer availability in the durable question item", async () => {
    const unavailable = item({ content: { ...item().content as object, answerAvailable: false } })
    await expect(recoverAnsweredQuestionHistory(client([unavailable], events()), input()))
      .rejects.toThrow("question_recovery_item_malformed")
  })

  it("accepts a directly fenced step and deduplicates a complete snapshot pair", async () => {
    const entries = await recoverAnsweredQuestionHistory(client([item({ stepId: "step-1" })]), input({ existingHistory: [
      { id: "agent-question:question-item:question", content: { role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }] } },
      { id: "agent-question:question-item:answer", content: { role: "user", type: "answer", questionId: "wait-1", text: "yes" } },
    ] }))
    expect(entries).toEqual([])
  })

  it("rejects an existing stable-ID pair when the answer precedes the question", async () => {
    await expect(recoverAnsweredQuestionHistory(client(), input({ existingHistory: [
      { id: "agent-question:question-item:answer", content: { role: "user", type: "answer", questionId: "wait-1", text: "yes" } },
      { id: "agent-question:question-item:question", content: { role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }] } },
    ] }))).rejects.toThrow("question_recovery_history_order_invalid")
  })

  it("rejects repeated existing question or answer stable IDs even when the entries match", async () => {
    const question = { id: "agent-question:question-item:question", content: {
      role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }],
    } }
    const answer = { id: "agent-question:question-item:answer", content: {
      role: "user", type: "answer", questionId: "wait-1", text: "yes",
    } }
    await expect(recoverAnsweredQuestionHistory(client(), input({ existingHistory: [question, question, answer] })))
      .rejects.toThrow("question_recovery_history_duplicate")
    await expect(recoverAnsweredQuestionHistory(client(), input({ existingHistory: [question, answer, answer] })))
      .rejects.toThrow("question_recovery_history_duplicate")
  })

  it("projects only question, direct step, and tool-call lineage with exact task scope", async () => {
    const rootQuestion = item({ taskId: "root-1", stepId: "step-1" })
    const rootEvents = events().map(event => ({ ...event, taskId: "root-1" })) as Record<string, unknown>[]
    await expect(recoverAnsweredQuestionHistory(client([rootQuestion], rootEvents), input({
      steps: [{ id: "step-1", taskId: "root-1" }],
      toolItems: [{ id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } }],
    }))).resolves.toHaveLength(2)
    await expect(recoverAnsweredQuestionHistory(client([item({ stepId: "step-1" })]), input()))
      .resolves.toHaveLength(2)
    await expect(recoverAnsweredQuestionHistory(client(), input({
      toolItems: [{ id: "call-item", stepId: "other-step", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } }],
    }))).rejects.toThrow("question_recovery_step_missing")
  })

  it("accepts only the broker's user-scoped null-task answer event for a root-owned question", async () => {
    const rootQuestion = item({ taskId: "root-1", stepId: "step-1" })
    const start = { ...events()[0]!, taskId: "root-1" }
    await expect(recoverAnsweredQuestionHistory(client([rootQuestion], [start, events()[1]!]), input()))
      .resolves.toHaveLength(2)
    await expect(recoverAnsweredQuestionHistory(client([rootQuestion], [start, { ...events()[1]!, taskId: "foreign-root" }]), input()))
      .rejects.toThrow("question_recovery_event_scope_invalid")
    await expect(recoverAnsweredQuestionHistory(client([rootQuestion], [start, { ...events()[1]!, actor: "system" }]), input()))
      .rejects.toThrow("question_recovery_event_scope_invalid")
  })

  it("attaches a turn-scoped null-task wait only to the unique matching root-task call and step", async () => {
    const directQuestion = item({ stepId: "step-1" })
    const matchingCall = { id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } }
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input())).resolves.toHaveLength(2)
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({
      toolItems: [{ ...matchingCall, taskId: "foreign-root" }],
    }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({
      toolItems: [{ ...matchingCall, stepId: "other-step" }],
    }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({
      steps: [{ id: "step-1", taskId: "foreign-root" }],
    }))).rejects.toThrow("question_recovery_step_invalid")
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({
      toolItems: [matchingCall, { ...matchingCall, id: "duplicate-call-item" }],
    }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({ steps: [] })))
      .rejects.toThrow("question_recovery_step_invalid")
    await expect(recoverAnsweredQuestionHistory(client([directQuestion]), input({ toolItems: [] })))
      .rejects.toThrow("question_recovery_tool_lineage_invalid")
  })

  it("rejects a task-root direct-step question without a tool-call ID before reading events", async () => {
    const queryLog: string[] = []
    const missingCall = item({ taskId: "root-1", stepId: "step-1", content: { ...item().content as object, toolCallId: null } })
    await expect(recoverAnsweredQuestionHistory(client([missingCall], events(), queryLog), input()))
      .rejects.toThrow("question_recovery_tool_lineage_invalid")
    expect(queryLog).toHaveLength(1)
    expect(queryLog[0]).toContain('FROM "agent_items"')
  })

  it("rejects null-task tool lineage when the canonical root task is missing", async () => {
    const queryLog: string[] = []
    const nullTaskCall = { id: "call-item", stepId: "step-1", taskId: null, type: "tool_call", content: { toolCallId: "call-1" } }
    await expect(recoverAnsweredQuestionHistory(client([item()], events(), queryLog), input({
      rootTaskId: null,
      steps: [{ id: "step-1", taskId: null }],
      toolItems: [nullTaskCall],
    }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    expect(queryLog).toHaveLength(1)
  })

  it("adds only the missing answer when the matching question is already in snapshot history", async () => {
    const entries = await recoverAnsweredQuestionHistory(client(), input({ existingHistory: [
      { id: "agent-question:question-item:question", content: { role: "assistant", type: "question", question: "Continue?", options: [{ label: "Yes", value: "yes" }] } },
    ] }))
    expect(entries.map(entry => entry.id)).toEqual(["agent-question:question-item:answer"])
  })

  it("deduplicates equivalent snapshot JSON when top-level and nested object keys are reordered", async () => {
    const entries = await recoverAnsweredQuestionHistory(client(), input({ existingHistory: [
      { id: "agent-question:question-item:question", content: { options: [{ value: "yes", label: "Yes" }], question: "Continue?", type: "question", role: "assistant" } },
      { id: "agent-question:question-item:answer", content: { text: "yes", questionId: "wait-1", type: "answer", role: "user" } },
    ] }))
    expect(entries).toEqual([])
  })

  it("fails closed when question events have a different task scope", async () => {
    const rootScopedEvents = events().map(event => ({ ...event, taskId: "root-1" })) as Record<string, unknown>[]
    await expect(recoverAnsweredQuestionHistory(
      client([item({ taskId: null })], rootScopedEvents), input(),
    )).rejects.toThrow("question_recovery_event_scope_invalid")
    await expect(recoverAnsweredQuestionHistory(
      client([item({ taskId: "root-1" })], events()), input({
        steps: [{ id: "step-1", taskId: "root-1" }],
        toolItems: [{ id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } }],
      }),
    )).rejects.toThrow("question_recovery_event_scope_invalid")
  })

  it("is inert for an unanswered question with no matching answer event", async () => {
    const pending = item({ status: "started", content: { waitKind: "question", questionId: "wait-1", toolCallId: "call-1",
      question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: null, answerAvailable: false } })
    await expect(recoverAnsweredQuestionHistory(client([pending], []), input())).resolves.toEqual([])
  })

  it("fails closed when an unanswered question row has a durable answered-event claim", async () => {
    const pending = item({ status: "started", content: { waitKind: "question", questionId: "wait-1", toolCallId: "call-1",
      question: "Continue?", options: [{ label: "Yes", value: "yes" }], answer: null, answerAvailable: false } })
    await expect(recoverAnsweredQuestionHistory(client([pending], events()), input()))
      .rejects.toThrow("question_recovery_item_malformed")
  })

  it("is inert for rows that are not question items and normal unanswered rows", async () => {
    const neighboringTurn = { id: "turn-1", sessionId: "session-1", turnId: "turn-1", status: "in_progress", rootTaskId: "root-1" }
    const unanswered = item({ status: "started", content: { ...item().content as object, answer: null, answerAvailable: false } })
    await expect(recoverAnsweredQuestionHistory(client([neighboringTurn], []), input())).resolves.toEqual([])
    await expect(recoverAnsweredQuestionHistory(client([unanswered], []), input())).resolves.toEqual([])
  })

  it("rejects an answered question candidate without its durable item ID", async () => {
    await expect(recoverAnsweredQuestionHistory(client([item({ id: null })]), input()))
      .rejects.toThrow("question_recovery_item_id_invalid")
  })

  it.each([
    ["foreign user", { userId: "other-user" }, events()],
    ["foreign session", { sessionId: "other-session" }, events()],
    ["foreign turn", { turnId: "other-turn" }, events()],
    ["foreign task", { taskId: "child-task" }, events()],
    ["missing step", {}, events()],
    ["mismatched question event", {}, events({}, { correlationId: "other-wait" })],
    ["wrong answer actor", {}, events({}, { actor: "system" })],
    ["answer before start", {}, events()],
    ["missing answer text", {}, events()],
  ])("fails closed for answered candidate with %s", async (label, itemPatch, eventRows) => {
    if (label === "answer before start") eventRows[1].sequence = "9"
    if (label === "missing answer text") itemPatch = { content: { ...item().content as object, answer: null } }
    await expect(recoverAnsweredQuestionHistory(client([item(itemPatch)], eventRows), input({
      ...(label === "missing step" ? { toolItems: [] } : {}),
    }))).rejects.toThrow()
  })

  it.each([
    ["missing answer event", item(), [events()[0]]],
    ["duplicate answer event", item(), [...events(), events()[1]]],
    ["missing start event", item(), [events()[1]]],
    ["mismatched answer causation", item(), events({}, { causationId: "other-item" })],
    ["empty answer", item({ content: { ...item().content as object, answer: " " } }), events()],
    ["malformed options", item({ content: { ...item().content as object, options: [{ label: "Yes" }] } }), events()],
    ["wrong item wait kind", item({ content: { ...item().content as object, waitKind: "approval" } }), events()],
    ["unavailable answer", item({ content: { ...item().content as object, answerAvailable: false } }), events()],
    ["duplicate question item", item(), events()],
  ])("fails closed for answered candidate with %s", async (label, question, eventRows) => {
    const questionRows = label === "duplicate question item" ? [question, item({ id: "question-item-2" })] : [question]
    await expect(recoverAnsweredQuestionHistory(client(questionRows, eventRows), input())).rejects.toThrow()
  })

  it("fails closed for absent and ambiguous tool-call-to-step lineage", async () => {
    await expect(recoverAnsweredQuestionHistory(client(), input({ toolItems: [] }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    await expect(recoverAnsweredQuestionHistory(client(), input({ toolItems: [
      { type: "tool_call", stepId: "step-1", content: { toolCallId: "call-1" } },
      { type: "tool_call", stepId: "step-1", content: { toolCallId: "call-1" } },
    ] }))).rejects.toThrow("question_recovery_tool_lineage_invalid")
    await expect(recoverAnsweredQuestionHistory(client(), input({ steps: [], toolItems: [
      { type: "tool_call", stepId: null, taskId: "root-1", content: { toolCallId: "call-1" } },
    ] }))).rejects.toThrow("question_recovery_step_missing")
  })

  it("fails closed for a conflicting stable ID or an answer-only snapshot entry", async () => {
    await expect(recoverAnsweredQuestionHistory(client(), input({ existingHistory: [
      { id: "agent-question:question-item:question", content: "different" },
    ] }))).rejects.toThrow("question_recovery_history_collision")
    await expect(recoverAnsweredQuestionHistory(client(), input({ existingHistory: [
      { id: "agent-question:question-item:answer", content: { role: "user", type: "answer", questionId: "wait-1", text: "yes" } },
    ] }))).rejects.toThrow("question_recovery_history_pair_incomplete")
  })

  it("projects planning metadata only for the latest validated answered question", async () => {
    const wait1 = questionId(lease, "step-1", "call-1"), wait2 = questionId(lease, "step-2", "call-2")
    const first = item({ id: questionItemId(wait1), content: { ...item().content as object, questionId: wait1 } })
    const second = item({ id: questionItemId(wait2), content: { ...item().content as object, questionId: wait2, toolCallId: "call-2" } })
    const summary = { observedPlanRevision: 1, graphRevisionAtAsk: 2, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "5" }
    vi.mocked(readTurnQuestionPlanningHistory).mockResolvedValueOnce([summary])

    const recovered = await recoverAnsweredQuestionContext(client([first, second], [...questionEvents(first.id as string, wait1, "call-1", "10", "13"),
      ...questionEvents(second.id as string, wait2, "call-2", "11", "12")]), input({
      steps: [{ id: "step-1", taskId: "root-1", ordinal: 0, attempt: 1 }, { id: "step-2", taskId: "root-1", ordinal: 1, attempt: 1 }],
      toolItems: [
        { id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } },
        { id: "call-item-2", stepId: "step-2", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-2" } },
      ],
    }))

    expect(recovered.history).toHaveLength(4)
    expect(recovered.history.map(entry => entry.id)).toEqual([
      `agent-question:${second.id}:question`, `agent-question:${second.id}:answer`,
      `agent-question:${first.id}:question`, `agent-question:${first.id}:answer`,
    ])
    expect(recovered.planningClarifications).toEqual([summary])
    expect(recovered.planningClarificationHistoryPair).toEqual({
      questionEntryId: `agent-question:${second.id}:question`,
      answerEntryId: `agent-question:${second.id}:answer`,
    })
    expect(readTurnQuestionPlanningHistory).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
    }, [{ stepId: "step-2", toolCallId: "call-2", waitId: wait2, questionItemId: questionItemId(wait2) }])
  })

  it("denies active native recovery when neither a verified issuance nor an eligible renewal source exists", async () => {
    const wait = questionId(lease, "step-1", "call-1"), itemId = questionItemId(wait)
    const native = item({ id: itemId, stepId: "step-1", taskId: "root-1",
      content: { ...item().content as object, questionId: wait, question: OBJECTIVE_ANALYST_LOCATION_QUESTION } })
    const events = questionEvents(itemId, wait, "call-1", "10", "12")
      .map(event => ({ ...event, taskId: event.type === "item.started" ? "root-1" : null }))
    vi.mocked(readTurnQuestionPlanningRenewal).mockResolvedValueOnce({ summary: null })
    await expect(recoverAnsweredQuestionContext(client([native], events), input({ locationRenewalLease: lease,
      toolItems: [{ id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call",
        content: { toolCallId: "call-1", toolName: "agent.ask_user", input: { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE } } }],
    }))).rejects.toMatchObject({ code: "question_conflict" })
  })

  it.each([false, true])("restores a registered native replacement and quarantines the old answer (answered %s)", async answered => {
    const owner = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: "root-1" }
    const oldStep = "old-step", stepId = "new-step", oldCall = "old-call", toolCallId = "new-call"
    const oldWait = questionId(owner, oldStep, oldCall), newWait = questionId(owner, stepId, toolCallId)
    const oldItem = questionItemId(oldWait), newItem = questionItemId(newWait)
    const option = (value: string) => ({ label: "Dublin", value })
    const row = (id: string, stepId: string, callId: string, waitId: string, value: string) => item({
      id, stepId, taskId: owner.rootTaskId, content: { waitKind: "question", questionId: waitId, toolCallId: callId,
        question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: [option(value)], answer: value, answerAvailable: true },
    })
    const rootEvents = (...args: Parameters<typeof questionEvents>) => questionEvents(...args)
      .map(event => ({ ...event, taskId: event.type === "item.started" ? owner.rootTaskId : null }))
    const oldRow = row(oldItem, oldStep, oldCall, oldWait, "old-option")
    const newRow = row(newItem, stepId, toolCallId, newWait, "new-option")
    const issuanceEventId = "replacement-issue"
    const source = { sourceStepId: oldStep, sourceStepOrdinal: 1, sourceCallId: oldCall, sourceWaitId: oldWait, sourceQuestionItemId: oldItem,
      rootAttemptCount: 1, graphRevision: 3, objectiveScopeDigest: "sha256:" + "a".repeat(64), criterionId: "candidate-location",
      answerEventId: `answered-${oldItem}`, sourceAnswerSequence: "12", wakeupEventId: "old-wake", resumeEventId: "old-resume",
      scout: { nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "b".repeat(64),
        resultDigest: "c".repeat(64), evidenceDigest: "d".repeat(64), reportDigest: "e".repeat(64) } }
    const linkRow = { type: "agent.plan.objective_location_question", actor: "orchestrator", taskId: owner.rootTaskId, turnId: owner.turnId,
      itemId: null, causationId: issuanceEventId, correlationId: owner.turnId, sequence: "20", issuedAt: "17", published: false,
      idempotencyKey: "turn:turn-1:event:objective-location-question-renewal:root-1",
      payload: { ...owner, schemaVersion: "agent-harness.v2.objective-location-question-renewal.v1", stepId, toolCallId, issuanceEventId, source } }
    const summary = { observedPlanRevision: 3, graphRevisionAtAsk: 3, pendingSteerCount: 0, unconsumedSteerCount: 0, inputThroughSequence: "16" }
    vi.mocked(readAnsweredObjectiveLocationRenewal).mockReset().mockResolvedValue(summary)
    const steps = [{ id: oldStep, taskId: owner.rootTaskId }, { id: stepId, taskId: owner.rootTaskId }]
    const toolItems = [[oldStep, oldCall], [stepId, toolCallId]].map(([id, call]) => ({
      id: `call-item:${call}`, stepId: id, taskId: owner.rootTaskId, type: "tool_call",
      content: { toolCallId: call, toolName: "agent.ask_user", input: { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE } },
    }))
    const scenarioClient = client(answered ? [oldRow, newRow] : [oldRow], [...rootEvents(oldItem, oldWait, oldCall, "10", "12"),
      ...(answered ? rootEvents(newItem, newWait, toolCallId, "18", "22") : [])], [], [linkRow])
    const result = await recoverCanonicalTurnQuestionContext({ client: scenarioClient, lease, rootTaskId: owner.rootTaskId,
      steps, toolItems, locationRenewalLease: lease, renewalScope: { userId: owner.userId }, priorHistory: [],
      snapshot: { system: [], profile: [], businessRefs: [], toolObservations: [], steerHistory: [
        { id: `agent-question:${oldItem}:question`, content: { role: "assistant", type: "question",
          question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: [option("old-option")] } },
        { id: `agent-question:${oldItem}:answer`, content: { role: "user", type: "answer", questionId: oldWait, text: "old-option" } },
      ] } })
    expect(result.steerHistory.map(entry => entry.id)).toEqual(answered
      ? [`agent-question:${newItem}:question`, `agent-question:${newItem}:answer`] : [])
    expect(JSON.stringify(result)).not.toContain("old-option")
    expect(result.planningClarifications).toEqual(answered ? [summary] : [])
    if (answered) expect(readAnsweredObjectiveLocationRenewal).toHaveBeenCalledExactlyOnceWith(scenarioClient, owner,
      { ...linkRow.payload, linkedAt: 20n }, lease)
    else expect(readAnsweredObjectiveLocationRenewal).not.toHaveBeenCalled()
  })

  it("does not fall back to an older receipt when the latest answered question is legacy", async () => {
    const wait1 = questionId(lease, "step-1", "call-1")
    vi.mocked(readTurnQuestionPlanningHistory).mockImplementation(async (_client, _owner, waits = []) =>
      waits.some(wait => wait.waitId === wait1)
        ? [{ observedPlanRevision: 0, graphRevisionAtAsk: 1, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "2" }]
        : [])
    const first = item({ id: questionItemId(wait1), content: { ...item().content as object, questionId: wait1 } })
    const second = item({ id: "question-item-2", content: { ...item().content as object, questionId: "legacy-wait-2", toolCallId: "call-2" } })
    const recovered = await recoverAnsweredQuestionContext(client([first, second], [...questionEvents(first.id as string, wait1, "call-1", "10", "13"),
      ...questionEvents(second.id as string, "legacy-wait-2", "call-2", "11", "12")]), input({
      steps: [{ id: "step-1", taskId: "root-1", ordinal: 0, attempt: 1 }, { id: "step-2", taskId: "root-1", ordinal: 1, attempt: 1 }],
      toolItems: [
        { id: "call-item", stepId: "step-1", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-1" } },
        { id: "call-item-2", stepId: "step-2", taskId: "root-1", type: "tool_call", content: { toolCallId: "call-2" } },
      ],
    }))

    expect(recovered.history).toHaveLength(4)
    expect(recovered.planningClarifications).toEqual([])
    expect(recovered).not.toHaveProperty("planningClarificationHistoryPair")
    expect(readTurnQuestionPlanningHistory).toHaveBeenCalledOnce()
    expect(vi.mocked(readTurnQuestionPlanningHistory).mock.calls[0]?.[2]).toEqual([
      { stepId: "step-2", toolCallId: "call-2", waitId: "legacy-wait-2", questionItemId: "question-item-2" },
    ])
  })

  it("fails closed when the latest legacy question has a present malformed planning receipt", async () => {
    vi.mocked(readTurnQuestionPlanningHistory).mockRejectedValueOnce(new Error("question_conflict"))
    await expect(recoverAnsweredQuestionContext(client([item()]), input())).rejects.toThrow("question_conflict")
    expect(vi.mocked(readTurnQuestionPlanningHistory).mock.calls[0]?.[2]).toEqual([
      { stepId: "step-1", toolCallId: "call-1", waitId: "wait-1", questionItemId: "question-item" },
    ])
  })
})
