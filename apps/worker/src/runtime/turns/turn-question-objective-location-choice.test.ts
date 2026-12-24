import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { readTaskGraphConfirmedLocationSteer, readTaskGraphConfirmedLocationSteerAtSequence } from "../subagents/task-graph-confirmed-location-steer.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, OBJECTIVE_ANALYST_LOCATION_QUESTION, parseTurnQuestionArguments } from "./turn-question-contract.js"
import { issueObjectiveLocationQuestion, readMissingObjectiveLocationIssuance, readObjectiveLocationQuestionProof } from "./turn-question-objective-location-choice.js"
import { TURN_QUESTION_PLANNING_SCHEMA_VERSION, type TurnQuestionPlanningReceipt } from "./turn-question-planning-contract.js"
import { questionId, questionItemId, type TurnQuestionQueryClient } from "./turn-question-store-guards.js"

vi.mock("../subagents/task-graph-confirmed-location-steer.js", () => ({
  readTaskGraphConfirmedLocationSteer: vi.fn(),
  readTaskGraphConfirmedLocationSteerAtSequence: vi.fn(),
}))

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const lease: TurnExecutionOwnerFence = { ...owner, kind: "turn", taskId: owner.rootTaskId,
  ownerId: "worker-old", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-01T10:01:00Z") }
const stepId = "step-1", toolCallId = "call-1", waitId = questionId(owner, stepId, toolCallId)
const wait = { stepId, toolCallId, waitId, questionItemId: questionItemId(waitId) }
const plan: TurnQuestionPlanningReceipt = { ...wait,
  schemaVersion: TURN_QUESTION_PLANNING_SCHEMA_VERSION, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  observedPlanRevision: 2, graphRevisionAtAsk: 3, pendingSteers: [], inputCheckpoint: { throughSequence: "8", consumedInputIds: [] } }
const call = { callItemId: "call-item-1", resultItemId: "result-item-1",
  intent: parseTurnQuestionArguments({ purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE })! }
const locationRequirement = (locations: string[]) => ({ id: "where", check: { kind: "candidate_location_in", locations } })
const goal = "Discover and analyze roles in the selected locations"
const turnInput = { goal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, verificationRequirements: {
  schemaVersion: "agent-harness.v2.objective-requirements.v2",
  requirements: [locationRequirement([" DUBLIN ", "Berlin", "dublin", "Cork"])],
} }

type Row = Record<string, unknown>
function fixture() {
  const state = {
    authority: [{ input: turnInput, goal, successCriteria: [], attemptCount: 1, inputThroughSequence: "8" }] as Row[],
    events: [] as Row[],
  }
  const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
    if (sql.includes('SELECT turn."input"')) return { rows: state.authority }
    if (sql.includes('UPDATE "agent_sessions" AS session')) return { rows: [{ eventSequence: "10" }] }
    if (sql.includes('INSERT INTO "agent_events"')) {
      const [id, sessionId, turnId, itemId, taskId, sequence, type, actor, causationId, idempotencyKey, payload] = values
      state.events.push({ id, sessionId, turnId, itemId, taskId, sequence, type, actor, correlationId: turnId,
        causationId, idempotencyKey, payload: JSON.parse(String(payload)), planning: plan, planningSequence: "13", published: false })
      return { rows: [] }
    }
    if (sql.includes('FROM "agent_events" AS event') || sql.includes('SELECT "id" FROM "agent_events"')) return { rows: state.events }
    throw new Error(`unexpected fixture query: ${sql}`)
  })
  return { ...state, state, query, client: { query } as unknown as TurnQuestionQueryClient }
}

function answer(projection: Awaited<ReturnType<typeof issueObjectiveLocationQuestion>>, selected = projection.options[2]!.value) {
  return { waitKind: "question", questionId: waitId, toolCallId, stage: "user_input", ...projection,
    answer: selected, answerAvailable: true, answeredAt: "2026-12-01T10:00:00.000Z" }
}

beforeEach(() => {
  vi.mocked(readTaskGraphConfirmedLocationSteer).mockReset().mockResolvedValue({ kind: "absent" })
  vi.mocked(readTaskGraphConfirmedLocationSteerAtSequence).mockReset().mockResolvedValue({ kind: "unavailable" })
})

describe("Objective location question provenance", () => {
  it("writes one private event for the fenced exact attempt and returns only stable canonical public options", async () => {
    const f = fixture()
    const projection = await issueObjectiveLocationQuestion(f.client, lease, plan, call)
    expect(projection).toEqual({ question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: [
      { label: "berlin", value: expect.stringMatching(/^objective-location:v1_[a-f0-9]{64}$/) },
      { label: "cork", value: expect.stringMatching(/^objective-location:v1_[a-f0-9]{64}$/) },
      { label: "dublin", value: expect.stringMatching(/^objective-location:v1_[a-f0-9]{64}$/) },
    ] })
    expect(new Set(projection.options.map(option => option.value)).size).toBe(3)
    expect(projection).toEqual(await issueObjectiveLocationQuestion(fixture().client, { ...lease, ownerId: "other-worker", leaseVersion: 4 }, plan, call))
    expect(f.events).toEqual([expect.objectContaining({ type: "agent.plan.objective_location_question", actor: "orchestrator", itemId: null,
      sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.rootTaskId, published: false,
      payload: { ...owner, ...wait, callItemId: call.callItemId, resultItemId: call.resultItemId, rootAttemptCount: 1,
        schemaVersion: "agent-harness.v2.objective-location-question.v1", graphRevisionAtAsk: 3, inputThroughSequence: "8", criterionId: "where",
        objectiveScopeDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), locations: ["berlin", "cork", "dublin"], confirmedLocationSteerSequence: null },
    })])
    const [sql, values] = f.query.mock.calls[0]!
    expect(sql).toContain('turn."leaseOwnerId" = $8 AND turn."leaseVersion" = $9')
    expect(sql).toContain('step."attempt" = root."attemptCount"')
    expect(sql).toContain('root."leaseOwner" = $8')
    expect(sql).toContain("nativeQuestionAttestation")
    expect(values).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, stepId, call.resultItemId,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), lease.ownerId, lease.leaseVersion])
    expect(f.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("only corroborates a closed answered Question when the issuance is wholly absent", async () => {
    const f = fixture()
    const projection = await issueObjectiveLocationQuestion(f.client, lease, plan, call)
    const exactAnswer = answer(projection)
    await expect(readMissingObjectiveLocationIssuance(f.client, owner, plan, call, exactAnswer)).resolves.toBeNull()
    f.events[0]!.payload = {}
    await expect(readMissingObjectiveLocationIssuance(f.client, owner, plan, call, exactAnswer)).resolves.toBeNull()
    f.events.length = 0
    const source = await readMissingObjectiveLocationIssuance(f.client, lease, plan, call, exactAnswer)
    expect(readTaskGraphConfirmedLocationSteer).toHaveBeenLastCalledWith(f.client, owner, 8n)
    expect(source).toMatchObject({ rootAttemptCount: 1, graphRevision: 3, criterionId: "where" })
    expect(source).not.toHaveProperty("selectedLocation")
    await expect(readMissingObjectiveLocationIssuance(f.client, owner, plan, call, answer(projection, "dublin"))).resolves.toBeNull()
  })

  it("retains one exact answered option across a new worker lease and rejects labels and tokens from other waits", async () => {
    const f = fixture()
    const projection = await issueObjectiveLocationQuestion(f.client, lease, plan, call)
    const otherWaitId = questionId(owner, stepId, "another-call")
    const other = await issueObjectiveLocationQuestion(fixture().client, lease,
      { ...plan, toolCallId: "another-call", waitId: otherWaitId, questionItemId: questionItemId(otherWaitId) }, call)
    const reclaimed = { ...lease, ownerId: "worker-new", leaseVersion: 4 }
    await expect(readObjectiveLocationQuestionProof(f.client, reclaimed, wait, call, answer(projection)))
      .resolves.toMatchObject({ eventId: f.events[0]!.id, selectedLocation: "dublin", receipt: { rootAttemptCount: 1, graphRevisionAtAsk: 3 } })
    const readAuthority = f.query.mock.calls.filter(([sql]) => sql.includes('SELECT turn."input"')).at(-1)!
    expect(readAuthority[0]).not.toContain('turn."leaseOwnerId"')
    expect(readAuthority[1]).toHaveLength(7)
    for (const invalid of ["dublin", other.options[2]!.value, "unknown"]) {
      await expect(readObjectiveLocationQuestionProof(f.client, reclaimed, wait, call, answer(projection, invalid))).resolves.toBeNull()
    }
    await expect(readObjectiveLocationQuestionProof(f.client, reclaimed, wait, call, { ...answer(projection), objectiveScopeDigest: "private" }))
      .resolves.toBeNull()
  })

  it.each([
    ["untyped", { goal, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }],
    ["only one canonical location", { ...turnInput, verificationRequirements: { ...turnInput.verificationRequirements,
      requirements: [locationRequirement(["Dublin", " DUBLIN "])] } }],
    ["too many alternatives", { ...turnInput, verificationRequirements: { ...turnInput.verificationRequirements,
      requirements: [locationRequirement(["A", "B", "C", "D", "E", "F", "G"])] } }],
    ["ambiguous location criteria", { ...turnInput, verificationRequirements: { ...turnInput.verificationRequirements,
      requirements: [locationRequirement(["Dublin", "Berlin"]), { ...locationRequirement(["Dublin", "Cork"]), id: "other" }] } }],
  ])("rejects %s without writing any receipt", async (_label, input) => {
    const f = fixture()
    f.state.authority[0] = { ...f.state.authority[0], input }
    await expect(issueObjectiveLocationQuestion(f.client, lease, plan, call)).rejects.toMatchObject({ code: "question_conflict" })
    expect(f.events).toHaveLength(0)
  })

  it("fails closed when the owner, attested source, or Step checkpoint is gone", async () => {
    const f = fixture()
    await expect(issueObjectiveLocationQuestion(f.client, lease, { ...plan, rootTaskId: "other-root" }, call))
      .rejects.toMatchObject({ code: "question_conflict" })
    await expect(issueObjectiveLocationQuestion(f.client, lease, { ...plan, inputCheckpoint: { ...plan.inputCheckpoint, throughSequence: "9" } }, call))
      .rejects.toMatchObject({ code: "question_conflict" })
    f.state.authority = []
    await expect(issueObjectiveLocationQuestion(f.client, lease, plan, call)).rejects.toMatchObject({ code: "question_conflict" })
    expect(f.events).toHaveLength(0)
  })

  it("rejects missing, duplicate, foreign, published, and stale receipts", async () => {
    const f = fixture()
    const projection = await issueObjectiveLocationQuestion(f.client, lease, plan, call)
    const event = f.events[0]!
    const proof = () => readObjectiveLocationQuestionProof(f.client, owner, wait, call, answer(projection))
    for (const forged of [[], [event, event], [{ ...event, turnId: "other-turn" }], [{ ...event, published: true }],
      [{ ...event, sequence: "14" }], [{ ...event, planning: null }], [{ ...event, planning: { ...plan, graphRevisionAtAsk: 4 } }],
      [{ ...event, payload: { ...(event.payload as Row), resultItemId: "other-result" } }]]) {
      f.state.events = forged
      await expect(proof()).resolves.toBeNull()
    }
    f.state.events = [event]
    f.state.authority[0] = { ...f.state.authority[0], attemptCount: 2 }
    await expect(proof()).resolves.toBeNull()
    f.state.authority[0] = { ...f.state.authority[0], attemptCount: 1, input: { ...turnInput, goal: "Different goal" } }
    await expect(proof()).resolves.toBeNull()
  })

  it("offers only the intersection with confirmed steering and rechecks its historical exact sequence", async () => {
    const f = fixture()
    const confirmed = { kind: "confirmed", acceptedInputSequence: 6n, acceptedInputId: "steer-1",
      locations: ["dublin", "cork", "paris"] } as const
    vi.mocked(readTaskGraphConfirmedLocationSteer).mockResolvedValue(confirmed)
    vi.mocked(readTaskGraphConfirmedLocationSteerAtSequence).mockResolvedValue(confirmed)
    const projection = await issueObjectiveLocationQuestion(f.client, lease, plan, call)
    expect(projection.options.map(option => option.label)).toEqual(["cork", "dublin"])
    expect(f.events[0]?.payload).toMatchObject({ confirmedLocationSteerSequence: "6" })
    const content = answer(projection, projection.options[1]!.value)
    await expect(readObjectiveLocationQuestionProof(f.client, owner, wait, call, content)).resolves.toMatchObject({ selectedLocation: "dublin" })
    expect(readTaskGraphConfirmedLocationSteerAtSequence).toHaveBeenCalledWith(f.client, owner, 8n, 6n)
    vi.mocked(readTaskGraphConfirmedLocationSteerAtSequence).mockResolvedValue({ kind: "unavailable" })
    await expect(readObjectiveLocationQuestionProof(f.client, owner, wait, call, content)).resolves.toBeNull()
    vi.mocked(readTaskGraphConfirmedLocationSteer).mockResolvedValue({ kind: "pending" })
    await expect(issueObjectiveLocationQuestion(f.client, lease, plan, call)).rejects.toMatchObject({ code: "question_conflict" })
  })
})
