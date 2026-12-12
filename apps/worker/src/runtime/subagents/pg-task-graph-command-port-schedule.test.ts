import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { transaction, type Queryable } from "./pg-store-persistence.js"
import { SCHEDULED_AUDIT_TEMPLATE_ID } from "./scheduled-audit-contract.js"
import { scheduleTaskGraph } from "./pg-task-graph-command-port-schedule.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import type { SteeringReconciliationOperation } from "./steering-reconciliation-contract.js"
import { taskGraphFingerprint } from "./task-graph-snapshot.js"

const schedulerMocks = vi.hoisted(() => ({
  lock: vi.fn(), load: vi.fn(), create: vi.fn(), planReceipt: vi.fn(), noSteering: vi.fn(), budget: vi.fn(),
  prepare: vi.fn(), reconciliationReceipt: vi.fn(), stamp: vi.fn(), bindingPlan: vi.fn(), optIn: vi.fn(),
  consume: vi.fn(), readBinding: vi.fn(), writeBinding: vi.fn(), verifySource: vi.fn(), decision: vi.fn(),
}))

vi.mock("./task-graph-pg-state.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./task-graph-pg-state.js")>()
  return { ...actual, lockTaskGraphScope: schedulerMocks.lock, loadTaskGraph: schedulerMocks.load }
})
vi.mock("./task-graph-pg-create.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-graph-pg-create.js")>(), createGraphTasks: schedulerMocks.create,
}))
vi.mock("./task-graph-pg-events.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-graph-pg-events.js")>(), writePlanReceipt: schedulerMocks.planReceipt,
  writePlanReceiptWithIdentity: schedulerMocks.bindingPlan,
}))
vi.mock("./pg-store-create.js", async importOriginal => ({
  ...await importOriginal<typeof import("./pg-store-create.js")>(), assertPlanningRootHasNoUnresolvedSteering: schedulerMocks.noSteering,
}))
vi.mock("../turns/turn-engine-root-budget.js", async importOriginal => ({
  ...await importOriginal<typeof import("../turns/turn-engine-root-budget.js")>(), enforceRootStepBudget: schedulerMocks.budget,
}))
vi.mock("./steering-reconciliation-ledger.js", async importOriginal => ({
  ...await importOriginal<typeof import("./steering-reconciliation-ledger.js")>(),
  prepareSteeringReconciliation: schedulerMocks.prepare, writeSteeringReconciliationReceipt: schedulerMocks.reconciliationReceipt,
}))
vi.mock("./task-graph-pg-supersession.js", async importOriginal => ({
  ...await importOriginal<typeof import("./task-graph-pg-supersession.js")>(), stampCreatedScoutEnvelopes: schedulerMocks.stamp,
}))

vi.mock("./task-graph-objective-location-answer.js", () => ({
  readObjectiveLocationOptInStep: schedulerMocks.optIn, readConsumedObjectiveLocationAnswer: schedulerMocks.consume,
}))
vi.mock("./task-graph-analyst-location-binding.js", async original => ({
  ...await original<typeof import("./task-graph-analyst-location-binding.js")>(), readObjectiveAnalystLocationBinding: schedulerMocks.readBinding,
  writeObjectiveAnalystLocationBinding: schedulerMocks.writeBinding, verifyObjectiveAnalystScoutSource: schedulerMocks.verifySource,
}))
vi.mock("./steering-reconciliation-read.js", () => ({ readSteeringReconciliationState: schedulerMocks.decision }))

const scope = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
  stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "parent-owner", parentAttemptCount: 1,
} as const

function inputFor(templateId: string, key = templateId): TaskGraphScheduleInput {
  return {
    scope,
    proposal: { expectedRevision: 0, nodes: [{ key, templateId, goal: "Private scheduled work", successCriteria: [], dependsOn: [] }] },
    templates: { [templateId]: { role: "analyst", taskType: "analysis", allowedActions: [] } },
  }
}

describe("scheduleTaskGraph private scheduled nodes", () => {
  it.each([
    ["scheduled Gate", "gate", "scheduled_gate_private"],
    ["scheduled Audit", SCHEDULED_AUDIT_TEMPLATE_ID, "scheduled_audit_private"],
  ])("rejects the %s before database work", async (_name, templateId, code) => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Queryable

    await expect(scheduleTaskGraph(client, inputFor(templateId))).rejects.toMatchObject({ code })
    expect(query).not.toHaveBeenCalled()
  })
})

const parent = { allowedActions: ["agent.plan"], budgetSnapshot: { subagentPolicy: { maxConcurrency: 4, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }
const currentScope = { ...scope }

function scoutInput(expectedRevision: number): TaskGraphScheduleInput {
  return {
    scope: currentScope,
    proposal: { expectedRevision, nodes: [{ key: `scout-${expectedRevision}`, templateId: "scout", goal: "Discover roles", successCriteria: ["Report evidence"], dependsOn: [] }] },
    templates: { scout: TASK_GRAPH_TEMPLATES.scout },
  }
}

function graphAt(revision: number) {
  return revision === 0
    ? { rootTaskId: scope.rootTaskId, item: null, snapshot: null, state: null, tasks: new Map() }
    : { rootTaskId: scope.rootTaskId, item: { id: "graph-item", revision, content: {}, createdAt: new Date() },
      snapshot: { schemaVersion: "agent-harness.v2.task-graph.v1", nodes: [] },
      state: { revision, nodes: [], appliedEvents: [] }, tasks: new Map() }
}

describe("scheduleTaskGraph objective Scout opt-in", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    schedulerMocks.lock.mockResolvedValue(parent as never)
    schedulerMocks.noSteering.mockResolvedValue(undefined as never)
    schedulerMocks.budget.mockResolvedValue(undefined as never)
    schedulerMocks.planReceipt.mockResolvedValue(undefined as never)
    schedulerMocks.prepare.mockResolvedValue({} as never)
    schedulerMocks.reconciliationReceipt.mockResolvedValue(undefined as never)
    schedulerMocks.stamp.mockImplementation(async (snapshot: unknown) => snapshot)
  })

  it("opts in for the normal initial append", async () => {
    const loaded = graphAt(0)
    schedulerMocks.load.mockResolvedValue(loaded as never)
    schedulerMocks.create.mockResolvedValue({ state: { revision: 1 }, snapshot: {}, created: [], readyTaskIds: [] } as never)
    const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as Queryable

    await scheduleTaskGraph(client, scoutInput(0))

    expect(schedulerMocks.create).toHaveBeenCalledTimes(1)
    expect(schedulerMocks.create.mock.calls[0]?.[1]).toMatchObject({ proposal: { expectedRevision: 0 } })
    expect(schedulerMocks.create.mock.calls[0]?.[5]).toBe(loaded)
    expect(schedulerMocks.create.mock.calls[0]?.[7]).toBe(true)
  })

  it("keeps the opt-in on a normal reconciled revise at a later revision", async () => {
    const revision = 4, loaded = graphAt(revision)
    const prepared = { decision: "revise", expectedRevision: revision } as never
    schedulerMocks.load.mockResolvedValue(loaded as never)
    schedulerMocks.prepare.mockResolvedValue(prepared)
    schedulerMocks.create.mockResolvedValue({ state: { revision: revision + 1 }, snapshot: {}, created: [], readyTaskIds: [] } as never)
    const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as Queryable
    const operation: SteeringReconciliationOperation = { scope: currentScope, decision: "revise", expectedRevision: revision, callId: "plan-call" }

    await scheduleTaskGraph(client, scoutInput(revision), operation)

    expect(schedulerMocks.create).toHaveBeenCalledTimes(1)
    expect(schedulerMocks.create.mock.calls[0]?.[5]).toBe(loaded)
    expect(schedulerMocks.create.mock.calls[0]?.[7]).toBe(true)
    expect(schedulerMocks.create.mock.calls[0]?.[8]).toBe(prepared)
  })
})

const version = "agent-harness.v2.task-graph-verification.v1" as const
const scout = { key: "scout", taskId: "scout-task", templateId: "scout", goal: "Discover roles", successCriteria: ["Report evidence"],
  dependsOn: [], depth: 1, verificationDisposition: "typed", verification: { schemaVersion: version, role: "scout",
    criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } } as const
const analyst = { key: "analyst", templateId: "analyst", goal: "Rank eligible roles", successCriteria: ["Report findings"], dependsOn: ["scout"],
  verification: { schemaVersion: version, role: "analyst",
    criteria: [{ id: "membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" } }] } } as const
const accepted = { key: analyst.key, taskId: "analyst-task", status: "queued" } as const
const before = { schemaVersion: "agent-harness.v2.task-graph", nodes: [scout] } as const
const after = { ...before, nodes: [scout, { ...analyst, taskId: accepted.taskId, depth: 2, verificationDisposition: "typed" }] }
const request: TaskGraphScheduleInput = { scope: currentScope, proposal: { expectedRevision: 4, nodes: [analyst] },
  templates: { analyst: TASK_GRAPH_TEMPLATES.analyst } }
const operation: SteeringReconciliationOperation = { scope: currentScope, decision: "revise", expectedRevision: 4, callId: "plan-call" }
const answer = { selectedLocation: "dublin", issuanceEventId: "private-issuance" }
const dependency = { nodeKey: scout.key, taskId: scout.taskId, attemptCount: 1, evidenceDigest: "private-scout-digest" }
const plan = { stepId: currentScope.stepId, callId: operation.callId, receiptId: "plan-event", receiptSequence: "21",
  fingerprint: taskGraphFingerprint(request.proposal), expectedRevision: 4, resultingRevision: 5, analystNodeKey: accepted.key, analystTaskId: accepted.taskId }
const receipt = { status: "accepted", revision: 5, nodes: [accepted], readyTaskIds: [accepted.taskId] }
function locationGraph(revision = 4) {
  return { ...graphAt(revision), snapshot: revision === 4 ? before : after,
    tasks: new Map([[scout.taskId, { status: "completed" }]]) }
}
function locationClient(replay = false) {
  return { query: vi.fn().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: replay ? [
    { id: plan.receiptId, sequence: plan.receiptSequence, causationId: plan.stepId, type: "item.delta",
      actor: "orchestrator", taskId: scope.rootTaskId, correlationId: scope.turnId,
      payload: { kind: "proposal", fingerprint: plan.fingerprint, receipt, item: { stepId: plan.stepId, content: after } } },
  ] : [] }) } as unknown as Queryable
}

describe("Objective Analyst location admission", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    schedulerMocks.lock.mockResolvedValue(parent)
    schedulerMocks.load.mockResolvedValue(locationGraph())
    schedulerMocks.optIn.mockResolvedValue("ask-step")
    schedulerMocks.consume.mockResolvedValue(answer)
    schedulerMocks.create.mockResolvedValue({ state: { revision: 5 }, snapshot: after, created: [accepted], readyTaskIds: [accepted.taskId] })
    schedulerMocks.stamp.mockImplementation(snapshot => snapshot)
    schedulerMocks.verifySource.mockResolvedValue(dependency)
    schedulerMocks.bindingPlan.mockResolvedValue({ id: plan.receiptId, sequence: plan.receiptSequence })
  })

  it("appends only the Analyst and writes its private binding after the unchanged public plan", async () => {
    const client = locationClient()
    await expect(scheduleTaskGraph(client, request, operation)).resolves.toEqual(receipt)
    expect(schedulerMocks.verifySource).toHaveBeenCalledWith(client, currentScope, before, after, after.nodes[1], scout.key)
    expect(schedulerMocks.writeBinding).toHaveBeenCalledWith(client, currentScope, answer, plan, dependency)
    expect(schedulerMocks.bindingPlan.mock.invocationCallOrder[0]).toBeLessThan(schedulerMocks.writeBinding.mock.invocationCallOrder[0]!)
    const publicPlan = schedulerMocks.bindingPlan.mock.lastCall?.[1]
    expect(publicPlan.snapshot).toEqual(after)
    expect(JSON.stringify(publicPlan)).not.toMatch(/dublin|private-issuance|private-scout-digest|observedRevision/)
    expect(schedulerMocks.planReceipt).not.toHaveBeenCalled()
  })

  it("rejects broken opted-in evidence, stale revisions and replacement before creating work", async () => {
    schedulerMocks.consume.mockResolvedValueOnce(null)
    await expect(scheduleTaskGraph(locationClient(), request, operation)).rejects.toMatchObject({ code: "task_graph_analyst_location_binding_invalid" })
    schedulerMocks.load.mockResolvedValueOnce(locationGraph(6))
    await expect(scheduleTaskGraph(locationClient(), request, operation)).rejects.toMatchObject({ code: "revision_mismatch" })
    await expect(scheduleTaskGraph(locationClient(), { ...request, replaceUnstarted: { nodeKey: "old" } }, operation)).rejects.toMatchObject({
      code: "task_graph_analyst_location_binding_invalid",
    })
    expect(schedulerMocks.create).not.toHaveBeenCalled()
    expect(schedulerMocks.writeBinding).not.toHaveBeenCalled()
  })

  it("returns the original child on exact replay after graph lifecycle advances, and rejects a missing binding", async () => {
    schedulerMocks.load.mockResolvedValue(locationGraph(8))
    schedulerMocks.decision.mockResolvedValue({ decisionStepId: plan.stepId, agendaPlanRevision: 4, currentRevision: 8 })
    schedulerMocks.readBinding.mockResolvedValueOnce({ kind: "bound", binding: { answer, plan, scout: dependency } })
    await expect(scheduleTaskGraph(locationClient(true), request, operation)).resolves.toEqual({ ...receipt, status: "duplicate" })
    schedulerMocks.readBinding.mockResolvedValueOnce({ kind: "absent" })
    await expect(scheduleTaskGraph(locationClient(true), request, operation)).rejects.toMatchObject({ code: "task_graph_analyst_location_binding_invalid" })
    expect(schedulerMocks.create).not.toHaveBeenCalled()
    expect(schedulerMocks.bindingPlan).not.toHaveBeenCalled()
    expect(schedulerMocks.writeBinding).not.toHaveBeenCalled()
  })

  it("rolls back the plan when writing its required binding fails", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] }), release = vi.fn()
    const pool = { connect: async () => ({ query, release }) } as unknown as Parameters<typeof transaction>[0]
    schedulerMocks.writeBinding.mockRejectedValueOnce(new Error("binding write failed"))
    await expect(transaction(pool, client => scheduleTaskGraph(client, request, operation))).rejects.toThrow("binding write failed")
    expect(schedulerMocks.bindingPlan).toHaveBeenCalledOnce()
    expect(query).toHaveBeenCalledWith("ROLLBACK")
    expect(query).not.toHaveBeenCalledWith("COMMIT")
    expect(release).toHaveBeenCalledOnce()
  })

  it("uses the original append and replay for ordinary Analyst work", async () => {
    schedulerMocks.optIn.mockResolvedValue(undefined)
    schedulerMocks.readBinding.mockResolvedValue({ kind: "absent" })
    await expect(scheduleTaskGraph(locationClient(), request, operation)).resolves.toEqual(receipt)
    await expect(scheduleTaskGraph(locationClient(true), request, operation)).resolves.toEqual({ ...receipt, status: "duplicate" })
    expect(schedulerMocks.planReceipt).toHaveBeenCalledOnce()
    expect(schedulerMocks.consume).not.toHaveBeenCalled()
    expect(schedulerMocks.writeBinding).not.toHaveBeenCalled()
  })
})
