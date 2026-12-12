import { redactAgentEvent } from "@jobcopilot/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, TurnQuestionStoreError } from "../turns/turn-question-contract.js"
import { questionId, questionItemId } from "../turns/turn-question-store-guards.js"
import type { Queryable } from "./pg-store-persistence.js"
import type { TaskGraphExecutionScope } from "./task-graph-command-port.js"
import { readConsumedObjectiveLocationAnswer, readObjectiveLocationOptInStep, revalidateConsumedObjectiveLocationAnswer } from "./task-graph-objective-location-answer.js"
import { taskGraphFingerprint } from "./task-graph-snapshot.js"

const mocks = vi.hoisted(() => ({ call: vi.fn(), issuance: vi.fn(), steer: vi.fn(), plan: vi.fn() }))
vi.mock("../turns/turn-question-store-guards.js", async original => ({
  ...await original<typeof import("../turns/turn-question-store-guards.js")>(), completedQuestionResult: mocks.call,
}))
vi.mock("../turns/turn-question-objective-location-choice.js", () => ({ readObjectiveLocationQuestionProof: mocks.issuance }))
vi.mock("./task-graph-confirmed-location-steer.js", () => ({ readTaskGraphConfirmedLocationSteer: mocks.steer }))
vi.mock("./steering-reconciliation-history.js", () => ({ assertSteeringReconciliationCall: mocks.plan }))

const scope: TaskGraphExecutionScope = {
  userId: "owner", sessionId: "session-fixture", turnId: "turn-fixture", rootTaskId: "root", parentTaskId: "root", stepId: "plan-step",
  turnLeaseOwner: "replacement-worker", parentLeaseOwner: "replacement-worker", turnLeaseVersion: 4, parentAttemptCount: 1,
}
const askStep = "ask-step", askCall = "ask-call", planCall = "plan-call"
const waitId = questionId(scope, askStep, askCall), itemId = questionItemId(waitId)
const proposal = { expectedRevision: 4, nodes: [] }
const question = { id: itemId, revision: 1, status: "completed", content: { toolCallId: askCall, answerAvailable: true },
  planInput: proposal, planCallItemId: "plan-item", planOrdinal: 12, inputThroughSequence: "2" }
const authority = { eventId: "issued", selectedLocation: "dublin", receipt: {
  rootAttemptCount: 1, graphRevisionAtAsk: 4, inputThroughSequence: "2", confirmedLocationSteerSequence: null,
  criterionId: "location", objectiveScopeDigest: "sha256:" + "a".repeat(64),
} }

function events() {
  const identity = { sessionId: scope.sessionId, turnId: scope.turnId, itemId }
  const answerIdentity = { waitKind: "question", waitId, itemId, turnId: scope.turnId, toolCallId: askCall, status: "answered" }
  const answerPayload = { ...answerIdentity, nextTurnRevision: 8, answerAvailable: true }
  const persistedAnswer = redactAgentEvent({ type: "question.answered", body: "", data: answerPayload, routing: {
    ...identity, taskId: null, actor: "user", correlationId: waitId, causationId: itemId,
    outboxTopic: "agent.session.event",
  } }).data
  const wakeupPayload = redactAgentEvent({ type: "turn.wakeup", body: "", data: answerPayload, routing: {
    ...identity, taskId: null, actor: "user", correlationId: scope.turnId, causationId: "event-answered",
    outboxTopic: "agent.turn.wakeup",
  } }).data
  return [
    { ...identity, id: "started", sequence: "10", type: "item.started", actor: "orchestrator", taskId: scope.rootTaskId,
      correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
      payload: { itemId, waitKind: "question", questionId: waitId, toolCallId: askCall } },
    { ...identity, id: "event-answered", sequence: "11", type: "question.answered", actor: "user", taskId: null,
      correlationId: waitId, causationId: itemId, idempotencyKey: "agent-wait-command:client-answer", payload: persistedAnswer },
    { ...identity, id: "event-wakeup", sequence: "12", type: "turn.wakeup", actor: "user", taskId: null,
      correlationId: scope.turnId, causationId: "event-answered", idempotencyKey: "agent-wait-command:client-answer:wakeup", payload: wakeupPayload },
    { ...identity, id: "resumed", sequence: "13", type: "turn.resumed", actor: "system", taskId: null,
      correlationId: scope.turnId, causationId: "event-wakeup", idempotencyKey: "agent-wakeup:event-wakeup:resumed",
      payload: { ...answerIdentity, resumedFromEventId: "event-wakeup" } },
    { ...identity, id: "new-step", sequence: "16", type: "step.started", actor: "orchestrator", taskId: scope.rootTaskId,
      itemId: null, correlationId: scope.stepId, causationId: "initial-turn-start", idempotencyKey: `turn:${scope.turnId}:event:step-started:${scope.stepId}`,
      payload: { stepId: scope.stepId, ordinal: 12, taskId: scope.rootTaskId } },
  ]
}

function clientFor(questions: unknown[] = [question], chain: unknown[] = events()) {
  const query = vi.fn().mockResolvedValueOnce({ rows: questions }).mockResolvedValueOnce({ rows: chain })
  return { client: { query } as unknown as Queryable, query }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.call.mockResolvedValue({ callItemId: "ask-item", resultItemId: "result-item", intent: { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE } })
  mocks.issuance.mockResolvedValue(authority)
  mocks.steer.mockResolvedValue({ kind: "absent" })
  mocks.plan.mockResolvedValue(17n)
})

describe("readObjectiveLocationOptInStep", () => {
  it.each([
    [[], undefined],
    [[{ stepId: askStep, ordinal: 5 }, { stepId: "older-ask", ordinal: 4 }], askStep],
    [[{ stepId: null, ordinal: null }], null],
    [[{ stepId: askStep, ordinal: 5 }, { stepId: "duplicate-step", ordinal: 5 }], null],
  ] as const)("classifies the durable marker rows %#", async (rows, expected) => {
    const { client, query } = clientFor([...rows])
    await expect(readObjectiveLocationOptInStep(client, scope)).resolves.toBe(expected)
    expect(query).toHaveBeenCalledWith(expect.stringContaining("UNION"),
      [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.stepId, OBJECTIVE_ANALYST_LOCATION_PURPOSE,
        "agent.plan.objective_location_question"])
  })
})

describe("readConsumedObjectiveLocationAnswer", () => {
  it("binds the exact Answer, Wakeup and Resume before the adjacent decision on a new lease", async () => {
    const { client, query } = clientFor()
    expect(events()[2]?.payload).toMatchObject({ answerAvailable: "[REDACTED]" })
    await expect(readConsumedObjectiveLocationAnswer(client, scope, askStep, planCall, proposal)).resolves.toMatchObject({
      selectedLocation: "dublin", rootAttemptCount: 1, issuanceEventId: "issued", askStepId: askStep, askCallId: askCall,
      askCallItemId: "ask-item", askResultItemId: "result-item", questionItemId: itemId, questionRevision: 1,
      questionStartedEventId: "started", answerEventId: "event-answered", wakeupEventId: "event-wakeup",
      resumeEventId: "resumed", planStepStartedEventId: "new-step", planCallSequence: "17",
    })
    expect(mocks.call).toHaveBeenCalledWith(client, expect.objectContaining({ taskId: scope.rootTaskId, userId: scope.userId }), askStep, askCall)
    expect(mocks.plan).toHaveBeenCalledWith(client, scope, planCall, "revise", 4)
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('between_steps."taskId" = turn."rootTaskId"'),
      [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.stepId, askStep, planCall, true])
  })

  it("passes the exact owner scope required by the real confirmed-location Steer reader", async () => {
    const { readTaskGraphConfirmedLocationSteer } =
      await vi.importActual<typeof import("./task-graph-confirmed-location-steer.js")>("./task-graph-confirmed-location-steer.js")
    mocks.steer.mockImplementationOnce(readTaskGraphConfirmedLocationSteer)
    const query = vi.fn().mockResolvedValueOnce({ rows: [question] }).mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: events() })
    const client = { query } as unknown as Queryable

    await expect(readConsumedObjectiveLocationAnswer(client, scope, askStep, planCall, proposal))
      .resolves.toMatchObject({ selectedLocation: "dublin", confirmedLocationSteerSequence: null })
    expect(mocks.steer).toHaveBeenCalledWith(client, {
      userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    }, 2n)
  })

  it.each([
    [[], "missing Question"],
    [[question, question], "duplicate Question"],
    [[{ ...question, id: "foreign-question" }], "different Question"],
    [[{ ...question, revision: 2 }], "changed version"],
    [[{ ...question, planInput: { ...proposal, nodes: [{ key: "different" }] } }], "different persisted plan"],
  ] as const)("rejects %s (%s)", async (rows, _label) => {
    await expect(readConsumedObjectiveLocationAnswer(clientFor([...rows]).client, scope, askStep, planCall, proposal)).resolves.toBeNull()
  })

  it.each([
    ["missing wakeup", (rows: ReturnType<typeof events>) => rows.filter(row => row.type !== "turn.wakeup")],
    ["duplicate resume", (rows: ReturnType<typeof events>) => [...rows, rows[3]]],
    ["foreign resume", (rows: ReturnType<typeof events>) => rows.map(row => row.type === "turn.resumed" ? { ...row, turnId: "foreign" } : row)],
    ["wrong answer cause", (rows: ReturnType<typeof events>) => rows.map(row => row.type === "turn.wakeup" ? { ...row, causationId: "other-answer" } : row)],
    ["old resume", (rows: ReturnType<typeof events>) => rows.map(row => row.type === "turn.resumed" ? { ...row, sequence: "9" } : row)],
    ["resume of a different wait", (rows: ReturnType<typeof events>) => rows.map(row => row.type === "turn.resumed" ? { ...row, itemId: "other-question" } : row)],
    ["plan call already started", (rows: ReturnType<typeof events>) => rows.map(row => row.type === "step.started" ? { ...row, sequence: "18" } : row)],
  ] as const)("rejects %s", async (_label, change) => {
    await expect(readConsumedObjectiveLocationAnswer(clientFor([question], change(events())).client, scope, askStep, planCall, proposal)).resolves.toBeNull()
  })

  it("refuses a stale revision, a different Root attempt, and a missing issuance", async () => {
    const revised = { ...proposal, expectedRevision: 5 }
    await expect(readConsumedObjectiveLocationAnswer(clientFor([{ ...question, planInput: revised }]).client, scope, askStep, planCall, revised)).resolves.toBeNull()
    await expect(readConsumedObjectiveLocationAnswer(clientFor().client, { ...scope, parentAttemptCount: 2 }, askStep, planCall, proposal)).resolves.toBeNull()
    mocks.issuance.mockResolvedValueOnce(null)
    await expect(readConsumedObjectiveLocationAnswer(clientFor().client, scope, askStep, planCall, proposal)).resolves.toBeNull()
    mocks.call.mockRejectedValueOnce(new TurnQuestionStoreError("question_receipt_missing", "missing"))
    await expect(readConsumedObjectiveLocationAnswer(clientFor().client, scope, askStep, planCall, proposal)).resolves.toBeNull()
  })

  it("retains the exact previously confirmed steer and rejects superseding typed authority", async () => {
    mocks.issuance.mockResolvedValue({ ...authority, receipt: { ...authority.receipt, confirmedLocationSteerSequence: "2" } })
    mocks.steer.mockResolvedValueOnce({ kind: "confirmed", acceptedInputSequence: 2n, locations: ["dublin", "amsterdam"] })
    await expect(readConsumedObjectiveLocationAnswer(clientFor().client, scope, askStep, planCall, proposal)).resolves.toMatchObject({
      confirmedLocationSteerSequence: "2", selectedLocation: "dublin",
    })
    mocks.steer.mockResolvedValueOnce({ kind: "pending" })
    await expect(readConsumedObjectiveLocationAnswer(clientFor().client, scope, askStep, planCall, proposal)).resolves.toBeNull()
  })
})

it("rebinds the admitted Answer and exact historical Plan call without a live Root Step", async () => {
  const historical = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    parentTaskId: scope.parentTaskId, stepId: scope.stepId, parentAttemptCount: scope.parentAttemptCount }
  const planEvent = { id: "plan-start", sequence: "17", sessionId: scope.sessionId, turnId: scope.turnId, type: "tool_call.started",
    actor: "orchestrator", taskId: scope.rootTaskId, itemId: question.planCallItemId, correlationId: planCall,
    idempotencyKey: `turn:${scope.turnId}:event:tool-started:${planCall}`,
    payload: { toolCallId: planCall, toolName: "agent.plan", taskId: scope.rootTaskId } }
  const query = vi.fn().mockResolvedValueOnce({ rows: [question] }).mockResolvedValueOnce({ rows: [planEvent] })
    .mockResolvedValueOnce({ rows: events() })
  const client = { query } as unknown as Queryable
  await expect(revalidateConsumedObjectiveLocationAnswer(client, historical, askStep, planCall, 4, taskGraphFingerprint(proposal)))
    .resolves.toMatchObject({ selectedLocation: "dublin", resumeEventId: "resumed", planCallSequence: "17" })
  expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("NOT $8::boolean"),
    [scope.sessionId, scope.turnId, scope.rootTaskId, scope.userId, scope.stepId, askStep, planCall, false])
  expect(query).toHaveBeenNthCalledWith(2, expect.stringMatching(
    /\("idempotencyKey" = \$3\s+OR \("type" = 'tool_call\.started' AND "taskId" = \$4 AND "correlationId" = \$5\s+AND "itemId" = \$6\)\) LIMIT 2/),
    [scope.sessionId, scope.turnId, planEvent.idempotencyKey, scope.rootTaskId, planCall, question.planCallItemId])
  expect(mocks.steer).toHaveBeenCalledWith(client, {
    userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
  }, 2n)
  expect(mocks.plan).not.toHaveBeenCalled()
  query.mockResolvedValueOnce({ rows: [question] }).mockResolvedValueOnce({ rows: [{ ...planEvent, itemId: "different-plan" }] })
  await expect(revalidateConsumedObjectiveLocationAnswer(client, historical, askStep, planCall, 4, taskGraphFingerprint(proposal))).resolves.toBeNull()
})

describe("historical Plan identifiers", () => {
  const historical = { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
    parentTaskId: scope.parentTaskId, stepId: scope.stepId, parentAttemptCount: scope.parentAttemptCount }
  const uuid = "00000000-0000-4000-8000-000000000001"
  const maximumCallId = "p".repeat(256)

  function persistedPlan(callId: string) {
    const idempotencyKey = `turn:${scope.turnId}:event:tool-started:${callId}`
    return {
      id: `${idempotencyKey}:${uuid}`, sequence: "17", sessionId: scope.sessionId, turnId: scope.turnId,
      type: "tool_call.started", actor: "orchestrator", taskId: scope.rootTaskId, correlationId: callId, idempotencyKey,
      itemId: `turn:${scope.turnId}:item:tool-call:${callId}:${uuid}`,
      payload: { toolCallId: callId, toolName: "agent.plan", taskId: scope.rootTaskId },
    }
  }

  const planEvent = persistedPlan(maximumCallId)

  function rebind(callId: string, rows: unknown[], planCallItemId: string, chain = events()) {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ ...question, planCallItemId }] })
      .mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: chain })
    const client = { query } as unknown as Queryable
    return revalidateConsumedObjectiveLocationAnswer(client, historical, askStep, callId, 4, taskGraphFingerprint(proposal))
  }

  it("rebinds the maximum-length admitted Plan and preserves its exact start sequence", async () => {
    await expect(rebind(maximumCallId, [planEvent], planEvent.itemId))
      .resolves.toMatchObject({ planCallSequence: "17", planStepStartedEventId: "new-step" })
  })

  it.each([
    ["foreign session", { sessionId: "foreign-session" }],
    ["foreign Turn", { turnId: "foreign-turn" }],
    ["foreign Root", { taskId: "foreign-root" }],
    ["wrong actor", { actor: "subagent" }],
    ["wrong correlation", { correlationId: "different-call" }],
    ["wrong key", { idempotencyKey: planEvent.idempotencyKey + "x" }],
    ["wrong tool payload", { payload: { ...planEvent.payload, toolName: "agent.reconcile" } }],
    ["forged event prefix", { id: planEvent.id.replace(":tool-started:", ":item-started:") }],
    ["forged event suffix", { id: planEvent.id.slice(0, -36) + "0".repeat(36) }],
    ["overlong event ID", { id: planEvent.id + "\n" }],
    ["sequence equal to the Root Step start", { sequence: "16" }],
  ] as const)("rejects a historical Plan with %s", async (_label, patch) => {
    await expect(rebind(maximumCallId, [{ ...planEvent, ...patch }], planEvent.itemId)).resolves.toBeNull()
  })

  it("rejects a forged composite item even if both reads refer to it", async () => {
    const forgedItemId = planEvent.itemId.replace(":item:tool-call:", ":item:tool-result:")
    await expect(rebind(maximumCallId, [{ ...planEvent, itemId: forgedItemId }], forgedItemId)).resolves.toBeNull()
  })

  it("rejects a complete composite identity for a Call ID past the model limit", async () => {
    const tooLong = persistedPlan(maximumCallId + "p")
    await expect(rebind(tooLong.correlationId, [tooLong], tooLong.itemId)).resolves.toBeNull()
  })

  it("rejects a second start on the same Plan item under a different key", async () => {
    const competingStart = { ...planEvent, id: "another-start", idempotencyKey: "another-key" }
    await expect(rebind(maximumCallId, [planEvent, competingStart], planEvent.itemId)).resolves.toBeNull()
  })

  it("keeps the existing ID rule for the resumed Root Step event", async () => {
    const chain = events().map(event => event.type === "step.started" ? { ...event, id: planEvent.id } : event)
    await expect(rebind(maximumCallId, [planEvent], planEvent.itemId, chain)).resolves.toBeNull()
  })
})
