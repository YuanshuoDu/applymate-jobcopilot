import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PoolClient } from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { AgentArtifactDraftHead, AgentArtifactReviewReceiptScope } from "../db/agent-artifact-repo.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "./planning/task-graph-verification.js"
import { resolveProductionAgentFlags } from "./production-agent-flags.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA, type TaskGraphCurrentNode, type TaskGraphCurrentState, type TaskGraphReadScope } from "./subagents/task-graph-command-port.js"
import { parseTaskGraphSnapshot, taskGraphItemId, taskGraphState } from "./subagents/task-graph-snapshot.js"
import type { LoadedGraph } from "./subagents/task-graph-pg-state.js"
import type { ObjectiveTailorCandidateWitness } from "./subagents/objective-tailor-witness.js"
import type { readCurrentObjectiveTailorBinding } from "./subagents/objective-tailor-current-binding.js"
import type { selectedJobArtifactCompletionGateWithWitness } from "./selected-job-completion-gate.js"
import type { SelectedJobArtifactFinalizationGuard } from "./selected-job-finalization-guard.js"
import { classifyTurnFailure, TURN_MAX_ATTEMPTS } from "./turns/dlq.js"
import { TurnStateRefreshRetryError } from "./turns/turn-execution-question.js"
import type { ObjectiveTailorWaveCompletionWitness, ObjectiveTailorWaveCompletionResult } from "./canonical-objective-tailor-wave-completion.js"

const deps = vi.hoisted(() => ({
  lock: vi.fn(async (..._args: unknown[]) => ({})),
  load: vi.fn(async (..._args: unknown[]): Promise<LoadedGraph> => ({} as LoadedGraph)),
  graph: vi.fn((): TaskGraphCurrentState => ({ revision: 1, nodes: [] })),
  binding: vi.fn<typeof readCurrentObjectiveTailorBinding>(),
  candidateGate: vi.fn<typeof selectedJobArtifactCompletionGateWithWitness>(),
  finalize: vi.fn<SelectedJobArtifactFinalizationGuard>(),
  draft: vi.fn<(_client: PoolClient, _scope: unknown) => Promise<AgentArtifactDraftHead | null>>(),
  review: vi.fn(async (_client: PoolClient, scope: AgentArtifactReviewReceiptScope) => ({ ...scope, toolCallId: "review-call-1" })),
  digest: vi.fn<(_client: PoolClient, _userId: string, _jobId: string,
    _options?: { throwOnQueryFailure?: true }) => Promise<string | null>>(),
  wave: vi.fn(async (..._args: unknown[]): Promise<ObjectiveTailorWaveCompletionResult> => ({ status: "blocked", outcomes: [] })),
}))
vi.mock("./subagents/task-graph-pg-state.js", () => ({
  lockTaskGraphScope: deps.lock, loadTaskGraph: deps.load, currentTaskGraph: deps.graph,
}))
vi.mock("./subagents/objective-tailor-current-binding.js", () => ({ readCurrentObjectiveTailorBinding: deps.binding }))
vi.mock("./selected-job-completion-gate.js", async importOriginal => ({
  ...await importOriginal<typeof import("./selected-job-completion-gate.js")>(),
  selectedJobArtifactCompletionGateWithWitness: deps.candidateGate,
}))
vi.mock("./canonical-objective-tailor-wave-completion.js", () => ({ verifyCanonicalObjectiveTailorWaveCompletion: deps.wave }))
vi.mock("./selected-job-finalization-guard.js", () => ({ selectedJobArtifactFinalizationGuard: deps.finalize }))
vi.mock("../db/agent-artifact-repo.js", () => ({
  findCurrentDraftHeadWithClient: deps.draft, findReviewReceiptWithClient: deps.review,
}))
vi.mock("./subagents/selected-job-artifact-context.js", () => ({ readSelectedJobSourceDigestWithClient: deps.digest }))

import { createCanonicalObjectiveTailorRuntime } from "./objective-tailor-runtime.js"

const lease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 3 } as never
const root = { id: "root-1", attemptCount: 2 }
const readScope: TaskGraphReadScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  rootTaskId: "root-1", parentTaskId: "root-1", turnLeaseOwner: "worker-1", turnLeaseVersion: 3,
  parentLeaseOwner: "worker-1", parentAttemptCount: 2 }
const witness: ObjectiveTailorCandidateWitness = {
  schemaVersion: "agent-harness.v2.objective-tailor-candidate-witness.v1", candidateRef: `otc1_${"a".repeat(64)}`,
  sourceGraphRevision: 1, sourceGraphDigest: "b".repeat(64), sourceStatusDigest: "c".repeat(64), analystProofDigest: "d".repeat(64),
  candidate: { jobId: "job-1", score: 8, materialDigest: `sha256:${"e".repeat(64)}` }, sourceAnalystKeys: ["analyst"],
  writerNodeKey: `objective-tailor-writer-${"a".repeat(64)}`, reviewerNodeKey: `objective-tailor-reviewer-${"a".repeat(64)}`, admittedRevision: 2,
}
const bound = { status: "bound" as const, witness, writerTaskId: "writer-1", reviewerTaskId: "reviewer-1" }
const waveWitness = { graphRevision: 3, graphDigest: "a".repeat(64), marker: { schemaVersion: "agent-harness.v2.objective-tailor-graph.v1",
  sourceNodeCount: 2, slots: [] }, sourceGraphRevision: 1, sourceGraphDigest: "b".repeat(64), sourceStatusDigest: "c".repeat(64),
  outcomes: [] } as unknown as ObjectiveTailorWaveCompletionWitness
const graph: TaskGraphCurrentState = { revision: 2, nodes: [] }
const emptyRows = { rows: [], rowCount: 0 }
const query = vi.fn<(...args: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>>()
const release = vi.fn()
const client = { query, release } as unknown as PoolClient
const waveLoaded = { snapshot: { objectiveTailor: waveWitness.marker }, state: { objectiveTailor: waveWitness.marker } } as unknown as LoadedGraph
const commandPort = { appendAndSchedule: vi.fn(), readCurrent: vi.fn(), readCurrentWithClient: vi.fn() } as never
const connect = vi.fn(async () => client)
const pool = { connect } as never

async function useOrdinaryObjectiveBinding() {
  const { readCurrentObjectiveTailorBinding } = await vi.importActual<typeof import("./subagents/objective-tailor-current-binding.js")>(
    "./subagents/objective-tailor-current-binding.js",
  )
  deps.binding.mockImplementation(readCurrentObjectiveTailorBinding)
  const scout = { key: "scout", taskId: "scout-1", templateId: "scout", goal: "Find jobs",
    successCriteria: ["Find a suitable job"], dependsOn: [], depth: 1, verificationDisposition: "typed",
    verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
      criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] } }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [scout] })
  const statuses = new Map([[scout.taskId, { status: "completed" as const, failureReason: null }]])
  deps.load.mockResolvedValue({ rootTaskId: root.id, discoveryTurnEligibility: "ordinary", snapshot,
    item: { id: taskGraphItemId(root.id), revision: 1, content: snapshot, createdAt: new Date(0) },
    state: taskGraphState(snapshot, 1, statuses, []), tasks: new Map([[scout.taskId, {
      id: scout.taskId, role: "scout", taskType: "job_discovery", status: "completed", failureReason: null, result: null,
    }]]) })
  return { rows: [{ input: { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, source: "user",
    executionMode: "canonical_task_graph", rootTaskId: root.id }], rowCount: 1 }
}

const artifact = { artifactId: "draft-1", version: 1, contentHash: "sha256:" + "a".repeat(64),
  sourceDigest: "sha256:" + "b".repeat(64) }
const reviewedNode = { status: "completed", readiness: "terminal", goal: "Review the selected job",
  successCriteria: ["Persist the evidence"], resultSummary: null, failureReason: null } as const
const projection = { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, status: "completed",
  trust: "untrusted", availability: "available", artifactRef: artifact } as const
const reviewedNodes = [
  { ...reviewedNode, key: "analyst", taskId: "analyst-1", templateId: "analyst", dependsOn: [] },
  { ...reviewedNode, key: witness.writerNodeKey, taskId: bound.writerTaskId, templateId: "cover_letter_writer", dependsOn: ["analyst"],
    resultProjection: { ...projection, role: "writer" } },
  { ...reviewedNode, key: witness.reviewerNodeKey, taskId: bound.reviewerTaskId, templateId: "cover_letter_reviewer", dependsOn: [witness.writerNodeKey],
    resultProjection: { ...projection, role: "reviewer", reviewStatus: "passed", reviewHash: "sha256:" + "c".repeat(64) } },
] satisfies readonly TaskGraphCurrentNode[]

async function useVerifiedPair() {
  const [{ selectedJobArtifactCompletionGateWithWitness }, { selectedJobArtifactFinalizationGuard }] = await Promise.all([
    vi.importActual<typeof import("./selected-job-completion-gate.js")>("./selected-job-completion-gate.js"),
    vi.importActual<typeof import("./selected-job-finalization-guard.js")>("./selected-job-finalization-guard.js"),
  ])
  deps.binding.mockResolvedValue(bound)
  deps.graph.mockReturnValue({ revision: witness.admittedRevision, nodes: reviewedNodes })
  deps.candidateGate.mockImplementation(selectedJobArtifactCompletionGateWithWitness)
  deps.finalize.mockImplementation(selectedJobArtifactFinalizationGuard)
}

beforeEach(() => {
  vi.clearAllMocks()
  query.mockReset().mockResolvedValue(emptyRows)
  connect.mockReset().mockResolvedValue(client)
  deps.draft.mockResolvedValue(artifact)
  deps.digest.mockResolvedValue(artifact.sourceDigest)
  deps.lock.mockResolvedValue({})
  deps.load.mockResolvedValue({} as LoadedGraph)
  deps.graph.mockReturnValue(graph)
  deps.binding.mockResolvedValue({ status: "absent" })
  deps.wave.mockResolvedValue({ status: "blocked", outcomes: [] })
  deps.candidateGate.mockResolvedValue({ ok: true, witness: graph })
  deps.finalize.mockResolvedValue({ ok: true })
})

describe("createCanonicalObjectiveTailorRuntime", () => {
  it("accepts an ordinary Objective with admission disabled and proves absence again on the terminal client", async () => {
    const flags = resolveProductionAgentFlags({ ENABLE_AGENT_TASK_GRAPH_PLANNING: "1", ENABLE_AGENT_CHILD_EXECUTION: "1",
      ENABLE_AGENT_WAIT_RESOLVER: "1" })
    expect(flags).toMatchObject({ taskGraphPlanningEnabled: true, objectiveTailorEnabled: false })
    const turnRows = await useOrdinaryObjectiveBinding()
    query.mockResolvedValueOnce(emptyRows).mockResolvedValueOnce(emptyRows)
      .mockResolvedValueOnce(emptyRows).mockResolvedValueOnce(turnRows).mockResolvedValueOnce(emptyRows)
      .mockResolvedValueOnce(emptyRows).mockResolvedValueOnce(turnRows)
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).resolves.toEqual({ ok: true })
    await expect(runtime.finalize(client)).resolves.toEqual({ ok: true })
    expect(client.query).toHaveBeenCalledWith("COMMIT")
    expect(deps.binding).toHaveBeenCalledTimes(2)
    expect(deps.candidateGate).not.toHaveBeenCalled()
    expect(deps.finalize).not.toHaveBeenCalled()
    expect(client.release).toHaveBeenCalledOnce()
  })

  it("retries a connection failure without telling an ordinary Objective to write a review", async () => {
    connect.mockRejectedValueOnce(new Error("private connection detail"))
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    const retry = await runtime.complete().catch(error => error)
    expect(retry).toBeInstanceOf(TurnStateRefreshRetryError)
    expect(retry).toMatchObject({ code: "turn_state_refresh_retry_required" })
    expect(String(retry)).not.toContain("private connection detail")
    expect(classifyTurnFailure(retry, 0)).toEqual({ disposition: "retry", reasonCode: "execution_failed" })
    expect(classifyTurnFailure(retry, TURN_MAX_ATTEMPTS - 1)).toEqual({ disposition: "dead_letter", reasonCode: "max_retries_exhausted" })
    expect(query).not.toHaveBeenCalled()
    expect(deps.candidateGate).not.toHaveBeenCalled()
  })

  it("retries and rolls back an unreadable pair lookup in the actual ordinary binding reader", async () => {
    await useOrdinaryObjectiveBinding()
    query.mockResolvedValueOnce(emptyRows).mockResolvedValueOnce(emptyRows)
      .mockRejectedValueOnce(new Error("private database detail"))
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).rejects.toBeInstanceOf(TurnStateRefreshRetryError)
    expect(query).toHaveBeenCalledWith("ROLLBACK")
    expect(query).not.toHaveBeenCalledWith("COMMIT")
    expect(release).toHaveBeenCalledOnce()
    await expect(runtime.finalize(client)).resolves.toMatchObject({ ok: false })
  })

  it("requires the same exact persisted pair and selected-job proof at terminal", async () => {
    await useVerifiedPair()
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).resolves.toEqual({ ok: true })
    await expect(runtime.finalize(client)).resolves.toEqual({ ok: true })
    expect(deps.finalize).toHaveBeenCalledWith(expect.objectContaining({
      client, selectedJobId: "job-1", acceptedGraphWitness: { revision: witness.admittedRevision, nodes: reviewedNodes },
    }))
    expect(deps.draft).toHaveBeenCalledTimes(2)
    expect(deps.review).toHaveBeenCalledTimes(2)
    expect(deps.review).toHaveBeenLastCalledWith(client, expect.objectContaining({
      jobId: "job-1", artifactId: artifact.artifactId, taskId: bound.reviewerTaskId, status: "passed",
    }))
    const port = deps.finalize.mock.calls[0]?.[0].commandPort
    await expect(port?.readCurrentWithClient?.({} as PoolClient, readScope)).rejects.toThrow("objective_tailor_terminal_scope_mismatch")
  })

  it.each(["candidate", "terminal"] as const)("retries an unreadable exact review receipt at %s", async phase => {
    await useVerifiedPair()
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    if (phase === "terminal") await expect(runtime.complete()).resolves.toEqual({ ok: true })
    query.mockClear()
    release.mockClear()
    deps.review.mockRejectedValueOnce(new Error("private receipt detail"))

    await expect(phase === "terminal" ? runtime.finalize(client) : runtime.complete())
      .rejects.toBeInstanceOf(TurnStateRefreshRetryError)
    expect(query).not.toHaveBeenCalledWith("COMMIT")
    if (phase === "candidate") {
      expect(query).toHaveBeenCalledWith("ROLLBACK")
      expect(release).toHaveBeenCalledOnce()
    } else {
      expect(query).not.toHaveBeenCalledWith("ROLLBACK")
      expect(release).not.toHaveBeenCalled()
    }
    await expect(runtime.finalize(client)).resolves.toMatchObject({ ok: false })
    await expect(runtime.complete()).resolves.toEqual({ ok: true })
    await expect(runtime.finalize(client)).resolves.toEqual({ ok: true })
  })

  it.each(["candidate", "terminal"] as const)("opts into query-failure reporting for Objective source reads at %s", async phase => {
    await useVerifiedPair()
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    if (phase === "terminal") await expect(runtime.complete()).resolves.toEqual({ ok: true })
    deps.digest.mockRejectedValueOnce(Object.assign(new Error("Selected Job source could not be read"), {
      code: "selected_job_source_read_unavailable",
    }))

    const retry = await (phase === "candidate" ? runtime.complete() : runtime.finalize(client)).catch(error => error)
    expect(retry).toBeInstanceOf(TurnStateRefreshRetryError)
    expect(String(retry)).not.toContain("Selected Job source could not be read")
    expect(deps.digest).toHaveBeenLastCalledWith(client, "user-1", "job-1", { throwOnQueryFailure: true })
    if (phase === "candidate") {
      expect(query).toHaveBeenCalledWith("ROLLBACK")
      expect(query).not.toHaveBeenCalledWith("COMMIT")
      expect(release).toHaveBeenCalledOnce()
    }
  })

  it("blocks a changed pair, a newly appeared pair after absence, and an invalid binding", async () => {
    deps.binding.mockResolvedValueOnce(bound).mockResolvedValueOnce({ ...bound, reviewerTaskId: "reviewer-2" })
    const changed = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    await changed.complete()
    await expect(changed.finalize(client)).resolves.toMatchObject({ ok: false })
    expect(deps.finalize).not.toHaveBeenCalled()

    deps.binding.mockResolvedValueOnce({ status: "absent" }).mockResolvedValueOnce(bound)
    const appeared = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    await appeared.complete()
    await expect(appeared.finalize(client)).resolves.toMatchObject({ ok: false })

    deps.binding.mockResolvedValueOnce({ status: "invalid" })
    const invalid = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    await expect(invalid.complete()).resolves.toMatchObject({ ok: false })
    await expect(invalid.finalize(client)).resolves.toMatchObject({ ok: false })
  })

  it("fails closed and rolls back when the authoritative draft head is conclusively missing", async () => {
    await useVerifiedPair()
    deps.draft.mockResolvedValueOnce(null)
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).resolves.toMatchObject({ ok: false, blocker: "selected_job_draft_review_required" })
    expect(client.query).toHaveBeenCalledWith("ROLLBACK")
    expect(client.query).not.toHaveBeenCalledWith("COMMIT")
    expect(client.release).toHaveBeenCalledOnce()
  })

  it("routes an exact marked wave through the V2 witness and revalidates it on the terminal client", async () => {
    deps.load.mockResolvedValue(waveLoaded)
    deps.wave.mockResolvedValue({ status: "ready", outcomes: [], witness: waveWitness })
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).resolves.toEqual({ ok: true })
    await expect(runtime.finalize(client)).resolves.toEqual({ ok: true })
    expect(deps.binding).not.toHaveBeenCalled()
    expect(deps.candidateGate).not.toHaveBeenCalled()
    expect(deps.wave).toHaveBeenNthCalledWith(1, expect.objectContaining({ client, loaded: waveLoaded, allowAbsent: false }))
    expect(deps.wave).toHaveBeenNthCalledWith(2, expect.objectContaining({ client, loaded: waveLoaded,
      allowAbsent: false, acceptedWitness: waveWitness }))
  })

  it("blocks pending or changed marked evidence without falling back to the V1 binding", async () => {
    deps.load.mockResolvedValue(waveLoaded)
    deps.wave.mockResolvedValueOnce({ status: "pending", outcomes: [] })
    const pending = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    await expect(pending.complete()).resolves.toMatchObject({ ok: false })
    expect(deps.binding).not.toHaveBeenCalled()

    deps.wave.mockResolvedValueOnce({ status: "ready", outcomes: [], witness: waveWitness })
      .mockResolvedValueOnce({ status: "blocked", outcomes: [] })
    const changed = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })
    await changed.complete()
    await expect(changed.finalize(client)).resolves.toMatchObject({ ok: false })
    expect(deps.binding).not.toHaveBeenCalled()
    expect(deps.finalize).not.toHaveBeenCalled()
  })

  it("rejects a wave marker appearing after an unmarked V1 absence was accepted", async () => {
    deps.load.mockResolvedValueOnce({} as LoadedGraph).mockResolvedValueOnce(waveLoaded)
    deps.binding.mockResolvedValueOnce({ status: "absent" })
    const runtime = createCanonicalObjectiveTailorRuntime({ pool, lease, root, commandPort })

    await expect(runtime.complete()).resolves.toEqual({ ok: true })
    await expect(runtime.finalize(client)).resolves.toMatchObject({ ok: false })
    expect(deps.binding).toHaveBeenCalledOnce()
    expect(deps.wave).not.toHaveBeenCalled()
  })
})
