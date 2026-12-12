import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { taskGraphProposalKey, type TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-template-definitions.js"
import { CHILD_STEP_RESERVATION_POLICY } from "./turn-engine-child-step-reservation-ledger.js"
import {
  assertPendingRootTaskGraphPlanReceipt, authorizePendingRootTaskGraphPlanChild, beginPendingRootTaskGraphPlanBudget,
  closePendingRootTaskGraphPlanBudget, pendingRootTaskGraphPlanBudget, recordPendingRootTaskGraphPlanChild,
  type PendingRootTaskGraphPlanNode,
} from "./root-task-graph-pending-plan-budget.js"

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" } as const
const execution = { stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 3,
  parentLeaseOwner: "root-owner", parentAttemptCount: 1 } as const
const fingerprint = "a".repeat(64)
const scoutVerification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } as const
const registeredScoutEnvelope = { role: "scout", taskType: "job_discovery",
  expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" }, allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions] } as const
const nodes: readonly PendingRootTaskGraphPlanNode[] = [
  { key: "prepare-a", role: "scout", taskType: "job_discovery", status: "queued", snapshotNode: {
    key: "prepare-a", templateId: "scout", goal: "Prepare A", successCriteria: ["Ready"], dependsOn: [], depth: 1,
    verificationDisposition: "typed", verification: scoutVerification, registeredScoutEnvelope,
  }, stepPolicy: CHILD_STEP_RESERVATION_POLICY },
  { key: "prepare-b", role: "analyst", taskType: "prepare", status: "waiting", snapshotNode: {
    key: "prepare-b", templateId: "prepare", goal: "Prepare B", successCriteria: ["Ready"], dependsOn: ["prepare-a"], depth: 2,
    verificationDisposition: "specialized",
  } },
]

function makeClient() {
  let xid = "91"
  const children = new Map<string, Record<string, unknown>>()
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes("txid_current()")) return { rows: [{ xid, isolation: "read committed" }], rowCount: 1 }
    if (sql.startsWith("SELECT session.\"status\"")) return { rows: [{ sessionStatus: "running", turnStatus: "in_progress",
      rootTaskId: owner.rootTaskId, id: owner.rootTaskId, taskRootTaskId: owner.rootTaskId, turnId: owner.turnId,
      parentTaskId: null, role: "orchestrator", taskType: "root", rootStatus: "running", interruptRequestedAt: null }], rowCount: 1 }
    if (sql.startsWith("SELECT session.\"id\" FROM \"agent_sessions\"")) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
    if (sql.startsWith("SELECT \"id\" FROM \"agent_items\"")) return { rows: [], rowCount: 0 }
    if (sql.startsWith("SELECT \"id\" FROM \"agent_events\"")) return { rows: [], rowCount: 0 }
    if (sql.startsWith("SELECT \"id\" FROM \"sub_agent_tasks\"")) return { rows: [], rowCount: 0 }
    if (sql.startsWith("SELECT task.\"id\"" ) && sql.includes("WHERE task.\"id\" = $1")) {
      const id = String(values?.[0]), planned = children.get(id)
      return planned ? { rows: [{ ...planned }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith("SELECT task.\"id\"") && sql.includes("WHERE task.\"sessionId\" = $1")) {
      return { rows: [...children.values()].map(child => ({ ...child })), rowCount: children.size }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
  return {
    query,
    setXid(value: string) { xid = value },
    addChild(id: string, node: PendingRootTaskGraphPlanNode, status = "queued") {
      children.set(id, { id, parentTaskId: owner.rootTaskId, role: node.role, taskType: node.taskType,
        allowedActions: node.stepPolicy ? [...TASK_GRAPH_TEMPLATES.scout.allowedActions] : [], goal: node.snapshotNode.goal, status })
    },
    setChildStatus(id: string, status: string) { const child = children.get(id); if (child) child.status = status },
  }
}

function snapshot(overrides: (node: PendingRootTaskGraphPlanNode, index: number) => Partial<TaskGraphSnapshot["nodes"][number]> = () => ({})): TaskGraphSnapshot {
  return { schemaVersion: "agent-harness.v2.task-graph", nodes: nodes.map((node, index) => ({
    ...node.snapshotNode, taskId: `task-${index + 1}`, ...overrides(node, index),
  })) }
}

function childInput(node: PendingRootTaskGraphPlanNode,
  scope: Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }> = owner) {
  return { ...scope, key: node.key, role: node.role, taskType: node.taskType, status: node.status, goal: node.snapshotNode.goal,
    allowedActions: node.stepPolicy ? [...TASK_GRAPH_TEMPLATES.scout.allowedActions] : [] }
}

async function begin(client: ReturnType<typeof makeClient>) {
  return beginPendingRootTaskGraphPlanBudget(client as unknown as Pick<pg.PoolClient, "query">, {
    owner, execution, expectedRevision: 0, fingerprint, nodes,
  })
}

describe("pending initial TaskGraph plan authority", () => {
  it("binds two child reservations and one exact receipt to the same transaction", async () => {
    const db = makeClient(), client = db as unknown as Pick<pg.PoolClient, "query">
    const authority = await begin(db)
    try {
      await authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!))
      await expect(pendingRootTaskGraphPlanBudget(client, authority, owner)).resolves.toEqual({ childFirstSteps: 1, waitableTargetRoots: 2 })
      db.addChild("task-1", nodes[0]!)
      await recordPendingRootTaskGraphPlanChild(client, authority, nodes[0]!.key, "task-1")

      await authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[1]!))
      await expect(pendingRootTaskGraphPlanBudget(client, authority, owner)).resolves.toEqual({ childFirstSteps: 2, waitableTargetRoots: 2 })
      db.addChild("task-2", nodes[1]!)
      await recordPendingRootTaskGraphPlanChild(client, authority, nodes[1]!.key, "task-2")
      db.setChildStatus("task-2", "waiting")
      await expect(pendingRootTaskGraphPlanBudget(client, authority, owner)).resolves.toEqual({ childFirstSteps: 3, waitableTargetRoots: 2 })

      await assertPendingRootTaskGraphPlanReceipt(client, authority, {
        owner, parentTaskId: owner.rootTaskId, stepId: execution.stepId, idempotencyKey: taskGraphProposalKey(owner.rootTaskId, 0),
        expectedRevision: 0, stateRevision: 1, fingerprint, snapshot: snapshot(),
        receipt: { status: "accepted", revision: 1, nodes: [
          { key: "prepare-a", taskId: "task-1", status: "queued" },
          { key: "prepare-b", taskId: "task-2", status: "waiting" },
        ], readyTaskIds: ["task-1"] },
      })
      await expect(assertPendingRootTaskGraphPlanReceipt(client, authority, {
        owner, parentTaskId: owner.rootTaskId, stepId: execution.stepId, idempotencyKey: taskGraphProposalKey(owner.rootTaskId, 0),
        expectedRevision: 0, stateRevision: 1, fingerprint, snapshot: snapshot(),
        receipt: { status: "accepted", revision: 1, nodes: [
          { key: "prepare-a", taskId: "task-1", status: "queued" },
          { key: "prepare-b", taskId: "task-2", status: "waiting" },
        ], readyTaskIds: ["task-1"] },
      })).rejects.toThrow("root_step_budget_history_invalid")
    } finally { closePendingRootTaskGraphPlanBudget(client, authority) }
  })

  it.each(["wrong client", "wrong root", "reused connection", "duplicate node", "mismatched child"])("revokes authority after %s", async failure => {
    const db = makeClient(), client = db as unknown as Pick<pg.PoolClient, "query">, authority = await begin(db)
    if (failure === "wrong client") {
      const other = makeClient() as unknown as Pick<pg.PoolClient, "query">
      await expect(authorizePendingRootTaskGraphPlanChild(other, authority, childInput(nodes[0]!)))
        .rejects.toThrow("root_step_budget_history_invalid")
    } else if (failure === "wrong root") {
      await expect(authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!, { ...owner, rootTaskId: "foreign-root" })))
        .rejects.toThrow("root_step_budget_history_invalid")
    } else if (failure === "reused connection") {
      db.setXid("92")
      await expect(authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!)))
        .rejects.toThrow("root_step_budget_history_invalid")
    } else if (failure === "duplicate node") {
      await authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!))
      await expect(authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!)))
        .rejects.toThrow("root_step_budget_history_invalid")
    } else {
      await authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[0]!))
      await expect(recordPendingRootTaskGraphPlanChild(client, authority, nodes[0]!.key, "foreign-child"))
        .rejects.toThrow("root_step_budget_history_invalid")
    }
    await expect(authorizePendingRootTaskGraphPlanChild(client, authority, childInput(nodes[1]!)))
      .rejects.toThrow("root_step_budget_history_invalid")
    closePendingRootTaskGraphPlanBudget(client, authority)
  })

  it.each(["wrong receipt node", "forged Scout stamp", "wrong root writer", "wrong step", "wrong idempotency key"])("rejects %s and consumes no reusable authority", async failure => {
    const db = makeClient(), client = db as unknown as Pick<pg.PoolClient, "query">, authority = await begin(db)
    try {
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index]!
        await authorizePendingRootTaskGraphPlanChild(client, authority, childInput(node))
        db.addChild(`task-${index + 1}`, node)
        await recordPendingRootTaskGraphPlanChild(client, authority, node.key, `task-${index + 1}`)
        db.setChildStatus(`task-${index + 1}`, node.status)
      }
      const valid = { owner, parentTaskId: owner.rootTaskId, stepId: execution.stepId,
        idempotencyKey: taskGraphProposalKey(owner.rootTaskId, 0), expectedRevision: 0, stateRevision: 1, fingerprint,
        snapshot: snapshot(), receipt: { status: "accepted" as const, revision: 1, nodes: [
          { key: "prepare-a", taskId: "task-1", status: "queued" as const },
          { key: "prepare-b", taskId: "task-2", status: "waiting" as const },
        ], readyTaskIds: ["task-1"] } }
      const input = failure === "wrong receipt node" ? { ...valid, snapshot: snapshot(() => ({ goal: "mutated" })) }
        : failure === "forged Scout stamp" ? { ...valid, snapshot: snapshot((node, index) => index === 0
          ? { registeredScoutEnvelope: { ...registeredScoutEnvelope, taskType: "forged-task-type" } } : {}) }
        : failure === "wrong root writer" ? { ...valid, parentTaskId: "other-root" }
          : failure === "wrong step" ? { ...valid, stepId: "other-step" }
            : { ...valid, idempotencyKey: "other-key" }
      await expect(assertPendingRootTaskGraphPlanReceipt(client, authority, input)).rejects.toThrow("root_step_budget_history_invalid")
      await expect(pendingRootTaskGraphPlanBudget(client, authority, owner)).rejects.toThrow("root_step_budget_history_invalid")
    } finally { closePendingRootTaskGraphPlanBudget(client, authority) }
  })

  it("does not mint authority for an existing child history or a different transaction", async () => {
    const db = makeClient(), client = db as unknown as Pick<pg.PoolClient, "query">
    db.query.mockImplementation(async (sql: string) => {
      if (sql.includes("txid_current()")) return { rows: [{ xid: "91", isolation: "read committed" }], rowCount: 1 }
      if (sql.startsWith("SELECT session.\"status\"")) return { rows: [{ sessionStatus: "running", turnStatus: "in_progress",
        rootTaskId: owner.rootTaskId, id: owner.rootTaskId, taskRootTaskId: owner.rootTaskId, turnId: owner.turnId,
        parentTaskId: null, role: "orchestrator", taskType: "root", rootStatus: "running", interruptRequestedAt: null }], rowCount: 1 }
      if (sql.startsWith("SELECT session.\"id\" FROM \"agent_sessions\"")) return { rows: [{ id: owner.sessionId }], rowCount: 1 }
      if (sql.startsWith("SELECT \"id\" FROM \"agent_items\"") || sql.startsWith("SELECT \"id\" FROM \"agent_events\"")) return { rows: [], rowCount: 0 }
      if (sql.startsWith("SELECT \"id\" FROM \"sub_agent_tasks\"")) return { rows: [{ id: "legacy-child" }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })
    await expect(begin(db)).rejects.toThrow("root_step_budget_history_invalid")
  })
})
