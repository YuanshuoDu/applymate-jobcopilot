import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  TASK_GRAPH_FAILED_BRANCH_RECONCILIATION_SCHEMA_VERSION,
  TASK_GRAPH_FAILED_BRANCH_REPAIR_RELATION_SCHEMA_VERSION,
  taskGraphFailedBranchReconciliationOperationKey,
  taskGraphLifecycleKey,
  taskGraphProposalKey,
} from "@jobcopilot/agent-protocol/task-graph-failed-branch-reconciliation"

const mocks = vi.hoisted(() => {
  const tenantContext = { userId: null as string | null }
  return {
    tenantContext,
    runWithTenantContext: vi.fn(async (userId: string, callback: () => Promise<unknown>) => {
      tenantContext.userId = userId
      try { return await callback() } finally { tenantContext.userId = null }
    }),
    requireAuth: vi.fn(), sessionFindFirst: vi.fn(), taskFindMany: vi.fn(), graphFindFirst: vi.fn(), graphFindMany: vi.fn(),
    agentEventFindMany: vi.fn(), readObjective: vi.fn(),
  }
})

vi.mock("@/lib/api-helpers", () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
}))

vi.mock("@/lib/db", () => ({ db: {
  agentSession: { findFirst: mocks.sessionFindFirst }, subAgentTask: { findMany: mocks.taskFindMany }, agentItem: { findFirst: mocks.graphFindFirst, findMany: mocks.graphFindMany },
  agentEvent: { findMany: mocks.agentEventFindMany },
  $transaction: (callback: (tx: object) => unknown) => callback({}),
} }))

vi.mock("@/lib/agent/session/objective-verified-shortlist-source", () => ({ readCompletedObjectiveShortlist: mocks.readObjective }))
vi.mock("@/lib/db/tenant-store", () => ({ runWithTenantContext: mocks.runWithTenantContext }))

const params = { params: Promise.resolve({ id: "session_1" }) }

function request(path = "") {
  return new Request(`http://localhost/api/agent/sessions/session_1/tasks${path}`)
}

const receiptCodecs = {
  sha256: (value: string) => createHash("sha256").update(value, "utf8").digest("hex"),
  utf8ByteLength: (value: string) => Buffer.byteLength(value, "utf8"),
}

describe("agent task query API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset(); mocks.sessionFindFirst.mockReset(); mocks.taskFindMany.mockReset(); mocks.graphFindFirst.mockReset(); mocks.graphFindMany.mockReset()
    mocks.agentEventFindMany.mockReset()
    mocks.readObjective.mockReset().mockResolvedValue(null)
    mocks.runWithTenantContext.mockClear(); mocks.tenantContext.userId = null
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.sessionFindFirst.mockResolvedValue({ id: "session_1" })
    mocks.graphFindFirst.mockResolvedValue(null)
    mocks.graphFindMany.mockResolvedValue([])
    mocks.agentEventFindMany.mockResolvedValue([])
    mocks.taskFindMany.mockResolvedValue([{
      id: "task_1", sessionId: "session_1", role: "scout", taskType: "job_search", status: "passed", goal: "Find EU roles",
      confidence: 0.95, failureReason: null, result: { jobs: [{ id: "job_1" }], resumeText: "private" },
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
  })

  it("returns a safe task tree DTO without raw result/context", async () => {
    const { GET } = await import("./route")
    const response = await GET(request() as never, params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      tasks: [{ id: "task_1", role: "scout", hasResult: true }], page: { hasMore: false, nextCursor: null },
    })
    expect(body.tasks[0]).not.toHaveProperty("result")
    expect(body.tasks[0]).not.toHaveProperty("context")
  })

  it("projects durable completed status to the legacy passed UI status", async () => {
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "task_2", sessionId: "session_1", role: "scout", taskType: "job_search", status: "completed", goal: "Find EU roles",
      confidence: 1, failureReason: null, result: { jobs: [] },
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
    const { GET } = await import("./route")
    const response = await GET(request() as never, params)
    expect((await response.json()).tasks[0].status).toBe("passed")
  })

  it("rejects unsupported, duplicate, empty, and unscoped summary versions", async () => {
    const { GET } = await import("./route")
    for (const path of [
      "?verificationSummaryVersion=",
      "?verificationSummaryVersion=3",
      "?verificationSummaryVersion=1&verificationSummaryVersion=2",
      "?verificationSummaryVersion=2",
    ]) {
      const response = await GET(request(path) as never, params)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: "invalid_verification_summary_version", details: {} } })
    }
    expect(mocks.sessionFindFirst).not.toHaveBeenCalled()
  })

  it("uses the authenticated owner guard and supports bounded pagination", async () => {
    const observedTenantIds: Array<string | null> = []
    mocks.sessionFindFirst.mockImplementationOnce(async () => {
      observedTenantIds.push(mocks.tenantContext.userId)
      return { id: "session_1" }
    })
    mocks.taskFindMany.mockImplementationOnce(async () => {
      observedTenantIds.push(mocks.tenantContext.userId)
      return []
    })
    const { GET } = await import("./route")
    const response = await GET(request("?limit=10") as never, params)
    expect(response.status).toBe(200)
    expect(mocks.runWithTenantContext).toHaveBeenCalledWith("user_1", expect.any(Function))
    expect(observedTenantIds).toEqual(["user_1", "user_1"])
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: "session_1", userId: "user_1" }, select: { id: true } })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 11 }))
  })

  it("loads only a bounded referenced task set inside the owned session", async () => {
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=task_1&taskId=task_2") as never, params)

    expect(response.status).toBe(200)
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: "session_1", userId: "user_1" }, select: { id: true } })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", id: { in: ["task_1", "task_2"] } },
      take: 2,
    }))
    expect(await response.json()).toMatchObject({ tasks: [{ id: "task_1" }], page: { hasMore: false, nextCursor: null } })
  })

  it("returns the shared safe Plan Ledger only for the current persisted graph revision", async () => {
    const graph = {
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [{ key: "scout", templateId: "scout", goal: "Find EU roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "child_1" }],
    }
    mocks.graphFindFirst.mockResolvedValueOnce({ id: "graph_1", sessionId: "session_1", turnId: "turn_1", taskId: "root_1", revision: 2, content: graph })
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "root_1", sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", goal: "Review EU roles", confidence: null,
      failureReason: null, result: null, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }, {
      id: "child_1", sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", parentTaskId: "root_1", path: "0",
      role: "scout", taskType: "scout", status: "completed", goal: "Find EU roles", confidence: null,
      failureReason: null, result: {
        status: "completed", stepCount: 1, toolCallCount: 1, finalItemId: "private-final", finalText: "PRIVATE_MODEL_TEXT",
        structuredResult: {
          schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed", summary: "private summary",
          candidates: [{ jobId: "private-job", source: "greenhouse", url: "https://private.example", evidenceIds: ["private-evidence"] }],
          evidence: [{ id: "private-evidence", kind: "job", ref: "private-job", source: "greenhouse" }],
        },
      }, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_1&taskId=child_1&graphItemId=graph_1&graphTurnId=turn_1&rootTaskId=root_1&graphRevision=2") as never, params)
    const body = await response.json()

    expect(mocks.graphFindFirst).toHaveBeenCalledWith({
      where: { id: "graph_1", sessionId: "session_1", type: "task_graph" },
      select: { id: true, sessionId: true, turnId: true, taskId: true, revision: true, content: true },
    })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", id: { in: ["root_1", "child_1"] } },
    }))
    expect(body.planLedger).toMatchObject({
      identity: { sessionId: "session_1", graphItemId: "graph_1", turnId: "turn_1", rootTaskId: "root_1", revision: 2 },
      projection: {
      schemaVersion: "agent-harness.v2.plan-ledger", sessionId: "session_1", revision: 2,
      nodes: [{ key: "scout", status: "completed", evidencePreview: { summary: "Scout completed: 1 candidate; 1 linked evidence item." } }],
      },
    })
    expect(body.planLedger.projection.nodes[0]).not.toHaveProperty("repairTargetGoal")
    const serialized = JSON.stringify(body.planLedger)
    for (const secret of ["child_1", "private-job", "private-evidence", "private-final", "private.example", "PRIVATE_MODEL_TEXT"]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it("adds only the current identified failed-branch display projection", async () => {
    const graph = { schemaVersion: "agent-harness.v2.task-graph", nodes: [
      { key: "fresh-scout", templateId: "scout", goal: "Find roles", successCriteria: ["Find evidence"], dependsOn: [], depth: 1, taskId: "fresh_scout_task" },
      { key: "fresh-analyst", templateId: "analyst", goal: "Review roles", successCriteria: ["Review evidence"], dependsOn: ["fresh-scout"], depth: 2, taskId: "fresh_analyst_task" },
    ] }
    const identity = { sessionId: "session_1", graphItemId: "graph_replacement", turnId: "turn_replacement", rootTaskId: "root_replacement", revision: 5 }
    mocks.graphFindFirst.mockResolvedValueOnce({ id: identity.graphItemId, sessionId: identity.sessionId, turnId: identity.turnId,
      taskId: identity.rootTaskId, revision: identity.revision, content: graph })
    mocks.taskFindMany.mockResolvedValueOnce([
      { id: identity.rootTaskId, sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId,
        parentTaskId: null, path: "root", role: "orchestrator", taskType: "root", status: "running", goal: "Plan", confidence: null,
        failureReason: null, result: null, attemptCount: 1, createdAt: new Date(0), updatedAt: new Date(0) },
      { id: "fresh_scout_task", sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId,
        parentTaskId: identity.rootTaskId, path: "0", role: "scout", taskType: "job_discovery", status: "queued", goal: "Find roles",
        confidence: null, failureReason: null, result: null, attemptCount: 0, createdAt: new Date(0), updatedAt: new Date(0) },
      { id: "fresh_analyst_task", sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId,
        parentTaskId: identity.rootTaskId, path: "1", role: "analyst", taskType: "analysis", status: "waiting", goal: "Review roles",
        confidence: null, failureReason: null, result: null, attemptCount: 0, createdAt: new Date(0), updatedAt: new Date(0) },
    ])
    const stepId = "reconciliation_step"
    const callId = "reconciliation_call"
    const branchRoot = { nodeKey: "old-scout", taskId: "old_scout_task" }
    const replaceBranch = { root: branchRoot, sources: [
      { ...branchRoot, replacementKey: "fresh-scout" },
      { nodeKey: "old-analyst", taskId: "old_analyst_task", replacementKey: "fresh-analyst" },
    ] }
    const operationKey = taskGraphFailedBranchReconciliationOperationKey({
      userId: "user_1", sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId, stepId,
    }, callId, receiptCodecs)
    if (!operationKey) throw new Error("route test failed to create the canonical receipt key")
    const payload = {
      schemaVersion: TASK_GRAPH_FAILED_BRANCH_RECONCILIATION_SCHEMA_VERSION,
      sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId, stepId,
      decision: "revise", observedRevision: 3, resultingRevision: identity.revision,
      steerInputIds: [], inputCheckpoint: { throughSequence: "47" },
      failedBranch: {
        schemaVersion: TASK_GRAPH_FAILED_BRANCH_REPAIR_RELATION_SCHEMA_VERSION,
        operationKey, graphRootTaskId: identity.rootTaskId, observedRevision: 3, resultingRevision: identity.revision, branchRoot,
        sources: replaceBranch.sources.map(({ nodeKey, taskId, replacementKey }) => ({ source: { nodeKey, taskId }, replacementKey })),
        failedSource: { source: branchRoot, attemptCount: 1, resultDigest: "a".repeat(64), reportDigest: "b".repeat(64), event: {
          id: "private_failed_event_id", sequence: "30",
          idempotencyKey: taskGraphLifecycleKey(identity.rootTaskId, branchRoot.nodeKey, 1, "task.failed", receiptCodecs),
        } },
        cancellations: [{ source: { nodeKey: "old-analyst", taskId: "old_analyst_task" }, event: {
          id: "private_cancelled_event_id", sequence: "31",
          idempotencyKey: taskGraphLifecycleKey(identity.rootTaskId, "old-analyst", 0, "task.cancelled", receiptCodecs),
        } }],
        verifiedExternalDependencies: [],
        planEvent: { id: "private_plan_event_id", sequence: "32", idempotencyKey: taskGraphProposalKey(identity.rootTaskId, 4, receiptCodecs) },
        requestFingerprint: "c".repeat(64),
        agentPlanCall: { callId, stepId, expectedRevision: 3, replaceBranch },
      },
    }
    const privateDigest = "c".repeat(64)
    const event = {
      id: "private_reconciliation_event_id", sessionId: identity.sessionId, turnId: identity.turnId, itemId: null,
      taskId: identity.rootTaskId, sequence: BigInt(33), type: "agent.plan.reconciliation", actor: "orchestrator",
      correlationId: identity.turnId, causationId: stepId, idempotencyKey: operationKey, payload,
    }
    mocks.agentEventFindMany.mockResolvedValueOnce([event])

    const { GET } = await import("./route")
    const response = await GET(request(`?taskId=${identity.rootTaskId}&taskId=fresh_scout_task&taskId=fresh_analyst_task&graphItemId=${identity.graphItemId}&graphTurnId=${identity.turnId}&rootTaskId=${identity.rootTaskId}&graphRevision=${identity.revision}`) as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mocks.agentEventFindMany).toHaveBeenCalledWith({
      where: { sessionId: identity.sessionId, turnId: identity.turnId, itemId: null, taskId: identity.rootTaskId,
        type: "agent.plan.reconciliation", actor: "orchestrator", correlationId: identity.turnId,
        AND: [
          { payload: { path: ["schemaVersion"], equals: TASK_GRAPH_FAILED_BRANCH_RECONCILIATION_SCHEMA_VERSION } },
          { payload: { path: ["resultingRevision"], equals: identity.revision } },
        ] },
      select: { id: true, sessionId: true, turnId: true, itemId: true, taskId: true, sequence: true,
        type: true, actor: true, correlationId: true, causationId: true, idempotencyKey: true, payload: true },
      take: 2,
    })
    expect(body.planLedger.failedBranchReplacement).toEqual({ reason: "previous_branch_unverified", successorNodeIndexes: [0, 1] })
    const ledger = JSON.stringify(body.planLedger)
    for (const privateValue of [event.id, "private_failed_event_id", "private_cancelled_event_id", "private_plan_event_id",
      "old_scout_task", "old_analyst_task", operationKey, privateDigest]) expect(ledger).not.toContain(privateValue)
  })

  it("adds only the sanitized recorded verification sidecar from the same scoped result read", async () => {
    const digest = "a".repeat(64)
    const verification = { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout", criteria: [
      { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 2 } },
    ] }
    const graph = { schemaVersion: "agent-harness.v2.task-graph", nodes: [
      { key: "scout-private-key", templateId: "scout", goal: "Find candidates", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1,
        taskId: "child_private_id", verification, verificationDisposition: "typed" },
    ] }
    mocks.graphFindFirst.mockResolvedValueOnce({ id: "graph_verify", sessionId: "session_1", turnId: "turn_verify", taskId: "root_verify", revision: 9, content: graph })
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "root_verify", sessionId: "session_1", turnId: "turn_verify", rootTaskId: "root_verify", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", attemptCount: 1, goal: "Root goal", confidence: null, failureReason: null, result: null,
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }, {
      id: "child_private_id", sessionId: "session_1", turnId: "turn_verify", rootTaskId: "root_verify", parentTaskId: "root_verify", path: "0",
      role: "scout", taskType: "scout", status: "completed", attemptCount: 1, goal: "Find candidates", confidence: null, failureReason: null,
      result: { status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "private-final-id", finalText: "PRIVATE_FINAL_TEXT",
        structuredResult: { private: "PRIVATE_STRUCTURED" }, taskGraphVerificationReport: {
          verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
          criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: digest, resultDigest: "b".repeat(64),
        } },
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])

    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_verify&taskId=child_private_id&graphItemId=graph_verify&graphTurnId=turn_verify&rootTaskId=root_verify&graphRevision=9") as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.planLedger.verificationSummary).toEqual({ schemaVersion: 1, nodes: [{ status: "passed", checks: [
      { kind: "candidate_count_gte", minimum: 2, status: "passed" },
    ], totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0 }] })
    expect(body.planLedger.projection.nodes[0]).not.toHaveProperty("verification")
    expect(mocks.sessionFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.graphFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.graphFindMany).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).toHaveBeenCalledTimes(1)
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ attemptCount: true }) }))
    const ledger = JSON.stringify(body.planLedger)
    const summary = JSON.stringify(body.planLedger.verificationSummary)
    for (const privateValue of ["PRIVATE_FINAL_TEXT", "PRIVATE_STRUCTURED", "private-final-id", digest, "criteria_met"]) expect(ledger).not.toContain(privateValue)
    for (const privateValue of ["child_private_id", "scout-private-key", "root_verify", "candidate-count", "PRIVATE_FINAL_TEXT", digest, "criteria_met"]) {
      expect(summary).not.toContain(privateValue)
    }
  })

  it("returns mapped v2 reasons only when explicitly requested", async () => {
    const digest = "a".repeat(64)
    const verification = { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout", criteria: [
      { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 2 } },
    ] }
    const graph = { schemaVersion: "agent-harness.v2.task-graph", nodes: [
      { key: "scout-private-key", templateId: "scout", goal: "Private goal", successCriteria: ["Private criterion"], dependsOn: [], depth: 1,
        taskId: "child_private_id", verification, verificationDisposition: "typed" },
    ] }
    const graphRow = { id: "graph_v2", sessionId: "session_1", turnId: "turn_v2", taskId: "root_v2", revision: 3, content: graph }
    const taskRows = [{
      id: "root_v2", sessionId: "session_1", turnId: "turn_v2", rootTaskId: "root_v2", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", attemptCount: 1, goal: "Root goal", confidence: null, failureReason: null, result: null,
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }, {
      id: "child_private_id", sessionId: "session_1", turnId: "turn_v2", rootTaskId: "root_v2", parentTaskId: "root_v2", path: "0",
      role: "scout", taskType: "scout", status: "failed", attemptCount: 1, goal: "Private goal", confidence: null, failureReason: "task_graph_verification_failed",
      result: { status: "failed", stepCount: 2, toolCallCount: 1, finalItemId: null, finalText: "PRIVATE_FINAL_TEXT", structuredResult: { secret: "PRIVATE_RESULT" },
        taskGraphVerificationReport: { verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "failed", reasonCode: "criterion_not_met",
          criteria: [{ criterionId: "candidate-count", status: "failed", reasonCode: "criterion_not_met" }], evidenceDigest: digest, resultDigest: "b".repeat(64) } },
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }]
    mocks.graphFindFirst.mockResolvedValueOnce(graphRow).mockResolvedValueOnce(graphRow)
    mocks.taskFindMany.mockResolvedValueOnce(taskRows).mockResolvedValueOnce(taskRows)

    const { GET } = await import("./route")
    const query = "?taskId=root_v2&taskId=child_private_id&graphItemId=graph_v2&graphTurnId=turn_v2&rootTaskId=root_v2&graphRevision=3"
    const v1Response = await GET(request(`${query}&verificationSummaryVersion=1`) as never, params)
    const v1Body = await v1Response.json()
    expect(v1Body.planLedger.verificationSummary).toEqual({ schemaVersion: 1, nodes: [{ status: "failed", checks: [
      { kind: "candidate_count_gte", minimum: 2, status: "failed" },
    ], totalCount: 1, passedCount: 0, failedCount: 1, unverifiedCount: 0 }] })

    const response = await GET(request(`${query}&verificationSummaryVersion=2`) as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.planLedger.verificationSummary).toEqual({ schemaVersion: 2, nodes: [{ status: "failed", checks: [
      { kind: "candidate_count_gte", minimum: 2, status: "failed", displayReason: "criterion_unmet" },
    ], totalCount: 1, passedCount: 0, failedCount: 1, unverifiedCount: 0 }] })
    const serialized = JSON.stringify(body.planLedger.verificationSummary)
    for (const privateValue of ["criterion_not_met", "candidate-count", "child_private_id", "scout-private-key", "root_v2", digest, "PRIVATE_FINAL_TEXT", "PRIVATE_RESULT"]) {
      expect(serialized).not.toContain(privateValue)
    }
  })

  it("labels a repair only with its same-root target's redacted ledger goal", async () => {
    const verification = {
      schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
      criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
    }
    const graph = {
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [
        { key: "target", templateId: "scout", goal: "Review https://private.example/job for alex@example.test", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "target_task", verification, verificationDisposition: "typed" },
        { key: "repair", templateId: "scout", goal: "Retry current evidence", successCriteria: ["Collect evidence"], dependsOn: ["target"], depth: 2, taskId: "repair_task", verification, verificationDisposition: "typed",
          repairOf: { graphRootTaskId: "root_1", nodeKey: "target", taskId: "target_task", criterionIds: ["candidate-count"] } },
      ],
    }
    const timestamp = new Date("2026-08-31T00:01:00Z")
    mocks.graphFindFirst.mockResolvedValueOnce({ id: "graph_repair", sessionId: "session_1", turnId: "turn_repair", taskId: "root_1", revision: 5, content: graph })
    mocks.taskFindMany.mockResolvedValueOnce([
      { id: "root_1", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: null, path: "root", role: "orchestrator", taskType: "root", status: "running", goal: "Review the role", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
      { id: "target_task", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: "root_1", path: "0", role: "scout", taskType: "scout", status: "failed", goal: "Review https://private.example/job for alex@example.test", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
      { id: "repair_task", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: "root_1", path: "1", role: "scout", taskType: "scout", status: "queued", goal: "Retry current evidence", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
    ])

    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_1&taskId=target_task&taskId=repair_task&graphItemId=graph_repair&graphTurnId=turn_repair&rootTaskId=root_1&graphRevision=5") as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: "session_1", userId: "user_1" }, select: { id: true } })
    expect(mocks.graphFindFirst).toHaveBeenCalledWith({
      where: { id: "graph_repair", sessionId: "session_1", type: "task_graph" },
      select: { id: true, sessionId: true, turnId: true, taskId: true, revision: true, content: true },
    })
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", id: { in: ["root_1", "target_task", "repair_task"] } },
    }))
    expect(mocks.graphFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.graphFindMany).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).toHaveBeenCalledTimes(1)
    expect(body.planLedger.identity).toEqual({ sessionId: "session_1", graphItemId: "graph_repair", turnId: "turn_repair", rootTaskId: "root_1", revision: 5 })
    expect(body.planLedger.projection.nodes.find((node: { key: string }) => node.key === "repair")).toMatchObject({
      goal: "Retry current evidence", repairTargetGoal: "Review [redacted] for [redacted]",
    })
    const serialized = JSON.stringify(body.planLedger)
    for (const secret of ["target_task", "repair_task", "candidate-count", "repairOf", "graphRootTaskId", "private.example", "alex@example.test"]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it("does not decorate a repair whose persisted relation names a different graph root", async () => {
    const verification = {
      schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
      criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
    }
    const graph = {
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [
        { key: "target", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "target_task", verification, verificationDisposition: "typed" },
        { key: "repair", templateId: "scout", goal: "Retry", successCriteria: ["Collect evidence"], dependsOn: ["target"], depth: 2, taskId: "repair_task", verification, verificationDisposition: "typed",
          repairOf: { graphRootTaskId: "different_root", nodeKey: "target", taskId: "target_task", criterionIds: ["candidate-count"] } },
      ],
    }
    const timestamp = new Date("2026-08-31T00:01:00Z")
    mocks.graphFindFirst.mockResolvedValueOnce({ id: "graph_repair", sessionId: "session_1", turnId: "turn_repair", taskId: "root_1", revision: 5, content: graph })
    mocks.taskFindMany.mockResolvedValueOnce([
      { id: "root_1", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: null, path: "root", role: "orchestrator", taskType: "root", status: "running", goal: "Review the role", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
      { id: "target_task", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: "root_1", path: "0", role: "scout", taskType: "scout", status: "failed", goal: "Find roles", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
      { id: "repair_task", sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", parentTaskId: "root_1", path: "1", role: "scout", taskType: "scout", status: "queued", goal: "Retry", confidence: null, failureReason: null, result: null, createdAt: timestamp, updatedAt: timestamp },
    ])

    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_1&taskId=target_task&taskId=repair_task&graphItemId=graph_repair&graphTurnId=turn_repair&rootTaskId=root_1&graphRevision=5") as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.planLedger.projection.nodes.find((node: { key: string }) => node.key === "repair")).not.toHaveProperty("repairTargetGoal")
    expect(body.planLedger.identity.rootTaskId).toBe("root_1")
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", turnId: "turn_repair", rootTaskId: "root_1", id: { in: ["root_1", "target_task", "repair_task"] } },
    }))
  })


  it("projects the completed Objective shortlist from the exact read under the authenticated tenant", async () => {
    const graphId = "task-graph-" + createHash("sha256").update("root_objective").digest("hex")
    const graph = {
      id: graphId, sessionId: "session_1", turnId: "turn_objective", taskId: "root_objective", revision: 3,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "scout", templateId: "scout", goal: "Find", successCriteria: ["Verify"], dependsOn: [], depth: 1, taskId: "scout_objective" },
      ] },
    }
    const root = { id: graph.taskId, sessionId: graph.sessionId, turnId: graph.turnId, rootTaskId: graph.taskId, parentTaskId: null,
      role: "orchestrator", taskType: "root", status: "completed", path: "/", goal: "Find and assess", confidence: null,
      failureReason: null, result: { status: "completed", finalItemId: "final_objective", private: "PRIVATE_PROOF" },
      createdAt: new Date(0), updatedAt: new Date(0) }
    const shortlist = { schemaVersion: 1, status: "completed", failures: [], items: [
      { jobId: "job_1", score: 9, evidenceIds: ["read:job:job_1"] },
      { jobId: "job_2", score: 8, evidenceIds: ["read:job:job_2"] },
    ] }
    mocks.graphFindFirst.mockResolvedValueOnce(graph)
    mocks.taskFindMany.mockResolvedValueOnce([root])
    mocks.readObjective.mockImplementationOnce(async () => {
      expect(mocks.tenantContext.userId).toBe("user_1")
      return shortlist
    })
    const { GET } = await import("./route")
    const url = "?taskId=root_objective&taskId=scout_objective&graphItemId=" + graphId + "&graphTurnId=turn_objective&rootTaskId=root_objective&graphRevision=3"
    const response = await GET(request(url) as never, params)
    const data = await response.json()
    expect(mocks.readObjective).toHaveBeenCalledWith({}, "user_1", {
      sessionId: "session_1", sourceTurnId: "turn_objective", rootTaskId: "root_objective", graphItemId: graphId, graphRevision: 3,
    })
    expect(data.discoveryShortlist.result).toEqual(shortlist)
    expect(JSON.stringify(data)).not.toContain("PRIVATE_PROOF")
  })

  it("projects only the durable owner-scoped discovery shortlist in completed, partial, and failed states", async () => {
    const graph = {
      id: "graph_discovery", sessionId: "session_1", turnId: "turn_discovery", taskId: "root_discovery", revision: 1,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "scout", templateId: "scout", goal: "Find jobs", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "child_discovery" },
      ] },
    }
    const states = [
      { status: "completed", rootStatus: "completed", items: [{ jobId: "job-42", score: 8.5, evidenceIds: ["read:job:job-42"] }], failures: [] },
      { status: "partial", rootStatus: "completed", items: [{ jobId: "job-42", score: 8.5, evidenceIds: ["read:job:job-42"] }], failures: ["scout_result_partial"] },
      { status: "failed", rootStatus: "failed", items: [], failures: ["no_common_candidates"] },
    ] as const

    for (const state of states) {
      mocks.graphFindFirst.mockResolvedValueOnce(graph)
      mocks.taskFindMany.mockResolvedValueOnce([{
        id: "root_discovery", sessionId: "session_1", turnId: "turn_discovery", rootTaskId: "root_discovery", parentTaskId: null, path: "root",
        role: "orchestrator", taskType: "root", status: state.rootStatus, goal: "Discover jobs", confidence: null, failureReason: null,
        result: { structuredResult: { interactiveDiscoveryShortlist: { schemaVersion: 1, status: state.status, items: state.items, failures: state.failures }, privateToolOutput: "PRIVATE_TOOL_OUTPUT" }, finalText: "PRIVATE_MODEL_TEXT" },
        createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
      }, {
        id: "child_discovery", sessionId: "session_1", turnId: "turn_discovery", rootTaskId: "root_discovery", parentTaskId: "root_discovery", path: "0",
        role: "scout", taskType: "scout", status: "completed", goal: "Find jobs", confidence: null, failureReason: null, result: { candidates: ["PRIVATE_CHILD_RESULT"] },
        createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
      }])
      const { GET } = await import("./route")
      const response = await GET(request("?taskId=root_discovery&taskId=child_discovery&graphItemId=graph_discovery&graphTurnId=turn_discovery&rootTaskId=root_discovery&graphRevision=1") as never, params)
      const body = await response.json()

      expect(body.discoveryShortlist).toEqual({
        identity: { sessionId: "session_1", graphItemId: "graph_discovery", turnId: "turn_discovery", rootTaskId: "root_discovery", revision: 1 },
        result: { schemaVersion: 1, status: state.status, items: state.items, failures: state.failures },
      })
      const serialized = JSON.stringify(body)
      for (const secret of ["PRIVATE_TOOL_OUTPUT", "PRIVATE_MODEL_TEXT", "PRIVATE_CHILD_RESULT"]) expect(serialized).not.toContain(secret)
    }
  })

  it("does not project a shortlist from a nonterminal or non-root task result", async () => {
    mocks.graphFindFirst.mockResolvedValueOnce({
      id: "graph_1", sessionId: "session_1", turnId: "turn_1", taskId: "root_1", revision: 1,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "scout", templateId: "scout", goal: "Find jobs", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "child_1" },
      ] },
    })
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "root_1", sessionId: "session_1", turnId: "turn_1", rootTaskId: "root_1", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", goal: "Discover jobs", confidence: null, failureReason: null,
      result: { structuredResult: { interactiveDiscoveryShortlist: { schemaVersion: 1, status: "failed", items: [], failures: ["no_common_candidates"] } } },
      createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_1&taskId=child_1&graphItemId=graph_1&graphTurnId=turn_1&rootTaskId=root_1&graphRevision=1") as never, params)

    expect(await response.json()).not.toHaveProperty("discoveryShortlist")
  })

  it("selects the requested persisted root when two same-session graphs share a revision", async () => {
    const persistedGraphs = [
      {
        id: "graph_old", sessionId: "session_1", turnId: "turn_old", taskId: "root_old", revision: 1,
        content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
          { key: "old", templateId: "scout", goal: "Old snapshot", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_old" },
        ] },
      },
      {
        id: "graph_new", sessionId: "session_1", turnId: "turn_new", taskId: "root_new", revision: 1,
        content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
          { key: "new", templateId: "scout", goal: "NEW_ROOT_SECRET", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_new" },
        ] },
      },
    ]
    mocks.graphFindFirst.mockImplementationOnce((query) => Promise.resolve(
      persistedGraphs.find(graph => graph.id === query.where.id) ?? persistedGraphs[1],
    ))
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "root_old", sessionId: "session_1", turnId: "turn_old", rootTaskId: "root_old", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", goal: "OLD_ROOT_PLAN", confidence: null,
      failureReason: null, result: null, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }, {
      id: "child_old", sessionId: "session_1", turnId: "turn_old", rootTaskId: "root_old", parentTaskId: "root_old", path: "0",
      role: "scout", taskType: "scout", status: "queued", goal: "OLD_CHILD_PLAN", confidence: null,
      failureReason: null, result: null, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_old&taskId=child_old&graphItemId=graph_old&graphTurnId=turn_old&rootTaskId=root_old&graphRevision=1") as never, params)
    const body = await response.json()

    expect(mocks.graphFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "graph_old", sessionId: "session_1", type: "task_graph" },
    }))
    expect(body.planLedger.identity).toMatchObject({ graphItemId: "graph_old", turnId: "turn_old", rootTaskId: "root_old", revision: 1 })
    expect(body.planLedger.projection.goal).toBe("OLD_ROOT_PLAN")
    expect(body.planLedger.projection.nodes[0].goal).toBe("OLD_CHILD_PLAN")
    expect(JSON.stringify(body)).not.toContain("NEW_ROOT_SECRET")
  })

  it("resolves a legacy query only from its unique matching revision and task set", async () => {
    const persistedGraphs = [{
      id: "graph_old", sessionId: "session_1", turnId: "turn_old", taskId: "root_old", revision: 1,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "old", templateId: "scout", goal: "Old snapshot", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_old" },
      ] },
    }]
    mocks.graphFindMany.mockResolvedValueOnce(persistedGraphs)
    mocks.taskFindMany.mockResolvedValueOnce([{
      id: "root_old", sessionId: "session_1", turnId: "turn_old", rootTaskId: "root_old", parentTaskId: null, path: "root",
      role: "orchestrator", taskType: "root", status: "running", goal: "OLD_ROOT_PLAN", confidence: null,
      failureReason: null, result: null, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }, {
      id: "child_old", sessionId: "session_1", turnId: "turn_old", rootTaskId: "root_old", parentTaskId: "root_old", path: "0",
      role: "scout", taskType: "scout", status: "queued", goal: "OLD_CHILD_PLAN", confidence: null,
      failureReason: null, result: null, createdAt: new Date("2026-08-31T00:00:00Z"), updatedAt: new Date("2026-08-31T00:01:00Z"),
    }])
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_old&taskId=child_old&graphRevision=1") as never, params)
    const body = await response.json()

    expect(mocks.graphFindMany).toHaveBeenCalledWith({
      where: { sessionId: "session_1", type: "task_graph", revision: 1 },
      select: { id: true, sessionId: true, turnId: true, taskId: true, revision: true, content: true },
      take: 2,
    })
    expect(mocks.graphFindFirst).not.toHaveBeenCalled()
    expect(mocks.agentEventFindMany).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", turnId: "turn_old", rootTaskId: "root_old", id: { in: ["root_old", "child_old"] } },
    }))
    expect(body.planLedger.identity).toMatchObject({ graphItemId: "graph_old", turnId: "turn_old", rootTaskId: "root_old", revision: 1 })
    expect(body.planLedger.projection.goal).toBe("OLD_ROOT_PLAN")
  })

  it("rejects a legacy query when two same-revision graphs exist even if only one task set matches", async () => {
    mocks.graphFindMany.mockResolvedValueOnce([
      {
        id: "graph_old", sessionId: "session_1", turnId: "turn_old", taskId: "root_old", revision: 1,
        content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
          { key: "old", templateId: "scout", goal: "Old snapshot", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_old" },
        ] },
      },
      {
        id: "graph_new", sessionId: "session_1", turnId: "turn_new", taskId: "root_new", revision: 1,
        content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
          { key: "new", templateId: "scout", goal: "NEW_ROOT_SECRET", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_new" },
        ] },
      },
    ])
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_old&taskId=child_old&graphRevision=1") as never, params)

    expect(response.status).toBe(200)
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({ tasks: [], planLedger: null, page: { hasMore: false, nextCursor: null } })
  })

  it("does not return the newer root ledger for an old equal-revision query", async () => {
    const newerGraph = {
      id: "graph_new", sessionId: "session_1", turnId: "turn_new", taskId: "root_new", revision: 1,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "new", templateId: "scout", goal: "NEW_ROOT_SECRET", successCriteria: ["criterion"], dependsOn: [], depth: 1, taskId: "child_new" },
      ] },
    }
    mocks.graphFindFirst.mockResolvedValueOnce(newerGraph)
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=root_old&taskId=child_old&graphItemId=graph_old&graphTurnId=turn_old&rootTaskId=root_old&graphRevision=1") as never, params)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mocks.graphFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "graph_old", sessionId: "session_1", type: "task_graph" },
    }))
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
    expect(body).toMatchObject({ tasks: [], planLedger: null, page: { hasMore: false, nextCursor: null } })
    expect(JSON.stringify(body)).not.toContain("NEW_ROOT_SECRET")
  })

  it("accepts twelve task IDs for a Root and eleven-node persisted graph", async () => {
    const { GET } = await import("./route")
    const ids = Array.from({ length: 12 }, (_, index) => `task_${index}`).map(id => `taskId=${id}`).join("&")
    const response = await GET(request(`?${ids}`) as never, params)

    expect(response.status).toBe(200)
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId: "session_1", id: { in: Array.from({ length: 12 }, (_, index) => `task_${index}`) } },
      take: 12,
    }))
  })

  it("rejects more than twelve task IDs and does not query task rows", async () => {
    const { GET } = await import("./route")
    const ids = Array.from({ length: 13 }, (_, index) => `task_${index}`).map(id => `taskId=${id}`).join("&")
    const response = await GET(request(`?${ids}`) as never, params)

    expect(response.status).toBe(400)
    expect(mocks.runWithTenantContext).toHaveBeenCalledWith("user_1", expect.any(Function))
    expect(mocks.sessionFindFirst).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })

  it("does not look up referenced rows when the session belongs to another tenant", async () => {
    let sessionLookupTenantId: string | null = null
    mocks.sessionFindFirst.mockImplementationOnce(async () => {
      sessionLookupTenantId = mocks.tenantContext.userId
      return null
    })
    const { GET } = await import("./route")
    const response = await GET(request("?taskId=other_session_task") as never, params)

    expect(response.status).toBe(404)
    expect(mocks.runWithTenantContext).toHaveBeenCalledWith("user_1", expect.any(Function))
    expect(sessionLookupTenantId).toBe("user_1")
    expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: "session_1", userId: "user_1" }, select: { id: true } })
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })

  it("returns auth errors without querying tasks", async () => {
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const { GET } = await import("./route")
    const response = await GET(request() as never, params)
    expect(response.status).toBe(401)
    expect(mocks.runWithTenantContext).not.toHaveBeenCalled()
    expect(mocks.sessionFindFirst).not.toHaveBeenCalled()
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })
})
