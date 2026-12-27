import { redactAgentEvent } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { loadTaskGraph } from "../subagents/task-graph-pg-state.js"
import { verifyCompletedTaskGraphNodeEvidence } from "../subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "../subagents/task-graph-verification-report.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-templates.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, parseTurnQuestionArguments } from "./turn-question-contract.js"
import { readMissingObjectiveLocationIssuance } from "./turn-question-objective-location-choice.js"
import { readObjectiveLocationRenewalSource } from "./turn-question-objective-location-renewal.js"
import { TURN_QUESTION_PLANNING_SCHEMA_VERSION, type TurnQuestionPlanningReceipt } from "./turn-question-planning-contract.js"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "./turn-question-store-guards.js"

vi.mock("./turn-question-objective-location-choice.js", () => ({ readMissingObjectiveLocationIssuance: vi.fn() }))
vi.mock("../subagents/task-graph-pg-state.js", () => ({ loadTaskGraph: vi.fn() }))
vi.mock("../subagents/task-graph-pg-verification.js", () => ({ verifyCompletedTaskGraphNodeEvidence: vi.fn() }))

const owner = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", ownerId: "renewal-worker", leaseVersion: 4 }
const stepId = "ask-step", toolCallId = "ask-call", waitId = questionId(owner, stepId, toolCallId), itemId = questionItemId(waitId)
const plan: TurnQuestionPlanningReceipt = { schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION,
  sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, stepId, toolCallId, waitId, questionItemId: itemId,
  observedPlanRevision: 2, graphRevisionAtAsk: 3, inputCheckpoint: { throughSequence: "8", consumedInputIds: [] }, pendingSteers: [] }
const call = { callItemId: "ask-call-item", resultItemId: "ask-result",
  intent: parseTurnQuestionArguments({ purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE })! }
const input = { owner, plan, call, questionContent: { answer: "old-option-token" }, questionRevision: 1, stepPlanningSequence: "11" }
const scout = { key: "scout", taskId: "scout-task", templateId: "scout", verificationDisposition: "typed",
  verification: { role: "scout", criteria: [{ id: "candidates" }] } } as const
const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "candidates", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
const task = { id: scout.taskId, status: "completed", role: "scout", taskType: TASK_GRAPH_TEMPLATES.scout.taskType,
  attemptCount: 1, expectedOutputSchema: TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema, allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
  failureReason: null, result: { status: "completed", structuredResult: {}, taskGraphVerificationReport: report } }
const graph = { discoveryTurnEligibility: "ordinary", state: { revision: 3 }, snapshot: { nodes: [scout] }, tasks: new Map([[task.id, task]]) }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readMissingObjectiveLocationIssuance).mockResolvedValue({ rootAttemptCount: 1, graphRevision: 3,
    objectiveScopeDigest: "sha256:" + "c".repeat(64), criterionId: "location" })
  vi.mocked(loadTaskGraph).mockResolvedValue(graph as never)
  vi.mocked(verifyCompletedTaskGraphNodeEvidence).mockResolvedValue({ verified: true, projection: { role: "scout" }, report } as never)
})

function fixture() {
  const identity = { waitKind: "question", waitId, itemId, turnId: owner.turnId, toolCallId, status: "answered" },
    payload = { ...identity, nextTurnRevision: 4, answerAvailable: true }
  const route = { sessionId: owner.sessionId, turnId: owner.turnId, itemId, actor: "user" as const, taskId: null,
    correlationId: owner.turnId, causationId: "answered", outboxTopic: "agent.turn.wakeup" }
  const started = { ...owner, id: "started", sequence: "10", type: "item.started", actor: "orchestrator", taskId: owner.rootTaskId,
    itemId, correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
    payload: { itemId, waitKind: "question", questionId: waitId, toolCallId } }
  const answered = { ...owner, id: "answered", sequence: "12", type: "question.answered", actor: "user", taskId: null,
    itemId, correlationId: waitId, causationId: itemId, idempotencyKey: "agent-wait-command:answer", payload }
  const wake = { ...route, id: "wake", sequence: "13", type: "turn.wakeup", idempotencyKey: `${answered.idempotencyKey}:wakeup`,
    payload: redactAgentEvent({ type: "turn.wakeup", body: "", data: payload, routing: route }).data }
  const resume = { ...owner, id: "resumed", sequence: "14", type: "turn.resumed", actor: "system", taskId: null,
    itemId, correlationId: owner.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`,
    payload: { ...identity, resumedFromEventId: wake.id } }
  const state = { current: [{ revision: 6, attemptCount: 1, ordinal: 1 }], events: [started, answered, wake, resume] }
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.includes('ask."ordinal"')) {
      const expected = [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, owner.ownerId, owner.leaseVersion]
      return { rows: expected.every((value, index) => values[index] === value) ? state.current : [] }
    }
    if (sql.includes('ORDER BY "sequence" LIMIT 5')) return { rows: state.events }
    throw new Error("Unmapped renewal query")
  })
  return { state, query, client: { query } as unknown as TurnQuestionQueryClient }
}

describe("Objective location renewal source", () => {
  it("pins the exact resumed answer and the fully reverified original Scout without returning the old answer", async () => {
    const f = fixture()
    const source = await readObjectiveLocationRenewalSource(f.client, input)
    expect(source).toMatchObject({ sourceQuestionItemId: itemId, sourceWaitId: waitId, answerEventId: "answered",
      wakeupEventId: "wake", resumeEventId: "resumed", rootAttemptCount: 1, graphRevision: 3,
      scout: { nodeKey: scout.key, taskId: scout.taskId, attemptCount: 1, evidenceDigest: report.evidenceDigest, resultDigest: report.resultDigest } })
    expect(JSON.stringify(source)).not.toContain("old-option-token")
    expect(verifyCompletedTaskGraphNodeEvidence).toHaveBeenCalledExactlyOnceWith(f.client, expect.objectContaining({
      node: scout, scope: expect.objectContaining({ rootTaskId: owner.rootTaskId, taskId: task.id, attemptCount: task.attemptCount }),
    }))
    expect(f.query.mock.calls[0]?.[0]).toContain("native_verification.objective_analyst_location_binding_receipt")
    expect(f.query.mock.calls[0]?.[0]).toContain('turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6')
  })

  it("does not recover intact or malformed issuance, foreign owners, stale leases, or changed question revision", async () => {
    const f = fixture()
    vi.mocked(readMissingObjectiveLocationIssuance).mockResolvedValueOnce(null)
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    await expect(readObjectiveLocationRenewalSource(f.client, { ...input, owner: { ...owner, userId: "foreign" } })).resolves.toBeNull()
    await expect(readObjectiveLocationRenewalSource(f.client, { ...input, owner: { ...owner, leaseVersion: 3 } })).resolves.toBeNull()
    await expect(readObjectiveLocationRenewalSource(f.client, { ...input, questionRevision: 2 })).resolves.toBeNull()
    expect(verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()
  })

  it("rejects a missing, duplicate or wrong resume and a planning receipt after the answer", async () => {
    const f = fixture()
    const resume = f.state.events.pop()!
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    f.state.events.push({ ...resume, causationId: "foreign-wake" })
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    f.state.events[3] = resume
    f.state.events.push(resume)
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    f.state.events.pop()
    await expect(readObjectiveLocationRenewalSource(f.client, { ...input, stepPlanningSequence: "13" })).resolves.toBeNull()
    expect(verifyCompletedTaskGraphNodeEvidence).not.toHaveBeenCalled()
  })

  it("rejects a stale graph, changed attempt and a different reverified Scout digest", async () => {
    const f = fixture()
    vi.mocked(loadTaskGraph).mockResolvedValueOnce({ ...graph, state: { revision: 4 } } as never)
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    vi.mocked(verifyCompletedTaskGraphNodeEvidence).mockResolvedValueOnce({
      verified: true, projection: { role: "scout" }, report: { ...report, evidenceDigest: "d".repeat(64) },
    } as never)
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
    f.state.current[0]!.attemptCount = 2
    await expect(readObjectiveLocationRenewalSource(f.client, input)).resolves.toBeNull()
  })
})
