import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { executionOwnerFence } from "../execution-owner.js"
import type { TurnEnginePool } from "../turns/turn-engine-owner-sql.js"
import { childContextSnapshot, createChildContextBuilder } from "./child-context.js"
import {
  createObjectiveAnalystLocationModelContextLoader, withObjectiveAnalystLocationModelContext,
} from "./objective-analyst-location-model-context.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"
import type { StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import type { SubagentLease } from "./types.js"

const mocks = vi.hoisted(() => ({ graph: vi.fn(), binding: vi.fn() }))
vi.mock("./task-graph-pg-state.js", async original => ({
  ...await original<typeof import("./task-graph-pg-state.js")>(), loadTaskGraph: mocks.graph,
}))
vi.mock("./task-graph-analyst-location-binding.js", () => ({ readObjectiveAnalystLocationPlanBinding: mocks.binding }))

const owner = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", parentTaskId: "root" }
const template = TASK_GRAPH_TEMPLATES.analyst
function child(): SubagentLease {
  return {
    ...owner, id: "analyst-task", depth: 1, path: "/root/analyst-task", role: template.role, taskType: template.taskType,
    status: "running", goal: "Rank the Scout candidates", constraints: [], successCriteria: ["Verify the findings"],
    allowedActions: template.allowedActions, expectedOutputSchema: template.expectedOutputSchema,
    context: { taskGraphDependencyResults: { candidates: ["scout-job-1", "scout-job-2"] }, selectedLocation: "parent-claim" },
    result: null, failureReason: null, attemptCount: 2, maxAttempts: 3, leaseOwner: "current-worker", ownerId: "current-worker",
    leaseExpiresAt: new Date("2099-01-01T00:00:00Z"), interruptRequestedAt: null, budgetSnapshot: {}, toolPolicySnapshot: {},
    signal: new AbortController().signal,
  }
}
const node = {
  key: "analyst", taskId: "analyst-task", templateId: "analyst", depth: 2, goal: "Rank the Scout candidates",
  dependsOn: ["scout"], successCriteria: ["Verify the findings"], verificationDisposition: "typed",
  verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst", criteria: [{
    id: "membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout" },
  }] },
} satisfies StoredTaskGraphNode
const snapshot = { schemaVersion: "agent-harness.v2.task-graph", nodes: [node] } as const
const graph: LoadedGraph = {
  rootTaskId: owner.rootTaskId, item: { id: "graph-item", revision: 6, content: snapshot, createdAt: new Date() },
  snapshot, state: null, tasks: new Map([[node.taskId, {
    id: node.taskId, status: "running", role: template.role, taskType: template.taskType, attemptCount: 2,
    expectedOutputSchema: template.expectedOutputSchema, result: null, failureReason: null,
  }]]),
}
const bound = { kind: "bound", binding: {
  answer: { selectedLocation: "dublin", answerEventId: "private-answer", questionItemId: "private-question" },
  plan: { receiptId: "private-plan-receipt" }, scout: { reportDigest: "private-scout-digest" },
} }

function database(objective = true, overrides: Record<string, unknown> = {}) {
  const lease = child()
  const query = vi.fn(async (sql: string, _values?: readonly unknown[]) => {
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { rows: [] }
    if (sql.includes('AS "objective"')) return { rows: [{ objective, rootTaskId: objective ? lease.rootTaskId : null }] }
    if (sql.endsWith("FOR SHARE")) return { rows: [{ id: "locked" }] }
    if (sql.includes('task."leaseExpiresAt" > clock_timestamp()')) {
      return { rows: [{ ...lease, turnStatus: "in_progress", rootStatus: "running", ...overrides }] }
    }
    throw new Error("Unexpected model-context query")
  })
  const client = { query, release: vi.fn() }
  const connect = vi.fn(async () => client)
  return { client, connect, query, load: createObjectiveAnalystLocationModelContextLoader({ connect } as unknown as TurnEnginePool) }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.graph.mockResolvedValue(graph)
  mocks.binding.mockResolvedValue(bound)
})

describe("Objective Analyst private model context", () => {
  it("uses the current owned Child lease and graph to produce only the selected canonical city", async () => {
    const db = database(), lease = child()
    await expect(db.load(lease)).resolves.toEqual({ kind: "scoped", selectedLocation: "dublin" })
    expect(db.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", lease.userId])
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('SELECT turn."rootTaskId"'),
      [lease.turnId, lease.sessionId, lease.userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('task."leaseExpiresAt" > clock_timestamp()'),
      [lease.id, lease.sessionId, lease.turnId, lease.rootTaskId, lease.userId, lease.ownerId, lease.attemptCount])
    expect(mocks.graph).toHaveBeenCalledWith(db.client, owner, false)
    expect(mocks.binding).toHaveBeenCalledWith(db.client, owner, graph, node)
    expect(db.query).toHaveBeenLastCalledWith("COMMIT")
    expect(db.client.release).toHaveBeenCalledOnce()
  })

  it("skips unrelated roles and does only the Turn prefilter for an ordinary root Analyst", async () => {
    const db = database(false), lease = child()
    for (const changes of [{ role: "scout" }, { taskType: "legacy" }, { parentTaskId: "nested-parent" }]) {
      await expect(db.load({ ...lease, ...changes })).resolves.toEqual({ kind: "ordinary" })
    }
    expect(db.connect).not.toHaveBeenCalled()
    await expect(db.load(lease)).resolves.toEqual({ kind: "ordinary" })
    expect(db.query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN", "SELECT set_config($1, $2, true)", expect.stringContaining('AS "objective"'), "COMMIT",
    ])
    expect(mocks.graph).not.toHaveBeenCalled()
    expect(mocks.binding).not.toHaveBeenCalled()
  })

  it("preserves ordinary Objective Analysts when their plan did not opt in", async () => {
    mocks.binding.mockResolvedValue({ kind: "absent" })
    await expect(database().load(child())).resolves.toEqual({ kind: "ordinary" })
  })

  it.each(["missing", "stale"])("rejects a required but %s location receipt", async reason => {
    mocks.binding.mockResolvedValue({ kind: "invalid" })
    await expect(database().load({ ...child(), id: node.taskId, context: { selectedLocation: reason } }))
      .resolves.toEqual({ kind: "invalid" })
  })

  it.each([
    { leaseOwner: "different-worker" }, { leaseExpiresAt: new Date(0) }, { attemptCount: 1 }, { userId: "different-owner" },
  ])("rejects an invalid current fence %j before reading any binding", async overrides => {
    const db = database(true, overrides)
    await expect(db.load(child())).resolves.toEqual({ kind: "invalid" })
    expect(mocks.graph).not.toHaveBeenCalled()
    expect(mocks.binding).not.toHaveBeenCalled()
    expect(db.query).toHaveBeenLastCalledWith("ROLLBACK")
  })

  it("rejects a superseded graph task before reading its binding", async () => {
    mocks.graph.mockResolvedValue({ ...graph, tasks: new Map() })
    await expect(database().load(child())).resolves.toEqual({ kind: "invalid" })
    expect(mocks.binding).not.toHaveBeenCalled()
  })

  it("adds only a private system constraint while preserving candidate data and the business goal", async () => {
    const lease = child(), initial = childContextSnapshot(lease), resolved = await database().load(lease)
    const scoped = withObjectiveAnalystLocationModelContext(initial, resolved)
    expect(withObjectiveAnalystLocationModelContext(initial, { kind: "ordinary" })).toBe(initial)
    expect(scoped.goal).toBe(initial.goal)
    expect(scoped.profile).toBe(initial.profile)
    expect(scoped.toolObservations).toBe(initial.toolObservations)
    expect(initial.system).toHaveLength(2)
    const context = await createChildContextBuilder(lease, scoped).build({
      scope: { userId: lease.userId }, identity: executionOwnerFence({ kind: "task", lease }), stepId: "child-step", snapshot: initial,
    })
    expect(context.blocks.find(block => block.id === "objective-analyst-location")).toEqual({
      id: "objective-analyst-location", layer: "system", role: "instruction", trust: "system", source: "child-harness",
      content: { selectedLocation: "dublin", instruction: expect.stringContaining("verified location") },
    })
    expect(context.canonicalJson).toContain("scout-job-1")
    expect(context.canonicalJson).toContain("scout-job-2")
    expect(context.canonicalJson).toContain(lease.goal)
    expect(context.canonicalJson).not.toMatch(/private-answer|private-question|private-plan-receipt|private-scout-digest/u)
  })
})
