import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { hashArtifactContent } from "./subagents/artifact-adapters.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA } from "./subagents/task-graph-command-port.js"
import { readSelectedJobReviewedArtifactWithClient } from "./selected-job-reviewed-artifact-read.js"

const mocks = vi.hoisted(() => ({
  loadTaskGraph: vi.fn(), currentTaskGraph: vi.fn(), readHead: vi.fn(), readReview: vi.fn(), readSource: vi.fn(),
}))
vi.mock("./subagents/task-graph-pg-state.js", () => ({ loadTaskGraph: mocks.loadTaskGraph }))
vi.mock("./subagents/task-graph-pg-current-node.js", () => ({ currentTaskGraph: mocks.currentTaskGraph }))
vi.mock("../db/agent-artifact-repo.js", () => ({
  findCurrentDraftHeadWithClient: mocks.readHead, findReviewReceiptWithClient: mocks.readReview,
}))
vi.mock("./subagents/selected-job-artifact-context.js", () => ({ readSelectedJobSourceDigestWithClient: mocks.readSource }))

type Row = Record<string, unknown>
type Client = Parameters<typeof readSelectedJobReviewedArtifactWithClient>[0]
type SnapshotNode = Readonly<{ key: string; taskId: string; templateId: string; dependsOn: readonly string[] }>
type ProjectedNode = SnapshotNode & { status: string; resultProjection: Row }

const scope = { userId: "user-1", sessionId: "session-1", jobId: "job-1", sourceTurnId: "source-turn-1" }
const turnInput = {
  goal: "Prepare this selected job",
  content: [{ type: "text", text: "Prepare this job" }],
  clientMessageId: "message-1",
  selectedJobPreparation: { jobId: scope.jobId },
}
const sourceDigest = "sha256:" + "a".repeat(64)
const changedSourceDigest = "sha256:" + "c".repeat(64)
const content = "A reviewed cover letter for this role."
const privatePlaceholder = "[Private selected-job response withheld]"
const reference = { artifactId: "draft-1", version: 2, contentHash: hashArtifactContent(content), sourceDigest }
const reviewHash = "sha256:" + "b".repeat(64)
const writerTaskId = "writer-task-1"
const reviewerTaskId = "reviewer-task-1"
const writerToolCallId = "writer-call-1"
const reviewerToolCallId = "review-call-1"
const snapshotNodes = [
  { key: "writer", taskId: writerTaskId, templateId: "cover_letter_writer", dependsOn: [] },
  { key: "reviewer", taskId: reviewerTaskId, templateId: "cover_letter_reviewer", dependsOn: ["writer"] },
]

function sourceTurn(overrides: Row = {}): Row {
  return {
    sourceTurnId: scope.sourceTurnId, sessionId: scope.sessionId, userId: scope.userId, input: turnInput,
    rootTaskId: "root-1", turnStatus: "completed", turnSource: "user", executionMode: "canonical_task_graph",
    rootStatus: "completed", rootRole: "orchestrator", rootTaskType: "root", rootDepth: 0,
    ...overrides,
  }
}

function immutableVersion(overrides: Row = {}): Row {
  return { content, contentHash: reference.contentHash, sourceDigest, taskId: writerTaskId, toolCallId: writerToolCallId, ...overrides }
}

function passedReview(overrides: Row = {}): Row {
  return {
    userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId, ...reference,
    currentSourceDigest: sourceDigest, status: "passed", taskId: reviewerTaskId, toolCallId: reviewerToolCallId, reviewHash,
    ...overrides,
  }
}

function projection(role: "writer" | "reviewer", extra: Row = {}) {
  return {
    schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "available",
    role, status: "completed", artifactRef: reference, ...extra,
  }
}

function graphNodes() {
  return [
    { ...snapshotNodes[0]!, status: "completed", resultProjection: projection("writer") },
    { ...snapshotNodes[1]!, status: "completed", resultProjection: projection("reviewer", { reviewStatus: "passed", reviewHash }) },
  ]
}

function graph(nodes: readonly ProjectedNode[] = graphNodes(), snapshot: readonly SnapshotNode[] = snapshotNodes) {
  mocks.loadTaskGraph.mockResolvedValue({ item: { id: "task-graph:root-1", revision: 7 }, snapshot: { nodes: snapshot }, state: {} })
  mocks.currentTaskGraph.mockReturnValue({ revision: 7, nodes })
}

type Receipt = Readonly<{ items: readonly Row[]; events: readonly Row[] }>

function toolReceipt(taskId: string, toolCallId: string, toolName: string, args: Row, overrides: {
  call?: Row; result?: Row; resultItem?: Row; event?: Row; eventRow?: Row
} = {}): Receipt {
  const callId = toolCallId + "-item"
  const stepId = toolCallId + "-step"
  return {
    items: [
      { id: callId, stepId, type: "tool_call", status: "completed", revision: 1,
        content: { errorCode: null, input: args, status: "completed", toolCallId, toolName, toolVersion: "1", ...overrides.call } },
      { id: toolCallId + "-result", stepId, type: "tool_result", status: "completed", revision: 1,
        content: { toolCallId, output: { artifactRef: reference }, errorCode: null, ...overrides.result }, ...overrides.resultItem },
    ],
    events: [{
      id: toolCallId + "-event", sessionId: scope.sessionId, turnId: scope.sourceTurnId, taskId, actor: "subagent",
      itemId: callId, type: "tool_call.completed", correlationId: toolCallId,
      payload: { errorCode: null, status: "completed", taskId, toolCallId, toolName, ...overrides.event }, ...overrides.eventRow,
    }],
  }
}

function reviewerReceipt(overrides: Parameters<typeof toolReceipt>[4] = {}) {
  return toolReceipt(reviewerTaskId, reviewerToolCallId, "artifact.review", {
    artifactRef: reference, decision: "passed", findings: [{
      id: privatePlaceholder, code: privatePlaceholder, severity: "info", message: privatePlaceholder,
      artifactHash: reference.contentHash, evidence: [{ artifactHash: reference.contentHash, path: "$.text", summary: privatePlaceholder }],
    }],
  }, overrides)
}

function readerClient({
  turns = [sourceTurn()], versions = [immutableVersion()],
  writer = toolReceipt(writerTaskId, writerToolCallId, "cover_letter.draft", { baseArtifactId: "base-1", baseHash: changedSourceDigest }),
  reviewer = reviewerReceipt(),
}: { turns?: Row[]; versions?: Row[]; writer?: Receipt; reviewer?: Receipt } = {}) {
  const query = vi.fn(async (sql: string, params: readonly unknown[]) => {
    if (sql.includes('FROM "agent_turns" AS turn')) return { rows: turns }
    if (sql.includes('FROM "agent_artifact_version"')) return { rows: versions }
    const proof = params[2] === writerTaskId && params[3] === writerToolCallId ? writer
      : params[2] === reviewerTaskId && params[3] === reviewerToolCallId ? reviewer : null
    if (proof && sql.includes('FROM "agent_items"')) return { rows: proof.items }
    if (proof && sql.includes('FROM "agent_events"')) return { rows: proof.events }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as Client, query }
}

beforeEach(() => {
  vi.resetAllMocks()
  graph()
  mocks.readSource.mockResolvedValue(sourceDigest)
  mocks.readHead.mockResolvedValue(reference)
  mocks.readReview.mockResolvedValue(passedReview())
})

describe("readSelectedJobReviewedArtifactWithClient", () => {
  it("returns the exact current reviewed version from a completed owned selected-job Turn", async () => {
    const { client, query } = readerClient()
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toEqual({
      sourceTurnId: scope.sourceTurnId, rootTaskId: "root-1", graphRevision: 7, jobId: scope.jobId,
      writerTaskId, reviewerTaskId, reviewerToolCallId, reviewHash, ...reference, content,
    })
    expect(mocks.loadTaskGraph).toHaveBeenCalledWith(client, {
      userId: scope.userId, sessionId: scope.sessionId, turnId: scope.sourceTurnId, rootTaskId: "root-1", parentTaskId: "root-1",
    }, false, { explicitTurnRouting: true })
    expect(mocks.readSource).toHaveBeenCalledTimes(2)
    expect(mocks.readSource).toHaveBeenNthCalledWith(1, client, scope.userId, scope.jobId)
    expect(mocks.readSource).toHaveBeenNthCalledWith(2, client, scope.userId, scope.jobId)
    expect(mocks.readReview).toHaveBeenCalledWith(client, {
      userId: scope.userId, sessionId: scope.sessionId, jobId: scope.jobId, ...reference, currentSourceDigest: sourceDigest,
      status: "passed", taskId: reviewerTaskId, reviewHash,
    })
    const turnQuery = query.mock.calls[0]
    expect(turnQuery?.[0]).toContain('turn."userId" = $3 AND session."userId" = $3')
    expect(turnQuery?.[1]).toEqual([scope.sourceTurnId, scope.sessionId, scope.userId])
    const versionQuery = query.mock.calls.find(([sql]) => sql.includes('FROM "agent_artifact_version"'))
    expect(versionQuery?.[0]).toContain('AND "taskId"=$8')
    expect(versionQuery?.[1]).toEqual([
      scope.userId, scope.sessionId, scope.jobId, reference.artifactId, reference.version, reference.contentHash, sourceDigest, writerTaskId,
    ])
  })

  it("accepts the exact historical Objective-shaped selected-job input when pinned canonical", async () => {
    const { client } = readerClient({ turns: [sourceTurn({ input: { ...turnInput, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } })] })
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toMatchObject({ sourceTurnId: scope.sourceTurnId, jobId: scope.jobId })
  })

  it.each([
    ["a different intent", { ...turnInput, intent: { kind: "interactive_discovery_shortlist", version: 1 } }],
    ["an unknown Objective version", { ...turnInput, intent: { ...OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, version: 2 } }],
    ["unexpected fields in historical Objective input", { ...turnInput, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, extra: true }],
    ["unexpected fields in selected-job input", { ...turnInput, extra: true }],
    ["a malformed selected-job marker", { ...turnInput, selectedJobPreparation: { jobId: scope.jobId, extra: true } }],
    ["a foreign selected job", { ...turnInput, selectedJobPreparation: { jobId: "other-job" } }],
    ["missing selected job", { goal: "Prepare", content: [], clientMessageId: "message-1" }],
  ])("rejects %s before reading the graph", async (_name, input) => {
    const { client } = readerClient({ turns: [sourceTurn({ input })] })
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toBeNull()
    expect(mocks.loadTaskGraph).not.toHaveBeenCalled()
  })

  it.each([
    ["missing source Turn", []],
    ["ambiguous source Turn", [sourceTurn(), sourceTurn()]],
    ["an unpinned historical source", [sourceTurn({ executionMode: null })]],
    ["a legacy source", [sourceTurn({ executionMode: "legacy_pipeline_adapter" })]],
    ["an automation source", [sourceTurn({ turnSource: "automation" })]],
    ["a foreign owner", [sourceTurn({ userId: "other-owner" })]],
    ["a foreign Session", [sourceTurn({ sessionId: "other-session" })]],
    ["a different source Turn", [sourceTurn({ sourceTurnId: "other-turn" })]],
    ["an incomplete Turn", [sourceTurn({ turnStatus: "in_progress" })]],
    ["a failed Root", [sourceTurn({ rootStatus: "failed" })]],
    ["a non-Root task", [sourceTurn({ rootDepth: 1 })]],
  ] as const)("fails closed for %s", async (_name, turns) => {
    const { client } = readerClient({ turns: [...turns] })
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toBeNull()
    expect(mocks.loadTaskGraph).not.toHaveBeenCalled()
  })

  it.each([
    ["review not passed", graphNodes().map(node => node.key === "reviewer" ? { ...node, resultProjection: projection("reviewer", { reviewStatus: "needs_revision", reviewHash }) } : node), snapshotNodes],
    ["reviewer no longer completed", graphNodes().map(node => node.key === "reviewer" ? { ...node, status: "failed" } : node), snapshotNodes],
    ["reviewer dependency changed", graphNodes(), [snapshotNodes[0]!, { ...snapshotNodes[1]!, dependsOn: [] }]],
  ] as const)("rejects %s graph evidence", async (_name, nodes, snapshot) => {
    graph(nodes, snapshot)
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readReview).not.toHaveBeenCalled()
  })

  it("rejects ambiguous reviews of the same Writer even when one matches the current draft", async () => {
    const secondReview = { ...snapshotNodes[1]!, key: "reviewer-2", taskId: "reviewer-task-2" }
    graph([...graphNodes(), { ...secondReview, status: "completed", resultProjection: projection("reviewer", {
      artifactRef: { ...reference, version: 1 }, reviewStatus: "passed", reviewHash,
    }) }], [...snapshotNodes, secondReview])
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readReview).not.toHaveBeenCalled()
  })

  it("does not fall back to a previously passed version when the successor Writer is unreviewed", async () => {
    const successor = { ...snapshotNodes[0]!, key: "writer-2", taskId: "writer-task-2" }
    graph([...graphNodes(), { ...successor, status: "completed", resultProjection: projection("writer", {
      artifactRef: { ...reference, version: 3 },
    }) }], [...snapshotNodes, successor])
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readReview).not.toHaveBeenCalled()
  })

  it.each([
    ["missing review receipt", null],
    ["a foreign review receipt", passedReview({ userId: "other-user" })],
    ["a different reviewed hash", passedReview({ reviewHash: changedSourceDigest })],
    ["a different reviewed version", passedReview({ version: 1 })],
    ["an empty reviewer tool call ID", passedReview({ toolCallId: " " })],
  ])("rejects %s even with a passed graph projection", async (_name, receipt) => {
    mocks.readReview.mockResolvedValue(receipt)
    const { client, query } = readerClient()
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toBeNull()
    expect(query).toHaveBeenCalledTimes(1)
  })

  const exactReviewer = reviewerReceipt()
  it.each([
    ["duplicate reviewer tool items", { ...exactReviewer, items: [...exactReviewer.items, ...exactReviewer.items] }],
    ["missing reviewer tool event", { ...exactReviewer, events: [] }],
    ["duplicate reviewer tool events", { ...exactReviewer, events: [...exactReviewer.events, ...exactReviewer.events] }],
    ["foreign reviewer task event", reviewerReceipt({ eventRow: { taskId: "other-task" } })],
    ["wrong reviewer event actor", reviewerReceipt({ eventRow: { actor: "orchestrator" } })],
    ["failed reviewer event", reviewerReceipt({ event: { status: "failed" } })],
    ["incomplete reviewer result item", reviewerReceipt({ resultItem: { status: "streaming" } })],
    ["reviewer tool result for another version", reviewerReceipt({ result: { output: { artifactRef: { ...reference, version: 1 } } } })],
  ] as const)("rejects %s", async (_name, reviewer) => {
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient({ reviewer }).client, scope)).resolves.toBeNull()
  })

  it("rejects a missing immutable Writer tool receipt", async () => {
    const { client } = readerClient({ writer: { items: [], events: [] } })
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toBeNull()
  })

  it("rejects current-source drift both before and after the proof reads", async () => {
    mocks.readSource.mockResolvedValueOnce(changedSourceDigest)
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readHead).not.toHaveBeenCalled()
    mocks.readSource.mockResolvedValueOnce(sourceDigest).mockResolvedValueOnce(changedSourceDigest)
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readReview).toHaveBeenCalledTimes(1)
  })

  it("rejects a stale head before reading the immutable version", async () => {
    mocks.readHead.mockResolvedValueOnce({ ...reference, version: 1 })
    await expect(readSelectedJobReviewedArtifactWithClient(readerClient().client, scope)).resolves.toBeNull()
    expect(mocks.readReview).not.toHaveBeenCalled()
  })

  it.each([
    ["missing immutable version", []],
    ["ambiguous immutable version", [immutableVersion(), immutableVersion()]],
    ["changed artifact content under the original stored hash", [immutableVersion({ content: "Changed after review" })]],
    ["artifact created by a different Writer task", [immutableVersion({ taskId: "other-writer" })]],
  ] as const)("rejects %s before reading the tool receipts", async (_name, versions) => {
    const { client, query } = readerClient({ versions: [...versions] })
    await expect(readSelectedJobReviewedArtifactWithClient(client, scope)).resolves.toBeNull()
    expect(query).toHaveBeenCalledTimes(2)
  })
})
