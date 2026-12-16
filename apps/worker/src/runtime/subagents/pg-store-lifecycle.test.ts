import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { interruptSubtree, interruptTree, interruptTurn, prepareTaskGraphFinish, recoverExpired } from "./pg-store-lifecycle.js"
import * as taskGraphLifecycle from "./task-graph-pg-lifecycle.js"
import * as taskGraphState from "./task-graph-pg-state.js"
import * as taskGraphVerification from "./task-graph-pg-verification.js"
import * as scoutDependencies from "./task-graph-pg-completed-dependency-verification.js"
import * as locationBinding from "./task-graph-analyst-location-binding.js"
import * as scheduledPrepareVerification from "./scheduled-prepare-task-graph-verification.js"
import * as scheduledGateVerification from "./pg-scheduled-task-graph-gate-verification.js"
import type { PgSubagentPool } from "./types.js"
import { TASK_GRAPH_ITEM_TYPE, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId, taskGraphLifecycleKey, taskGraphProposalKey } from "./task-graph-snapshot.js"
import { evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import { parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus } from "./task-graph-command-port.js"
import { parseScheduledAuditTaskEnvelope, SCHEDULED_AUDIT_ROLE, SCHEDULED_AUDIT_TASK_TYPE, SCHEDULED_AUDIT_TEMPLATE_ID } from "./scheduled-audit-contract.js"
import { TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA } from "./task-graph-terminal-failure-cue.js"

const { isTrustedWorkerBudgetDenial } = vi.hoisted(() => ({
  isTrustedWorkerBudgetDenial: vi.fn<(value: unknown) => boolean>(() => false),
}))
vi.mock("../../queue/ai-usage-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../queue/ai-usage-bridge.js")>(),
  isTrustedWorkerBudgetDenial,
}))

function taskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "task-1", parentTaskId: null,
    path: "/task-1", depth: 0, status: "running", attemptCount: 1, maxAttempts: 3, nextAttemptAt: null,
    leaseOwner: "worker-1", leaseExpiresAt: new Date("2026-09-22T00:00:00Z"), interruptRequestedAt: null,
    failureReason: null, result: null, ...overrides,
  }
}

function proposalEventRow(payload: unknown) {
  const proposal = payload as { revision: number }
  const itemId = taskGraphItemId("root-1")
  return {
    type: proposal.revision === 1 ? "item.started" : "item.delta", itemId, taskId: "root-1",
    idempotencyKey: taskGraphProposalKey("root-1", proposal.revision - 1), payload,
  }
}

function taskGraphProposalRow(snapshot: unknown, revision: number) {
  const graph = snapshot as { nodes: readonly { key: string; taskId: string; dependsOn: readonly string[] }[] }
  const itemId = taskGraphItemId("root-1")
  const item = {
    schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: itemId, sessionId: "session-1", turnId: "turn-1",
    stepId: null, taskId: "root-1", type: TASK_GRAPH_ITEM_TYPE, status: "streaming", phase: null, revision, content: snapshot,
  }
  return proposalEventRow({
    kind: "proposal", fingerprint: "f".repeat(64), revision,
    receipt: { status: "accepted", revision,
      nodes: graph.nodes.map(node => ({ key: node.key, taskId: node.taskId, status: node.dependsOn.length ? "waiting" : "queued" })),
      readyTaskIds: graph.nodes.filter(node => node.dependsOn.length === 0).map(node => node.taskId) },
    item, content: snapshot,
  })
}

function lifecycleEventRow(payload: unknown) {
  const event = (payload as { event?: { idempotencyKey?: string } }).event
  return { type: "item.delta", itemId: taskGraphItemId("root-1"), taskId: "root-1", idempotencyKey: event?.idempotencyKey, payload }
}

function typedFailureGraph(templateId: "scout" | "analyst", verificationDisposition = "typed") {
  const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: templateId,
    criteria: [{ id: "output-count", check: templateId === "scout" ? { kind: "candidate_count_gte", minimum: 1 } : { kind: "finding_count_gte", minimum: 1 } }] }
  const node = { key: templateId, taskId: "child-1", templateId, goal: "Inspect", successCriteria: ["Return evidence"], dependsOn: [],
    verificationDisposition, verification, ...(templateId === "scout" ? { registeredScoutEnvelope: TASK_GRAPH_TEMPLATES.scout } : {}) }
  const graph = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
    itemId: "task-graph-item", taskId: "child-1", expectedRevision: 4, snapshot: { nodes: [node] },
    event: { type: "task.failed", nodeKey: templateId, expectedRevision: 4,
      idempotencyKey: taskGraphLifecycleKey("root-1", templateId, 2, "task.failed") },
    state: { revision: 5, nodes: [{ ...node, status: "failed", failureReason: "task_graph_verification_unverified" }] }, duplicate: false }
  return { graph, node, verification }
}

function terminalCueGraphRead(graph: ReturnType<typeof typedFailureGraph>["graph"], turnEligibility: "ordinary" | "scheduled" | "unknown",
  overrides: { itemRevision?: number; taskAttemptCount?: number } = {}) {
  const revision = graph.expectedRevision
  return {
    rootTaskId: graph.scope.rootTaskId,
    item: { id: graph.itemId, revision: overrides.itemRevision ?? revision, content: graph.snapshot, createdAt: new Date() },
    snapshot: graph.snapshot,
    state: { revision, nodes: [] },
    tasks: new Map([[graph.taskId, { id: graph.taskId, status: "running", attemptCount: overrides.taskAttemptCount ?? 2 }]]),
    discoveryTurnEligibility: turnEligibility,
  }
}

function fakePool(handler?: (sql: string, params?: unknown[]) => { rows?: unknown[]; rowCount?: number }) {
  const calls: Array<[string, unknown[]?]> = []
  const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push([sql, params])
    const result = handler?.(sql, params) ?? {}
    if (sql.startsWith('SELECT clock_timestamp() AS "scanHorizon"')) {
      if (result.rows?.length) {
        const row = result.rows[0] as Record<string, unknown>
        return { ...result, rows: [{ ...row, scanHorizon: row.scanHorizon ?? row.checkedAt }] }
      }
      if (result.rows === undefined) return { rows: [{ scanHorizon: new Date("2026-09-23T12:00:00Z") }], rowCount: 1, ...result }
    }
    if (sql.startsWith("SELECT clock_timestamp()") && !result.rows?.length) {
      return { rows: [{ checkedAt: new Date("2026-09-23T12:00:00Z") }], rowCount: 1, ...result }
    }
    if (/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT)\b/.test(sql)) return { rows: [], rowCount: 0, ...result }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE") && !result.rows?.length) {
      return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1, ...result }
    }
    if (sql.startsWith('UPDATE "sub_agent_tasks"') && sql.includes("RETURNING to_char") && result.rowCount !== 0) {
      return { rows: [{ interruptRequestedAt: "2026-09-23T12:00:00.000" }], rowCount: 1 }
    }
    if (sql.includes('UPDATE "agent_sessions"') && sql.includes('"eventSequence"')) return { rows: [{ eventSequence: "1" }], rowCount: 1 }
    if (sql.includes('SELECT task."id", task."status", task."attemptCount"') && !result.rows?.length) {
      const count = sql.includes('task."turnId" = $2') ? 2 : 3
      return { rows: Array.from({ length: count }, (_, index) => ({ id: `task-${index + 1}`, status: index === 0 ? "running" : "waiting", attemptCount: 1, turnId: "turn-1" })), rowCount: count, ...result }
    }
    if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8") && !result.rows?.length) {
      return { rows: [{ id: "task-1", sessionId: "session-1", rootTaskId: "task-1", turnId: "turn-1", userId: "user-1",
        cursorRootIsNull: false, cursorRootKey: "task-1" }], rowCount: 1, ...result }
    }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE") && !result.rows?.length) return { rows: [{ id: "turn-1", status: "in_progress" }], rowCount: 1, ...result }
    if (sql.includes('session."status" AS "sessionStatus"') && !result.rows?.length) return { rows: [taskRow({ sessionStatus: "running" })], rowCount: 1, ...result }
    if (sql.includes('SELECT task."turnId"') && !result.rows?.length) return { rows: [taskRow()], rowCount: 1, ...result }
    return { rows: [], rowCount: 1, ...result }
  }), release: vi.fn() }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool, calls, client }
}

function rootRecoveryPool(turnStatus: string | "missing" | "mismatched", rootOverrides: Record<string, unknown> = {}) {
  const rootId = "root-1"
  const ids = ["recovery-queued", "recovery-waiting", "recovery-running"]
  const statuses = new Map(ids.map((id, index) => [id, ["queued", "waiting", "running"][index]!] as const))
  const nodes = ids.map((taskId, index) => ({
    key: `recovery-${index + 1}`, templateId: "analyst", goal: `Inspect ${taskId}`, successCriteria: ["Find evidence"],
    dependsOn: [], depth: 1, taskId,
  }))
  const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes }
  const itemId = taskGraphItemId(rootId)
  const now = new Date("2026-09-23T12:00:00.000Z")
  const proposal = {
    kind: "proposal", fingerprint: "e".repeat(64), revision: 1,
    receipt: {
      status: "accepted", revision: 1,
      nodes: nodes.map((node, index) => ({ key: node.key, taskId: node.taskId, status: index === 1 ? "waiting" : "queued" })),
      readyTaskIds: [ids[0], ids[2]],
    },
    item: {
      schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: itemId, sessionId: "session-1", turnId: "turn-1", stepId: null,
      taskId: rootId, type: TASK_GRAPH_ITEM_TYPE, status: "streaming", phase: null, revision: 1,
      content: snapshot, startedAt: now.toISOString(), completedAt: null,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    },
    content: snapshot,
  }
  const proposalRow = proposalEventRow(proposal)
  const tasks = new Map<string, Record<string, unknown>>(ids.map((id, index) => [id, {
    id, status: statuses.get(id), role: "analyst", attemptCount: index === 2 ? 1 : 0,
    failureReason: null, result: null, interruptRequestedAt: null,
    userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: rootId, parentTaskId: rootId,
  }] as const))
  const dispatches = new Map<string, { publishedAt: Date | null }>(ids.map(id => [`subagent-dispatch:${id}`, {
    publishedAt: id === "recovery-running" ? now : null,
  }] as const))
  dispatches.set("subagent-dispatch:legacy-same-root", { publishedAt: null })
  const calls: Array<[string, unknown[]?]> = []
  const lifecycleReceipts: Array<Record<string, unknown>> = []
  let revision = 1
  let eventSequence = 0
  let rootStatus = "running"
  const root = taskRow({ id: rootId, userId: "user-1", rootTaskId: rootId, parentTaskId: null,
    role: "orchestrator", taskType: "root", depth: 0, turnId: "turn-1", status: rootStatus,
    attemptCount: 1, maxAttempts: 1, leaseExpiresAt: new Date("2026-09-23T11:59:00.000Z"), ...rootOverrides })
  const client = { query: vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push([sql, values])
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) {
      if (values?.[3] != null) return { rows: [], rowCount: 0 }
      return rootStatus === "running" ? { rows: [{ id: rootId, sessionId: "session-1", rootTaskId: rootId, turnId: "turn-1", userId: "user-1",
        cursorRootIsNull: false, cursorRootKey: rootId }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) {
      if (turnStatus === "missing" || turnStatus === "mismatched") return { rows: [], rowCount: 0 }
      return { rows: [{ status: turnStatus }], rowCount: 1 }
    }
    if (sql.startsWith("SELECT clock_timestamp()")) return { rows: [{ scanHorizon: now, checkedAt: now }], rowCount: 1 }
    if (sql.includes('SELECT task."turnId"')) {
      const taskId = String(values?.[0])
      if (taskId === rootId) return { rows: [{ turnId: "turn-1", rootTaskId: rootId, parentTaskId: null, attemptCount: 1, userId: "user-1" }], rowCount: 1 }
      if (tasks.has(taskId)) return { rows: [{ turnId: "turn-1", rootTaskId: rootId, parentTaskId: rootId, attemptCount: tasks.get(taskId)?.attemptCount, userId: "user-1" }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('session."status" AS "sessionStatus"')) return { rows: [{ ...root, status: rootStatus, sessionStatus: "running" }], rowCount: 1 }
    if (sql.includes('task."id" = ANY($1::text[])') && sql.includes("FOR UPDATE OF task")) {
      const requested = values?.[0] as string[]
      const rows = requested.flatMap(id => {
        const task = tasks.get(id)
        return task ? [{ id, status: statuses.get(id), attemptCount: task.attemptCount }] : []
      })
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('task."taskType" = \'root\'') && sql.includes("FOR UPDATE OF task")) {
      return rootStatus === "failed" ? { rows: [{ ...root, status: rootStatus }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.includes("FOR UPDATE OF task")) return { rows: [{ ...root, status: rootStatus, sessionStatus: "running" }], rowCount: 1 }
    if (sql.includes("event.\"payload\"->>'kind' IN ('proposal', 'native_command')")) return { rows: [proposalRow], rowCount: 1 }
    if (sql.startsWith('SELECT item."id", item."revision", item."content", item."createdAt"')) return { rows: [{ id: itemId, revision, content: snapshot, createdAt: now }], rowCount: 1 }
    if (sql.includes('SELECT task."id", task."status", task."role"')) {
      const requested = values?.[0] as string[]
      return { rows: requested.flatMap(id => { const task = tasks.get(id); return task ? [{ ...task, status: statuses.get(id) }] : [] }), rowCount: requested.length }
    }
    if (sql.includes('SELECT event."type", event."itemId"')) return {
      rows: [proposalRow, ...lifecycleReceipts.map(lifecycleEventRow)],
      rowCount: lifecycleReceipts.length + 1,
    }
    if (sql.startsWith('UPDATE "agent_items"')) {
      revision = Number(values?.[5])
      return { rows: [{ stepId: null, status: "streaming", phase: null, startedAt: now, completedAt: null, createdAt: now }], rowCount: 1 }
    }
    if (sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('RETURNING "eventSequence"')) {
      eventSequence += 1
      return { rows: [{ eventSequence: String(eventSequence) }], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO "agent_events"')) {
      lifecycleReceipts.push(JSON.parse(String(values?.[10])) as Record<string, unknown>)
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM "agent_outbox"')) {
      const key = String(values?.[1])
      if (dispatches.get(key)?.publishedAt === null) dispatches.delete(key)
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
    if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
      if (sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3') && values?.[0] === rootId) {
        rootStatus = String(values?.[2])
        root.status = rootStatus
        return { rows: [], rowCount: 1 }
      }
      const id = ids.find(candidate => values?.includes(candidate))
      if (id) {
        if (sql.includes('"interruptRequestedAt"')) tasks.get(id)!.interruptRequestedAt = values?.[6]
        else if (sql.includes('"status"')) statuses.set(id, sql.includes("SET \"status\" = 'cancelled'") ? "cancelled" : String(values?.[2]))
      }
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  }), release: vi.fn() }
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool,
    calls, statuses, tasks, dispatches, lifecycleReceipts, get rootStatus() { return rootStatus } }
}

describe("subagent PostgreSQL lifecycle helpers", () => {
  it("stores a canonical null verification marker for the exact scheduled Audit result", async () => {
    const report = { processed: 3, applied: 1, queued: 2, pending: 0, skipped: 0, failed: 0, durationMs: 45 }
    const forged = { verifierVersion: "worker-supplied", status: "passed" }
    const rawResult = { finalItemId: null, finalText: "", status: "completed", stepCount: 0, toolCallCount: 0,
      taskGraphVerificationReport: forged, verificationReport: forged, taskGraphRepairReceipt: forged,
      taskGraphScheduledPrepareProofFacts: forged, structuredResult: report }
    const graph = { snapshot: { nodes: [{ key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID,
      taskId: "audit-1", verificationDisposition: "specialized" }] } }
    const transition = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never)

    try {
      const completed = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "audit-1", sessionId: "session-1", attemptCount: 1, status: "completed", retry: false,
        taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE, result: rawResult,
      })
      const persisted = completed.result as Record<string, unknown>

      expect(completed.status).toBe("completed")
      expect(persisted).toEqual({ finalItemId: null, finalText: "", status: "completed", stepCount: 0, toolCallCount: 0,
        taskGraphVerificationReport: null, structuredResult: report })
      expect(parseScheduledAuditTaskEnvelope(persisted, completed.status)).toEqual({ ...persisted, structuredResult: report })
    } finally { transition.mockRestore() }
  })

  it.each([
    { label: "row role", taskRole: "reviewer", taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID, verificationDisposition: "specialized" } },
    { label: "row task type", taskRole: SCHEDULED_AUDIT_ROLE, taskType: "ordinary_audit",
      node: { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID, verificationDisposition: "specialized" } },
    { label: "graph node key", taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: "other", templateId: SCHEDULED_AUDIT_TEMPLATE_ID, verificationDisposition: "specialized" } },
    { label: "graph node template", taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: "other", verificationDisposition: "specialized" } },
    { label: "graph task binding", taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID, taskId: "other-audit", verificationDisposition: "specialized" } },
    { label: "legacy-unverified disposition", taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: SCHEDULED_AUDIT_TEMPLATE_ID, templateId: SCHEDULED_AUDIT_TEMPLATE_ID, verificationDisposition: "legacy_unverified" } },
    { label: "unrelated specialized node", taskRole: SCHEDULED_AUDIT_ROLE, taskType: SCHEDULED_AUDIT_TASK_TYPE,
      node: { key: "other", templateId: "other", verificationDisposition: "specialized" } },
  ])("continues stripping forged metadata for a mismatched $label", async ({ taskRole, taskType, node }) => {
    const forged = { forged: true }
    const rawResult = { taskGraphVerificationReport: forged, verificationReport: forged, taskGraphRepairReceipt: forged,
      taskGraphScheduledPrepareProofFacts: forged, nested: { keep: true, taskGraphVerificationReport: forged,
        verificationReport: forged, taskGraphRepairReceipt: forged, taskGraphScheduledPrepareProofFacts: forged } }
    const graph = { snapshot: { nodes: [{ ...node, taskId: "taskId" in node ? node.taskId : "audit-1" }] } }
    const transition = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never)

    try {
      const completed = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "audit-1", sessionId: "session-1", attemptCount: 1, status: "completed", retry: false,
        taskRole, taskType, result: rawResult,
      })
      const persisted = completed.result as Record<string, unknown>

      expect(persisted).not.toHaveProperty("taskGraphVerificationReport")
      expect(persisted).not.toHaveProperty("verificationReport")
      expect(persisted).not.toHaveProperty("taskGraphRepairReceipt")
      expect(persisted).not.toHaveProperty("taskGraphScheduledPrepareProofFacts")
      expect(persisted.nested).toEqual({ keep: true })
    } finally { transition.mockRestore() }
  })

  it("persists a Gate question only through the exact specialized waiting envelope", async () => {
    const snapshot = { nodes: [{ key: "gate", templateId: "gate", taskId: "gate-1" }] }
    const graph = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      itemId: "item-1", taskId: "gate-1", expectedRevision: 5, snapshot,
      event: { type: "task.waiting_for_user", nodeKey: "gate", expectedRevision: 5,
        idempotencyKey: taskGraphLifecycleKey("root-1", "gate", 1, "task.waiting_for_user") },
      state: { revision: 6, nodes: [{ key: "gate", taskId: "gate-1", templateId: "gate", status: "waiting_for_user", failureReason: null }] }, duplicate: false }
    const failed = { ...graph, event: { ...graph.event, type: "task.failed", idempotencyKey: taskGraphLifecycleKey("root-1", "gate", 1, "task.failed") },
      state: { revision: 6, nodes: [{ key: "gate", taskId: "gate-1", templateId: "gate", status: "failed", failureReason: "scheduled_gate_result_invalid" }] } }
    const transition = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never).mockResolvedValueOnce(failed as never)
    const validate = vi.spyOn(scheduledGateVerification, "validateScheduledGateTaskGraphFinish").mockResolvedValueOnce(null)
    const result = await prepareTaskGraphFinish({} as pg.PoolClient, { taskId: "gate-1", sessionId: "session-1", attemptCount: 1,
      status: "waiting_for_user", retry: false, ownerId: "gate-owner", taskRole: "prepare", taskType: "scheduled_taskgraph_gate",
      result: { finalItemId: null, finalText: "", status: "waiting_for_user", stepCount: 0, toolCallCount: 0,
        taskGraphVerificationReport: null, structuredResult: { status: "question_required" } } })
    expect(validate).toHaveBeenCalledOnce()
    expect(transition.mock.calls[1]?.[1]).toMatchObject({ type: "task.failed", failureReason: "scheduled_gate_result_invalid" })
    expect(result).toMatchObject({ status: "failed", failureReason: "scheduled_gate_result_invalid" })
  })

  it("keeps a validated Gate completion envelope and reconciles the Execute tail", async () => {
    const snapshot = { nodes: [{ key: "gate", templateId: "gate", taskId: "gate-1" }] }
    const graph = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      itemId: "item-1", taskId: "gate-1", expectedRevision: 5, snapshot,
      event: { type: "task.completed", nodeKey: "gate", expectedRevision: 5,
        idempotencyKey: taskGraphLifecycleKey("root-1", "gate", 1, "task.completed") },
      state: { revision: 6, nodes: [{ key: "gate", taskId: "gate-1", templateId: "gate", status: "completed", failureReason: null }] }, duplicate: false }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never)
    const envelope = { finalItemId: null, finalText: "", status: "completed", stepCount: 0, toolCallCount: 0,
      taskGraphVerificationReport: null, structuredResult: { status: "completed", nextStage: "execute", approvedJobIds: [],
        pendingJobIds: ["job-1"], skippedJobIds: [], counts: { approved: 0, pending: 1, skipped: 0 } } }
    const validate = vi.spyOn(scheduledGateVerification, "validateScheduledGateTaskGraphFinish").mockResolvedValueOnce(envelope as never)
    const result = await prepareTaskGraphFinish({} as pg.PoolClient, { taskId: "gate-1", sessionId: "session-1", attemptCount: 1,
      status: "completed", retry: false, ownerId: "gate-owner", taskRole: "prepare", taskType: "scheduled_taskgraph_gate", result: envelope })
    expect(prepare).toHaveBeenCalledOnce()
    expect(validate).toHaveBeenCalledOnce()
    expect(result).toEqual({ graph, status: "completed", result: envelope, reconcileDependents: true })
  })

  it("stores only verifier-issued Prepare proof facts at the completed lifecycle revision", async () => {
    const snapshot = { nodes: [{ key: "prepare", templateId: "prepare", taskId: "prepare-1" }] }
    const graph = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      itemId: "item-1", taskId: "prepare-1", expectedRevision: 13, snapshot,
      event: { type: "task.completed", nodeKey: "prepare", expectedRevision: 13,
        idempotencyKey: taskGraphLifecycleKey("root-1", "prepare", 3, "task.completed") },
      state: { revision: 14, nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare", status: "completed", failureReason: null }] }, duplicate: false }
    const proofFacts = { schemaVersion: "server-owned-facts" }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never)
    const persistedPrepareTask = { id: "prepare-1", status: "running", role: "prepare", taskType: "scheduled_application_prepare",
      attemptCount: 3, failureReason: null, result: null }
    const persistedState = { revision: 13, nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare", status: "running", failureReason: null }] }
    const load = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValueOnce({
      item: { id: "item-1", revision: 13 }, snapshot, state: persistedState, tasks: new Map([["prepare-1", persistedPrepareTask]]),
    } as never)
    const current = vi.spyOn(taskGraphState, "currentTaskGraph").mockImplementation(loaded => ({
      revision: loaded.state?.revision ?? 0,
      nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare",
        status: loaded.state?.revision === 14 ? "completed" : "running", failureReason: null }],
    } as never))
    const verify = vi.spyOn(scheduledPrepareVerification, "verifyScheduledPrepareTaskGraphEvidence")
      .mockResolvedValueOnce({ verified: true, facts: proofFacts } as never)
    const checkedAt = new Date("2026-09-23T12:00:00.000Z")
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ leaseOwner: "worker-owner-1", attemptCount: 3,
      leaseExpiresAt: new Date("2026-09-23T12:01:00.000Z"), checkedAt }], rowCount: 1 }) }
    try {
      const result = await prepareTaskGraphFinish(client as never, {
        taskId: "prepare-1", sessionId: "session-1", attemptCount: 3, status: "completed", retry: false,
        result: { structuredResult: { toolResult: true }, taskGraphScheduledPrepareProofFacts: { forged: true } },
      })
      expect(result.status).toBe("completed")
      expect(result.graph).toBe(graph)
      expect(result.reconcileDependents).toBe(true)
      expect(result.result).toMatchObject({ taskGraphScheduledPrepareProofFacts: proofFacts })
      expect((result.result as Record<string, unknown>).taskGraphScheduledPrepareProofFacts).not.toEqual({ forged: true })
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(load).toHaveBeenCalledTimes(1)
      expect(current).toHaveBeenCalledTimes(2)
      expect(current).toHaveBeenNthCalledWith(1, expect.objectContaining({ state: persistedState,
        tasks: expect.any(Map) }))
      expect(verify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ completionGraphRevision: 14,
        scope: expect.objectContaining({ taskId: "prepare-1", attemptCount: 3 }), current: expect.objectContaining({ revision: 14,
          nodes: expect.arrayContaining([expect.objectContaining({ key: "prepare", taskId: "prepare-1", status: "completed" })]) }),
        referenceVerificationMode: { phase: "finish", ownerId: "worker-owner-1" },
        tasks: expect.any(Map) }))
      expect(client.query).toHaveBeenCalledWith(expect.stringContaining('"attemptCount" = $3'), ["prepare-1", "session-1", 3])
      expect(client.query.mock.calls[0]?.[0]).toContain('"leaseExpiresAt" > clock_timestamp() FOR UPDATE')
      const verifiedTasks = verify.mock.calls[0]?.[1].tasks
      expect(verifiedTasks.get("prepare-1")).toMatchObject({ status: "completed", attemptCount: 3 })
      expect(persistedPrepareTask.status).toBe("running")
    } finally { prepare.mockRestore(); load.mockRestore(); current.mockRestore(); verify.mockRestore() }
  })

  it.each([
    { name: "a missing lease row", rows: [] },
    { name: "an expired lease", rows: [{ leaseOwner: "worker-owner-1", attemptCount: 3,
      leaseExpiresAt: new Date("2026-09-23T11:59:59.000Z"), checkedAt: new Date("2026-09-23T12:00:00.000Z") }] },
    { name: "a different attempt", rows: [{ leaseOwner: "worker-owner-1", attemptCount: 2,
      leaseExpiresAt: new Date("2026-09-23T12:01:00.000Z"), checkedAt: new Date("2026-09-23T12:00:00.000Z") }] },
  ])("fails closed for Prepare proof when $name", async ({ rows }) => {
    const snapshot = { nodes: [{ key: "prepare", templateId: "prepare", taskId: "prepare-1" }] }
    const graph = { scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      itemId: "item-1", taskId: "prepare-1", expectedRevision: 13, snapshot,
      event: { type: "task.completed", nodeKey: "prepare", expectedRevision: 13,
        idempotencyKey: taskGraphLifecycleKey("root-1", "prepare", 3, "task.completed") },
      state: { revision: 14, nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare", status: "completed", failureReason: null }] }, duplicate: false }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValueOnce(graph as never).mockResolvedValueOnce(null)
    const persistedPrepareTask = { id: "prepare-1", status: "running", role: "prepare", taskType: "scheduled_application_prepare",
      attemptCount: 3, failureReason: null, result: null }
    const persistedState = { revision: 13, nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare", status: "running", failureReason: null }] }
    const load = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValueOnce({
      item: { id: "item-1", revision: 13 }, snapshot, state: persistedState, tasks: new Map([["prepare-1", persistedPrepareTask]]),
    } as never)
    const current = vi.spyOn(taskGraphState, "currentTaskGraph").mockImplementation(loaded => ({
      revision: loaded.state?.revision ?? 0,
      nodes: [{ key: "prepare", taskId: "prepare-1", templateId: "prepare",
        status: loaded.state?.revision === 14 ? "completed" : "running", failureReason: null }],
    } as never))
    const verify = vi.spyOn(scheduledPrepareVerification, "verifyScheduledPrepareTaskGraphEvidence")
      .mockResolvedValue({ verified: true, facts: {} } as never)
    const client = { query: vi.fn().mockResolvedValue({ rows, rowCount: rows.length }) }
    try {
      const result = await prepareTaskGraphFinish(client as never, {
        taskId: "prepare-1", sessionId: "session-1", attemptCount: 3, status: "completed", retry: false,
        result: { structuredResult: { toolResult: true } },
      })
      expect(result).toMatchObject({ status: "failed", failureReason: "scheduled_prepare_owner_invalid" })
      expect(verify).not.toHaveBeenCalled()
      expect(prepare).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({
        taskId: "prepare-1", sessionId: "session-1", type: "task.failed", failureReason: "scheduled_prepare_owner_invalid",
      }))
      expect(client.query).toHaveBeenCalledWith(expect.stringContaining('"attemptCount" = $3'), ["prepare-1", "session-1", 3])
    } finally { prepare.mockRestore(); load.mockRestore(); current.mockRestore(); verify.mockRestore() }
  })

  it("persists discovery recovery only for the terminal failed status", async () => {
    const discoveryRecovery = {
      schemaVersion: "agent-harness.v2.task-graph.discovery-recovery.v1", attemptCount: 3,
      jobIds: ["c123456789012345678901234"], truncated: false,
    }
    const discoveryAttempt = { attemptCount: 3, health: { attemptedCalls: 1 } }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(null)
    try {
      const retry = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 1, status: "queued", retry: true,
        result: { status: "failed", discoveryRecovery, discoveryAttempt },
      })
      expect(retry.result).not.toHaveProperty("discoveryRecovery")
      expect(retry.result).toHaveProperty("discoveryAttempt", discoveryAttempt)

      const retryDecision = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 1, status: "failed", retry: true,
        result: { status: "failed", discoveryRecovery, discoveryAttempt },
      })
      expect(retryDecision.result).not.toHaveProperty("discoveryRecovery")
      expect(retryDecision.result).toHaveProperty("discoveryAttempt", discoveryAttempt)

      for (const status of ["cancelled", "interrupted", "completed", "running"]) {
        const nonFailed = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
          taskId: "child-1", sessionId: "session-1", attemptCount: 1, status, retry: false,
          result: { status: "failed", discoveryRecovery, discoveryAttempt },
        })
        expect(nonFailed.status).toBe(status)
        expect(nonFailed.result).not.toHaveProperty("discoveryRecovery")
        expect(nonFailed.result).toHaveProperty("discoveryAttempt", discoveryAttempt)
      }

      const terminal = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 3, status: "failed", retry: false,
        result: { status: "failed", discoveryRecovery, discoveryAttempt },
      })
      expect(terminal.result).toHaveProperty("discoveryRecovery", discoveryRecovery)
      expect(Object.keys((terminal.result as Record<string, unknown>).discoveryRecovery as object).sort())
        .toEqual(["attemptCount", "jobIds", "schemaVersion", "truncated"])
      expect(terminal.result).toHaveProperty("discoveryAttempt", discoveryAttempt)
    } finally { prepare.mockRestore() }
  })

  it.each([
    { templateId: "scout" as const, role: "scout", taskType: "job_discovery", failureReason: "child_resume_unavailable", result: null },
    { templateId: "scout" as const, role: "scout", taskType: "job_discovery", failureReason: "child_resume_evidence_unavailable", result: undefined },
    { templateId: "analyst" as const, role: "analyst", taskType: "job_analysis", failureReason: "child_resume_unavailable", result: undefined },
    { templateId: "analyst" as const, role: "analyst", taskType: "job_analysis", failureReason: "child_resume_evidence_unavailable", result: null },
  ])("preserves only the server resume cause for a terminal typed $templateId failure", async ({ templateId, role, taskType, failureReason, result: modelResult }) => {
    const { graph, verification } = typedFailureGraph(templateId)
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
        failureReason, result: modelResult, taskRole: role, taskType,
      })

      expect(result).toMatchObject({ status: "failed", failureReason })
      expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        type: "task.failed", attemptCount: 2, failureReason,
      }))
      const stored = result.result as Record<string, unknown>
      const report = parseTaskGraphVerificationReport(stored.taskGraphVerificationReport, verification.criteria.map(item => item.id))
      expect(report).toMatchObject({ status: "unverified", reasonCode: "result_invalid", resultDigest: null, evidenceDigest: null })
      expect(report && taskGraphVerificationReportMatchesStatus(report, "failed")).toBe(true)
      expect(report && taskGraphVerificationReportMatchesStatus(report, "completed")).toBe(false)
    } finally { prepare.mockRestore() }
  })

  it.each([
    { name: "an unknown resume reason", failureReason: "child_resume_wait_step_lineage", result: null, role: "analyst", taskType: "job_analysis", templateId: "analyst" as const, retry: false },
    { name: "a mismatched persisted role", failureReason: "child_resume_unavailable", result: null, role: "scout", taskType: "job_discovery", templateId: "analyst" as const, retry: false },
    { name: "a mismatched persisted task type", failureReason: "child_resume_evidence_unavailable", result: null, role: "analyst", taskType: "research", templateId: "analyst" as const, retry: false },
    { name: "a mismatched graph template", failureReason: "child_resume_unavailable", result: null, role: "analyst", taskType: "job_analysis", templateId: "scout" as const, retry: false },
    { name: "a model result carrying the same text", failureReason: "child_resume_unavailable", result: { error: "child_resume_unavailable" }, role: "analyst", taskType: "job_analysis", templateId: "analyst" as const, retry: false },
    { name: "a matching string only in model output", failureReason: undefined, result: { failureReason: "child_resume_evidence_unavailable" }, role: "analyst", taskType: "job_analysis", templateId: "analyst" as const, retry: false },
    { name: "a retry decision", failureReason: "child_resume_unavailable", result: null, role: "analyst", taskType: "job_analysis", templateId: "analyst" as const, retry: true },
  ])("keeps $name on the generic unverified path", async ({ failureReason, result: modelResult, role, taskType, templateId, retry }) => {
    const { graph } = typedFailureGraph(templateId)
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry,
        failureReason, result: modelResult, taskRole: role, taskType,
      })

      expect(result.failureReason).toBe("task_graph_verification_unverified")
      expect(prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        type: "task.failed", failureReason: "task_graph_verification_unverified",
      }))
      const stored = result.result as Record<string, unknown>
      expect(parseTaskGraphVerificationReport(stored.taskGraphVerificationReport, ["output-count"]))
        .toMatchObject({ status: "unverified", reasonCode: "result_invalid" })
    } finally { prepare.mockRestore() }
  })

  it("replaces caller cue data with one closed cue from an allowlisted typed Scout failure", async () => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const client = { query: vi.fn() }
    const readGraph = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValue(terminalCueGraphRead(graph, "ordinary") as never)
    const input = {
      taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
      failureReason: "selected_job_context_unavailable", taskRole: "scout", taskType: "job_discovery",
      result: { summary: "PRIVATE_SETUP_RESULT", taskGraphTerminalFailureCue: { category: "forged" },
        nested: { taskGraphTerminalFailureCue: "PRIVATE_CUE_SENTINEL", retained: true } },
    }
    try {
      const result = await prepareTaskGraphFinish(client as never, input)
      const stored = result.result as Record<string, unknown>

      expect(readGraph).toHaveBeenCalledWith(client, graph.scope, true)
      expect(result).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified" })
      expect(stored.taskGraphTerminalFailureCue).toEqual({
        schemaVersion: TASK_GRAPH_TERMINAL_FAILURE_CUE_SCHEMA, userId: "user-1", sessionId: "session-1",
        turnId: "turn-1", rootTaskId: "root-1", nodeKey: "scout", taskId: "child-1", attemptCount: 2,
        category: "execution_setup_unavailable",
      })
      expect(stored.taskGraphVerificationReport).toMatchObject({ status: "unverified", reasonCode: "result_invalid" })
      expect(stored.nested).toEqual({ retained: true })
      expect(stored.summary).toBe("PRIVATE_SETUP_RESULT")
      expect(JSON.stringify(stored)).not.toMatch(/PRIVATE_CUE_SENTINEL|forged/)
    } finally { readGraph.mockRestore(); prepare.mockRestore() }
  })

  it.each(["scout", "analyst"] as const)("does not persist a setup cue for a scheduled typed %s child", async templateId => {
    const { graph } = typedFailureGraph(templateId)
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const client = { query: vi.fn() }
    const readGraph = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValue(terminalCueGraphRead(graph, "scheduled") as never)
    try {
      const result = await prepareTaskGraphFinish(client as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
        failureReason: "selected_job_context_unavailable", result: { taskGraphTerminalFailureCue: { forged: true } },
        taskRole: templateId, taskType: templateId === "scout" ? "job_discovery" : "job_analysis",
      })

      expect(readGraph).toHaveBeenCalledWith(client, graph.scope, true)
      expect(result).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified" })
      expect(result.result).not.toHaveProperty("taskGraphTerminalFailureCue")
    } finally { readGraph.mockRestore(); prepare.mockRestore() }
  })

  it("fails closed when the current TaskGraph revision differs from the prepared failure", async () => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const readGraph = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValue(terminalCueGraphRead(graph, "ordinary", {
      itemRevision: graph.expectedRevision + 1,
    }) as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
        failureReason: "selected_job_context_unavailable", result: null, taskRole: "scout", taskType: "job_discovery",
      })
      expect(result.result).not.toHaveProperty("taskGraphTerminalFailureCue")
    } finally { readGraph.mockRestore(); prepare.mockRestore() }
  })

  it("keeps the ordinary failed outcome when the optional cue graph read is unavailable", async () => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const readGraph = vi.spyOn(taskGraphState, "loadTaskGraph").mockRejectedValue(new Error("private read failure"))
    const client = { query: vi.fn(async (sql: string) => ({ rows: [], rowCount: 0, seenSql: sql })) }
    try {
      const result = await prepareTaskGraphFinish(client as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
        failureReason: "selected_job_context_unavailable", result: null, taskRole: "scout", taskType: "job_discovery",
      })
      expect(result).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified" })
      expect(result.result).not.toHaveProperty("taskGraphTerminalFailureCue")
      expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
        "SAVEPOINT task_graph_setup_cue_read", "ROLLBACK TO SAVEPOINT task_graph_setup_cue_read",
        "RELEASE SAVEPOINT task_graph_setup_cue_read",
      ])
    } finally { readGraph.mockRestore(); prepare.mockRestore() }
  })

  it.each([
    { name: "unknown setup reason", failureReason: "private provider detail", taskRole: "scout", taskType: "job_discovery", retry: false },
    { name: "mismatched role", failureReason: "selected_job_context_unavailable", taskRole: "analyst", taskType: "job_discovery", retry: false },
    { name: "mismatched task type", failureReason: "selected_job_context_unavailable", taskRole: "scout", taskType: "research", retry: false },
    { name: "retryable status", failureReason: "selected_job_context_unavailable", taskRole: "scout", taskType: "job_discovery", retry: true, status: "queued" },
  ])("does not persist a setup cue for $name", async ({ failureReason, taskRole, taskType, retry, status }) => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: status ?? "failed", retry,
        failureReason, taskRole, taskType, result: { taskGraphTerminalFailureCue: { forged: true } },
      })
      expect(result.result).not.toHaveProperty("taskGraphTerminalFailureCue")
    } finally { prepare.mockRestore() }
  })

  it("persists a trusted Scout denial and falls back for an unmarked result with the same code and shape", async () => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const execution = { status: "failed", stepCount: 1, toolCallCount: 0, finalItemId: "child-final" }
    const finishInput = {
      taskId: "child-1", sessionId: "session-1", ownerId: "worker-1", attemptCount: 2, status: "failed",
      retry: false, taskRole: "scout", taskType: "job_discovery", failureReason: "output_budget_exhausted", result: execution,
    }
    isTrustedWorkerBudgetDenial.mockImplementation(value => value === execution)
    try {
      const finish = await prepareTaskGraphFinish({ query: vi.fn() } as never, finishInput)
      expect(finish).toMatchObject({ status: "failed", failureReason: "output_budget_exhausted", result: execution })
      expect(prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        type: "task.failed", attemptCount: 2, failureReason: "output_budget_exhausted",
      }))
      const stored = finish.result as Record<string, unknown>
      const report = parseTaskGraphVerificationReport(stored.taskGraphVerificationReport, ["output-count"])
      expect(report).toMatchObject({ status: "unverified", reasonCode: "result_invalid", resultDigest: null, evidenceDigest: null })
      expect(report && taskGraphVerificationReportMatchesStatus(report, "completed")).toBe(false)

      const plain = await prepareTaskGraphFinish({ query: vi.fn() } as never, { ...finishInput, result: { ...execution } })
      expect(plain).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified",
        result: { taskGraphVerificationReport: report } })
      expect(prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        type: "task.failed", attemptCount: 2, failureReason: "task_graph_verification_unverified",
      }))
    } finally { isTrustedWorkerBudgetDenial.mockReset(); prepare.mockRestore() }
  })

  it("keeps ineligible budget stops on their existing finish paths", async () => {
    const { graph } = typedFailureGraph("scout")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const execution = { status: "failed", stepCount: 1, toolCallCount: 0, finalItemId: null }
    const finishInput = {
      taskId: "child-1", sessionId: "session-1", ownerId: "worker-1", attemptCount: 2, status: "failed",
      retry: false, taskRole: "scout", taskType: "job_discovery", failureReason: "output_budget_exhausted", result: execution,
    }
    isTrustedWorkerBudgetDenial.mockReturnValue(true)
    try {
      for (const ineligible of [
        { ownerId: undefined }, { taskRole: "analyst" }, { taskType: "research" }, { result: null },
        { result: { ...execution, structuredResult: { candidates: [] } } },
        { failureReason: "output_budget_exhausted_extra" },
      ]) {
        const finish = await prepareTaskGraphFinish({ query: vi.fn() } as never, { ...finishInput, ...ineligible })
        expect(finish).toMatchObject({ status: "failed", failureReason: "task_graph_verification_unverified" })
      }
      const retrying = await prepareTaskGraphFinish({ query: vi.fn() } as never, { ...finishInput, status: "queued", retry: true })
      expect(retrying).toMatchObject({ status: "queued", result: execution })
      expect(retrying.result).not.toHaveProperty("taskGraphVerificationReport")
      expect(prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ type: "task.retrying" }))
    } finally { isTrustedWorkerBudgetDenial.mockReset(); prepare.mockRestore() }
  })

  it("keeps the generic contract-invalid report for a legacy-unverified graph node", async () => {
    const { graph } = typedFailureGraph("analyst", "legacy_unverified")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 2, status: "failed", retry: false,
        failureReason: "child_resume_unavailable", result: null, taskRole: "analyst", taskType: "job_analysis",
      })
      expect(result.failureReason).toBe("task_graph_verification_unverified")
      const stored = result.result as Record<string, unknown>
      expect(parseTaskGraphVerificationReport(stored.taskGraphVerificationReport, ["output-count"]))
        .toMatchObject({ status: "unverified", reasonCode: "contract_invalid" })
    } finally { prepare.mockRestore() }
  })

  it("leaves a queued retry nonterminal and does not issue a task.failed report", async () => {
    const { graph } = typedFailureGraph("analyst")
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 1, status: "queued", retry: true,
        failureReason: "child_resume_unavailable", result: null, taskRole: "analyst", taskType: "job_analysis",
      })
      expect(result).toMatchObject({ status: "queued", failureReason: "child_resume_unavailable" })
      expect(result.result).toBeNull()
      expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "task.retrying" }))
    } finally { prepare.mockRestore() }
  })

  it.each([
    ["selected city", "selected-job", "bound", "completed", undefined],
    ["other city", "other-job", "bound", "failed", "task_graph_verification_failed"],
    ["missing required authority", "selected-job", "invalid", "failed", "task_graph_verification_unverified"],
    ["stale graph", "selected-job", "bound", "failed", "task_graph_verification_unverified"],
    ["ordinary Analyst", "other-job", "absent", "completed", undefined],
  ] as const)("finishes a membership-valid %s with the correct location outcome", async (label, jobId, kind, status, failureReason) => {
    const seed = typedFailureGraph("analyst")
    const analyst = { ...seed.node, dependsOn: ["scout"], depth: 2, verification: {
      schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
      criteria: [{ id: "membership", check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: "scout" } },
        { id: "findings", check: { kind: "finding_count_gte" as const, minimum: 1 } }],
    } }
    const scout = { ...typedFailureGraph("scout").node, taskId: "scout-task", depth: 1 }
    const graph = { ...seed.graph, snapshot: { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [scout, analyst] } }
    const staleGraph = label === "stale graph"
    const loaded = { item: { id: graph.itemId, revision: graph.expectedRevision - Number(staleGraph) }, snapshot: graph.snapshot,
      state: { revision: graph.expectedRevision } }
    const scoutBinding = { nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "a".repeat(64),
      resultDigest: "b".repeat(64), evidenceDigest: "c".repeat(64), reportDigest: "d".repeat(64) }
    const candidates = ["selected-job", "other-job"].map(id => ({ jobId: id, evidenceIds: [`read:job:${id}`] }))
    const sourceProjection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "scout" as const,
      candidates, evidenceIds: candidates.flatMap(candidate => candidate.evidenceIds) }
    const proof: scoutDependencies.TaskGraphCompletedDependencyProof = { bindings: [scoutBinding], projections: new Map([["scout", sourceProjection]]),
      jobDescriptionWitnesses: new Map(), scoutLocationCandidatesByNodeKey: new Map([["scout", candidates.map(candidate => ({
        ...candidate, locationEvidenceStatus: "verified" as const, observedLocation: candidate.jobId === "selected-job" ? "dublin" : "berlin",
      }))]]) }
    const findings = [{ jobId, score: 8, evidenceIds: [`read:job:${jobId}`] }]
    const projection = { schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst" as const,
      findings, evidenceIds: findings[0]!.evidenceIds }
    const structuredResult = { schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
      findings, evidence: [{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "jobs.get" }], summary: "Analysis" }
    const evaluation = evaluateTaskGraphVerification(analyst.verification, projection, proof.projections)
    expect(evaluation.status).toBe("passed")
    const report = { verifierVersion: taskGraphVerification.TASK_GRAPH_VERIFIER_VERSION, ...evaluation,
      evidenceDigest: "e".repeat(64), resultDigest: taskGraphVerification.taskGraphResultDigest(structuredResult) }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const readGraph = vi.spyOn(taskGraphState, "loadTaskGraph").mockResolvedValue(loaded as never)
    const readBinding = vi.spyOn(locationBinding, "readObjectiveAnalystLocationPlanBinding").mockResolvedValue(kind === "bound"
      ? { kind, binding: { answer: { selectedLocation: "dublin" }, scout: scoutBinding } as locationBinding.ObjectiveAnalystLocationBinding }
      : { kind })
    const readScout = vi.spyOn(scoutDependencies, "verifyCompletedScoutDependencies").mockResolvedValue(proof)
    const verify = vi.spyOn(taskGraphVerification, "verifyTaskGraphNodeEvidence").mockResolvedValue({
      report, evaluation, verified: true, projection, structuredResult,
    })
    try {
      const client = { query: vi.fn() } as never
      const result = await prepareTaskGraphFinish(client, { taskId: analyst.taskId, sessionId: graph.scope.sessionId,
        attemptCount: 2, status: "completed", retry: false, result: { status: "completed", structuredResult },
        taskRole: "analyst", taskType: "job_analysis" })
      expect(result.status).toBe(status)
      expect(result.failureReason).toBe(failureReason)
      expect(readGraph).toHaveBeenCalledWith(client, graph.scope, true)
      if (staleGraph) {
        expect(readBinding).not.toHaveBeenCalled()
        expect(readScout).not.toHaveBeenCalled()
      } else {
        expect(readBinding).toHaveBeenCalledWith(client, graph.scope, loaded, analyst)
        expect(readScout).toHaveBeenCalledWith(client, graph.scope, graph.snapshot, analyst,
          ...(kind === "bound" ? [{ expectedLocationBinding: scoutBinding }] : []))
      }
      const persisted = (result.result as Record<string, unknown>).taskGraphVerificationReport
      expect(JSON.stringify(persisted)).not.toMatch(/dublin|berlin|selectedLocation|scoutLocationCandidatesByNodeKey/)
      expect(parseTaskGraphVerificationReport(persisted, ["membership", "findings"])).toMatchObject({
        status: status === "completed" ? "passed" : failureReason === "task_graph_verification_unverified" ? "unverified" : "failed",
      })
      if (failureReason) expect(prepare).toHaveBeenLastCalledWith(client, expect.objectContaining({ type: "task.failed", failureReason }))
      else expect(persisted).toEqual({ ...report, dependencyBindings: [scoutBinding] })
    } finally { prepare.mockRestore(); readGraph.mockRestore(); readBinding.mockRestore(); readScout.mockRestore(); verify.mockRestore() }
  })

  it("preserves JSON-text finalText when persisting a completed typed TaskGraph result", async () => {
    const structuredResult = {
      schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
      candidates: [{ jobId: "job-1", source: "greenhouse", url: null, evidenceIds: ["job-evidence-1"] }],
      evidence: [{ id: "job-evidence-1", kind: "job", ref: "job-1", source: "greenhouse" }], summary: "Found one job",
    }
    const finalText = JSON.stringify(structuredResult)
    const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] }
    const report = {
      verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: "a".repeat(64), resultDigest: taskGraphVerification.taskGraphResultDigest(structuredResult),
    }
    const graph = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" },
      snapshot: { nodes: [{ key: "scout", taskId: "child-1", templateId: "scout", verificationDisposition: "typed", verification }] },
    }
    const prepare = vi.spyOn(taskGraphLifecycle, "prepareGraphTransition").mockResolvedValue(graph as never)
    const verify = vi.spyOn(taskGraphVerification, "verifyTaskGraphNodeEvidence").mockResolvedValue({
      verified: true, report, structuredResult,
    } as never)
    try {
      const result = await prepareTaskGraphFinish({ query: vi.fn() } as never, {
        taskId: "child-1", sessionId: "session-1", attemptCount: 1, status: "completed", retry: false,
        result: JSON.stringify({
          status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "final-item", finalText, structuredResult,
          taskGraphVerificationReport: { forged: true }, verificationReport: { forged: true }, taskGraphRepairReceipt: { forged: true },
        }),
      })
      const persisted = result.result as Record<string, unknown>
      expect(result.status).toBe("completed")
      expect(persisted.finalText).toBe(finalText)
      expect(typeof persisted.finalText).toBe("string")
      expect(persisted.structuredResult).toEqual(structuredResult)
      expect(persisted.taskGraphVerificationReport).toEqual(report)
      expect(persisted.verificationReport).toBeUndefined()
      expect(persisted.taskGraphRepairReceipt).toBeUndefined()
    } finally {
      prepare.mockRestore()
      verify.mockRestore()
    }
  })

  it("keeps a running TaskGraph child running and records only its cooperative interrupt request", async () => {
    const now = new Date("2026-09-27T12:00:00.000Z")
    const calls: Array<[string, unknown[]?]> = []
    const statuses = new Map([["running-child", "running"], ["dependent-child", "waiting"]])
    const interruptRequests = new Map<string, Date>()
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      }
      if (sql.includes('SELECT task."id", task."status", task."attemptCount"')) {
        return { rows: [{ id: "running-child", status: "running", attemptCount: 1 }], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
        interruptRequests.set(String(params?.[0]), params?.[2] as Date)
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool

    await expect(interruptTurn(pool, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", now })).resolves.toBe(1)

    expect(statuses.get("running-child")).toBe("running")
    expect(statuses.get("dependent-child")).toBe("waiting")
    expect(interruptRequests.get("running-child")).toBe(now)
    const taskUpdates = calls.filter(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(taskUpdates).toHaveLength(1)
    const setClause = taskUpdates[0]![0].slice(taskUpdates[0]![0].indexOf("SET"), taskUpdates[0]![0].indexOf("WHERE"))
    expect(setClause).toContain('"interruptRequestedAt" = COALESCE')
    expect(setClause).not.toContain('"status"')
    expect(calls.some(([sql]) => sql.includes('SELECT item."id"') || sql.includes('event."payload"'))).toBe(false)
    expect(calls.some(([sql]) => sql.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(calls.some(([sql]) => sql.includes('"agent_outbox"'))).toBe(false)
  })

  it("emits one stable accepted event and event-outbox intent per updated internal subtree task", async () => {
    const tasks = ["child-a", "child-b", "skipped-child"].map(id => ({ id, status: "running", attemptCount: 1, turnId: "turn-1" }))
    const markers = new Map<string, string>()
    const eventKeys = new Set<string>()
    const events: Array<{ taskId: string; type: string; idempotencyKey: string; payload: Record<string, unknown> }> = []
    const outbox: Array<Record<string, unknown>> = []
    let sequence = 0
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      if (sql.includes('SELECT task."id", task."status", task."attemptCount"')) return { rows: tasks, rowCount: tasks.length }
      if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
        const id = String(params?.[0])
        if (id === "skipped-child") return { rows: [], rowCount: 0 }
        const marker = markers.get(id) ?? (params?.[2] as Date).toISOString().replace(/Z$/, "")
        markers.set(id, marker)
        return { rows: [{ interruptRequestedAt: marker }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_events"') && sql.includes('"idempotencyKey" = $2')) {
        const idempotencyKey = String(params?.[1])
        return { rows: eventKeys.has(idempotencyKey) ? [{ id: "existing-event" }] : [], rowCount: eventKeys.has(idempotencyKey) ? 1 : 0 }
      }
      if (sql.includes('UPDATE "agent_sessions"') && sql.includes('"eventSequence"')) return { rows: [{ eventSequence: String(++sequence) }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_events"')) {
        const idempotencyKey = String(params?.[7])
        events.push({ taskId: String(params?.[3]), type: String(params?.[5]), idempotencyKey, payload: JSON.parse(String(params?.[8])) as Record<string, unknown> })
        eventKeys.add(idempotencyKey)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes("'agent.session.event'")) { outbox.push(JSON.parse(String(params?.[3])) as Record<string, unknown>); return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool
    const input = { sessionId: "session-1", rootTaskId: "root-1", targetPath: "/root-1/child", now: new Date("2026-09-27T12:00:00.000Z") }

    await expect(interruptSubtree(pool, input)).resolves.toBe(2)
    const firstKeys = events.map(event => event.idempotencyKey)
    await expect(interruptSubtree(pool, { ...input, now: new Date("2026-09-27T12:01:00.000Z") })).resolves.toBe(2)

    expect(events).toHaveLength(2)
    expect(events.map(event => event.taskId).sort()).toEqual(["child-a", "child-b"])
    expect(events.map(event => event.type)).toEqual(["task.interrupt.accepted", "task.interrupt.accepted"])
    expect(events.every(event => event.payload.status === "accepted" && String(event.payload.intentId).startsWith("internal-"))).toBe(true)
    expect(firstKeys).toEqual(events.map(event => event.idempotencyKey))
    expect(outbox).toHaveLength(2)
    expect(outbox.map(event => event.taskId).sort()).toEqual(["child-a", "child-b"])
    expect(outbox.every(event => event.type === "task.interrupt.accepted" && event.actor === "system" && event.itemId === null)).toBe(true)
    expect(sequence).toBe(2)
  })

  it("keeps an internal interrupt for a legacy task without a turn and skips its unrepresentable event", async () => {
    const now = new Date("2026-09-27T12:02:00.000Z")
    const calls: Array<[string, unknown[]?]> = []
    let requestedAt: Date | null = null
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      if (sql.includes('SELECT task."id", task."status", task."attemptCount"')) return { rows: [{ id: "legacy-child", status: "running", attemptCount: 1, turnId: null }], rowCount: 1 }
      if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
        requestedAt = params?.[2] as Date
        return { rows: [{ interruptRequestedAt: "2026-09-27T12:02:00.000" }], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool

    await expect(interruptSubtree(pool, { sessionId: "session-1", rootTaskId: "root-1", targetPath: "/root-1/legacy-child", now })).resolves.toBe(1)

    expect(requestedAt).toEqual(now)
    expect(calls.some(([sql]) => sql === "COMMIT")).toBe(true)
    expect(calls.some(([sql]) => sql.includes('INSERT INTO "agent_events"'))).toBe(false)
    expect(calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("scopes bulk interruptions and applies row changes after the session lock", async () => {
    const tree = fakePool()
    await expect(interruptTree(tree.pool, { sessionId: "session-1", rootTaskId: "root-1", now: new Date() })).resolves.toBe(3)
    const treeSelect = tree.calls.find(([sql]) => sql.includes('SELECT task."id", task."status", task."attemptCount"'))?.[0] ?? ""
    expect(treeSelect).toContain('task."rootTaskId" = $2')

    const turn = fakePool()
    await expect(interruptTurn(turn.pool, { userId: "user-1", sessionId: "session-1", turnId: "turn-1", now: new Date() })).resolves.toBe(2)
    const turnSelect = turn.calls.find(([sql]) => sql.includes('SELECT task."id", task."status", task."attemptCount"'))?.[0] ?? ""
    expect(turnSelect).toContain('task."turnId" = $2')
    expect(turnSelect).toContain('session."userId" = $3')

    const subtree = fakePool()
    await expect(interruptSubtree(subtree.pool, { sessionId: "session-1", rootTaskId: "root-1", targetPath: "/root-1/child", now: new Date() })).resolves.toBe(3)
    const subtreeSelect = subtree.calls.find(([sql]) => sql.includes('SELECT task."id", task."status", task."attemptCount"'))?.[0] ?? ""
    expect(subtreeSelect).toContain('task."rootTaskId" = $2')
    expect(subtreeSelect).toContain('left(task."path", char_length($3) + 1) = $3 || \'/\'')
    const lockIndex = subtree.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const updateIndex = subtree.calls.findIndex(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(lockIndex).toBeGreaterThan(-1)
    expect(lockIndex).toBeLessThan(updateIndex)
  })

  it("does not interrupt a closed session and recovers expired leases under session→task locks", async () => {
    const closed = fakePool(sql => sql.includes('FROM "agent_sessions"') ? { rows: [{ userId: "user-1", status: "archived" }], rowCount: 1 } : {})
    await expect(interruptSubtree(closed.pool, { sessionId: "session-1", rootTaskId: "root-1", targetPath: "/root-1", now: new Date() })).resolves.toBe(0)
    expect(closed.calls.some(([sql]) => sql.includes('SELECT task."id", task."status", task."attemptCount"'))).toBe(false)

    const now = new Date("2026-09-23T12:00:00Z")
    const recovery = fakePool()
    await expect(recoverExpired(recovery.pool, { now, limit: 10 })).resolves.toMatchObject([
      { id: "task-1", status: "queued", leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: expect.any(Date) },
    ])
    const recoveryWrite = recovery.calls.find(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    expect(recoveryWrite?.[1]?.[5]).toBe(false)
    expect(recoveryWrite?.[1]?.[6]).toEqual(now)
    const scan = recovery.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8"))?.[0] ?? ""
    expect(scan).toContain('task."leaseExpiresAt" <= $1')
    expect(scan).toContain('task."nextAttemptAt" <= $1')
    expect(scan).toContain('COALESCE(task."rootTaskId", \'\') AS "cursorRootKey"')
    expect(scan).toContain(`session."status" IN ('aborted', 'archived')`)
    expect(scan).toContain(`session."status" NOT IN ('aborted', 'archived')`)
    expect(scan).not.toContain("FOR UPDATE")
    const sessionLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const turnLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const taskLock = recovery.calls.findIndex(([sql]) => sql.includes("FOR UPDATE OF task"))
    expect(sessionLock).toBeGreaterThan(-1)
    expect(turnLock).toBeGreaterThan(sessionLock)
    expect(taskLock).toBeGreaterThan(turnLock)
    const scanHorizon = recovery.calls.findIndex(([sql]) => sql.includes('AS "scanHorizon"'))
    const scanIndex = recovery.calls.findIndex(([sql]) => sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8"))
    const clockCheck = recovery.calls.findIndex(([sql]) => sql.includes('AS "checkedAt"'))
    const recoveryWriteIndex = recovery.calls.findIndex(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    expect(scanHorizon).toBeGreaterThanOrEqual(0)
    expect(scanHorizon).toBeLessThan(scanIndex)
    expect(clockCheck).toBeGreaterThan(taskLock)
    expect(recoveryWriteIndex).toBeGreaterThan(clockCheck)
    expect(recoveryWrite?.[0]).toContain('session."userId" = $8 AND session."status" = $9::text')
    expect(recoveryWrite?.[0]).toContain('AND "leaseExpiresAt" <= clock_timestamp()')
    expect(recoveryWrite?.[0]).toContain('"nextAttemptAt" <= clock_timestamp()')
    expect(recovery.calls.map(([sql]) => sql)).toContain("COMMIT")
    await expect(recoverExpired(recovery.pool, { now, limit: 0 })).rejects.toThrow("Recovery limit must be positive")
  })

  it("uses the post-lock database clock when caller time is skewed", async () => {
    const databaseNow = new Date("2026-09-23T12:00:00.000Z")
    const recovery = fakePool(sql => sql.startsWith("SELECT clock_timestamp()")
      ? { rows: [{ checkedAt: databaseNow }], rowCount: 1 }
      : {})

    const recovered = await recoverExpired(recovery.pool, { now: new Date("2030-01-01T00:00:00.000Z"), limit: 10 })

    expect(recovered[0]?.nextAttemptAt).toEqual(new Date(databaseNow.getTime() + 1_000))
    const recoveryWrite = recovery.calls.find(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    expect(recoveryWrite?.[1]?.[6]).toBe(databaseNow)
  })

  it.each([
    "in_progress", "queued", "waiting_for_dependency", "waiting_for_approval", "waiting_for_user", "completed", "missing", "mismatched",
  ])("does not fail an expired root lease while its linked Turn is %s", async turnStatus => {
    const recovery = rootRecoveryPool(turnStatus)

    await expect(recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 10 })).resolves.toEqual([])

    expect(recovery.rootStatus).toBe("running")
    expect([...recovery.statuses.values()]).toEqual(["queued", "waiting", "running"])
    expect(recovery.lifecycleReceipts).toHaveLength(0)
    const sessionLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const turnLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    expect(sessionLock).toBeGreaterThanOrEqual(0)
    expect(turnLock).toBeGreaterThan(sessionLock)
  })

  it.each(["root", "scout"])("recovers a parentless generated standalone task with taskType %s", async taskType => {
    const row = taskRow({ id: "subagent-standalone", rootTaskId: "subagent-standalone", parentTaskId: null,
      turnId: null, taskType, role: taskType, attemptCount: 1, maxAttempts: 1 })
    const recovery = fakePool(sql => {
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) {
        return { rows: [{ id: row.id, sessionId: row.sessionId, rootTaskId: row.rootTaskId, turnId: null, userId: row.userId,
          cursorRootIsNull: false, cursorRootKey: row.rootTaskId }] }
      }
      if (sql.includes('session."status" AS "sessionStatus"')) return { rows: [{ ...row, sessionStatus: "running" }] }
      return {}
    })

    await expect(recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 1 }))
      .resolves.toMatchObject([{ id: row.id, status: "failed" }])

    const scan = recovery.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8"))?.[0] ?? ""
    expect(scan).toContain(`task."id" NOT LIKE 'root-%'`)
    expect(scan.indexOf(`task."id" NOT LIKE 'root-%'`)).toBeLessThan(scan.indexOf("LIMIT $8"))
    expect(recovery.calls.some(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))).toBe(false)
  })

  it("fails a canonical root before its retry budget only after locking its exact failed Turn", async () => {
    const root = taskRow({ id: "root-turn-1", rootTaskId: "root-turn-1", parentTaskId: null, turnId: "turn-1",
      taskType: "root", role: "orchestrator", depth: 0, attemptCount: 1, maxAttempts: 5 })
    let persistedRootStatus = "running"
    const recovery = fakePool((sql, params) => {
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) {
        return { rows: [{ id: root.id, sessionId: root.sessionId, rootTaskId: root.rootTaskId, turnId: root.turnId, userId: root.userId,
          cursorRootIsNull: false, cursorRootKey: root.rootTaskId }] }
      }
      if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: [{ status: "failed" }] }
      if (sql.includes('session."status" AS "sessionStatus"')) return { rows: [{ ...root, sessionStatus: "running" }] }
      if (sql.includes('task."taskType" = \'root\'') && sql.includes("FOR UPDATE OF task")) {
        return persistedRootStatus === "failed" ? { rows: [{ ...root, status: persistedRootStatus }] } : { rows: [] }
      }
      if (sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3') && params?.[0] === root.id) {
        persistedRootStatus = String(params?.[2])
        return { rowCount: 1 }
      }
      return {}
    })

    await expect(recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 1 }))
      .resolves.toMatchObject([{ id: root.id, status: "failed", failureReason: "Linked Turn failed before root lease recovery." }])

    const turnLock = recovery.calls.find(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const rootLock = recovery.calls.findIndex(([sql]) => sql.includes("FOR UPDATE OF task"))
    const sessionLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const update = recovery.calls.find(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    expect(turnLock?.[1]).toEqual(["turn-1", "session-1", "user-1", root.id])
    expect(sessionLock).toBeLessThan(recovery.calls.indexOf(turnLock!))
    expect(recovery.calls.indexOf(turnLock!)).toBeLessThan(rootLock)
    expect(update?.[1]?.[5]).toBe(true)
    const scan = recovery.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8"))?.[0] ?? ""
    expect(scan).toContain(`task."taskType" = 'root'`)
    expect(scan).toContain(`turn."rootTaskId" = task."id" AND turn."status" = 'failed'`)
  })

  it("fails closed for a root-prefixed task that does not carry the RootTaskStore type", async () => {
    const recovery = rootRecoveryPool("failed", { taskType: "scout" })

    await expect(recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 1 })).resolves.toEqual([])

    expect(recovery.rootStatus).toBe("running")
    expect(recovery.calls.some(([sql]) => sql.startsWith('SELECT "status" FROM "agent_turns"') && sql.includes("FOR UPDATE"))).toBe(false)
  })

  it("cleans only persisted graph members when max-attempt recovery is authorized by the failed Turn", async () => {
    const recovery = rootRecoveryPool("failed")

    const recovered = await recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 10 })

    expect(recovered).toMatchObject([{ id: "root-1", status: "failed" }])
    expect(recovery.rootStatus).toBe("failed")
    expect(Object.fromEntries(recovery.statuses)).toEqual({
      "recovery-queued": "cancelled", "recovery-waiting": "cancelled", "recovery-running": "running",
    })
    expect(recovery.tasks.get("recovery-running")?.interruptRequestedAt).toBeDefined()
    expect(recovery.lifecycleReceipts).toHaveLength(2)
    expect(recovery.lifecycleReceipts.every(receipt => (receipt.event as Record<string, unknown>).type === "task.cancelled")).toBe(true)
    expect(recovery.dispatches.has("subagent-dispatch:recovery-queued")).toBe(false)
    expect(recovery.dispatches.has("subagent-dispatch:recovery-waiting")).toBe(false)
    expect(recovery.dispatches.has("subagent-dispatch:recovery-running")).toBe(true)
    expect(recovery.dispatches.has("subagent-dispatch:legacy-same-root")).toBe(true)

    const sessionLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    const turnLock = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const rootLock = recovery.calls.findIndex(([sql]) => sql.includes("FOR UPDATE OF task") && sql.includes('FROM "sub_agent_tasks"'))
    const graphRead = recovery.calls.findIndex(([sql]) => sql.includes('FROM "agent_items"') || sql.includes('FROM "agent_events"'))
    expect(sessionLock).toBeLessThan(turnLock)
    expect(turnLock).toBeLessThan(rootLock)
    expect(rootLock).toBeLessThan(graphRead)

    await expect(recoverExpired(recovery.pool, { now: new Date("2026-09-23T12:00:01Z"), limit: 10 })).resolves.toEqual([])
    expect(recovery.lifecycleReceipts).toHaveLength(2)
  })

  it.each(["leaseExpiresAt", "nextAttemptAt"] as const)(
    "does not recover when %s changes while waiting for the task lock",
    async field => {
      const databaseNow = new Date("2026-09-23T12:00:00.000Z")
      const freshValue = new Date(databaseNow.getTime() + 5_000)
      const staleValue = new Date(databaseNow.getTime() - 5_000)
      const recovery = fakePool(sql => {
        if (sql.startsWith("SELECT clock_timestamp()")) return { rows: [{ checkedAt: databaseNow }], rowCount: 1 }
        if (sql.includes("FOR UPDATE OF task")) {
          return { rows: [taskRow({ sessionStatus: "running", [field]: freshValue })], rowCount: 1 }
        }
        if (sql.includes('session."status" AS "sessionStatus"')) {
          return { rows: [taskRow({ sessionStatus: "running", [field]: staleValue })], rowCount: 1 }
        }
        return {}
      })

      await expect(recoverExpired(recovery.pool, { now: new Date("2020-01-01T00:00:00.000Z"), limit: 10 })).resolves.toEqual([])

      const taskLock = recovery.calls.findIndex(([sql]) => sql.includes("FOR UPDATE OF task"))
      const clockCheck = recovery.calls.findIndex(([sql]) => sql.includes('AS "checkedAt"'))
      expect(clockCheck).toBeGreaterThan(taskLock)
      expect(recovery.calls.some(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))).toBe(false)
    },
  )

  it("persists an unverified typed report when an expired TaskGraph child exhausts attempts", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const checkedAt = new Date("2026-09-23T12:00:00Z")
    let taskStatus = "running", taskFailureReason: string | null = null, taskResult: unknown = null, revision = 1, lifecyclePayload: string | null = null
    const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] }
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
      key: "child", templateId: "analyst", goal: "Inspect", successCriteria: ["Find evidence"], dependsOn: [], depth: 1, taskId: "child-1",
      verificationDisposition: "typed", verification,
    }] }
    const proposalRow = taskGraphProposalRow(snapshot, 1)
    const row = taskRow({ id: "child-1", rootTaskId: "root-1", parentTaskId: "root-1", maxAttempts: 1, role: "analyst", taskType: "analysis" })
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) return { rows: [{ id: "child-1", sessionId: "session-1", rootTaskId: "root-1", turnId: "turn-1", userId: "user-1",
        cursorRootIsNull: false, cursorRootKey: "root-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "running" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "turn-1" }], rowCount: 1 }
      if (sql.startsWith("SELECT clock_timestamp()")) return { rows: [{ scanHorizon: checkedAt, checkedAt }], rowCount: 1 }
      if (sql.includes('SELECT task."turnId"')) return { rows: [{ turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", attemptCount: 1, userId: "user-1" }], rowCount: 1 }
      if (sql.includes("event.\"payload\"->>'kind' IN ('proposal', 'native_command')")) return { rows: [proposalRow], rowCount: 1 }
      if (sql.startsWith('SELECT item."id", item."revision", item."content", item."createdAt"')) return { rows: [{ id: taskGraphItemId("root-1"), revision, content: snapshot, createdAt: checkedAt }], rowCount: 1 }
      if (sql.includes('SELECT task."id", task."status", task."role"')) return { rows: [{ id: "child-1", status: taskStatus, role: "analyst", taskType: "analysis", expectedOutputSchema: {}, failureReason: taskFailureReason, result: taskResult }], rowCount: 1 }
      if (sql.includes('SELECT event."type", event."itemId"')) return {
        rows: [proposalRow, ...(lifecyclePayload ? [lifecycleEventRow(JSON.parse(lifecyclePayload))] : [])], rowCount: lifecyclePayload ? 2 : 1,
      }
      if (sql.includes('session."status" AS "sessionStatus"')) return { rows: [{ ...row, status: taskStatus, sessionStatus: "running", result: taskResult }] , rowCount: 1 }
      if (sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3')) {
        taskStatus = String(params?.[2]); taskFailureReason = String(params?.[4]); taskResult = params?.[9] === true ? JSON.parse(String(params?.[10])) as unknown : taskResult
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "agent_items"')) { revision = Number(params?.[5]); return { rows: [{ stepId: "step-1", status: "streaming", phase: null, startedAt: checkedAt, completedAt: null, createdAt: checkedAt }], rowCount: 1 } }
      if (sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('RETURNING "eventSequence"')) return { rows: [{ eventSequence: "9" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_events"')) { lifecyclePayload = String(params?.[10]); return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool

    const recovered = await recoverExpired(pool, { now: checkedAt, limit: 10 })

    expect(recovered).toMatchObject([{ id: "child-1", status: "failed", failureReason: "task_graph_verification_unverified" }])
    const storedResult = recovered[0]?.result as Record<string, unknown>
    expect(taskResult).toEqual(storedResult)
    const report = parseTaskGraphVerificationReport(storedResult.taskGraphVerificationReport, ["finding-count"])
    expect(report).toMatchObject({ status: "unverified", reasonCode: "result_invalid", criteria: [{ criterionId: "finding-count", status: "unverified", reasonCode: "result_invalid" }] })
    expect(report && taskGraphVerificationReportMatchesStatus(report, "failed")).toBe(true)
    const taskUpdate = calls.find(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    expect(taskUpdate?.[0]).toContain('"result" = CASE WHEN $10 THEN $11::jsonb')
    expect(taskUpdate?.[1]?.[4]).toBe("task_graph_verification_unverified")
    expect(taskUpdate?.[1]?.[9]).toBe(true)
    expect(revision).toBe(2)
  })

  it.each(["aborted", "archived"] as const)("records graph recovery after an expired task in a %s session without publishing to its closed stream", async status => {
    const calls: Array<[string, unknown[]?]> = []
    let taskStatus = "running"
    let revision = 1
    let lifecyclePayload: string | null = null
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
      key: "child", templateId: "analyst", goal: "Inspect", successCriteria: ["done"], dependsOn: [], depth: 1, taskId: "child-1",
    }] }
    const proposalRow = taskGraphProposalRow(snapshot, 1)
    const row = taskRow({ id: "child-1", rootTaskId: "root-1", parentTaskId: "root-1", status: taskStatus, maxAttempts: 3, sessionStatus: status })
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) return { rows: [{ id: "child-1", sessionId: "session-1", rootTaskId: "root-1", turnId: "turn-1", userId: "user-1",
        cursorRootIsNull: false, cursorRootKey: "root-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "turn-1" }], rowCount: 1 }
      if (sql.startsWith("SELECT clock_timestamp()")) {
        const clock = new Date("2026-09-23T12:00:00Z")
        return { rows: [{ scanHorizon: clock, checkedAt: clock }], rowCount: 1 }
      }
      if (sql.includes('SELECT task."turnId"')) return { rows: [{ turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", attemptCount: 1, userId: "user-1" }], rowCount: 1 }
      if (sql.includes("event.\"payload\"->>'kind' IN ('proposal', 'native_command')")) return { rows: [proposalRow], rowCount: 1 }
      if (sql.startsWith('SELECT item."id", item."revision", item."content", item."createdAt"')) return { rows: [{ id: taskGraphItemId("root-1"), revision, content: snapshot, createdAt: new Date("2026-09-01T00:00:00.000Z") }], rowCount: 1 }
      if (sql.includes('SELECT task."id", task."status", task."role"')) return { rows: [{ id: "child-1", status: taskStatus, role: "analyst", taskType: "analysis", expectedOutputSchema: {}, failureReason: null, result: null }], rowCount: 1 }
      if (sql.includes('SELECT event."type", event."itemId"')) return {
        rows: [proposalRow, ...(lifecyclePayload ? [lifecycleEventRow(JSON.parse(lifecyclePayload))] : [])], rowCount: lifecyclePayload ? 2 : 1,
      }
      if (sql.includes('session."status" AS "sessionStatus"')) return { rows: [{ ...row, status: taskStatus, sessionStatus: status }], rowCount: 1 }
      if (sql.includes('UPDATE "sub_agent_tasks" SET "status"')) { taskStatus = String(params?.[2]); return { rows: [], rowCount: 1 } }
      if (sql.startsWith('UPDATE "agent_items"')) { revision = Number(params?.[5]); return { rows: [{ stepId: "step-1", status: "streaming", phase: null, startedAt: new Date(), completedAt: null, createdAt: new Date() }], rowCount: 1 } }
      if (sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('RETURNING "eventSequence"')) return { rows: [{ eventSequence: "9" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_events"')) { lifecyclePayload = String(params?.[10]); return { rows: [], rowCount: 1 } }
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool

    const databaseNow = new Date("2026-09-23T12:00:00Z")
    await expect(recoverExpired(pool, { now: new Date("2030-01-01T00:00:00Z"), limit: 10 })).resolves.toMatchObject([
      { id: "child-1", status: "interrupted" },
    ])
    const taskUpdate = calls.find(([sql]) => sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3'))
    const graphItemUpdate = calls.find(([sql]) => sql.startsWith('UPDATE "agent_items"'))
    expect(taskUpdate?.[1]?.[6]).toEqual(databaseNow)
    expect(graphItemUpdate?.[1]?.[6]).toEqual(databaseNow)
    const eventWrite = calls.find(([sql]) => sql.includes('INSERT INTO "agent_events"'))
    expect(eventWrite?.[0]).toContain('"taskId"')
    expect(eventWrite?.[1]?.[4]).toBe("child-1")
    const sequenceWrite = calls.find(([sql]) => sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('RETURNING "eventSequence"'))
    expect(sequenceWrite?.[1]?.[2]).toBe(true)
    expect(calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
    expect(revision).toBe(2)
  })

  it("interrupts graph siblings and clears dispatch work during closed-session recovery", async () => {
    const calls: Array<[string, unknown[]?]> = []
    const statuses = new Map([["child-1", "running"], ["child-2", "waiting"], ["child-3", "running"]])
    const events: Array<Record<string, unknown>> = []
    let revision = 1
    const snapshot = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
      { key: "first", templateId: "analyst", goal: "Inspect", successCriteria: ["done"], dependsOn: [], depth: 1, taskId: "child-1" },
      { key: "second", templateId: "analyst", goal: "Summarize", successCriteria: ["done"], dependsOn: ["first"], depth: 2, taskId: "child-2" },
      { key: "third", templateId: "analyst", goal: "Review", successCriteria: ["done"], dependsOn: [], depth: 1, taskId: "child-3" },
    ] }
    const proposalRow = taskGraphProposalRow(snapshot, 1)
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push([sql, params])
      if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("LIMIT $8")) return { rows: [{ id: "child-1", sessionId: "session-1", rootTaskId: "root-1", turnId: "turn-1", userId: "user-1",
        cursorRootIsNull: false, cursorRootKey: "root-1" }], rowCount: 1 }
      if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "session-1", userId: "user-1", status: "aborted" }], rowCount: 1 }
      if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: [{ id: "turn-1" }], rowCount: 1 }
      if (sql.startsWith("SELECT clock_timestamp()")) {
        const clock = new Date("2026-09-23T12:00:00Z")
        return { rows: [{ scanHorizon: clock, checkedAt: clock }], rowCount: 1 }
      }
      if (sql.includes('SELECT task."turnId"')) return { rows: [{ turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", attemptCount: 1, userId: "user-1" }], rowCount: 1 }
      if (sql.includes("event.\"payload\"->>'kind' IN ('proposal', 'native_command')")) return { rows: [proposalRow], rowCount: 1 }
      if (sql.startsWith('SELECT item."id", item."revision", item."content", item."createdAt"')) return { rows: [{ id: taskGraphItemId("root-1"), revision, content: snapshot, createdAt: new Date("2026-09-01T00:00:00Z") }], rowCount: 1 }
      if (sql.includes('SELECT task."id", task."status", task."role"')) return {
        rows: [...statuses].map(([id, taskStatus]) => ({ id, status: taskStatus, role: "analyst", taskType: "analysis", expectedOutputSchema: {}, failureReason: null, result: null })), rowCount: statuses.size,
      }
      if (sql.includes('SELECT event."type", event."itemId"')) return {
        rows: [proposalRow, ...events.map(lifecycleEventRow)], rowCount: events.length + 1,
      }
      if (sql.includes('session."status" AS "sessionStatus"')) return {
        rows: [taskRow({ id: "child-1", rootTaskId: "root-1", parentTaskId: "root-1", status: statuses.get("child-1"), sessionStatus: "aborted" })], rowCount: 1,
      }
      if (sql.includes("FOR UPDATE OF task")) return {
        rows: [taskRow({ id: "child-1", rootTaskId: "root-1", parentTaskId: "root-1", status: statuses.get("child-1"), sessionStatus: "aborted" })], rowCount: 1,
      }
      if (sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = $3')) { statuses.set(String(params?.[0]), String(params?.[2])); return { rows: [], rowCount: 1 } }
      if (sql.startsWith('UPDATE "sub_agent_tasks" SET "status" = \'interrupted\'')) { statuses.set(String(params?.[0]), "interrupted"); return { rows: [], rowCount: 1 } }
      if (sql.startsWith('UPDATE "agent_items"')) { revision = Number(params?.[5]); return { rows: [{ stepId: "step-1", status: "streaming", phase: null, startedAt: new Date(), completedAt: null, createdAt: new Date() }], rowCount: 1 } }
      if (sql.includes('UPDATE "agent_sessions" AS session') && sql.includes('RETURNING "eventSequence"')) return { rows: [{ eventSequence: "9" }], rowCount: 1 }
      if (sql.includes('INSERT INTO "agent_events"')) { events.push(JSON.parse(String(params?.[10])) as Record<string, unknown>); return { rows: [], rowCount: 1 } }
      if (sql.includes('INSERT INTO "agent_outbox"')) throw new Error("closed session must not enqueue")
      return { rows: [], rowCount: 1 }
    }), release: vi.fn() }
    const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as PgSubagentPool

    await expect(recoverExpired(pool, { now: new Date("2026-09-23T12:00:00Z"), limit: 10 })).resolves.toMatchObject([
      { id: "child-1", status: "interrupted" },
    ])
    expect(statuses.get("child-2")).toBe("interrupted")
    expect(revision).toBe(3)
    expect(events.map(event => event.event && (event.event as Record<string, unknown>).nodeKey)).toEqual(["first", "second"])
    expect(calls.filter(([sql]) => sql.startsWith('DELETE FROM "agent_outbox"'))).toHaveLength(2)
    expect(calls.some(([sql]) => sql.includes('UPDATE "sub_agent_tasks"') && sql.includes("interruptRequestedAt") && sql.includes("'interrupted'"))).toBe(true)
    expect(calls.some(([sql, params]) => sql.includes('UPDATE "sub_agent_tasks"') && sql.includes("interruptRequestedAt")
      && sql.includes("status") && params?.[0] === "child-3")).toBe(true)
    expect(calls.some(([sql]) => sql.includes('INSERT INTO "agent_outbox"'))).toBe(false)
  })
})
