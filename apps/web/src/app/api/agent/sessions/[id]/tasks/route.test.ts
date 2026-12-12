import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_STREAM_SCHEMA_VERSION, OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA, parseTaskGraphSnapshot } from "@jobcopilot/agent-protocol"
import { hashContent } from "@jobcopilot/shared"
import { buildTaskGraphTaskLookupUrl, selectedTaskGraphIdentity } from "@/components/agent-workspace/v2/task-graph-plan-query"
import { createTimelineState, selectTimelineItems, timelineReducer } from "@/components/agent-workspace/v2/timeline-reducer"
import { redactStreamEventPayload, redactStreamValue } from "@/lib/agent/session/stream-redaction"
import { redactTaskGraphTimelineContent } from "@/lib/task-graph-repair-display"
import { readWorkbenchTaskGraphSnapshot } from "@/lib/task-graph-workbench-snapshot"
import {
  TASK_GRAPH_FAILED_BRANCH_RECONCILIATION_SCHEMA_VERSION,
  TASK_GRAPH_FAILED_BRANCH_REPAIR_RELATION_SCHEMA_VERSION,
  taskGraphFailedBranchReconciliationOperationKey,
  taskGraphItemId,
  taskGraphLifecycleKey,
  taskGraphProposalKey,
} from "@jobcopilot/agent-protocol/task-graph-failed-branch-reconciliation"

import { itemDto } from "../../query-dto"

const mocks = vi.hoisted(() => {
  const tenantContext = { userId: null as string | null }
  const objectiveTx = { $queryRaw: vi.fn(), subAgentTask: { findMany: vi.fn() }, job: { findMany: vi.fn() } }
  return {
    tenantContext,
    runWithTenantContext: vi.fn(async (userId: string, callback: () => Promise<unknown>) => {
      tenantContext.userId = userId
      try { return await callback() } finally { tenantContext.userId = null }
    }),
    requireAuth: vi.fn(), sessionFindFirst: vi.fn(), taskFindMany: vi.fn(), graphFindFirst: vi.fn(), graphFindMany: vi.fn(),
    agentEventFindMany: vi.fn(),
    transactionClient: objectiveTx as object, objectiveTx,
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
  $transaction: (callback: (tx: object) => unknown) => callback(mocks.transactionClient),
} }))

vi.mock("@/lib/db/tenant-store", () => ({ runWithTenantContext: mocks.runWithTenantContext }))

const params = { params: Promise.resolve({ id: "session_1" }) }

function request(path = "") {
  return new Request(`http://localhost/api/agent/sessions/session_1/tasks${path}`)
}

const receiptCodecs = {
  sha256: (value: string) => createHash("sha256").update(value, "utf8").digest("hex"),
  utf8ByteLength: (value: string) => Buffer.byteLength(value, "utf8"),
}


const locationPlanAt = "2026-08-31T00:00:00Z"
const locationPlanScope = { id: "graph_1", sessionId: "session_1", turnId: "turn_1", taskId: "root-turn_1" }
const locationPlanRootGoal = "Review verified candidates"
const scoutLocationCheck = { kind: "candidate_location_in", locations: ["cork", "dublin"] }

type LocationPlanRole = "scout" | "analyst"
type LocationPlanNode = {
  readonly key: string
  readonly taskId: string
  readonly templateId: LocationPlanRole
  readonly goal: string
  readonly successCriteria: readonly string[]
  readonly dependsOn: readonly string[]
  readonly depth: number
  readonly verificationDisposition: "typed"
  readonly verification: {
    readonly schemaVersion: string
    readonly role: LocationPlanRole
    criteria: { readonly id: string; readonly check: Readonly<Record<string, unknown>> }[]
  }
}
type LocationPlanContent = {
  readonly schemaVersion: "agent-harness.v2.task-graph"
  readonly nodes: readonly LocationPlanNode[]
  readonly rootSuccessCriteria?: readonly string[]
}

function locationPlanItem(verificationVersion: 1 | 2, revision: number) {
  const schemaVersion = `agent-harness.v2.task-graph-verification.v${verificationVersion}`
  const current = verificationVersion === 2
  const scoutId = current ? "subagent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeea" : "subagent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeec"
  const analystId = current ? "subagent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeeb" : "subagent-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeed"
  // Worker taskGraphSnapshot output for a typed Scout and its dependent Analyst.
  const content: LocationPlanContent = { schemaVersion: "agent-harness.v2.task-graph", nodes: [{
    key: "scout", taskId: scoutId, templateId: "scout", goal: "Find candidates", successCriteria: ["Return source evidence"],
    dependsOn: [], depth: 1, verificationDisposition: "typed",
    verification: { schemaVersion, role: "scout", criteria: [current
      ? { id: "candidate-location", check: scoutLocationCheck }
      : { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
  }, {
    key: "analyst", taskId: analystId, templateId: "analyst", goal: "Analyze candidates", successCriteria: ["Return one finding"],
    dependsOn: ["scout"], depth: 2, verificationDisposition: "typed",
    verification: { schemaVersion, role: "analyst", criteria: [{ id: "finding-present", check: { kind: "finding_count_gte", minimum: 1 } }] },
  }] }
  return {
    ...locationPlanScope, schemaVersion: AGENT_STREAM_SCHEMA_VERSION, stepId: "step-plan", type: "task_graph",
    status: "streaming", phase: null, revision, content, startedAt: locationPlanAt, completedAt: null,
    createdAt: locationPlanAt, updatedAt: locationPlanAt,
  }
}

function pinnedLocationReplan() {
  const current = locationPlanItem(2, 6)
  // Frozen Worker output is data only: this Web test does not import Worker implementation.
  const workerGraph = JSON.parse(readFileSync(new URL(
    "../../../../../../../../worker/src/runtime/subagents/fixtures/workbench-root-plan-v2.json", import.meta.url), "utf8")) as unknown
  if (!readWorkbenchTaskGraphSnapshot(workerGraph)) throw new Error("fixture_task_graph_invalid")
  return { ...current, id: taskGraphItemId(current.taskId, receiptCodecs),
    content: workerGraph as LocationPlanContent }
}

type LocationPlanReadItem = Omit<ReturnType<typeof locationPlanItem>, "content"> & {
  readonly content: { readonly nodes: readonly { readonly key: string; readonly taskId: string }[] }
}

function publicLocationPlanDelta(item: LocationPlanReadItem, sequence: number, nodeIndex = 0) {
  const node = item.content.nodes[nodeIndex]!
  const source = {
    schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: `event-${sequence}`, type: "item.delta", actor: "worker",
    sessionId: item.sessionId, turnId: item.turnId, itemId: item.id, taskId: node.taskId,
    revision: item.revision, sequence: String(sequence),
  }
  const payload = { kind: "lifecycle", event: { type: "task.started", nodeKey: node.key }, revision: item.revision, item }
  return { ...source, payload: redactStreamEventPayload(source.type, payload, source) }
}

function refreshLocationPlanItem(item: LocationPlanReadItem) {
  return { ...item, content: redactTaskGraphTimelineContent(item.type, item.content, redactStreamValue) }
}

function locationPlanResult(role: "scout" | "analyst", criterionId: string) {
  const evidence = [{ id: "private-evidence", kind: "job", ref: "private-job", source: "greenhouse" }]
  const structuredResult = { schemaVersion: "agent-harness.v2.subagent.result", role, status: "completed", summary: "Private result",
    ...(role === "scout" ? { candidates: [{ jobId: "private-job", source: "greenhouse", url: "https://jobs.example.invalid/role",
      evidenceIds: ["private-evidence"] }] } : { findings: [{ jobId: "private-job", score: 8, evidenceIds: ["private-evidence"] }] }), evidence }
  return { status: "completed", stepCount: 1, toolCallCount: 1, finalItemId: "private-final", finalText: "Private result",
    structuredResult, taskGraphVerificationReport: {
      verifierVersion: "agent-harness.v2.task-graph-verifier.v1", status: "passed", reasonCode: "criteria_met",
      criteria: [{ criterionId, status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64),
    } }
}

function currentPlanLookup(state: ReturnType<typeof createTimelineState>) {
  const url = buildTaskGraphTaskLookupUrl(locationPlanScope.sessionId, selectTimelineItems(state), locationPlanScope.turnId)
  if (!url) throw new Error("Expected an exact current plan lookup")
  return new URL(url, "http://localhost").search
}

describe("agent task query API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset(); mocks.sessionFindFirst.mockReset(); mocks.taskFindMany.mockReset(); mocks.graphFindFirst.mockReset(); mocks.graphFindMany.mockReset()
    mocks.agentEventFindMany.mockReset()
    mocks.transactionClient = mocks.objectiveTx
    mocks.objectiveTx.$queryRaw.mockReset().mockResolvedValue([])
    mocks.objectiveTx.subAgentTask.findMany.mockReset().mockResolvedValue([])
    mocks.objectiveTx.job.findMany.mockReset().mockResolvedValue([])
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

  it("uses the same current location-aware plan in the public stream, refresh, and tenant-scoped task query", async () => {
    const original = locationPlanItem(1, 5)
    const replacement = locationPlanItem(2, 6)
    const initial = createTimelineState(original.sessionId)
    const before = timelineReducer(initial, { type: "hydrate", items: [refreshLocationPlanItem(original)] })
    const originalQuery = currentPlanLookup(before)
    expect(parseTaskGraphSnapshot(original.content)).not.toBeNull()
    expect(parseTaskGraphSnapshot(replacement.content)).toBeNull()

    // The replacement graph is also delivered by a Scout lifecycle event with the persisted revision.
    const delta = publicLocationPlanDelta(replacement, 10)
    const refreshedItem = refreshLocationPlanItem(replacement)
    expect(delta.payload).toHaveProperty("item.content", refreshedItem.content)
    expect(refreshedItem.content).toMatchObject({ nodes: [{ key: "scout" }, { key: "analyst", dependsOn: ["scout"] }] })
    expect(JSON.stringify(delta.payload)).not.toMatch(/candidate_location_in|locations|dublin|verification/)
    const live = timelineReducer(before, { type: "event", event: delta })
    const replay = timelineReducer(live, { type: "event", event: publicLocationPlanDelta(original, 11) })
    const refresh = timelineReducer(initial, { type: "hydrate", items: [refreshedItem] })
    const identity = { sessionId: replacement.sessionId, turnId: replacement.turnId, rootTaskId: replacement.taskId,
      graphItemId: replacement.id, revision: 6 }
    expect(selectedTaskGraphIdentity(selectTimelineItems(live), replacement.sessionId, replacement.turnId)).toEqual(identity)
    expect(currentPlanLookup(replay)).toBe(currentPlanLookup(refresh))

    mocks.graphFindFirst.mockResolvedValue(replacement)
    const { GET } = await import("./route")
    const stale = await GET(request(originalQuery) as never, params)
    expect(await stale.json()).toMatchObject({ tasks: [], planLedger: null })
    expect(mocks.taskFindMany).not.toHaveBeenCalled()

    const query = currentPlanLookup(refresh)
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    const foreign = await GET(request(query) as never, params)
    expect(foreign.status).toBe(404)
    expect(mocks.graphFindFirst).toHaveBeenCalledTimes(1)
    expect(mocks.taskFindMany).not.toHaveBeenCalled()

    const [scout, analyst] = replacement.content.nodes
    const scope = { sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId }
    const task = { ...scope, parentTaskId: identity.rootTaskId, path: "0", confidence: null,
      failureReason: null, result: null, createdAt: new Date(locationPlanAt), updatedAt: new Date(locationPlanAt) }
    const scoutRow = { ...task, id: scout!.taskId, role: "scout", taskType: "job_discovery",
      goal: scout!.goal, status: "completed", result: locationPlanResult("scout", "candidate-location") }
    const analystRow = { ...task, id: analyst!.taskId, role: "analyst", taskType: "job_analysis",
      goal: analyst!.goal, status: "completed", result: locationPlanResult("analyst", "finding-present") }
    mocks.taskFindMany.mockResolvedValueOnce([scoutRow, analystRow])
    const exact = await GET(request(query) as never, params)
    const body = await exact.json()
    expect(mocks.runWithTenantContext).toHaveBeenLastCalledWith("user_1", expect.any(Function))
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...scope, id: { in: [identity.rootTaskId, scout!.taskId, analyst!.taskId] } },
    }))
    expect(body.planLedger).toMatchObject({ identity, projection: { revision: 6, nodes: [
      { key: "scout", status: "completed" },
      { key: "analyst", status: "completed", dependencies: [{ key: "scout", status: "completed" }] },
    ] } })
    const summary = body.planLedger.verificationSummary
    expect(summary).toEqual({ schemaVersion: 2, nodes: [
      { status: "passed", checks: [{ kind: "candidate_location_in", status: "passed" }], totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0 },
      { status: "passed", checks: [{ kind: "finding_count_gte", minimum: 1, status: "passed" }], totalCount: 1, passedCount: 1, failedCount: 0, unverifiedCount: 0 },
    ] })
    expect(JSON.stringify(summary)).not.toMatch(/candidate-location|locations|dublin|criterionId|taskId|Digest|private/)

    mocks.taskFindMany.mockResolvedValueOnce([
      { ...scoutRow, result: locationPlanResult("scout", "expired-criterion") },
      { ...analystRow, result: null },
    ])
    const unproved = await GET(request(query) as never, params)
    expect(await unproved.json()).toMatchObject({ planLedger: { identity, verificationSummary: {
      schemaVersion: 2, nodes: [{ status: "unavailable" }, { status: "unavailable" }],
    } } })

    mocks.graphFindMany.mockResolvedValueOnce([replacement])
    const legacy = new URLSearchParams(query)
    for (const key of ["graphItemId", "graphTurnId", "rootTaskId"]) legacy.delete(key)
    const legacyResponse = await GET(request(`?${legacy}`) as never, params)
    expect(await legacyResponse.json()).toMatchObject({ tasks: [], planLedger: null })
    expect(mocks.taskFindMany).toHaveBeenCalledTimes(2)
  })

  it("restores the same pinned location replan and all its history over the stream and identified GET", async () => {
    const current = pinnedLocationReplan()
    const rootDtoGoal = "Review verified candidates"
    expect(current.content.rootSuccessCriteria?.[0]).toBe(rootDtoGoal)
    const original = { ...locationPlanItem(1, 5), id: current.id }
    const originalSnapshot = JSON.stringify(current.content)
    const initial = createTimelineState(current.sessionId)
    const prior = timelineReducer(initial, { type: "hydrate", items: [refreshLocationPlanItem(original)] })

    const delta = publicLocationPlanDelta(current, 10, 2)
    const proposal = { ...delta, taskId: current.taskId }
    const proposalPayload = redactStreamEventPayload(proposal.type, {
      kind: "proposal", fingerprint: "fixture-proposal", receipt: { status: "accepted" },
      revision: current.revision, item: current, content: current.content,
    }, proposal)
    const restored = itemDto({
      ...current, createdAt: new Date(current.createdAt), updatedAt: new Date(current.updatedAt), startedAt: new Date(current.startedAt),
    })
    expect(delta.payload).toHaveProperty("item.content", restored.content)
    expect(proposalPayload).toHaveProperty("item.content", restored.content)
    expect(parseTaskGraphSnapshot(current.content)).toBeNull()
    expect(parseTaskGraphSnapshot(restored.content)?.nodes.map(node => node.key)).toEqual(["scout", "analyst", "confirmed-scout", "confirmed-analyst"])
    expect(JSON.stringify([proposalPayload, delta.payload, restored])).not.toMatch(/Private Root|rootSuccessCriteria|candidate-location|locations|dublin|verification/)

    const live = timelineReducer(prior, { type: "event", event: delta })
    const afterStaleEvent = timelineReducer(live, { type: "event", event: publicLocationPlanDelta(original, 11) })
    const refresh = timelineReducer(initial, { type: "hydrate", items: [restored] })
    const identity = { sessionId: current.sessionId, turnId: current.turnId, rootTaskId: current.taskId, graphItemId: current.id, revision: 6 }
    expect(selectedTaskGraphIdentity(selectTimelineItems(live), current.sessionId, current.turnId)).toEqual(identity)
    const query = currentPlanLookup(refresh)
    const liveProposal = timelineReducer(prior, { type: "event", event: { ...proposal, payload: proposalPayload } })
    expect(currentPlanLookup(liveProposal)).toBe(query)
    expect(currentPlanLookup(afterStaleEvent)).toBe(query)
    const ids = [current.taskId, ...current.content.nodes.map(node => node.taskId)]
    expect(new URLSearchParams(query).getAll("taskId")).toEqual(ids)

    mocks.graphFindFirst.mockResolvedValue(current)
    const { GET } = await import("./route")
    for (const [field, value] of [["graphRevision", "5"], ["rootTaskId", "foreign-root"]] as const) {
      const wrong = new URLSearchParams(query)
      wrong.set(field, value)
      expect(await (await GET(request(`?${wrong}`) as never, params)).json()).toMatchObject({ tasks: [], planLedger: null })
    }
    const incomplete = new URLSearchParams(query)
    incomplete.delete("taskId", ids[1])
    expect(await (await GET(request(`?${incomplete}`) as never, params)).json()).toMatchObject({ tasks: [], planLedger: null })
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    expect((await GET(request(query) as never, params)).status).toBe(404)
    expect(mocks.taskFindMany).not.toHaveBeenCalled()

    const scope = { sessionId: identity.sessionId, turnId: identity.turnId, rootTaskId: identity.rootTaskId }
    const rows = current.content.nodes.map(node => {
      const role = node.templateId === "scout" ? "scout" : "analyst"
      const criterionId = node.verification.criteria[0]?.id
      if (!criterionId) throw new Error("fixture_verification_criterion_missing")
      return { ...scope, id: node.taskId, parentTaskId: identity.rootTaskId, path: "0", confidence: null,
        goal: node.goal, role, taskType: role, status: "completed", failureReason: null, attemptCount: 1,
        result: locationPlanResult(role, criterionId),
        createdAt: new Date(locationPlanAt), updatedAt: new Date(locationPlanAt) }
    })
    mocks.taskFindMany.mockResolvedValueOnce([{
      ...rows[0]!, id: identity.rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root",
      goal: rootDtoGoal, result: null,
    }, ...rows])
    const body = await (await GET(request(query) as never, params)).json()
    expect(mocks.taskFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ...scope, id: { in: ids } } }))
    expect(body.tasks.map((task: { id: string }) => task.id)).toEqual(ids)
    expect(body.planLedger).toMatchObject({ identity, projection: { revision: 6, nodes: [
      { key: "scout", status: "completed" }, { key: "analyst", status: "completed", dependencies: [{ key: "scout" }] },
      { key: "confirmed-scout", status: "completed" },
      { key: "confirmed-analyst", status: "completed", dependencies: [{ key: "confirmed-scout" }] },
    ] } })
    expect(body.planLedger.verificationSummary).toMatchObject({ schemaVersion: 2, nodes: [
      { status: "passed", checks: [{ kind: "candidate_count_gte" }] },
      { status: "passed", checks: [{ kind: "finding_count_gte" }] },
      { status: "passed", checks: [{ kind: "candidate_location_in", status: "passed" }] },
      { status: "passed", checks: [{ kind: "finding_count_gte" }] },
    ] })
    expect(JSON.stringify(body)).not.toMatch(/Private Root|rootSuccessCriteria|candidate-location|locations|dublin|criterionId|taskGraphVerificationReport/)
    expect(JSON.stringify(current.content)).toBe(originalSnapshot)

    // Exercise the real shortlist reader using this same raw pinned graph, not its display copy.
    const source = { sessionId: current.sessionId, sourceTurnId: current.turnId, rootTaskId: current.taskId,
      graphItemId: current.id, graphRevision: current.revision }
    const childRows = rows.map(row => ({ ...row, allowedActions: ["jobs.get"], expectedOutputSchema: { role: row.role } }))
    const evidence = childRows.map(({ id, attemptCount, role, taskType, status, failureReason, result, allowedActions, expectedOutputSchema }) =>
      ({ id, attemptCount, role, taskType, status, failureReason, result, allowedActions, expectedOutputSchema }))
    const jobs = ["job-1", "job-2"].map(id => ({ id, company: "Synthetic employer", role: "Engineer", location: "Dublin", url: null,
      source: null, salary: null, description: "PRIVATE_JOB_SOURCE", keywords: null }))
    const terminalEventId = "terminal-event", finalItemId = "final-item", finalContent = { text: "Final" }
    const authority = { terminalEventId, finalItemId, finalContent, graphContent: current.content, payload: {
      schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA,
      authority: { userId: "user_1", source, terminalEventId, finalItemId,
        graphDigest: hashContent({ snapshot: current.content, evidence }).slice(7), finalEvidenceDigest: hashContent(finalContent).slice(7) },
      candidates: jobs.map((job, index) => ({ jobId: job.id, score: 9 - index, materialDigest: hashContent(job), analyst: {
        nodeKey: "confirmed-analyst", taskId: current.content.nodes[3]!.taskId, attemptCount: 1, proofDigest: "f".repeat(64),
      } })),
    } }
    const tx = { $queryRaw: vi.fn().mockResolvedValue([authority]), subAgentTask: { findMany: vi.fn().mockResolvedValue(childRows) },
      job: { findMany: vi.fn().mockResolvedValue(jobs) } }
    mocks.transactionClient = tx
    mocks.taskFindMany.mockResolvedValue([{ ...rows[0]!, id: identity.rootTaskId, parentTaskId: null,
      role: "orchestrator", taskType: "root", goal: rootDtoGoal, result: null }, ...rows])
    const combined = await (await GET(request(query) as never, params)).json()
    expect(combined.planLedger.identity).toEqual(identity)
    expect(combined.planLedger.projection.nodes.map((node: { key: string }) => node.key))
      .toEqual(["scout", "analyst", "confirmed-scout", "confirmed-analyst"])
    expect(tx.$queryRaw).toHaveBeenCalledOnce()
    expect(tx.subAgentTask.findMany).toHaveBeenCalledOnce()
    expect(tx.job.findMany).toHaveBeenCalledOnce()
    expect(combined.discoveryShortlist).toMatchObject({ identity, result: { status: "completed", items: [{ jobId: "job-1", score: 9 }, { jobId: "job-2", score: 8 }] } })
    expect(tx.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "user_1", id: { in: ["job-1", "job-2"] } } }))
    expect(JSON.stringify(combined)).not.toContain("PRIVATE_JOB_SOURCE")
    expect(JSON.stringify(current.content)).toBe(originalSnapshot)

    const stale = new URLSearchParams(query); stale.set("graphRevision", "5")
    const callsBeforeStale = tx.$queryRaw.mock.calls.length
    expect(await (await GET(request(`?${stale}`) as never, params)).json()).toMatchObject({ tasks: [], planLedger: null })
    expect(tx.$queryRaw).toHaveBeenCalledTimes(callsBeforeStale)
    mocks.sessionFindFirst.mockResolvedValueOnce(null)
    mocks.requireAuth.mockResolvedValueOnce({ userId: "foreign-owner" })
    expect((await GET(request(query) as never, params)).status).toBe(404)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(callsBeforeStale)

    const driftedGraph = { ...current.content, rootSuccessCriteria: ["Different Root goal"] }
    mocks.graphFindFirst.mockResolvedValueOnce({ ...current, content: driftedGraph })
    tx.$queryRaw.mockResolvedValueOnce([{ ...authority, graphContent: driftedGraph }])
    expect(await (await GET(request(query) as never, params)).json()).not.toHaveProperty("discoveryShortlist")
    tx.job.findMany.mockResolvedValueOnce([{ ...jobs[0]!, description: "changed" }, jobs[1]!])
    expect(await (await GET(request(query) as never, params)).json()).not.toHaveProperty("discoveryShortlist")
  })

  it("fails closed across Workbench reads when a pinned location replan is malformed or mismatched", async () => {
    const current = pinnedLocationReplan()
    const invalid = { ...current, content: { ...current.content, rootSuccessCriteria: [" Untrimmed Root goal"] } }
    const mismatched = publicLocationPlanDelta(current, 10, 2)
    // Keep the lifecycle node in the payload while breaking its exact child identity.
    const emitter = { ...mismatched, taskId: current.content.nodes[0]!.taskId }
    const raw = { kind: "lifecycle", event: { type: "task.started", nodeKey: "confirmed-scout" }, revision: current.revision, item: current }
    expect(redactStreamEventPayload(emitter.type, raw, emitter)).toHaveProperty("item.content", "[REDACTED]")
    expect(refreshLocationPlanItem(invalid).content).toBeNull()
    expect(publicLocationPlanDelta(invalid, 10, 2).payload).toHaveProperty("item.content", "[REDACTED]")

    const refresh = timelineReducer(createTimelineState(current.sessionId), { type: "hydrate", items: [refreshLocationPlanItem(current)] })
    const query = currentPlanLookup(refresh)
    mocks.graphFindFirst.mockResolvedValueOnce(invalid)
    const { GET } = await import("./route")
    expect(await (await GET(request(query) as never, params)).json()).toMatchObject({ tasks: [], planLedger: null })
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })

  it.each([
    { name: "noncanonical order", node: 0, check: { ...scoutLocationCheck, locations: ["dublin", "cork"] } },
    { name: "unnormalized location", node: 0, check: { ...scoutLocationCheck, locations: ["Dublin"] } },
    { name: "duplicate location", node: 0, check: { ...scoutLocationCheck, locations: ["dublin", "dublin"] } },
    { name: "sparse locations", node: 0, check: { ...scoutLocationCheck, locations: new Array<string>(1) } },
    { name: "over-limit locations", node: 0, check: { ...scoutLocationCheck, locations: ["界".repeat(43)] } },
    { name: "private extra fields", node: 0, check: { ...scoutLocationCheck, internalEvidence: "private" } },
    { name: "location on an Analyst", node: 1, check: scoutLocationCheck },
  ])("rejects a v2 plan with $name on all three read surfaces", async ({ node, check }) => {
    const replacement = locationPlanItem(2, 6)
    replacement.content.nodes[node]!.verification.criteria = [{ id: "candidate-location", check }]
    expect(refreshLocationPlanItem(replacement).content).toBeNull()
    expect(publicLocationPlanDelta(replacement, 10).payload).toHaveProperty("item.content", "[REDACTED]")

    mocks.graphFindFirst.mockResolvedValueOnce(replacement)
    const ids = [locationPlanScope.taskId, ...replacement.content.nodes.map(item => item.taskId)]
    const query = new URLSearchParams({ graphItemId: locationPlanScope.id, graphTurnId: locationPlanScope.turnId,
      rootTaskId: locationPlanScope.taskId, graphRevision: "6" })
    for (const id of ids) query.append("taskId", id)
    const { GET } = await import("./route")
    const response = await GET(request(`?${query}`) as never, params)
    expect(await response.json()).toMatchObject({ tasks: [], planLedger: null })
    expect(mocks.taskFindMany).not.toHaveBeenCalled()
  })

  it("adds only the current identified failed-branch display projection", async () => {
    const graph = { schemaVersion: "agent-harness.v2.task-graph", nodes: [
      { key: "fresh-scout", templateId: "scout", goal: "Find roles", successCriteria: ["Find evidence"], dependsOn: [], depth: 1, taskId: "fresh_scout_task",
        verificationDisposition: "typed", verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v2", role: "scout",
          criteria: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["cork", "dublin"] } }] } },
      { key: "fresh-analyst", templateId: "analyst", goal: "Review roles", successCriteria: ["Review evidence"], dependsOn: ["fresh-scout"], depth: 2, taskId: "fresh_analyst_task",
        verificationDisposition: "typed", verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v2", role: "analyst",
          criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }] } },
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


  const maxPinnedGoal = "R".repeat(2_000)
  const outcomes = ["current owned material", "foreign owner", "material drift"] as const
  const labelProjectionCases = [
    ...outcomes.map(outcome => ({ goalKind: "short pinned goal", rootGoal: "Review verified roles", outcome })),
    ...outcomes.map(outcome => ({ goalKind: "maximum pinned goal", rootGoal: maxPinnedGoal, outcome })),
  ] as const
  it.each(labelProjectionCases)(
    "projects pinned Objective labels only for $goalKind with $outcome", async ({ rootGoal, outcome }) => {
      const pinned = pinnedLocationReplan()
      const graph = { ...pinned, content: { ...pinned.content, rootSuccessCriteria: [rootGoal, "Private Root criterion"] } }
      const source = { sessionId: graph.sessionId, sourceTurnId: graph.turnId, rootTaskId: graph.taskId,
        graphItemId: graph.id, graphRevision: graph.revision }
      const userId = "user_1"
      const scope = { sessionId: graph.sessionId, turnId: graph.turnId, rootTaskId: graph.taskId }
      const finalItemId = "final_objective", terminalEventId = "turn:turn_1:event:turn-completed"
      const finalContent = { text: "Two verified matches" }
      const rowTimes = { createdAt: new Date(0), updatedAt: new Date(0) }
      const evidence = graph.content.nodes.map(node => ({
        id: node.taskId, attemptCount: 1, role: node.templateId,
        taskType: node.templateId === "scout" ? "job_discovery" : "job_analysis", status: "completed", failureReason: null,
        result: { status: "completed", private: "PRIVATE_CHILD_PROOF" },
        allowedActions: ["jobs.get"], expectedOutputSchema: { role: node.templateId },
      }))
      const children = evidence.map(task => ({
        ...task, ...scope, parentTaskId: graph.taskId, path: "/root/" + task.id, goal: "Complete verified research", confidence: null, ...rowTimes,
      }))
      const root = { ...scope, ...rowTimes, id: graph.taskId, parentTaskId: null, role: "orchestrator", taskType: "root",
        status: "completed", path: "/root", goal: "Find and assess verified matches", confidence: null, failureReason: null,
        result: { status: "completed", finalItemId, private: "PRIVATE_ROOT_PROOF" } }
      const jobLabels = [
        { jobId: "job_1", role: "Systems Engineer", company: "Aster Labs", location: "Dublin" },
        { jobId: "job_2", role: "Data Analyst", company: "Beacon Labs", location: "Cork" },
      ]
      const jobs = jobLabels.map(({ jobId, ...label }) => ({
        id: jobId, ...label, url: "https://jobs.example.invalid/PRIVATE_URL", source: "manual",
        salary: null, description: "PRIVATE_JOB_SOURCE", keywords: null,
      }))
      const analyst = graph.content.nodes.find(node => node.key === "confirmed-analyst")!
      const candidates = jobs.map((job, index) => ({
        jobId: job.id, score: 9 - index, materialDigest: hashContent(job),
        analyst: { nodeKey: analyst.key, taskId: analyst.taskId, attemptCount: 1, proofDigest: "f".repeat(64) },
      }))
      const bytes = JSON.stringify(graph.content)
      const graphDigest = hashContent({ snapshot: graph.content, evidence }).slice(7)
      mocks.graphFindFirst.mockResolvedValueOnce(graph)
      mocks.taskFindMany.mockResolvedValueOnce([root, ...children])
      mocks.objectiveTx.$queryRaw.mockImplementationOnce(async (_sql, ...values) => {
        expect(mocks.tenantContext.userId).toBe(userId)
        expect(values).toEqual(expect.arrayContaining([userId, graph.sessionId, graph.turnId, graph.taskId, graph.id, graph.revision]))
        return [{ terminalEventId, finalItemId, finalContent, graphContent: graph.content, payload: {
          schemaVersion: OBJECTIVE_VERIFIED_SHORTLIST_SCHEMA,
          authority: { userId, source, terminalEventId, finalItemId, finalEvidenceDigest: hashContent(finalContent).slice(7), graphDigest },
          candidates,
        } }]
      })
      mocks.objectiveTx.subAgentTask.findMany.mockResolvedValueOnce(children)
      mocks.objectiveTx.job.findMany.mockResolvedValueOnce(outcome === "material drift"
        ? [jobs[0], { ...jobs[1], location: "Galway" }] : [...jobs].reverse())
      if (outcome === "foreign owner") {
        mocks.requireAuth.mockResolvedValueOnce({ userId: "user_other" })
        mocks.sessionFindFirst.mockResolvedValueOnce(null)
      }

      const query = new URLSearchParams({ graphItemId: graph.id, graphTurnId: graph.turnId, rootTaskId: graph.taskId,
        graphRevision: String(graph.revision), verificationSummaryVersion: "2" })
      for (const task of [root, ...children]) query.append("taskId", task.id)
      const { GET } = await import("./route")
      const response = await GET(request("?" + query) as never, params)
      const body = await response.json()

      expect(response.status).toBe(outcome === "foreign owner" ? 404 : 200)
      if (outcome === "foreign owner") {
        expect(mocks.sessionFindFirst).toHaveBeenCalledWith({ where: { id: graph.sessionId, userId: "user_other" }, select: { id: true } })
        expect(mocks.objectiveTx.$queryRaw).not.toHaveBeenCalled()
        expect(mocks.objectiveTx.job.findMany).not.toHaveBeenCalled()
      } else {
        expect(body.planLedger).toMatchObject({ identity: { sessionId: graph.sessionId, turnId: graph.turnId,
          rootTaskId: graph.taskId, graphItemId: graph.id, revision: graph.revision }, projection: { revision: graph.revision } })
        expect(mocks.objectiveTx.job.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          where: { userId, id: { in: ["job_1", "job_2"] } },
        }))
      }
      if (outcome === "current owned material") {
        expect(body.discoveryShortlist).toEqual({
          identity: { sessionId: graph.sessionId, turnId: graph.turnId, rootTaskId: graph.taskId, graphItemId: graph.id, revision: graph.revision },
          result: { schemaVersion: 1, status: "completed", failures: [], items: [
            { jobId: "job_1", score: 9, evidenceIds: ["read:job:job_1"] },
            { jobId: "job_2", score: 8, evidenceIds: ["read:job:job_2"] },
          ] },
          jobLabels,
        })
      } else {
        expect(body.discoveryShortlist).toBeUndefined()
      }
      const serialized = JSON.stringify(body)
      for (const privateValue of ["rootSuccessCriteria", "Private Root goal", "PRIVATE_ROOT_PROOF", "PRIVATE_CHILD_PROOF",
        "PRIVATE_JOB_SOURCE", "PRIVATE_URL", "materialDigest", "proofDigest", graphDigest, rootGoal]) expect(serialized).not.toContain(privateValue)
      expect(JSON.stringify(graph.content)).toBe(bytes)
      expect(hashContent({ snapshot: graph.content, evidence }).slice(7)).toBe(graphDigest)
    },
  )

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
