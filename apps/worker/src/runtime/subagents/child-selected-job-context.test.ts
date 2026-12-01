import { beforeEach, describe, expect, it, vi } from "vitest"
import { bindObjectiveTailorWaveCandidateWitness, makeObjectiveTailorWaveCandidateSelection } from "./objective-tailor-wave-witness.js"
import { OBJECTIVE_TAILOR_CANDIDATE_WITNESS_SCHEMA } from "./objective-tailor-witness.js"
import type pg from "pg"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { createPgInterruptPersistence } from "../interrupt/persistence.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification-contract.js"
import { buildModelRequest } from "../turns/turn-engine-messages.js"
import { childContextSnapshot, createChildContextBuilder } from "./child-context.js"
import { loadChildSelectedJobSource, projectChildTaskContext } from "./child-selected-job-context.js"
import { runClaimedSubagent } from "./manager-run-outcome.js"
import { bindObjectiveTailorCandidateWitness, makeObjectiveTailorCandidateSelection } from "./objective-tailor-witness.js"
import { bindObjectiveTailorCorrectionProof } from "./objective-tailor-correction-proof.js"
import { objectiveTailorNodeKeysForCandidate } from "./objective-task-graph-child-authority.js"
import { createProductionChildExecutor } from "./production-child-runtime.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { materializeTaskGraphDependencyContext } from "./task-graph-dependency-context.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { taskGraphResultDigest } from "./task-graph-pg-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-verification-report.js"
import { defaultSubagentPolicy, type SubagentLease, type SubagentStore, type SubagentTaskRecord } from "./types.js"

const mocks = vi.hoisted(() => ({ loadGraph: vi.fn(), loadObjective: vi.fn(), loadScheduled: vi.fn(), readBinding: vi.fn() }))
vi.mock("./objective-tailor-current-binding.js", () => ({ readCurrentObjectiveTailorBinding: mocks.readBinding }))
vi.mock("./task-graph-pg-state.js", () => ({ loadTaskGraph: mocks.loadGraph }))
vi.mock("./objective-tailor-writer-source.js", async importOriginal => ({
  ...await importOriginal<typeof import("./objective-tailor-writer-source.js")>(),
  loadObjectiveTailorChildSource: mocks.loadObjective,
}))
vi.mock("./scheduled-draft-writer-source.js", async importOriginal => ({
  ...await importOriginal<typeof import("./scheduled-draft-writer-source.js")>(),
  loadSelectedJobArtifactContextForChild: mocks.loadScheduled,
}))

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
const selection = makeObjectiveTailorCandidateSelection({ scope, sourceGraphRevision: 1, sourceGraphDigest: "a".repeat(64),
  sourceStatusDigest: "b".repeat(64), analystProofDigest: "c".repeat(64),
  candidate: { jobId, score: 8.5, materialDigest: `sha256:${"d".repeat(64)}` }, sourceAnalystKeys: ["analyst-1"] })!
const witness = bindObjectiveTailorCandidateWitness(selection, {
  ...objectiveTailorNodeKeysForCandidate(selection.candidateRef)!, admittedRevision: 2,
})!
const waveSelection = makeObjectiveTailorWaveCandidateSelection({ scope, sourceGraphRevision: 1, sourceGraphDigest: "e".repeat(64),
  sourceStatusDigest: "f".repeat(64), analystProofDigest: "1".repeat(64),
  candidate: { jobId, score: 8.5, materialDigest: `sha256:${"d".repeat(64)}` }, sourceAnalystKey: "analyst-1" })!
const waveWitness = bindObjectiveTailorWaveCandidateWitness(waveSelection, { slotId: "tailor-1", admittedRevision: 2 })!
const correctionProof = bindObjectiveTailorCorrectionProof({ graphRevision: 3, slotId: waveWitness.slotId,
  candidateWitness: waveWitness, writerTaskId: "writer-initial", reviewerTaskId: "reviewer-initial",
  artifactRef: { artifactId: "artifact-1", version: 1, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"d".repeat(64)}` },
  artifactVersion: { artifactId: "artifact-1", artifactType: "cover_letter", taskId: "writer-initial", version: 1,
    contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"d".repeat(64)}`, previousHash: null },
  reviewReceipt: { jobId, artifactId: "artifact-1", version: 1, contentHash: `sha256:${"a".repeat(64)}`,
    sourceDigest: `sha256:${"d".repeat(64)}`, currentSourceDigest: `sha256:${"d".repeat(64)}`, status: "needs_revision",
    taskId: "reviewer-initial", toolCallId: "review-call", reviewHash: `sha256:${"e".repeat(64)}` } })!

function objectiveTask(role: "writer" | "reviewer" = "writer"): SubagentTaskRecord {
  return {
    id: `${role}-1`, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
    rootTaskId: scope.rootTaskId, parentTaskId: scope.parentTaskId, path: "/root/child", depth: 1,
    role, taskType: role === "writer" ? "cover_letter_draft" : "cover_letter_review", status: "running",
    goal: "Prepare or review a cover letter", constraints: [], successCriteria: [], allowedActions: [],
    context: { objectiveTailorCandidateMode: true, objectiveTailorCandidateWitness: witness, selectedJobPreparation: { jobId },
      taskGraphDependencyResults: { schemaVersion: "agent-harness.v2.task-graph.dependency-evidence", items: [] } },
    expectedOutputSchema: {}, modelProfileSnapshot: {}, result: null, failureReason: null, attemptCount: 1,
    maxAttempts: 1, leaseOwner: "worker-1", leaseExpiresAt: new Date(Date.now() + 60_000), interruptRequestedAt: null,
    budgetSnapshot: {}, toolPolicySnapshot: {},
  }
}

function objectiveLease(role: "writer" | "reviewer" = "writer"): SubagentLease {
  return { ...objectiveTask(role), turnId: scope.turnId, parentTaskId: scope.parentTaskId,
    leaseExpiresAt: new Date(Date.now() + 60_000), ownerId: "worker-1", signal: new AbortController().signal }
}

function fakePool() {
  const client = {
    query: vi.fn(async (_sql: string, _values?: readonly unknown[]): Promise<{ rows: unknown[] }> => ({ rows: [] })),
    release: vi.fn(),
  }
  const pool = { connect: vi.fn(async () => client) }
  return { client, connect: pool.connect, pool: pool as unknown as pg.Pool }
}

function barrier() {
  let open!: () => void
  const reached = new Promise<void>(resolve => { open = resolve })
  return { reached, open }
}

function objectiveBaseStopRace(lease: SubagentLease, order: "stop first" | "base first") {
  const writerBoundary = barrier(), resumeWriter = barrier(), stopAtSession = barrier(), baseReleased = barrier()
  const trace: string[] = []
  let baseHoldsSession = false, interrupted = false
  let pendingBase: Record<string, unknown> | undefined, committedBase: Record<string, unknown> | undefined
  const rows = (...values: Record<string, unknown>[]) => ({ rows: values, rowCount: values.length })
  const readClient = { query: vi.fn(async (sql: string) => {
    if (sql === "COMMIT") trace.push("snapshot committed")
    return rows()
  }), release: vi.fn() }
  const baseClient = { query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pg_current_xact_id()")) return rows({ transaction_id: "101" })
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
      baseHoldsSession = true
      trace.push("base locked Session")
      return rows({ id: lease.sessionId, status: "running" })
    }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) {
      trace.push("base checked Turn")
      return interrupted ? rows() : rows({ id: lease.turnId })
    }
    if (sql.includes("FOR UPDATE OF session, turn, root, task")) {
      trace.push("base locked task fence")
      return interrupted ? rows() : rows({ id: lease.id })
    }
    if (sql.includes('FROM "sub_agent_tasks" AS parent')) return rows({ id: lease.rootTaskId })
    if (sql.startsWith('INSERT INTO "agent_artifact"')) {
      trace.push("base insert")
      if (order === "base first") { writerBoundary.open(); await resumeWriter.reached }
      pendingBase = { id: values[0], userId: values[1], jobId: values[2], artifactType: values[3],
        lifecycle: "base", version: 1, baseId: values[0], baseHash: values[4], content: JSON.parse(String(values[5])),
        hash: values[6], constraintHash: values[7], provenanceRefs: values[8], evidenceRefs: values[9],
        previousHash: null, createdAt: new Date(), updatedAt: new Date() }
      return rows(pendingBase)
    }
    if (sql.includes('SELECT task."leaseExpiresAt" > clock_timestamp()')) {
      trace.push("base rechecked lease")
      return rows({ live: !interrupted })
    }
    if (sql === "COMMIT") { committedBase = pendingBase; trace.push("base committed") }
    if (sql === "COMMIT" || sql === "ROLLBACK") { baseHoldsSession = false; baseReleased.open() }
    return rows()
  }), release: vi.fn() }
  const stopClient = { query: vi.fn(async (sql: string) => {
    if (sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")) {
      stopAtSession.open()
      if (baseHoldsSession) await baseReleased.reached
      return rows({ status: "running" })
    }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return rows({ status: "in_progress" })
    if (sql.includes('UPDATE "agent_turns"')) return { rows: [], rowCount: 1 }
    if (sql.includes('UPDATE "agent_sessions"')) return rows({ eventSequence: "1" })
    if (sql === "COMMIT") { interrupted = true; trace.push("Stop committed") }
    return rows()
  }), release: vi.fn() }
  const pool = {
    connect: vi.fn().mockResolvedValueOnce(readClient).mockResolvedValueOnce(readClient).mockResolvedValue(baseClient),
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM "agent_artifact"') && order === "stop first") {
        writerBoundary.open()
        await resumeWriter.reached
      }
      return rows()
    }),
  } as unknown as pg.Pool
  const stop = createPgInterruptPersistence({ connect: async () => stopClient as unknown as pg.PoolClient })
  return { pool, stop, trace, writerBoundary, resumeWriter, stopAtSession, baseClient, committedBase: () => committedBase }
}

describe("child selected-job context", () => {
  beforeEach(() => {
    mocks.loadGraph.mockReset()
    mocks.loadObjective.mockReset()
    mocks.loadScheduled.mockReset()
    mocks.readBinding.mockReset()
  })

  it("projects only the selected Job's dependency evidence and strips private Objective proof", () => {
    const baseContext = objectiveTask().context as Record<string, unknown>
    const task = {
      ...objectiveTask(), context: {
        ...baseContext,
        taskGraphDependencyResults: { schemaVersion: "agent-harness.v2.task-graph.dependency-evidence", items: [
          { role: "analyst", result: { role: "analyst", findings: [{ jobId, note: "keep" }, { jobId: "2b9c7d54-008f-4d88-a716-8ba51497c63b", note: "exclude" }], findingCount: 2 } },
          { role: "scout", result: { role: "scout", candidates: [{ jobId, score: 8 }, { jobId: "2b9c7d54-008f-4d88-a716-8ba51497c63b", score: 9 }], candidateCount: 2 } },
        ] },
      },
    }
    const projection = projectChildTaskContext(task)
    const serialized = JSON.stringify(projection.context)

    expect(projection).toMatchObject({ selectedJobId: jobId, scheduledDraft: false })
    expect(serialized).toContain(`"jobId":"${jobId}"`)
    expect(serialized).not.toContain("2b9c7d54-008f-4d88-a716-8ba51497c63b")
    expect(serialized).not.toContain("objectiveTailorCandidateMode")
    expect(serialized).not.toContain("objectiveTailorCandidateWitness")
    expect(serialized).not.toContain(witness.candidateRef)
    expect(projection.context).toMatchObject({ taskGraphDependencyResults: { items: [
      { result: { findings: [{ jobId, note: "keep" }], findingCount: 1 } },
      { result: { candidates: [{ jobId, score: 8 }], candidateCount: 1 } },
    ] } })
  })

  it("renders a closed verification summary beside the selected Analyst finding in the Writer request", async () => {
    const otherJobId = "2b9c7d54-008f-4d88-a716-8ba51497c63b"
    const criterionId = `finding-${otherJobId}`
    const jobIds = [jobId, otherJobId]
    const structuredResult = {
      schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", summary: "Two findings",
      findings: jobIds.map((id, index) => ({ jobId: id, score: 8.5 - index, evidenceIds: [`job-evidence-${index}`] })),
      evidence: jobIds.map((id, index) => ({ id: `job-evidence-${index}`, kind: "job", ref: id, source: "fixture" })),
    }
    const verification = {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
      evidenceDigest: "e".repeat(64), resultDigest: taskGraphResultDigest(structuredResult),
    } as const
    const writer = objectiveLease()
    const { taskGraphDependencyResults: _emptyDependencies, ...templateContext } = writer.context as Record<string, unknown>
    const task = {
      ...writer, turnId: scope.turnId,
      context: materializeTaskGraphDependencyContext(templateContext, scope, ["analyst-1"], [{
        ...scope, key: "analyst-1", taskId: "analyst-task-1", status: "completed", role: "analyst",
        expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst" }, verificationDisposition: "typed",
        verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
          criteria: [{ id: criterionId, check: { kind: "finding_count_gte", minimum: 2 } }] },
        result: { status: "completed", finalItemId: null, finalText: "", stepCount: 1, toolCallCount: 0, structuredResult,
          taskGraphVerificationReport: { ...verification, criteria: [{ criterionId, status: "passed", reasonCode: "criteria_met" }] } },
      }]),
    }
    const identity: ExecutionOwnerFence = {
      kind: "task", userId: task.userId, sessionId: task.sessionId, turnId: task.turnId,
      taskId: task.id, rootTaskId: task.rootTaskId, ownerId: task.ownerId,
      attemptCount: task.attemptCount, leaseExpiresAt: task.leaseExpiresAt,
    }
    const stepId = "objective-tailor-writer-step"
    const snapshot = childContextSnapshot(task)
    const context = await createChildContextBuilder(task, snapshot).build({
      scope: { userId: task.userId }, identity, stepId, snapshot,
    })
    const model = { profile: { provider: "fixture", model: "fixture", nativeTools: true, structuredOutput: false,
      streaming: true, continuationCursor: false } } as unknown as ModelAdapter
    const request = buildModelRequest({
      context, model, tools: [], sessionId: task.sessionId, turnId: task.turnId, stepId,
      userId: task.userId, taskId: task.id, rootTaskId: task.rootTaskId, signal: task.signal,
    })
    const modelText = request.messages.flatMap(message => message.content.flatMap(part => part.type === "text" ? [part.text] : []))
    const dependencyText = modelText.find(message => message.startsWith("[harness context layer=profile trust=UNTRUSTED_DATA source=subagent-task]\n"))
    expect(dependencyText).toBeDefined()
    expect(modelText.join("\n")).not.toContain(otherJobId)
    const profile = JSON.parse(dependencyText!.slice(dependencyText!.indexOf("\n") + 1))
    expect(profile.context.taskGraphDependencyResults.items).toEqual([{
      dependencyKey: "analyst-1", role: "analyst", taskStatus: "completed", verification,
      result: expect.objectContaining({ findingCount: 1, findings: [{ jobId, score: 8.5, evidenceKinds: ["job"] }] }),
    }])
    expect(task.context).toMatchObject({ taskGraphDependencyResults: { items: [{
      verification: { ...verification, criteria: [{ criterionId, status: "passed", reasonCode: "criteria_met" }] },
      result: { findingCount: 2, findings: [{ jobId }, { jobId: otherJobId }] },
    }] } })
  })

  it("projects the closed V2 witness through the same private-field and selected-Job boundary", () => {
    const task = { ...objectiveTask(), context: { ...objectiveTask().context as object,
      objectiveTailorCandidateWitness: waveWitness } }
    const projection = projectChildTaskContext(task)
    const serialized = JSON.stringify(projection.context)
    expect(projection).toMatchObject({ selectedJobId: jobId, scheduledDraft: false })
    expect(serialized).not.toContain("objectiveTailorCandidateMode")
    expect(serialized).not.toContain("objectiveTailorCandidateWitness")
    expect(serialized).not.toContain(waveWitness.candidateRef)
  })

  it("strips a valid correction proof before model context and rejects malformed proof", () => {
    const context = { ...objectiveTask().context as object, objectiveTailorCandidateWitness: waveWitness,
      objectiveTailorCorrectionProof: correctionProof }
    const projected = projectChildTaskContext({ ...objectiveTask(), context })
    const serialized = JSON.stringify(projected.context)
    expect(projected.selectedJobId).toBe(jobId)
    expect(serialized).not.toContain("objectiveTailorCorrectionProof")
    expect(serialized).not.toContain("review-call")
    expect(serialized).not.toContain("writer-initial")
    expect(() => projectChildTaskContext({ ...objectiveTask(), context: {
      ...context, objectiveTailorCorrectionProof: { ...correctionProof, prior: {} },
    } })).toThrow("objective_tailor_child_context_invalid")
  })

  it.each([
    ["unknown schema", { ...waveWitness, schemaVersion: "agent-harness.v2.objective-tailor-wave-witness.v9" }],
    ["mixed schema", { ...waveWitness, schemaVersion: OBJECTIVE_TAILOR_CANDIDATE_WITNESS_SCHEMA }],
    ["malformed V2", { ...waveWitness, candidateRef: [] }],
  ])("rejects %s without falling back to another witness version", (_name, badWitness) => {
    const task = { ...objectiveTask(), context: { ...objectiveTask().context as object,
      objectiveTailorCandidateWitness: badWitness } }
    expect(() => projectChildTaskContext(task)).toThrow("objective_tailor_child_context_invalid")
  })

  it.each([
    ["missing mode", { objectiveTailorCandidateWitness: witness, selectedJobPreparation: { jobId } }],
    ["missing witness", { objectiveTailorCandidateMode: true, selectedJobPreparation: { jobId } }],
    ["wrong mode", { objectiveTailorCandidateMode: false, objectiveTailorCandidateWitness: witness, selectedJobPreparation: { jobId } }],
    ["wrong job", { objectiveTailorCandidateMode: true, objectiveTailorCandidateWitness: witness, selectedJobPreparation: { jobId: "2b9c7d54-008f-4d88-a716-8ba51497c63b" } }],
  ])("fails closed for malformed Objective child context: %s", (_name, context) => {
    expect(() => projectChildTaskContext({ ...objectiveTask(), context })).toThrow("objective_tailor_child_context_invalid")
  })

  it("loads an Objective source under one owner-scoped client and does not fall back when stale", async () => {
    const { client, pool } = fakePool()
    const loaded = { rootTaskId: scope.rootTaskId } as LoadedGraph
    mocks.loadGraph.mockResolvedValue(loaded)
    const source = { context: { preparation: { jobId }, transientSources: [] } }
    mocks.loadObjective.mockResolvedValueOnce(source).mockResolvedValueOnce(undefined)
    mocks.loadScheduled.mockReset()

    await expect(loadChildSelectedJobSource(pool, objectiveLease(), jobId)).resolves.toMatchObject({
      ...source, resolveCoverLetterBase: expect.any(Function),
    })
    expect(mocks.loadGraph).toHaveBeenCalledWith(expect.objectContaining({ query: expect.any(Function) }), scope, false)
    const reader = mocks.loadGraph.mock.calls[0]?.[0]
    expect(mocks.loadObjective).toHaveBeenCalledWith(reader, scope, loaded, expect.objectContaining({ id: "writer-1" }))
    expect(client.query.mock.calls).toEqual([
      ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"],
      ["SELECT set_config('app.user_id', $1, true)", ["user-1"]],
      ["COMMIT"],
    ])
    expect(mocks.loadScheduled).not.toHaveBeenCalled()

    client.query.mockClear()
    await expect(loadChildSelectedJobSource(pool, objectiveLease("reviewer"), jobId))
      .rejects.toThrow("writer_review_receipt_unavailable")
    expect(client.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK")
    expect(mocks.loadScheduled).not.toHaveBeenCalled()
    expect(client.release).toHaveBeenCalledTimes(2)
  })

  it.each(["connect", "graph", "material", "invalid proof"] as const)(
    "preserves the production Reviewer failure classification at the %s boundary",
    async stage => {
      const { client, connect, pool } = fakePool()
      const reviewer = objectiveLease("reviewer")
      const { taskGraphDependencyResults: _emptyDependencies, ...templateContext } = reviewer.context as Record<string, unknown>
      const lease: SubagentLease = {
        ...reviewer, maxAttempts: defaultSubagentPolicy().maxAttempts,
        context: materializeTaskGraphDependencyContext(templateContext, scope, [witness.writerNodeKey], [{
          ...scope, key: witness.writerNodeKey, taskId: "writer-1", status: "completed", role: "writer",
          expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "writer" },
          result: { status: "completed", finalItemId: null, finalText: "", stepCount: 1, toolCallCount: 1, structuredResult: {
            schemaVersion: ROLE_RESULT_SCHEMA, role: "writer", status: "completed", artifactRef: {
              artifactId: "draft-1", version: 1, contentHash: `sha256:${"e".repeat(64)}`, sourceDigest: `sha256:${"f".repeat(64)}`,
            },
          } },
        }]),
      }
      expect(lease.attemptCount).toBeLessThan(lease.maxAttempts)
      const databaseError = Object.assign(new Error("synthetic private database diagnostics"), { code: "57014" })
      if (stage === "connect") connect.mockRejectedValueOnce(databaseError)
      const graph = await vi.importActual<typeof import("./task-graph-pg-state.js")>("./task-graph-pg-state.js")
      const source = await vi.importActual<typeof import("./objective-tailor-writer-source.js")>("./objective-tailor-writer-source.js")
      if (stage === "graph") mocks.loadGraph.mockImplementationOnce(graph.loadTaskGraph)
      else mocks.loadGraph.mockResolvedValue({ rootTaskId: scope.rootTaskId })
      mocks.loadObjective.mockImplementation(source.loadObjectiveTailorChildSource)
      mocks.readBinding.mockResolvedValue(stage === "invalid proof" ? { status: "invalid" } : {
        status: "bound", witness, reviewerTaskId: lease.id, writerTaskId: "writer-1",
      })
      client.query.mockImplementation(async (sql) => {
        if (sql.includes('FROM "agent_items" AS item') || sql.includes('FROM "Job" WHERE')) throw databaseError
        return { rows: sql.startsWith("WITH live AS MATERIALIZED") ? [lease] : [] }
      })

      const modelRuntimeFactory = vi.fn(() => { throw new Error("model must not start") })
      const authorizeUsage = vi.fn(() => { throw new Error("usage must not be authorized") })
      const execute = createProductionChildExecutor({ pool, modelRuntimeFactory, authorizeUsage })
      const finish = vi.fn<SubagentStore["finish"]>().mockResolvedValue("failed")
      const payload = { taskId: lease.id, sessionId: lease.sessionId, rootTaskId: lease.rootTaskId, ownerId: lease.ownerId }
      await runClaimedSubagent({ finish }, payload, lease, { lost: new Promise(() => undefined), interrupted: false },
        execute, () => new Date(), vi.fn())

      const invalid = stage === "invalid proof"
      expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        taskId: lease.id, attemptCount: lease.attemptCount, status: "failed",
        failureReason: invalid ? "writer_review_receipt_unavailable" : "objective_tailor_source_read_unavailable",
        retryDisposition: invalid ? "terminal" : undefined,
      }))
      expect(modelRuntimeFactory).not.toHaveBeenCalled()
      expect(authorizeUsage).not.toHaveBeenCalled()
      expect(mocks.loadScheduled).not.toHaveBeenCalled()
      if (stage === "connect") expect(client.query).not.toHaveBeenCalled()
      else {
        expect(client.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
        expect(client.release).toHaveBeenCalledOnce()
      }
      if (stage === "material") expect(client.query).toHaveBeenCalledWith(expect.stringContaining('FROM "Job" WHERE'), [jobId, scope.userId])
    },
  )

  it.each(["stop first", "base first"] as const)("serializes the Objective base and Stop with %s", async order => {
    const lease = objectiveLease()
    const race = objectiveBaseStopRace(lease, order)
    mocks.loadGraph.mockResolvedValue({ rootTaskId: lease.rootTaskId,
      snapshot: { nodes: [{ taskId: lease.id, templateId: "cover_letter_writer", dependsOn: [] }] }, tasks: new Map([[lease.id, lease]]) })
    mocks.loadObjective.mockResolvedValue({ context: {
      preparation: { jobId, sourceDigest: `sha256:${"e".repeat(64)}`, evidenceRefs: [`job:${jobId}`] },
      baseResumeId: "fixture-resume", transientSources: [{ sourceRef: `job:${jobId}`, content: { id: jobId } }],
    } })
    const writerHeld = new Error("Writer parked before model setup")
    const treeBudget = { reserve: vi.fn(), settle: vi.fn(), readRootLimits: vi.fn().mockRejectedValue(writerHeld) }
    const modelRuntimeFactory = vi.fn(() => { throw new Error("model must not start") })
    const authorizeUsage = vi.fn(() => { throw new Error("usage must not be authorized") })
    const execute = createProductionChildExecutor({ pool: race.pool, treeBudget, modelRuntimeFactory, authorizeUsage })
    const writer = execute({ lease }).then(result => ({ result }), (error: unknown) => ({ error }))
    try {
      await Promise.race([race.writerBoundary.reached, writer.then(outcome => {
        const detail = "error" in outcome ? String(outcome.error) : outcome.result.failureReason ?? outcome.result.status
        throw new Error(`Writer exited before the race boundary (${detail})`)
      })])
      expect(race.trace.filter(stage => stage === "snapshot committed")).toHaveLength(2)
      const stop = race.stop.persist({ userId: lease.userId, sessionId: lease.sessionId, turnId: scope.turnId, requestId: "fixture-stop" })
      if (order === "base first") {
        await race.stopAtSession.reached
        race.resumeWriter.open()
      }
      await expect(stop).resolves.toMatchObject({ disposition: "accepted" })
    } finally { race.resumeWriter.open() }

    const writerOutcome = await writer
    if (order === "stop first") {
      expect(race.committedBase()).toBeUndefined()
      expect(race.trace).not.toContain("base insert")
      expect(race.trace).toContain("Stop committed")
      expect(writerOutcome).toMatchObject({ error: { name: "SubagentLeaseError", code: "lost", message: "objective_tailor_base_task_fenced" } })
    } else {
      expect(writerOutcome).toEqual({ error: writerHeld })
      expect(race.trace.slice(-7)).toEqual(["base locked Session", "base checked Turn", "base locked task fence",
        "base insert", "base rechecked lease", "base committed", "Stop committed"])
      expect(race.committedBase()).toMatchObject({ artifactType: "cover_letter", lifecycle: "base", version: 1,
        jobId, userId: lease.userId })
      expect(race.committedBase()?.content).toEqual({ kind: "cover_letter_base", jobId })
      const fenceQuery = race.baseClient.query.mock.calls.find(([sql]) => sql.includes("FOR UPDATE OF session, turn, root, task"))
      expect(fenceQuery?.[1]).toEqual([lease.id, lease.userId, lease.sessionId, lease.turnId, lease.rootTaskId,
        lease.parentTaskId, lease.ownerId, lease.attemptCount, jobId, "selected_job", null, null])
    }
    expect(modelRuntimeFactory).not.toHaveBeenCalled()
    expect(authorizeUsage).not.toHaveBeenCalled()
    expect(mocks.loadScheduled).not.toHaveBeenCalled()
  })

  it("rejects a private Objective marker with no selected Job before opening a source connection", async () => {
    const { pool } = fakePool()
    const lease = { ...objectiveLease(), context: { objectiveTailorCandidateMode: true, objectiveTailorCandidateWitness: witness } }

    await expect(loadChildSelectedJobSource(pool, lease, undefined)).rejects.toThrow("writer_review_receipt_unavailable")
    expect(pool.connect).not.toHaveBeenCalled()
    expect(mocks.loadScheduled).not.toHaveBeenCalled()
  })

  it("preserves the scheduled and ordinary selected-job loader paths", async () => {
    const { pool } = fakePool()
    const task = objectiveTask()
    const ordinary = { ...objectiveLease(), context: { selectedJobPreparation: { jobId } } }
    const scheduled = { ...objectiveLease(), context: { selectedJobPreparation: { jobId }, scheduledDraftCandidateMode: true, scheduledDraftCandidateWitness: {} } }
    mocks.loadScheduled.mockResolvedValue({ context: {} })

    await loadChildSelectedJobSource(pool, ordinary, jobId)
    await loadChildSelectedJobSource(pool, scheduled, jobId)
    expect(mocks.loadScheduled).toHaveBeenNthCalledWith(1, pool, "user-1", jobId, ordinary.context)
    expect(mocks.loadScheduled).toHaveBeenNthCalledWith(2, pool, "user-1", jobId, scheduled.context)
  })
})
