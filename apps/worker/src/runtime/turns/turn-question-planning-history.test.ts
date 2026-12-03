import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { hashContent, redactAgentEvent } from "@jobcopilot/shared"
import * as taskGraph from "../subagents/task-graph-pg-state.js"
import * as steerProof from "../subagents/task-graph-confirmed-location-steer.js"
import * as locationBinding from "../subagents/task-graph-analyst-location-binding.js"
import * as renewalSource from "./turn-question-objective-location-renewal.js"
import { describe, expect, it, vi } from "vitest"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "./turn-question-store-guards.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, OBJECTIVE_ANALYST_LOCATION_QUESTION, parseTurnQuestionArguments, TURN_QUESTION_INTENT_SCHEMA } from "./turn-question-contract.js"
import { issueNativeQuestionControlReceipt } from "./native-question-attestation.js"
import {
  readAnsweredObjectiveLocationRenewal, readTurnQuestionPlanningHistory, readTurnQuestionPlanningWait,
} from "./turn-question-planning-history.js"
import { turnQuestionPlanningEventKey, TURN_QUESTION_PLANNING_EVENT_TYPE, TURN_QUESTION_PLANNING_SCHEMA_VERSION } from "./turn-question-planning-contract.js"

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const intent = { schemaVersion: TURN_QUESTION_INTENT_SCHEMA, kind: "user_question", stage: "user_input",
  question: "Which option works?", options: [{ label: "A", value: "a" }] }
const first = { stepId: "step-1", toolCallId: "call-1", waitId: questionId(owner, "step-1", "call-1"), questionItemId: "" }
const second = { stepId: "step-2", toolCallId: "call-2", waitId: questionId(owner, "step-2", "call-2"), questionItemId: "" }
first.questionItemId = questionItemId(first.waitId); second.questionItemId = questionItemId(second.waitId)

function event(wait: typeof first, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `event-${wait.waitId}`, sessionId: owner.sessionId, turnId: owner.turnId, itemId: null, taskId: owner.rootTaskId,
    type: TURN_QUESTION_PLANNING_EVENT_TYPE, actor: "orchestrator", correlationId: owner.turnId, causationId: null,
    idempotencyKey: turnQuestionPlanningEventKey(owner.turnId, wait.waitId), sequence: "9",
    payload: { schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION, sessionId: owner.sessionId, turnId: owner.turnId,
      rootTaskId: owner.rootTaskId, stepId: wait.stepId, toolCallId: wait.toolCallId, waitId: wait.waitId,
      questionItemId: wait.questionItemId, observedPlanRevision: 2, graphRevisionAtAsk: 3,
      pendingSteers: [{ id: `steer-${wait.stepId}`, acceptedSequence: "8", status: "accepted", consumedByStepId: null, consumingOrdinal: null }],
      inputCheckpoint: { throughSequence: "8", consumedInputIds: ["original"] } }, ...overrides }
}

type StructuredFixture = { input: unknown; result: unknown; issuance: readonly Record<string, unknown>[];
  resumeEvents?: readonly Record<string, unknown>[]; currentLease?: readonly Record<string, unknown>[] }
const objectiveGoal = "Discover roles"
const objectiveInput = { goal: objectiveGoal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v2",
    requirements: [{ id: "where", check: { kind: "candidate_location_in", locations: ["Dublin", "Berlin"] } }] } }

function client(events: readonly Record<string, unknown>[], answered = true, questionContent: Record<string, unknown> = {},
  structured?: StructuredFixture) {
  const queries: string[] = [], parameters: (readonly unknown[] | undefined)[] = []
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    queries.push(sql)
    parameters.push(values)
    if (sql.includes('SELECT turn."input"')) return { rows: [{ input: objectiveInput, goal: objectiveGoal, successCriteria: [],
      attemptCount: 1, inputThroughSequence: "8" }] }
    if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: owner.turnId }], rowCount: 1 }
    if (sql.includes('AS "planningSequence"')) return { rows: structured?.issuance ?? [] }
    if (sql.includes('AS "currentSequence"')) return { rows: structured?.currentLease ?? [] }
    if (sql.includes('ORDER BY "sequence" LIMIT 5')) return { rows: structured?.resumeEvents ?? [] }
    if (sql.includes('FROM "agent_events"')) {
      const keys = values?.[1] as readonly string[] | undefined, waitIds = values?.[3] as readonly string[] | undefined
      const questionItemIds = values?.[8] as readonly string[] | undefined
      const rows = events.filter(row => {
        const payload = row.payload as Record<string, unknown> | undefined
        return keys?.includes(String(row.idempotencyKey)) || (row.turnId === owner.turnId
          && (waitIds?.includes(String(payload?.waitId)) || questionItemIds?.includes(String(payload?.questionItemId)))
          && (row.type === TURN_QUESTION_PLANNING_EVENT_TYPE || payload?.schemaVersion === TURN_QUESTION_PLANNING_SCHEMA_VERSION))
      })
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM "agent_items"') && sql.includes("'tool_call'")) return { rows: [{ id: "call-item", userId: owner.userId, status: "completed",
      content: { toolCallId: values?.[4], toolName: "agent.ask_user", toolVersion: "1", status: "completed", errorCode: null,
        input: structured?.input ?? { question: intent.question, choices: intent.options } } }], rowCount: 1 }
    if (sql.includes('FROM "agent_items"') && sql.includes("'tool_result'")) return { rows: [{ id: "result-item", status: "completed",
      content: structured?.result ?? { toolCallId: values?.[4], output: intent, errorCode: null } }], rowCount: 1 }
    if (sql.includes('FROM "agent_items"') && sql.includes('item."id" = $1')) {
      if (values?.[4] !== owner.rootTaskId) return { rows: [], rowCount: 0 }
      return { rows: [{ stepId: values?.[0] === first.questionItemId ? first.stepId : second.stepId,
      taskId: owner.rootTaskId, type: "question", status: answered ? "completed" : "started", content: {
        waitKind: "question", questionId: values?.[0] === first.questionItemId ? first.waitId : second.waitId,
        toolCallId: values?.[0] === first.questionItemId ? first.toolCallId : second.toolCallId, stage: "user_input",
        question: intent.question, options: intent.options, answer: answered ? "A" : null, answerAvailable: answered,
        ...questionContent,
      } }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_steps"')) {
      const stepId = String(values?.[0])
      const stored = events.find(row => (row.payload as Record<string, unknown>)?.stepId === stepId)
      return { rows: stored ? [{ id: stepId, taskId: owner.rootTaskId, attempt: 1,
        inputThroughSequence: "99", consumedInputIds: ["later-input"] }] : [], rowCount: stored ? 1 : 0 }
    }
    if (sql.includes('FROM "agent_outbox"')) return { rows: [], rowCount: 0 }
    return { rows: [], rowCount: 0 }
  })
  return { query: query as unknown as TurnQuestionQueryClient["query"], queries, parameters }
}

describe("turn question planning clarification history", () => {
  it("checks the structured options against private issuance and returns only the legacy summary fields", async () => {
    const input = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }
    const attestation = issueNativeQuestionControlReceipt({
      identity: { ...owner, stepId: first.stepId, taskId: owner.rootTaskId },
      toolCallId: first.toolCallId, toolName: "agent.ask_user", toolVersion: "1",
      actorRole: "orchestrator", capabilities: ["canManageChildren"], requestInput: input, effectiveInput: input,
      toolOutput: parseTurnQuestionArguments(input),
    })!.attestation
    const result = { toolCallId: first.toolCallId, errorCode: null,
      output: { question: "[REDACTED]", choices: [] }, nativeQuestionAttestation: attestation }
    const plan = event(first, { sequence: "13" }), locations = ["berlin", "dublin"]
    const issuance = { ...plan, id: "objective-location-event", type: "agent.plan.objective_location_question", sequence: "10",
      idempotencyKey: `turn:${owner.turnId}:event:objective-location-question:${first.waitId}`, planning: plan.payload, planningSequence: "13",
      published: false, payload: { ...owner, ...first, schemaVersion: "agent-harness.v2.objective-location-question.v1", rootAttemptCount: 1,
        callItemId: "call-item", resultItemId: "result-item", graphRevisionAtAsk: 3, inputThroughSequence: "8",
        criterionId: "where", confirmedLocationSteerSequence: null, locations,
        objectiveScopeDigest: hashContent({ goal: objectiveGoal, criteria: [objectiveGoal],
          requirements: [{ id: "where", kind: "candidate_location_in", locations }] }) } }
    const options = locations.map(label => ({ label, value: `objective-location:v1_${hashContent([first.waitId, label]).slice("sha256:".length)}` }))
    const content = { question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options, answer: options[1]!.value, answeredAt: "2026-12-01T10:00:00.000Z" }
    const good = client([plan], true, content, { input, result, issuance: [issuance] })
    await expect(readTurnQuestionPlanningHistory(good, owner, [first])).resolves.toEqual([{
      observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8",
    }])
    const missing = client([plan], true, content, { input, result, issuance: [] })
    await expect(readTurnQuestionPlanningHistory(missing, owner, [first])).rejects.toMatchObject({ code: "question_conflict" })
  })

  it("rechecks the resumed replacement under the active lease and preserves the strict historical read after a valid Analyst bind", async () => {
    const input = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }, lease = { ownerId: "new-worker", leaseVersion: 4 }
    const scope = { ...owner, parentTaskId: owner.rootTaskId }
    const locations = ["berlin", "dublin"], issuanceEventId = "new-location-issue"
    const objectiveScopeDigest = hashContent({ goal: objectiveGoal, criteria: [objectiveGoal],
      requirements: [{ id: "where", kind: "candidate_location_in", locations }] })
    const attestation = issueNativeQuestionControlReceipt({
      identity: { ...owner, stepId: second.stepId, taskId: owner.rootTaskId }, toolCallId: second.toolCallId,
      toolName: "agent.ask_user", toolVersion: "1", actorRole: "orchestrator", capabilities: ["canManageChildren"],
      requestInput: input, effectiveInput: input, toolOutput: parseTurnQuestionArguments(input),
    })!.attestation
    const result = { toolCallId: second.toolCallId, errorCode: null,
      output: { question: "[REDACTED]", choices: [] }, nativeQuestionAttestation: attestation }
    const plan = event(second, { sequence: "24" })
    const issuance = { ...plan, id: issuanceEventId, type: "agent.plan.objective_location_question", sequence: "21",
      idempotencyKey: `turn:${owner.turnId}:event:objective-location-question:${second.waitId}`, planning: plan.payload, planningSequence: "24",
      published: false, payload: { ...owner, ...second, schemaVersion: "agent-harness.v2.objective-location-question.v1", rootAttemptCount: 1,
        callItemId: "call-item", resultItemId: "result-item", graphRevisionAtAsk: 3, inputThroughSequence: "8",
        criterionId: "where", confirmedLocationSteerSequence: null, locations, objectiveScopeDigest } }
    const options = locations.map(label => ({ label, value: `objective-location:v1_${hashContent([second.waitId, label]).slice(7)}` }))
    const content = { question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options, answer: options[1]!.value,
      answeredAt: "2026-10-21T10:00:00.000Z" }
    const { turnId, sessionId, rootTaskId } = owner, { waitId, questionItemId: itemId, toolCallId } = second
    const identity = { waitKind: "question", waitId, itemId, turnId, toolCallId, status: "answered" },
      payload = { ...identity, nextTurnRevision: 7, answerAvailable: true }
    const route = { sessionId, turnId, itemId, actor: "user" as const, taskId: null,
      correlationId: turnId, causationId: "answer-new", outboxTopic: "agent.turn.wakeup" }
    const resumeEvents = [
      { sessionId, turnId, id: "question-started", sequence: "23", type: "item.started", actor: "orchestrator", taskId: rootTaskId,
        itemId, correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
        payload: { itemId, waitKind: "question", questionId: waitId, toolCallId } },
      { sessionId, turnId, id: "answer-new", sequence: "26", type: "question.answered", actor: "user", taskId: null,
        itemId, correlationId: waitId, causationId: itemId, idempotencyKey: "agent-wait-command:answer-new", payload },
      { ...route, id: "wake-new", sequence: "27", type: "turn.wakeup", idempotencyKey: "agent-wait-command:answer-new:wakeup",
        payload: redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing: route }).data },
      { sessionId, turnId, id: "resume-new", sequence: "28", type: "turn.resumed", actor: "system", taskId: null,
        itemId, correlationId: turnId, causationId: "wake-new", idempotencyKey: "agent-wakeup:wake-new:resumed",
        payload: { ...identity, resumedFromEventId: "wake-new" } },
    ]
    const scout = { nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "a".repeat(64), resultDigest: "b".repeat(64),
      evidenceDigest: "c".repeat(64), reportDigest: "d".repeat(64) }
    const link: renewalSource.ReadLocationRenewalLink = { ...owner, schemaVersion: "agent-harness.v2.objective-location-question-renewal.v1",
      stepId: second.stepId, toolCallId, issuanceEventId, linkedAt: 25n,
      source: { sourceStepId: first.stepId, sourceStepOrdinal: 1, sourceCallId: first.toolCallId, sourceWaitId: first.waitId,
        sourceQuestionItemId: first.questionItemId, rootAttemptCount: 1, graphRevision: 3, objectiveScopeDigest, criterionId: "where",
        answerEventId: "old-answer", sourceAnswerSequence: "13", wakeupEventId: "old-wake", resumeEventId: "old-resume", scout } }
    const state = { input, result, issuance: [issuance], resumeEvents, currentLease: [{ currentSequence: "30" }] }
    const db = client([plan], true, content, state)
    const matchingGraph = { state: { revision: 3 }, snapshot: { nodes: [] } }
    const graph = vi.spyOn(taskGraph, "loadTaskGraph").mockResolvedValue(matchingGraph as never)
    const retained = vi.spyOn(renewalSource, "readRetainedLocationScout").mockResolvedValue(scout)
    const steer = vi.spyOn(steerProof, "readTaskGraphConfirmedLocationSteer").mockResolvedValue({ kind: "absent" })
    const binding = vi.spyOn(locationBinding, "readObjectiveAnalystLocationPlanBinding").mockResolvedValue({ kind: "bound",
      binding: { answer: { issuanceEventId } } } as never)
    const renewedSummary = { observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8" }
    try {
      await expect(readAnsweredObjectiveLocationRenewal(db, owner, link, lease)).resolves.toEqual(renewedSummary)
      expect(db.parameters).toContainEqual([sessionId, owner.userId, turnId, rootTaskId, lease.ownerId, lease.leaseVersion, 1, "8"])
      const graphWithDrift = { ...matchingGraph, state: { revision: 4 } }
      graph.mockResolvedValueOnce(graphWithDrift as never)
      await expect(readAnsweredObjectiveLocationRenewal(db, owner, link, lease)).rejects.toMatchObject({ code: "question_conflict" })
      steer.mockResolvedValueOnce({ kind: "confirmed", acceptedInputSequence: 29n, acceptedInputId: "other-steer", locations: ["berlin"] })
      await expect(readAnsweredObjectiveLocationRenewal(db, owner, link, lease)).rejects.toMatchObject({ code: "question_conflict" })
      const analyst = { templateId: "analyst", dependsOn: [scout.nodeKey] }
      graph.mockResolvedValueOnce({ ...graphWithDrift, snapshot: { nodes: [analyst] } } as never)
      await expect(readAnsweredObjectiveLocationRenewal(db, owner, link, lease)).resolves.toEqual(renewedSummary)
      expect(binding).toHaveBeenCalledWith(db, scope, expect.anything(), analyst)
      const historical = client([plan], true, content, { ...state, currentLease: [] })
      await expect(readAnsweredObjectiveLocationRenewal(historical, owner, link)).resolves.toEqual(renewedSummary)
      expect(historical.queries.some(sql => sql.includes('AS "currentSequence"'))).toBe(false)
      const noResume = client([plan], true, content, { ...state, resumeEvents: resumeEvents.slice(0, -1) })
      await expect(readAnsweredObjectiveLocationRenewal(noResume, owner, link)).rejects.toMatchObject({ code: "question_conflict" })
    } finally { graph.mockRestore(); retained.mockRestore(); steer.mockRestore(); binding.mockRestore() }
  })

  it("returns only the safe summary from the validated receipt and owned Step linkage", async () => {
    const db = client([event(first)])
    await expect(readTurnQuestionPlanningHistory(db, owner, [first])).resolves.toEqual([{
      observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8",
    }])
    expect(db.queries.some(sql => sql.includes('"agent_inputs"') || sql.includes('"task_graph"'))).toBe(false)
    expect(db.queries.some(sql => sql.includes('"sequence"') && sql.includes('FROM "agent_events"'))).toBe(true)
    expect(db.queries.some(sql => sql.includes('SELECT event."actor"') && sql.includes('FROM "agent_events"'))).toBe(false)
    expect(db.queries.some(sql => sql.includes('INSERT INTO'))).toBe(false)
    const stepQuery = db.queries.find(sql => sql.includes('FROM "agent_steps"'))
    expect(stepQuery).not.toContain('inputThroughSequence')
    expect(stepQuery).not.toContain('consumedInputIds')
    const eventQueryIndex = db.queries.findIndex(sql => sql.includes('SELECT event."id"'))
    expect(db.queries[eventQueryIndex]).toContain('event."type" = $7')
    expect(db.queries[eventQueryIndex]).toContain('event."payload"->>\'schemaVersion\' = $8')
    expect(db.parameters[eventQueryIndex]).toEqual(expect.arrayContaining([TURN_QUESTION_PLANNING_EVENT_TYPE, TURN_QUESTION_PLANNING_SCHEMA_VERSION]))
  })

  it("omits legacy missing receipts and preserves answered lineage order for present receipts", async () => {
    const secondEvent = event(second)
    secondEvent.payload = { ...(secondEvent.payload as Record<string, unknown>), observedPlanRevision: 7, graphRevisionAtAsk: 8 }
    const db = client([secondEvent, event(first)])
    await expect(readTurnQuestionPlanningHistory(db, owner, [first, second])).resolves.toEqual([
      { observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8" },
      { observedPlanRevision: 7, graphRevisionAtAsk: 8, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8" },
    ])
    await expect(readTurnQuestionPlanningHistory(client([event(second)]), owner, [first])).resolves.toEqual([])
  })

  it("validates an existing unanswered wait but does not backfill an absent legacy wait", async () => {
    const db = client([event(first)], false)
    await expect(readTurnQuestionPlanningWait(db, owner, first)).resolves.toMatchObject({ graphRevisionAtAsk: 3 })
    const missing = client([])
    await expect(readTurnQuestionPlanningWait(missing, owner, first)).resolves.toBeNull()
    expect(missing.queries.some(sql => sql.includes("INSERT INTO"))).toBe(false)
  })

  it("accepts a canonical broker timestamp on an answered question item", async () => {
    const answeredAt = "2026-10-21T10:00:00.000Z"
    await expect(readTurnQuestionPlanningHistory(client([event(first)], true, { answeredAt }), owner, [first])).resolves.toHaveLength(1)
  })

  it.each([
    ["malformed answeredAt", { answeredAt: "2026-10-21T10:00:00Z" }],
    ["unknown answer field", { answeredAt: "2026-10-21T10:00:00.000Z", unexpected: true }],
  ])("rejects %s on an answered question item", async (_name, questionContent) => {
    await expect(readTurnQuestionPlanningHistory(client([event(first)], true, questionContent), owner, [first]))
      .rejects.toMatchObject({ code: "question_conflict" })
  })

  it("rejects an answeredAt timestamp on an unanswered question item", async () => {
    await expect(readTurnQuestionPlanningWait(client([event(first)], false, { answeredAt: "2026-10-21T10:00:00.000Z" }), owner, first))
      .rejects.toMatchObject({ code: "question_conflict" })
  })

  it("omits a legacy answered identity with no saved receipt but rejects a present noncanonical linked record", async () => {
    const legacy = { stepId: "legacy-step", toolCallId: "legacy-call", waitId: "legacy-wait", questionItemId: "legacy-question-item" }
    await expect(readTurnQuestionPlanningHistory(client([]), owner, [legacy])).resolves.toEqual([])
    const linked = event(first)
    const payload = linked.payload as Record<string, unknown>
    linked.idempotencyKey = turnQuestionPlanningEventKey(owner.turnId, legacy.waitId)
    linked.payload = { ...payload, waitId: legacy.waitId, questionItemId: legacy.questionItemId }
    await expect(readTurnQuestionPlanningHistory(client([linked]), owner, [legacy]))
      .rejects.toMatchObject({ code: "question_conflict" })
  })

  it("accepts a saved null plan revision after the current Step and agenda have moved on", async () => {
    const saved = event(first)
    saved.payload = { ...(saved.payload as Record<string, unknown>), observedPlanRevision: null }
    await expect(readTurnQuestionPlanningHistory(client([saved]), owner, [first])).resolves.toEqual([{
      observedPlanRevision: null, graphRevisionAtAsk: 3, pendingSteerCount: 1, unconsumedSteerCount: 1, inputThroughSequence: "8",
    }])
  })

  it("rejects an immutable receipt with a malformed saved checkpoint", async () => {
    const saved = event(first)
    saved.payload = { ...(saved.payload as Record<string, unknown>), inputCheckpoint: { throughSequence: "08", consumedInputIds: ["original"] } }
    await expect(readTurnQuestionPlanningHistory(client([saved]), owner, [first]))
      .rejects.toMatchObject({ code: "question_conflict" })
  })

  it("rejects a saved event row when its selected database sequence is missing", async () => {
    const row = event(first)
    delete row.sequence
    await expect(readTurnQuestionPlanningHistory(client([row]), owner, [first]))
      .rejects.toMatchObject({ code: "question_conflict" })
  })

  it("fails closed when a foreign event reuses the wait identity under another type and key", async () => {
    const row = event(first, { type: "agent.unrelated", idempotencyKey: "foreign-key" })
    const db = client([row])
    await expect(readTurnQuestionPlanningHistory(db, owner, [first])).rejects.toMatchObject({ code: "question_conflict" })
    const eventQuery = db.queries.find(sql => sql.includes('SELECT event."id"'))
    expect(eventQuery).toContain('event."payload"->>\'waitId\' = ANY($4::text[])')
    expect(eventQuery).toContain('event."type" = $7')
  })

  it("fails closed when a present receipt keeps its question item ID but rewrites its wait ID and key", async () => {
    const row = event(first)
    row.idempotencyKey = "rewritten-key"
    row.payload = { ...(row.payload as Record<string, unknown>), waitId: second.waitId }
    const db = client([row])
    await expect(readTurnQuestionPlanningHistory(db, owner, [first])).rejects.toMatchObject({ code: "question_conflict" })
    const eventQueryIndex = db.queries.findIndex(sql => sql.includes('SELECT event."id"'))
    expect(db.queries[eventQueryIndex]).toContain('event."payload"->>\'questionItemId\' = ANY($9::text[])')
    expect(db.parameters[eventQueryIndex]?.[8]).toEqual([first.questionItemId])
  })

  it.each(["question.answered", "item.started"])("ignores ordinary public %s events that reuse the wait identity without a private marker", async type => {
    const row = event(first, { id: "public-event", type, actor: "user", itemId: "question-item", idempotencyKey: "public-key",
      payload: { waitId: first.waitId, questionItemId: first.questionItemId, status: "answered" } })
    const db = client([row])
    await expect(readTurnQuestionPlanningHistory(db, owner, [first])).resolves.toEqual([])
  })

  it("fails closed when a planning event type carries the wrong private schema version", async () => {
    const row = event(first, { payload: { ...(event(first).payload as Record<string, unknown>), schemaVersion: "agent-harness.v2.other.v1" } })
    await expect(readTurnQuestionPlanningHistory(client([row]), owner, [first])).rejects.toMatchObject({ code: "question_conflict" })
  })

  it.each([
    ["malformed payload", { ...event(first), payload: { ...(event(first).payload as object), question: "raw" } }],
    ["foreign Root", { ...event(first), taskId: "other-root" }],
    ["duplicate wait records", [event(first), { ...event(first), id: "duplicate", idempotencyKey: "other-key" }]],
  ])("rejects %s instead of projecting unvalidated history", async (_name, raw) => {
    const rows = Array.isArray(raw) ? raw : [raw]
    await expect(readTurnQuestionPlanningHistory(client(rows), owner, [first])).rejects.toMatchObject({ code: "question_conflict" })
  })

  it("rejects a receipt attached to an unanswered Q/A identity", async () => {
    await expect(readTurnQuestionPlanningHistory(client([event(first)], false), owner, [first]))
      .rejects.toMatchObject({ code: "question_conflict" })
  })
})
