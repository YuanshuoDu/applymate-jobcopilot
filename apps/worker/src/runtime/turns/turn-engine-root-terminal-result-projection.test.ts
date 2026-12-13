import { beforeEach, describe, expect, it, vi } from "vitest"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, parseTaskGraphSnapshot, taskGraphState } from "../subagents/task-graph-snapshot.js"
import { NESTED_SCOUT_PROFILE_MARKER } from "../subagents/nested-scout-profile.js"
import type { LoadedGraph } from "../subagents/task-graph-pg-state.js"
import { loadTaskGraph } from "../subagents/task-graph-pg-state.js"
import { readRootAllTerminalResultProjection, ROOT_TERMINAL_RESULT_PROJECTION_SCHEMA } from "./turn-engine-root-terminal-result-projection.js"

const graphMock = vi.hoisted(() => vi.fn())
const nativeReceiptsMock = vi.hoisted(() => vi.fn())
vi.mock("../subagents/task-graph-pg-state.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../subagents/task-graph-pg-state.js")>()
  return { ...actual, loadTaskGraph: graphMock }
})
vi.mock("../subagents/native-verification-pg-terminal-receipt.js", () => ({ readNativeVerificationTerminalReceipts: nativeReceiptsMock }))

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const success = { schemaVersion: ROLE_RESULT_SCHEMA, role: "writer", status: "completed",
  artifactRef: { artifactId: "artifact-1", version: 1, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` } }
function fixture(status = "completed", result: unknown = { status: "completed", stepCount: 1, toolCallCount: 0,
  finalItemId: null, finalText: "private prose must not be copied", structuredResult: success }): LoadedGraph {
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{ key: "writer-1", templateId: "writer",
    goal: "draft", successCriteria: ["return draft"], dependsOn: [], depth: 1, taskId: "child-1", verificationDisposition: "legacy_unverified" }] })
  const row = { id: "child-1", status, role: "writer", taskType: "cover_letter_draft", expectedOutputSchema: {}, allowedActions: [],
    contextIsEmpty: true, attemptCount: 1, failureReason: status === "failed" ? "private raw failure" : null, result }
  return { rootTaskId: scope.rootTaskId, item: { id: "graph-1", revision: 1, content: snapshot, createdAt: new Date(0) },
    snapshot, state: taskGraphState(snapshot, 1, new Map([[row.id, { status: status as never, failureReason: row.failureReason }]]), []),
    tasks: new Map([[row.id, row as never]]) }
}
function nestedScoutFixture(): LoadedGraph {
  const result = { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [], evidence: [], summary: "bounded" }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{ key: "scout-1", templateId: "scout",
    goal: "bounded nested Scout", successCriteria: ["return typed results"], dependsOn: [], depth: 1,
    taskId: "child-1", verificationDisposition: "legacy_unverified" }] })
  const row = { id: "child-1", status: "completed", role: "scout", taskType: "job_discovery",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
    allowedActions: ["wait_subagents", "scout.delegate", "scout.results"], context: { nestedScoutProfile: NESTED_SCOUT_PROFILE_MARKER },
    attemptCount: 1, failureReason: null, result: { status: "completed", stepCount: 1, toolCallCount: 0,
      finalItemId: null, finalText: "private prose", structuredResult: result } }
  return { rootTaskId: scope.rootTaskId, item: { id: "graph-1", revision: 1, content: snapshot, createdAt: new Date(0) },
    snapshot, state: taskGraphState(snapshot, 1, new Map([[row.id, { status: "completed", failureReason: null }]]), []),
    tasks: new Map([[row.id, row as never]]) }
}
function rows(status = "completed") {
  return [
    { id: "root-1", parentTaskId: null, rootTaskId: "root-1", sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "running" },
    { id: "child-1", parentTaskId: "root-1", rootTaskId: "root-1", sessionId: "session-1", turnId: "turn-1", userId: "user-1", status },
  ]
}
function client(familyRows: readonly unknown[]) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: familyRows }))
  return { query }
}

beforeEach(() => { graphMock.mockReset(); nativeReceiptsMock.mockReset().mockResolvedValue([]) })

describe("Root all-terminal result projection", () => {
  it("returns only the existing bounded role projection for an exact terminal graph", async () => {
    graphMock.mockResolvedValue(fixture())
    const db = client(rows())
    const result = await readRootAllTerminalResultProjection(db as never, { scope, expectedDescendantCount: 1 })
    expect(result).toMatchObject({ schemaVersion: ROOT_TERMINAL_RESULT_PROJECTION_SCHEMA, graphRevision: 1,
      nodes: [{ slot: 0, key: "writer-1", status: "completed", result: { availability: "available", role: "writer" } }] })
    expect(JSON.stringify(result)).not.toContain("private prose")
    expect(JSON.stringify(result)).not.toContain("private raw failure")
    expect(db.query.mock.calls[0]?.[0]).toContain('task."sessionId" = $1 AND task."turnId" = $2')
  })

  it("projects failed children using only a fixed safe code and status", async () => {
    graphMock.mockResolvedValue(fixture("failed", { status: "failed", stepCount: 1, toolCallCount: 0,
      finalItemId: null, finalText: "private raw failure", structuredResult: null }))
    const result = await readRootAllTerminalResultProjection(client(rows("failed")) as never, { scope, expectedDescendantCount: 1 })
    expect(result.nodes[0]).toEqual({ slot: 0, key: "writer-1", status: "failed", failureCode: "child_failed" })
    expect(JSON.stringify(result)).not.toContain("private raw failure")
  })

  it("rejects an active nested descendant and graph-out direct child", async () => {
    graphMock.mockResolvedValue(fixture())
    const activeNested = [...rows(), { id: "nested-1", parentTaskId: "child-1", rootTaskId: "root-1",
      sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "running" }]
    await expect(readRootAllTerminalResultProjection(client(activeNested) as never, { scope, expectedDescendantCount: 2 }))
      .rejects.toThrow("root_budget_terminal_result_unavailable")
    const extra = [...rows(), { id: "extra-1", parentTaskId: "root-1", rootTaskId: "root-1",
      sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "completed" }]
    nativeReceiptsMock.mockRejectedValue(new Error("root_terminal_native_control_unavailable"))
    await expect(readRootAllTerminalResultProjection(client(extra) as never, { scope, expectedDescendantCount: 2 }))
      .rejects.toThrow("root_budget_terminal_result_unavailable")
  })

  it("includes only the exact receipt-bound native control projection", async () => {
    graphMock.mockResolvedValue(fixture())
    nativeReceiptsMock.mockResolvedValue([{ taskId: "auditor-1", status: "completed", disposition: "passed",
      requestReceiptDigest: "c".repeat(64), evidencePacketDigest: "d".repeat(64), reportDigest: "e".repeat(64) }])
    const family = [...rows(), { id: "auditor-1", parentTaskId: "root-1", rootTaskId: "root-1",
      sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "completed" }]
    const result = await readRootAllTerminalResultProjection(client(family) as never, { scope, expectedDescendantCount: 2 })
    expect(result.nativeControls).toEqual([{ taskId: "auditor-1", status: "completed", disposition: "passed",
      requestReceiptDigest: "c".repeat(64), evidencePacketDigest: "d".repeat(64), reportDigest: "e".repeat(64) }])
    expect(JSON.stringify(result)).not.toContain("private prose")
    const unexpectedAuditorChild = [...family, { id: "auditor-grandchild", parentTaskId: "auditor-1", rootTaskId: "root-1",
      sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "completed" }]
    await expect(readRootAllTerminalResultProjection(client(unexpectedAuditorChild) as never, { scope, expectedDescendantCount: 3 }))
      .rejects.toThrow("root_budget_terminal_result_unavailable")
  })

  it("keeps a legal nested Scout subtree inside its direct graph node", async () => {
    graphMock.mockResolvedValue(nestedScoutFixture())
    const family = [...rows(), { id: "nested-scout-1", parentTaskId: "child-1", rootTaskId: "root-1",
      sessionId: "session-1", turnId: "turn-1", userId: "user-1", status: "completed", role: "scout", taskType: "job_discovery",
      expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
      allowedActions: ["jobs.discover", "tool_results.read"],
      context: { nestedScoutSourceSlice: ["greenhouse"], nestedScoutQueryScope: [{ source: "greenhouse" }] } }]
    const db = client(family)
    const result = await readRootAllTerminalResultProjection(db as never, { scope, expectedDescendantCount: 2 })
    expect(result.nodes).toHaveLength(1)
    expect(result.nativeControls).toBeUndefined()
    expect(nativeReceiptsMock).toHaveBeenCalledWith(db, scope, ["child-1"], ["child-1"], ["root-1", "child-1", "nested-scout-1"])
  })

  it("rejects missing family rows, non-root ancestry, and completed results without a safe projection", async () => {
    graphMock.mockResolvedValue(fixture())
    await expect(readRootAllTerminalResultProjection(client(rows()) as never, { scope, expectedDescendantCount: 2 }))
      .rejects.toThrow("root_budget_terminal_result_unavailable")
    await expect(readRootAllTerminalResultProjection(client([{ ...rows()[0], parentTaskId: "orphan" }, rows()[1]]) as never,
      { scope, expectedDescendantCount: 1 })).rejects.toThrow("root_budget_terminal_result_unavailable")
    graphMock.mockResolvedValue(fixture("completed", { status: "completed", stepCount: 0, toolCallCount: 0,
      finalItemId: null, finalText: "", structuredResult: { malformed: true } }))
    await expect(readRootAllTerminalResultProjection(client(rows()) as never, { scope, expectedDescendantCount: 1 }))
      .rejects.toThrow("root_budget_terminal_result_unavailable")
  })
})
