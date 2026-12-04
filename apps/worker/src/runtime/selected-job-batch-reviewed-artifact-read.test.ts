import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"

const mocks = vi.hoisted(() => ({ graph: vi.fn(), current: vi.fn(), digest: vi.fn(), head: vi.fn(), review: vi.fn(), receipt: vi.fn() }))
vi.mock("./subagents/task-graph-pg-state.js", () => ({ loadTaskGraph: mocks.graph }))
vi.mock("./subagents/task-graph-pg-current-node.js", () => ({ currentTaskGraph: mocks.current }))
vi.mock("./subagents/selected-job-artifact-context.js", () => ({ readSelectedJobSourceDigestWithClient: mocks.digest }))
vi.mock("../db/agent-artifact-repo.js", () => ({ findCurrentDraftHeadWithClient: mocks.head, findReviewReceiptWithClient: mocks.review }))
vi.mock("./selected-job-batch-reviewed-tool-receipt.js", () => ({ readSelectedJobBatchToolReceipt: mocks.receipt }))

import { hashArtifactContent } from "./subagents/artifact-adapters.js"
import { taskGraphItemId } from "./subagents/task-graph-snapshot.js"
import { readSelectedJobBatchReviewedArtifactWithClient } from "./selected-job-batch-reviewed-artifact-read.js"

const sourceDigest = `sha256:${"a".repeat(64)}`, reviewHash = `sha256:${"b".repeat(64)}`
const content1 = "First synthetic draft", content2 = "Revised synthetic draft"
const ref1 = { artifactId: "artifact-1", version: 1, contentHash: hashArtifactContent(content1), sourceDigest }
const ref2 = { ...ref1, version: 2, contentHash: hashArtifactContent(content2) }
const goal = "Prepare draft materials for the selected Jobs from the verified shortlist. Do not submit applications."
const scope = { userId: "user-1", sessionId: "session-1", sourceTurnId: "batch-turn", rootTaskId: "root-1",
  graphItemId: taskGraphItemId("root-1"), graphRevision: 3, slotId: "slot-1" as const }
const selection = { schemaVersion: "agent-harness.v2.verified-shortlist-selection.v1",
  source: { sessionId: scope.sessionId, sourceTurnId: "discovery-turn", rootTaskId: "discovery-root", graphItemId: "discovery-graph", graphRevision: 2 },
  selectedJobIds: ["job-1", "job-2"] }

function projection(role: "writer" | "reviewer", ref: typeof ref1, status = "passed") {
  return { schemaVersion: "agent-harness.v2.task-graph.result-projection", trust: "untrusted", availability: "available",
    role, status: "completed", artifactRef: ref, ...(role === "reviewer" ? { reviewStatus: status, reviewHash } : {}) }
}
function node(key: string, role: "writer" | "reviewer", slot: number, ref: typeof ref1, dependsOn: string[], status = "passed") {
  return { key, taskId: key, templateId: `cover_letter_${role}_slot_${slot}`, dependsOn, status: "completed",
    resultProjection: projection(role, ref, status) }
}
function context(_role: "writer" | "reviewer", jobId: string, dependency?: { key: string; taskId: string; role: "writer" | "reviewer"; ref: typeof ref1 }) {
  return { selectedJobPreparation: { jobId }, ...(dependency ? { taskGraphDependencyResults: {
    schemaVersion: "agent-harness.v2.task-graph.dependency-evidence", items: [{ dependencyKey: dependency.key,
      ...(dependency.role === "reviewer" ? { dependencyTaskId: dependency.taskId } : {}), role: dependency.role, taskStatus: "completed",
      result: projection(dependency.role, dependency.ref, dependency.role === "reviewer" ? "needs_revision" : "passed") }],
  } } : {}) }
}
function fixture(corrected = false) {
  const initialStatus = corrected ? "needs_revision" : "passed", currentRef = corrected ? ref2 : ref1
  const nodes = [node("writer-1", "writer", 1, ref1, []), node("reviewer-1", "reviewer", 1, ref1, ["writer-1"], initialStatus),
    node("writer-2", "writer", 2, ref1, []), node("reviewer-2", "reviewer", 2, ref1, ["writer-2"])]
  const contexts: Array<{ taskId: string; role: string; taskType: string; status: string; context: unknown }> = [
    { taskId: "writer-1", role: "writer", taskType: "cover_letter_draft", status: "completed", context: context("writer", "job-1") },
    { taskId: "reviewer-1", role: "reviewer", taskType: "cover_letter_review", status: "completed", context: context("reviewer", "job-1", { key: "writer-1", taskId: "writer-1", role: "writer", ref: ref1 }) },
  ]
  if (corrected) {
    nodes.push(node("writer-1b", "writer", 1, ref2, ["reviewer-1"]), node("reviewer-1b", "reviewer", 1, ref2, ["writer-1b"]))
    contexts.push({ taskId: "writer-1b", role: "writer", taskType: "cover_letter_draft", status: "completed", context: context("writer", "job-1", { key: "reviewer-1", taskId: "reviewer-1", role: "reviewer", ref: ref1 }) },
      { taskId: "reviewer-1b", role: "reviewer", taskType: "cover_letter_review", status: "completed", context: context("reviewer", "job-1", { key: "writer-1b", taskId: "writer-1b", role: "writer", ref: ref2 }) })
  }
  const row = { id: scope.sourceTurnId, sessionId: scope.sessionId, userId: scope.userId, rootTaskId: scope.rootTaskId,
    input: { clientMessageId: "message-1", goal, content: [{ type: "text", text: goal }],
      intent: { kind: "selected_job_batch_preparation", version: 1 }, verifiedShortlistSelection: selection } }
  const versions = [ { ...ref1, artifactType: "cover_letter", taskId: "writer-1", content: content1, previousHash: null, toolCallId: "write-call-1" },
    { ...ref2, artifactType: "cover_letter", taskId: "writer-1b", content: content2, previousHash: ref1.contentHash, toolCallId: "write-call-2" } ]
  mocks.graph.mockResolvedValue({ item: { id: scope.graphItemId, revision: scope.graphRevision, status: "streaming" }, snapshot: {}, state: {} })
  mocks.current.mockReturnValue({ revision: scope.graphRevision, nodes })
  mocks.digest.mockResolvedValue(sourceDigest)
  mocks.head.mockResolvedValue(currentRef)
  mocks.review.mockImplementation(async (_client, query) => ({ ...query, toolCallId: query.status === "passed" ? "review-call-2" : "review-call-1" }))
  mocks.receipt.mockResolvedValue(true)
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM "agent_turns"')) return { rows: [row] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: contexts.filter(item => (params[0] as string[]).includes(item.taskId)) }
    if (sql.includes('FROM "agent_artifact_version"')) return { rows: versions.filter(item => item.taskId === params[5] && item.version === params[4]) }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as Pick<PoolClient, "query">, query, row, nodes, contexts, versions }
}

beforeEach(() => vi.clearAllMocks())
describe("readSelectedJobBatchReviewedArtifactWithClient", () => {
  it.each([false, true])("re-reads the exact owned %s corrected selection without returning material", async corrected => {
    const state = fixture(corrected), result = await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)
    expect(result).toMatchObject({ ...scope, jobId: "job-1", writerTaskId: corrected ? "writer-1b" : "writer-1",
      reviewerTaskId: corrected ? "reviewer-1b" : "reviewer-1", ...(corrected ? ref2 : ref1) })
    expect(result).not.toHaveProperty("content")
    expect(mocks.receipt).toHaveBeenCalledTimes(corrected ? 4 : 2)
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)).toEqual(result)
  })

  it("refuses caller-supplied Job identity, a foreign owner, and stale graph or unknown slot", async () => {
    const state = fixture()
    const withJob = { ...scope, jobId: "job-2" }
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, withJob)).toBeNull()
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, { ...scope, userId: "other" })).toBeNull()
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, { ...scope, graphRevision: 4 })).toBeNull()
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, { ...scope, slotId: "slot-4" })).toBeNull()
  })

  it("accepts the public batch command ID boundary and rejects spaces or overlong values", async () => {
    const state = fixture()
    state.row.input.clientMessageId = `batch/${"x".repeat(122)}`
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)).not.toBeNull()
    state.row.input.clientMessageId += "x"
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)).toBeNull()
    state.row.input.clientMessageId = "batch / 1"
    expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)).toBeNull()
  })

  it.each(["wrong job", "wrong writer key", "wrong writer reference", "extra dependency", "source drift", "head drift", "missing tool receipt", "changed version", "changed prior reviewer"])(
    "denies %s evidence", async reason => {
      const state = fixture(true)
      if (reason === "wrong job") (state.contexts[0]!.context as { selectedJobPreparation: { jobId: string } }).selectedJobPreparation.jobId = "job-2"
      if (reason === "wrong writer key") (state.contexts[1]!.context as { taskGraphDependencyResults: { items: Array<{ dependencyKey: string }> } }).taskGraphDependencyResults.items[0]!.dependencyKey = "other"
      if (reason === "wrong writer reference") (state.contexts[1]!.context as { taskGraphDependencyResults: { items: Array<{ result: { artifactRef: typeof ref1 } }> } }).taskGraphDependencyResults.items[0]!.result.artifactRef = { ...ref1, artifactId: "other" }
      if (reason === "extra dependency") (state.contexts[1]!.context as { taskGraphDependencyResults: { items: unknown[] } }).taskGraphDependencyResults.items.push({ role: "analyst" })
      if (reason === "source drift") mocks.digest.mockResolvedValue(`sha256:${"c".repeat(64)}`)
      if (reason === "head drift") mocks.head.mockResolvedValue(ref1)
      if (reason === "missing tool receipt") mocks.receipt.mockResolvedValue(false)
      if (reason === "changed version") state.versions[1]!.previousHash = `sha256:${"c".repeat(64)}`
      if (reason === "changed prior reviewer") (state.contexts[2]!.context as { taskGraphDependencyResults: { items: Array<{ dependencyTaskId: string }> } }).taskGraphDependencyResults.items[0]!.dependencyTaskId = "other"
      expect(await readSelectedJobBatchReviewedArtifactWithClient(state.client, scope)).toBeNull()
    },
  )
})
