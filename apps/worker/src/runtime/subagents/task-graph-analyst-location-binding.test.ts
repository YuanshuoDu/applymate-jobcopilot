import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Queryable } from "./pg-store-persistence.js"
import {
  OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, objectiveAnalystScoutKey, readObjectiveAnalystLocationBinding, readObjectiveAnalystLocationPlanBinding,
  verifyObjectiveAnalystScoutSource, writeObjectiveAnalystLocationBinding,
} from "./task-graph-analyst-location-binding.js"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import type { ConsumedObjectiveLocationAnswer } from "./task-graph-objective-location-answer.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { taskGraphItemId, taskGraphProposalKey, type TaskGraphSnapshot } from "./task-graph-snapshot.js"
import type { TaskGraphVerificationDependencyBinding } from "./task-graph-verification-report.js"
import { questionId, questionItemId } from "../turns/turn-question-store-guards.js"

const mocks = vi.hoisted(() => ({ append: vi.fn(), verify: vi.fn(), optIn: vi.fn(), revalidate: vi.fn() }))
vi.mock("./task-graph-pg-events.js", () => ({ appendTaskGraphReceipt: mocks.append }))
vi.mock("./task-graph-pg-completed-dependency-verification.js", () => ({ verifyCompletedScoutDependencies: mocks.verify }))

vi.mock("./task-graph-objective-location-answer.js", () => ({ readObjectiveLocationOptInStep: mocks.optIn,
  revalidateConsumedObjectiveLocationAnswer: mocks.revalidate }))

const owner: GraphIdentityScope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const answer: ConsumedObjectiveLocationAnswer = {
  issuanceEventId: "issuance", rootAttemptCount: 1, objectiveScopeDigest: "sha256:" + "a".repeat(64), criterionId: "location",
  selectedLocation: "dublin", confirmedLocationSteerSequence: null, inputThroughSequence: "2",
  askStepId: "ask", askCallId: "ask-call", askCallItemId: "ask-item", askResultItemId: "ask-result",
  waitId: "wait", questionItemId: "question", questionRevision: 1, questionStartedEventId: "started", answerEventId: "answer",
  wakeupEventId: "wakeup", resumeEventId: "resume", planStepStartedEventId: "step-started", planCallSequence: "21",
}
const plan = { stepId: "step", callId: "call", receiptId: "proposal-event", receiptSequence: "24", fingerprint: "b".repeat(64),
  expectedRevision: 4, resultingRevision: 5, analystNodeKey: "analyst", analystTaskId: "child-analyst" }
const scout: TaskGraphVerificationDependencyBinding = { nodeKey: "scout", taskId: "child-scout", attemptCount: 2,
  nodeDigest: "1".repeat(64), resultDigest: "2".repeat(64), evidenceDigest: "3".repeat(64), reportDigest: "4".repeat(64) }

function clientFor(rows: unknown[] = []) {
  const query = vi.fn().mockResolvedValue({ rows })
  return { client: { query } as unknown as Queryable, query }
}

async function persistedRow() {
  const client = clientFor().client
  await writeObjectiveAnalystLocationBinding(client, owner, answer, plan, scout)
  const stored = mocks.append.mock.lastCall?.[1]
  return { id: "stored-event", type: stored.type, sequence: "25", itemId: stored.itemId, taskId: stored.taskId,
    actor: stored.actor, correlationId: owner.turnId, causationId: stored.causationId,
    idempotencyKey: stored.idempotencyKey, payload: stored.payload, published: false }
}

beforeEach(() => vi.resetAllMocks())

describe("private Objective Analyst binding", () => {
  it("writes a closed no-outbox receipt with the exact proposal as cause and one key per issuance", async () => {
    const row = await persistedRow()
    expect(mocks.append).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      itemId: null, taskId: plan.analystTaskId, type: OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT, causationId: plan.receiptId, outbox: false,
      payload: { schemaVersion: "agent-harness.v2.objective-analyst-location-binding.v1", userId: owner.userId,
        sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId, answer, plan, scout },
    }))
    await writeObjectiveAnalystLocationBinding(clientFor().client, owner, answer, { ...plan, analystTaskId: "other-analyst" }, scout)
    expect(mocks.append.mock.lastCall?.[1].idempotencyKey).toBe(row.idempotencyKey)
  })

  it("returns the exact private binding without requiring a live lease", async () => {
    const row = await persistedRow(), { client, query } = clientFor([row])
    await expect(readObjectiveAnalystLocationBinding(client, owner, plan.analystTaskId)).resolves.toMatchObject({ kind: "bound", binding: row.payload })
    expect(query).toHaveBeenCalledWith(expect.stringContaining('turn."rootTaskId" = $3'),
      [owner.sessionId, owner.turnId, owner.rootTaskId, owner.userId, OBJECTIVE_ANALYST_LOCATION_BINDING_EVENT,
        "agent-harness.v2.objective-analyst-location-binding.v1", plan.analystTaskId])
  })

  it("distinguishes absence, duplicates, and mismatched or published rows", async () => {
    await expect(readObjectiveAnalystLocationBinding(clientFor().client, owner, plan.analystTaskId)).resolves.toEqual({ kind: "absent" })
    const row = await persistedRow()
    const invalid = [
      [row, row], [{ ...row, published: true }], [{ ...row, type: "some_other_receipt" }],
      [{ ...row, causationId: "wrong-proposal" }], [{ ...row, taskId: "other-analyst" }],
      [{ ...row, sequence: plan.receiptSequence }], [{ ...row, idempotencyKey: "wrong-key" }],
      [{ ...row, payload: { ...row.payload, userId: "other-owner" } }],
      [{ ...row, payload: { ...row.payload, plan: { ...plan, resultingRevision: 6 } } }],
      [{ ...row, payload: { ...row.payload, answer: { ...answer, selectedLocation: "Dublin" } } }],
      [{ ...row, payload: { ...row.payload, answer: { ...answer, rawAnswer: "unexpected" } } }],
    ]
    for (const rows of invalid) {
      await expect(readObjectiveAnalystLocationBinding(clientFor(rows).client, owner, plan.analystTaskId)).resolves.toEqual({ kind: "invalid" })
    }
  })
})

const schemaVersion = "agent-harness.v2.task-graph-verification.v1" as const
const sourceNode = { key: scout.nodeKey, taskId: scout.taskId, templateId: "scout", goal: "Discover roles", successCriteria: ["Verify candidates"],
  dependsOn: [], depth: 1, verificationDisposition: "typed", verification: { schemaVersion, role: "scout",
    criteria: [{ id: "candidates", check: { kind: "candidate_count_gte", minimum: 1 } }] } } as const
const analystNode = { key: plan.analystNodeKey, taskId: plan.analystTaskId, templateId: "analyst", goal: "Rank the eligible roles",
  successCriteria: ["Verified findings"], dependsOn: [scout.nodeKey], depth: 2, verificationDisposition: "typed",
  verification: { schemaVersion, role: "analyst", criteria: [{ id: "membership",
    check: { kind: "findings_from_scout_dependency", dependencyNodeKey: scout.nodeKey } }] } } as const
const before: TaskGraphSnapshot = { schemaVersion: "agent-harness.v2.task-graph", nodes: [sourceNode] }
const after: TaskGraphSnapshot = { ...before, nodes: [sourceNode, analystNode] }
const loaded: LoadedGraph = { rootTaskId: owner.rootTaskId, snapshot: before, state: null, item: null,
  tasks: new Map([[scout.taskId, { id: scout.taskId, status: "completed", role: "scout", result: {}, failureReason: null }]]) }
const input: TaskGraphScheduleInput = {
  scope: { ...owner, stepId: plan.stepId, turnLeaseOwner: "worker", turnLeaseVersion: 4, parentLeaseOwner: "worker", parentAttemptCount: 1 },
  templates: { analyst: { role: "analyst", taskType: "analysis", allowedActions: ["jobs.get"] } },
  proposal: { expectedRevision: 4, nodes: [analystNode] },
}

describe("Objective Analyst Scout source", () => {
  it("allows only one typed Analyst directly retaining a completed Scout with a membership check", () => {
    expect(objectiveAnalystScoutKey(input, loaded)).toBe(scout.nodeKey)
    expect(objectiveAnalystScoutKey({ ...input, rootSuccessCriteria: ["Change the goal"] }, loaded)).toBeNull()
    expect(objectiveAnalystScoutKey({ ...input, proposal: { expectedRevision: 4, nodes: [analystNode, analystNode] } }, loaded)).toBeNull()
    expect(objectiveAnalystScoutKey(input, { ...loaded, tasks: new Map() })).toBeNull()
    expect(objectiveAnalystScoutKey({ ...input, proposal: { expectedRevision: 4, nodes: [{ ...analystNode,
      repairOf: { graphRootTaskId: owner.rootTaskId, nodeKey: "former", taskId: "old-analyst", criterionIds: ["membership"] },
    }] } }, loaded)).toBeNull()
  })

  it("requires the unchanged original Scout and re-verifies its exact source evidence", async () => {
    const { client } = clientFor()
    mocks.verify.mockResolvedValue({ bindings: [scout] })
    await expect(verifyObjectiveAnalystScoutSource(client, owner, before, after, analystNode, scout.nodeKey)).resolves.toEqual(scout)
    expect(mocks.verify).toHaveBeenCalledWith(client, owner, after, analystNode)
    mocks.verify.mockClear()
    const changed = { ...after, nodes: [{ ...sourceNode, goal: "Rewritten" }, analystNode] }
    await expect(verifyObjectiveAnalystScoutSource(client, owner, before, changed, analystNode, scout.nodeKey)).resolves.toBeNull()
    expect(mocks.verify).not.toHaveBeenCalled()
    mocks.verify.mockResolvedValue({ bindings: [{ ...scout, taskId: "different-scout" }] })
    await expect(verifyObjectiveAnalystScoutSource(client, owner, before, after, analystNode, scout.nodeKey)).resolves.toBeNull()
  })
})

const graphItemId = taskGraphItemId(owner.rootTaskId)
const currentGraph = { item: { id: graphItemId, revision: 8, content: after, createdAt: new Date() }, snapshot: after }
function originalProposal() {
  const child = { key: analystNode.key, taskId: analystNode.taskId, status: "queued" }
  return { eligible: true, id: plan.receiptId, type: "item.delta", actor: "orchestrator", itemId: graphItemId,
    taskId: owner.rootTaskId, sequence: plan.receiptSequence, causationId: plan.stepId, correlationId: owner.turnId,
    idempotencyKey: taskGraphProposalKey(owner.rootTaskId, plan.expectedRevision),
    payload: { kind: "proposal", fingerprint: plan.fingerprint, revision: plan.resultingRevision, content: after,
      receipt: { status: "accepted", revision: plan.resultingRevision, nodes: [child], readyTaskIds: [child.taskId] },
      item: { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: graphItemId, sessionId: owner.sessionId, turnId: owner.turnId,
        taskId: owner.rootTaskId, type: "task_graph", revision: plan.resultingRevision, stepId: plan.stepId, content: after } } }
}

function readBackClient(rows: unknown[], origin: readonly unknown[] = [originalProposal()], renewalRows: readonly unknown[] = []) {
  const query = vi.fn(async (sql: string): Promise<{ rows: readonly unknown[] }> => {
    if (sql.includes('AS "issuedAt"')) return { rows: renewalRows }
    if (sql.includes('JOIN "agent_steps" AS old')) return { rows: [] }
    throw new Error("Unmapped binding read")
  }).mockResolvedValueOnce({ rows: origin }).mockResolvedValueOnce({ rows })
  return { query, client: { query } as unknown as Queryable }
}

function ineligibleLegacyProposal() {
  const original = originalProposal()
  return { ...original, eligible: false, causationId: null,
    payload: { ...original.payload, item: { ...original.payload.item, stepId: null } } }
}

describe("readObjectiveAnalystLocationPlanBinding", () => {
  it("keeps an owned ineligible Turn ordinary with a no-Step proposal or no proposal", async () => {
    for (const proposal of [ineligibleLegacyProposal(), { eligible: false, id: null }]) {
      const { client, query } = readBackClient([], [proposal])
      await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "absent" })
      expect(query).toHaveBeenCalledTimes(2)
    }
    expect(mocks.optIn).not.toHaveBeenCalled()
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it("rejects a private binding on an ineligible Turn whether exact or mismatched", async () => {
    const row = await persistedRow(), proposal = ineligibleLegacyProposal()
    for (const stored of [row, { ...row, causationId: "another-proposal" }]) {
      const { client } = readBackClient([stored], [proposal])
      await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "invalid" })
    }
    expect(mocks.optIn).not.toHaveBeenCalled()
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it("rejects a missing eligible Plan whether or not its binding remains", async () => {
    const row = await persistedRow()
    for (const rows of [[row], []]) {
      const { client } = readBackClient(rows, [{ eligible: true, id: null }])
      await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "invalid" })
    }
  })

  it("does not infer ordinary from missing ownership or ambiguous proposals", async () => {
    const proposal = ineligibleLegacyProposal()
    for (const origin of [[], [proposal, proposal]]) {
      const { client, query } = readBackClient([], origin)
      await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "invalid" })
      expect(query).toHaveBeenCalledTimes(1)
    }
  })

  it("propagates ownership and private-binding query failures", async () => {
    const failure = new Error("database query failed"), proposal = ineligibleLegacyProposal()
    const ownership = clientFor(), privateBinding = clientFor()
    ownership.query.mockRejectedValueOnce(failure)
    privateBinding.query.mockResolvedValueOnce({ rows: [proposal] }).mockRejectedValueOnce(failure)
    for (const { client } of [ownership, privateBinding]) {
      await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).rejects.toBe(failure)
    }
  })

  it("rejects changes to the immutable Analyst node after the plan revision", async () => {
    const row = await persistedRow()
    mocks.optIn.mockResolvedValue(answer.askStepId)
    mocks.revalidate.mockResolvedValue(answer)
    const changedAnalyst = { ...analystNode, goal: "Use a different analysis goal" }
    const snapshot = { ...after, nodes: [sourceNode, changedAnalyst] }
    const graph = { ...currentGraph, item: { ...currentGraph.item, content: snapshot }, snapshot }

    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([row]).client, owner, graph, changedAnalyst))
      .resolves.toEqual({ kind: "invalid" })
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })
  it("derives requiredness from the original owned Plan Step when its private binding is missing", async () => {
    const { client, query } = readBackClient([])
    mocks.optIn.mockResolvedValue(answer.askStepId)
    await expect(readObjectiveAnalystLocationPlanBinding(client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "invalid" })
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("LEFT JOIN LATERAL"), [
      owner.sessionId, owner.turnId, owner.userId, expect.any(String), owner.rootTaskId, graphItemId,
      JSON.stringify([{ key: analystNode.key, taskId: analystNode.taskId }]),
    ])
    expect(mocks.optIn).toHaveBeenCalledWith(client, { ...owner, stepId: plan.stepId })
  })

  it("keeps the original Scout binding when reading the plan adopted from the exact replacement Answer", async () => {
    const row = await persistedRow(), { parentTaskId: _parent, ...identity } = owner
    const oldStep = "old-ask", oldCall = "old-call", oldWait = questionId(identity, oldStep, oldCall)
    const renewal = { ...identity, type: "agent.plan.objective_location_question", actor: "orchestrator", taskId: owner.rootTaskId,
      itemId: null, causationId: answer.issuanceEventId, correlationId: owner.turnId, sequence: "16", issuedAt: "12", published: false,
      idempotencyKey: "turn:turn:event:objective-location-question-renewal:root",
      payload: { ...identity, schemaVersion: "agent-harness.v2.objective-location-question-renewal.v1",
        stepId: answer.askStepId, toolCallId: answer.askCallId, issuanceEventId: answer.issuanceEventId,
        source: { sourceStepId: oldStep, sourceStepOrdinal: 1, sourceCallId: oldCall, sourceWaitId: oldWait,
          sourceQuestionItemId: questionItemId(oldWait), rootAttemptCount: 1, graphRevision: plan.expectedRevision,
          criterionId: answer.criterionId, objectiveScopeDigest: answer.objectiveScopeDigest,
          answerEventId: "old-answer", sourceAnswerSequence: "10", wakeupEventId: "old-wake", resumeEventId: "old-resume", scout } } }
    mocks.optIn.mockResolvedValue(answer.askStepId)
    mocks.revalidate.mockResolvedValue(answer)
    const read = (renewalRows: readonly unknown[]) =>
      readObjectiveAnalystLocationPlanBinding(readBackClient([row], undefined, renewalRows).client, owner, currentGraph, analystNode)
    await expect(read([renewal])).resolves.toEqual({ kind: "bound", binding: row.payload })
    await expect(read([{ ...renewal, payload: { ...renewal.payload,
      source: { ...renewal.payload.source, scout: { ...scout, attemptCount: scout.attemptCount + 1 } } } }])).resolves.toEqual({ kind: "invalid" })
    await expect(read([renewal, renewal])).resolves.toEqual({ kind: "invalid" })
    await expect(read([{ ...renewal, issuedAt: null }])).resolves.toEqual({ kind: "invalid" })
  })

  it("distinguishes an ordinary proposal from an exact, durably bound proposal after the graph advances", async () => {
    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([]).client, owner, currentGraph, analystNode)).resolves.toEqual({ kind: "absent" })
    const row = await persistedRow()
    mocks.optIn.mockResolvedValue(answer.askStepId)
    mocks.revalidate.mockResolvedValue(answer)
    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([row]).client, owner, currentGraph, analystNode))
      .resolves.toEqual({ kind: "bound", binding: row.payload })
    mocks.revalidate.mockResolvedValueOnce({ ...answer, selectedLocation: "amsterdam" })
    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([row]).client, owner, currentGraph, analystNode))
      .resolves.toEqual({ kind: "invalid" })
    const origin = originalProposal()
    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([row], [{ ...origin, eligible: false }]).client, owner, currentGraph, analystNode))
      .resolves.toEqual({ kind: "invalid" })
    await expect(readObjectiveAnalystLocationPlanBinding(readBackClient([row], [origin, origin]).client, owner, currentGraph, analystNode))
      .resolves.toEqual({ kind: "invalid" })
  })
})
