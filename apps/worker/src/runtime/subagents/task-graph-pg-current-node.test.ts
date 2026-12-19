import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import { PolicyEngine } from "../policy/engine.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { createJobsDiscoverTool, type JobDiscoveryExecutionFence } from "../tools/job-discover-tool.js"
import type { JobDiscoveryClient } from "../tools/job-discovery-client.js"
import { InMemoryToolLifecycleSink, ToolLifecycle } from "../tools/lifecycle.js"
import { ToolRegistry } from "../tools/registry.js"
import { ToolRouter } from "../tools/router.js"
import type { RuntimeToolDefinition } from "../tools/types.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { createChildDiscoveryAttemptCollector, DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION } from "./child-discovery-attempt.js"
import { DISCOVERY_QUERY_FOOTPRINT_SCHEMA_VERSION } from "./child-discovery-query-footprint.js"
import { DISCOVERY_RECOVERY_SCHEMA_VERSION } from "./task-graph-discovery-recovery-contract.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport, TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION } from "./task-graph-command-port.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-verification-report.js"
import { currentTaskGraph } from "./task-graph-pg-current-node.js"
import { createTaskGraphTerminalFailureCue } from "./task-graph-terminal-failure-cue.js"
import { projectTaskGraphResult, TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT } from "./task-graph-result-projection.js"
import type { GraphTaskRow, LoadedGraph } from "./task-graph-pg-state.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-templates.js"
import { TASK_GRAPH_SNAPSHOT_VERSION, parseTaskGraphSnapshot, taskGraphState } from "./task-graph-snapshot.js"

const candidateJobId = "c000000000000000000000001"
const footprint = {
  schemaVersion: DISCOVERY_QUERY_FOOTPRINT_SCHEMA_VERSION, availability: "available",
  calls: [{ criteria: { targetRoles: ["Software Engineer"], targetLocations: ["Dublin"], hasCursor: false },
    outcome: "completed", requestCount: 1, observedCandidateCount: 1, providerFailures: 0, materializationFailures: 0, hasMore: false }],
} as const
const health = {
  schemaVersion: DISCOVERY_ATTEMPT_HEALTH_SCHEMA_VERSION, attemptedCalls: 1, completedCalls: 1, failedCalls: 0,
  unresolvedCalls: 0, candidateCount: 1, providerFailures: 0, materializationFailures: 0, hasMore: false,
} as const
const verification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
} as const
const analystVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
} as const
const scoutEnvelope = {
  role: TASK_GRAPH_TEMPLATES.scout.role, taskType: TASK_GRAPH_TEMPLATES.scout.taskType,
  expectedOutputSchema: TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema,
  allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions],
}
const report = {
  verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
  criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
  evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64),
}
const failedReport = {
  verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
  criteria: [{ criterionId: "candidate-count", status: "failed", reasonCode: "criterion_not_met" }],
  evidenceDigest: "c".repeat(64), resultDigest: "d".repeat(64),
}
const unverifiedReport = {
  verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "result_invalid",
  criteria: [{ criterionId: "candidate-count", status: "unverified", reasonCode: "result_invalid" }],
  evidenceDigest: null, resultDigest: null,
}
const scoutResult = {
  schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
  candidates: [{ jobId: candidateJobId, source: "greenhouse", url: null, evidenceIds: ["evidence-1"] }],
  evidence: [{ id: "evidence-1", kind: "job", ref: candidateJobId, source: "greenhouse" }],
  summary: "Found one role",
} as const
const canonicalScoutEnvelope = {
  finalItemId: "final-1", finalText: JSON.stringify(scoutResult), status: "completed",
  stepCount: 1, structuredResult: scoutResult, toolCallCount: 1,
}
const recovery = {
  schemaVersion: DISCOVERY_RECOVERY_SCHEMA_VERSION, attemptCount: 1, jobIds: [candidateJobId], truncated: false,
} as const
const validScoutResultWithSidecars: Record<string, unknown> = {
  ...canonicalScoutEnvelope, taskGraphVerificationReport: report,
  discoveryAttempt: attemptSidecar(),
}

type FixtureOptions = Partial<{
  turn: "ordinary" | "scheduled" | "unknown"
  status: GraphTaskRow["status"]
  failureReason: string | null
  attemptCount: number
  role: string
  taskType: string
  expectedOutputSchema: unknown
  allowedActions: unknown
  contextIsObject: boolean
  hasPrivateSelectionContext: boolean
  registeredScoutEnvelope: unknown
  includeAttempt: boolean
  discoveryAttempt: unknown
  discoveryRecovery: unknown
  result: unknown
}>

function attemptSidecar(attemptCount = 1) {
  return { attemptCount, health, queryFootprint: footprint }
}

function completedScoutResult(options: FixtureOptions = {}): unknown {
  if (Object.hasOwn(options, "result")) return options.result
  const attempt = Object.hasOwn(options, "discoveryAttempt") ? options.discoveryAttempt : attemptSidecar(options.attemptCount)
  return {
    ...canonicalScoutEnvelope,
    taskGraphVerificationReport: report,
    ...(options.includeAttempt === false ? {} : { discoveryAttempt: attempt }),
    ...(Object.hasOwn(options, "discoveryRecovery") ? { discoveryRecovery: options.discoveryRecovery } : {}),
  }
}

function loaded(options: FixtureOptions = {}): LoadedGraph {
  const taskId = "child-1", attemptCount = options.attemptCount ?? 1
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "scout", templateId: "scout", goal: "Find current roles", successCriteria: ["Return candidates"],
    dependsOn: [], depth: 1, taskId, verification, verificationDisposition: "typed",
    registeredScoutEnvelope: Object.hasOwn(options, "registeredScoutEnvelope") ? options.registeredScoutEnvelope : scoutEnvelope,
  }] })
  const task: GraphTaskRow = {
    id: taskId, status: options.status ?? "completed", role: options.role ?? "scout", taskType: options.taskType ?? "job_discovery",
    expectedOutputSchema: options.expectedOutputSchema ?? TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema,
    allowedActions: Object.hasOwn(options, "allowedActions") ? options.allowedActions : TASK_GRAPH_TEMPLATES.scout.allowedActions,
    contextIsObject: options.contextIsObject ?? true,
    hasPrivateSelectionContext: options.hasPrivateSelectionContext ?? false,
    attemptCount, failureReason: options.failureReason ?? null, result: completedScoutResult(options),
  }
  const state = taskGraphState(snapshot, 2, new Map([[taskId, { status: task.status, failureReason: task.failureReason }]]), [])
  return { rootTaskId: "root-1", snapshot, item: { id: "task_graph:root-1", revision: 2, content: snapshot, createdAt: new Date(0) },
    state, tasks: new Map([[taskId, task]]), discoveryTurnEligibility: options.turn ?? "ordinary" }
}

type RepairFixtureOptions = Partial<{
  attemptCount: number
  includeAttempt: boolean
  discoveryAttempt: unknown
  includeRecovery: boolean
  discoveryRecovery: unknown
  report: unknown
  includeReceipt: boolean
  receipt: unknown
  repairRootTaskId: string
  repairTargetNodeKey: string
  repairTargetTaskId: string
  repairCriterionIds: readonly string[]
  taskRole: string
  taskType: string
  extraResult: Readonly<Record<string, unknown>>
}>

function loadedRepair(options: RepairFixtureOptions = {}): LoadedGraph {
  const repairOf = { graphRootTaskId: options.repairRootTaskId ?? "root-1", nodeKey: options.repairTargetNodeKey ?? "target",
    taskId: options.repairTargetTaskId ?? "target-task", criterionIds: [...(options.repairCriterionIds ?? ["candidate-count"])] }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    { key: "target", templateId: "scout", goal: "Find candidates", successCriteria: ["Return candidates"], dependsOn: [], depth: 1,
      taskId: "target-task", verification, verificationDisposition: "typed", registeredScoutEnvelope: scoutEnvelope },
    { key: "repair", templateId: "scout", goal: "Repair candidate discovery", successCriteria: ["Return candidates"], dependsOn: [], depth: 1,
      taskId: "repair-task", verification, verificationDisposition: "typed", repairOf, registeredScoutEnvelope: scoutEnvelope },
  ] })
  const repairReport = Object.hasOwn(options, "report") ? options.report : report
  const repairReceipt = Object.hasOwn(options, "receipt") ? options.receipt : {
    schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: repairOf.graphRootTaskId,
    targetNodeKey: repairOf.nodeKey, targetTaskId: repairOf.taskId, criterionIds: repairOf.criterionIds,
    repairNodeKey: "repair", repairTaskId: "repair-task", verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: report.evidenceDigest,
  }
  const target: GraphTaskRow = { id: "target-task", status: "failed", role: "scout", taskType: "job_discovery",
    expectedOutputSchema: TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema, allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
    attemptCount: 1, failureReason: null, result: { status: "failed", taskGraphVerificationReport: failedReport } }
  const attemptCount = options.attemptCount ?? 2
  const repair: GraphTaskRow = { id: "repair-task", status: "completed", role: options.taskRole ?? "scout", taskType: options.taskType ?? "job_discovery",
    expectedOutputSchema: TASK_GRAPH_TEMPLATES.scout.expectedOutputSchema, allowedActions: TASK_GRAPH_TEMPLATES.scout.allowedActions,
    contextIsObject: true, hasPrivateSelectionContext: false,
    attemptCount, failureReason: null, result: { ...canonicalScoutEnvelope, ...options.extraResult, taskGraphVerificationReport: repairReport,
      ...(options.includeReceipt === false ? {} : { taskGraphRepairReceipt: repairReceipt }),
      ...(options.includeAttempt ? { discoveryAttempt: Object.hasOwn(options, "discoveryAttempt") ? options.discoveryAttempt : attemptSidecar(attemptCount) } : {}),
      ...(options.includeRecovery ? { discoveryRecovery: Object.hasOwn(options, "discoveryRecovery") ? options.discoveryRecovery : recovery } : {}) } }
  const tasks = new Map([[target.id, target], [repair.id, repair]])
  const state = taskGraphState(snapshot, 2, new Map([...tasks].map(([id, task]) => [id, { status: task.status, failureReason: task.failureReason }])), [])
  return { rootTaskId: "root-1", snapshot, item: { id: "task_graph:root-1", revision: 2, content: snapshot, createdAt: new Date(0) }, state, tasks }
}

function loadedAnalyst(resultOverride?: unknown): LoadedGraph {
  const result = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence: [], summary: "No findings" }
  const envelope = { finalItemId: "final-analyst", finalText: JSON.stringify(result), status: "completed", stepCount: 1, structuredResult: result, toolCallCount: 1,
    taskGraphVerificationReport: { ...report, criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }] } }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [{
    key: "analyst", templateId: "analyst", goal: "Analyze findings", successCriteria: ["Return findings"], dependsOn: [], depth: 1,
    taskId: "analyst-task", verification: analystVerification, verificationDisposition: "typed",
  }] })
  const task: GraphTaskRow = { id: "analyst-task", status: "completed", role: "analyst", taskType: "job_analysis",
    expectedOutputSchema: TASK_GRAPH_TEMPLATES.analyst.expectedOutputSchema, allowedActions: TASK_GRAPH_TEMPLATES.analyst.allowedActions,
    attemptCount: 1, failureReason: null, result: envelope }
  const state = taskGraphState(snapshot, 2, new Map([[task.id, { status: task.status, failureReason: task.failureReason }]]), [])
  return { rootTaskId: "root-1", snapshot, item: { id: "task_graph:root-1", revision: 2, content: snapshot, createdAt: new Date(0) },
    state, tasks: new Map([[task.id, resultOverride === undefined ? task : { ...task, result: resultOverride }]]) }
}

function objectiveWaveLoaded(): LoadedGraph {
  const marker = { schemaVersion: "agent-harness.v2.objective-tailor-graph.v1", sourceNodeCount: 2,
    slots: [{ slotId: "tailor-1", sourceAnalystNodeKey: "analyst", writerNodeKey: "writer", reviewerNodeKey: "reviewer" }] }
  const snapshot = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, objectiveTailor: marker, nodes: [
    { key: "scout", templateId: "scout", goal: "Find roles", successCriteria: ["Return candidates"], dependsOn: [], depth: 1,
      taskId: "scout-task", verification, verificationDisposition: "typed" },
    { key: "analyst", templateId: "analyst", goal: "Analyze source", successCriteria: ["Analyze candidates"], dependsOn: ["scout"], depth: 2,
      taskId: "analyst-task", verification: analystVerification, verificationDisposition: "typed" },
    { key: "writer", templateId: "cover_letter_writer", goal: "Draft", successCriteria: ["Save draft"], dependsOn: ["analyst"], depth: 3,
      taskId: "writer-task", verificationDisposition: "specialized" },
    { key: "reviewer", templateId: "cover_letter_reviewer", goal: "Review", successCriteria: ["Review exact draft"], dependsOn: ["writer"], depth: 4,
      taskId: "reviewer-task", verificationDisposition: "specialized" },
  ] })
  const tasks = new Map([
    ["scout-task", { id: "scout-task", status: "queued", role: "scout", taskType: "job_discovery", failureReason: null, result: null }],
    ["analyst-task", { id: "analyst-task", status: "queued", role: "analyst", taskType: "job_analysis", failureReason: null, result: null }],
    ["writer-task", { id: "writer-task", status: "queued", role: "writer", taskType: "cover_letter_draft", failureReason: null, result: null }],
    ["reviewer-task", { id: "reviewer-task", status: "queued", role: "reviewer", taskType: "cover_letter_review", failureReason: null, result: null }],
  ] as const)
  const statuses = new Map([...tasks].map(([id, task]) => [id, { status: task.status as "queued", failureReason: null }]))
  const state = taskGraphState(snapshot, 2, statuses, [])
  return { rootTaskId: "root-1", snapshot, item: { id: "task-graph:root-1", revision: 2, content: snapshot, createdAt: new Date(0) },
    state, tasks, discoveryTurnEligibility: "ordinary" }
}

describe("current TaskGraph query footprint projection", () => {
  it("projects a setup cue only from an exact owner-scoped failed current attempt", () => {
    const binding = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
      nodeKey: "scout", taskId: "child-1", attemptCount: 2 }
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1",
      parentTaskId: "root-1", turnLeaseOwner: "turn-lease", turnLeaseVersion: 1,
      parentLeaseOwner: "root-lease", parentAttemptCount: 1 }
    const cue = createTaskGraphTerminalFailureCue({ ...binding, status: "failed", retry: false,
      failureReason: "selected_job_context_unavailable", hasNative: false, hasRepair: false,
      templateId: "scout", role: "scout", taskType: "job_discovery", turnEligibility: "ordinary" })!
    const fixture = loaded({ status: "failed", failureReason: "task_graph_verification_unverified", attemptCount: 2,
      result: { status: "failed", taskGraphVerificationReport: unverifiedReport, taskGraphTerminalFailureCue: cue } })
    const projected = currentTaskGraph(fixture, scope).nodes[0]!
    expect(projected.executionFailureCategory).toBe("execution_setup_unavailable")
    expect(projected.failureReason).toBe("task_graph_verification_unverified")
    expect(projected.verificationReport).toEqual(unverifiedReport)
    expect(JSON.stringify(projected.resultProjection)).not.toContain("taskGraphTerminalFailureCue")
    expect(JSON.stringify(projected.resultProjection)).not.toContain("user-1")

    expect(currentTaskGraph(fixture).nodes[0]?.executionFailureCategory).toBeUndefined()
    expect(currentTaskGraph(fixture, { ...scope, userId: "foreign-user" }).nodes[0]?.executionFailureCategory).toBeUndefined()
    expect(currentTaskGraph(fixture, { ...scope, turnId: "foreign-turn" }).nodes[0]?.executionFailureCategory).toBeUndefined()
    expect(currentTaskGraph(fixture, { ...scope, rootTaskId: "foreign-root" }).nodes[0]?.executionFailureCategory).toBeUndefined()
    const staleFixture = loaded({ status: "failed", failureReason: "task_graph_verification_unverified", attemptCount: 3,
      result: { status: "failed", taskGraphVerificationReport: unverifiedReport, taskGraphTerminalFailureCue: cue } })
    expect(currentTaskGraph(staleFixture, scope).nodes[0]?.executionFailureCategory).toBeUndefined()
  })

  it("keeps query footprints limited to ordinary Turns while retaining generic health observations", () => {
    const ordinary = currentTaskGraph(loaded({ turn: "ordinary" }))
    expect(ordinary.discoveryTurnEligibility).toBe("ordinary")
    expect(ordinary.nodes[0]?.discoveryQueryFootprint).toEqual(footprint)
    for (const turn of ["scheduled", "unknown"] as const) {
      const projected = currentTaskGraph(loaded({ turn }))
      expect(projected).not.toHaveProperty("discoveryTurnEligibility")
      expect(projected.nodes[0]).not.toHaveProperty("discoveryQueryFootprint")
      expect(projected.nodes[0]?.discoveryAttemptHealth).toEqual(health)
    }
  })

  it("preserves the valid completed Scout projection after validating its independent sidecars", () => {
    const graph = currentTaskGraph(loaded())
    const node = graph.nodes[0]!

    expect(node.resultProjection).toEqual(projectTaskGraphResult("scout", "completed", canonicalScoutEnvelope))
    expect(node.discoveryAttemptHealth).toEqual(health)
    expect(node.discoveryQueryFootprint).toEqual(footprint)
    expect(node.verificationReport).toEqual(report)
    expect(graph.discoveryTurnEligibility).toBe("ordinary")
  })

  it("omits an attempt footprint from a mismatched persisted attempt", () => {
    const node = currentTaskGraph(loaded({ attemptCount: 2, discoveryAttempt: attemptSidecar(1) })).nodes[0]!
    expect(node.resultProjection?.availability).toBe("unavailable")
    expect(node).not.toHaveProperty("discoveryAttemptHealth")
    expect(node).not.toHaveProperty("discoveryQueryFootprint")
  })

  it("does not project completed recovery metadata without a persisted producer", () => {
    const withoutAttempt = currentTaskGraph(loaded({ includeAttempt: false })).nodes[0]!
    expect(withoutAttempt.resultProjection).toEqual(projectTaskGraphResult("scout", "completed", canonicalScoutEnvelope))
    expect(withoutAttempt).not.toHaveProperty("discoveryAttemptHealth")
    expect(currentTaskGraph(loaded({ discoveryRecovery: recovery })).nodes[0]?.resultProjection?.availability).toBe("unavailable")
  })

  it("keeps malformed, conflicting, out-of-scope and unknown discovery metadata unavailable", () => {
    const invalid = [
      loaded({ discoveryAttempt: { ...attemptSidecar(), attemptCount: 2 } }),
      loaded({ discoveryAttempt: { ...attemptSidecar(), unexpected: true } }),
      loaded({ discoveryAttempt: { ...attemptSidecar(), queryFootprint: { ...footprint, unexpected: true } } }),
      loaded({ discoveryRecovery: { ...recovery, attemptCount: 2 } }),
      loaded({ discoveryRecovery: { ...recovery, unexpected: true } }),
      loaded({ role: "analyst" }), loaded({ taskType: "private_research" }),
      loaded({ allowedActions: [...TASK_GRAPH_TEMPLATES.scout.allowedActions, "private.tool"] }),
      loaded({ contextIsObject: false }), loaded({ hasPrivateSelectionContext: true }),
      loaded({ registeredScoutEnvelope: { ...scoutEnvelope, taskType: "private_research" } }),
      loaded({ result: { ...validScoutResultWithSidecars, unknownMetadata: true } }),
      loaded({ result: { ...validScoutResultWithSidecars, structuredResult: { ...scoutResult, privateField: true } } }),
    ]
    for (const graph of invalid) expect(currentTaskGraph(graph).nodes[0]?.resultProjection?.availability).toBe("unavailable")
  })

  it("preserves the existing health and footprint outputs when new projection stripping is inapplicable", () => {
    const node = currentTaskGraph(loaded({ contextIsObject: false })).nodes[0]!
    expect(node.resultProjection?.availability).toBe("unavailable")
    expect(node.discoveryAttemptHealth).toEqual(health)
    expect(node.discoveryQueryFootprint).toEqual(footprint)
  })

  it("preserves validated verification and repair provenance and current node order", () => {
    const fixture = loadedRepair()
    const repairNode = fixture.snapshot!.nodes[1]!
    const repairTask = fixture.tasks.get(repairNode.taskId)!
    const repairResult = repairTask.result as Record<string, unknown>
    const parsedReport = parseTaskGraphVerificationReport(repairResult.taskGraphVerificationReport, ["candidate-count"])
    expect(parsedReport).toEqual(report)
    expect(parseTaskGraphRepairReceipt(repairResult.taskGraphRepairReceipt, {
      repairOf: repairNode.repairOf, repairNodeKey: repairNode.key, repairTaskId: repairNode.taskId, report: parsedReport,
    })).toBeDefined()
    const graph = currentTaskGraph(fixture)
    expect(graph.nodes.map(node => node.key)).toEqual(["target", "repair"])
    expect(graph.nodes[0]?.verificationReport).toEqual(failedReport)
    expect(graph.nodes[1]).toMatchObject({ repairOf: { nodeKey: "target", taskId: "target-task" }, verificationReport: report })
    expect(graph.nodes[1]?.repairReceipt).toMatchObject({ repairTaskId: "repair-task", evidenceDigest: report.evidenceDigest })
    expect(graph.nodes[1]?.resultProjection).toEqual(projectTaskGraphResult("scout", "completed", canonicalScoutEnvelope))
    expect(graph.nodes[1]).not.toHaveProperty("discoveryAttemptHealth")
    expect(graph.nodes[1]).not.toHaveProperty("discoveryQueryFootprint")
  })

  it("projects a repaired Scout with the real current discovery attempt and repair receipt", async () => {
    const fence = { taskId: "repair-task", rootTaskId: "root-1", sessionId: "session-1", turnId: "turn-1", attemptCount: 2 }
    const collector = createChildDiscoveryAttemptCollector(fence)
    const sink = new InMemoryToolLifecycleSink()
    const lifecycle = new ToolLifecycle({ sink, onDiscoveryAttemptLifecycleEvent: event => collector.observeLifecycleEvent(event) })
    const discoveryFence: JobDiscoveryExecutionFence = { userId: "user-1", ...fence, role: "scout", leaseOwner: "lease-1" }
    const client: JobDiscoveryClient = {
      discover: async request => ({
        jobs: [{ id: candidateJobId, title: "Software Engineer", company: "Example", location: "Dublin", url: "https://example.test/jobs/1",
          description: "Synthetic local fixture", fullDescription: "Synthetic local fixture", salary: null, logo: null,
          source: "greenhouse", evidenceRefs: ["evidence-1"] }],
        evidence: [{ evidenceId: "evidence-1", jobId: candidateJobId, kind: "source", source: "greenhouse",
          url: "https://example.test/jobs/1", summary: "Synthetic local fixture" }],
        nextCursor: null,
        usage: { ledgerKey: "local-test-ledger", toolName: "jobs.discover", toolVersion: "1", toolCallId: request.toolCallId,
          sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId, requests: 1, jobsProcessed: 1,
          jobsSucceeded: 1, jobsFailed: 0, providerFailures: 0, aiCalls: 0, providers: ["greenhouse"], estimatedCostUsd: 0, durationMs: 1 },
      }),
    }
    const tool = createJobsDiscoverTool({ client, fence: discoveryFence,
      onEffectiveCriteria: (context, capture) => collector.observeEffectiveCriteria(context, capture) }) as RuntimeToolDefinition
    const router = new ToolRouter(new ToolRegistry([tool]), lifecycle, new PolicyEngine({ snapshot: { version: "policy.v1", rules: [{
      id: "test-discovery-write", roles: ["subagent"], tools: ["jobs.discover"], toolVersions: ["1"], risks: ["internal_write"],
      domains: ["jobs"], requiredCapabilities: ["read"], outcome: "allow", reasonCode: "test_discovery_allowed", reason: "Synthetic local fixture",
    }] } }))
    const result = await router.execute({ scope: { userId: "user-1" }, sessionId: fence.sessionId, turnId: fence.turnId,
      stepId: "repair-step", taskId: fence.taskId, rootTaskId: fence.rootTaskId, actorRole: "subagent", capabilities: ["read"],
      signal: new AbortController().signal },
    { id: "repair-discovery-call", toolName: "jobs.discover", toolVersion: "1",
      input: { targetRoles: ["Software Engineer"], targetLocations: ["Dublin"], source: "greenhouse", pageSize: 10 } })
    expect(result.status).toBe("completed")
    expect(sink.events.map(event => event.phase)).toEqual(["started", "completed"])
    const discoveryAttempt = collector.sidecar()
    expect(discoveryAttempt).toMatchObject({ attemptCount: fence.attemptCount,
      health: { attemptedCalls: 1, completedCalls: 1, candidateCount: 1 },
      queryFootprint: { availability: "available", calls: [{
        criteria: { targetRoles: ["Software Engineer"], targetLocations: ["Dublin"], source: "greenhouse", pageSize: 10, hasCursor: false },
        outcome: "completed", requestCount: 1, observedCandidateCount: 1,
      }] } })

    const graph = currentTaskGraph(loadedRepair({ includeAttempt: true, discoveryAttempt }))
    const node = graph.nodes[1]!

    expect(node.resultProjection).toEqual(projectTaskGraphResult("scout", "completed", canonicalScoutEnvelope))
    expect(node).toMatchObject({
      repairOf: { graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-task", criterionIds: ["candidate-count"] },
      verificationReport: report,
      repairReceipt: { graphRootTaskId: "root-1", targetTaskId: "target-task", repairTaskId: "repair-task", evidenceDigest: report.evidenceDigest },
    })
    expect(graph.nodes.map(item => item.key)).toEqual(["target", "repair"])
    expect(node).not.toHaveProperty("discoveryAttemptHealth")
    expect(node).not.toHaveProperty("discoveryQueryFootprint")
    expect(JSON.stringify(node.resultProjection)).not.toContain("discoveryAttempt")
  })

  it("keeps repaired results unavailable for stale or malformed attempts and any recovery sidecar", () => {
    const invalid = [
      loadedRepair({ includeAttempt: true, discoveryAttempt: attemptSidecar(1) }),
      loadedRepair({ includeAttempt: true, discoveryAttempt: { ...attemptSidecar(2), unknown: true } }),
      loadedRepair({ includeAttempt: true, discoveryAttempt: { ...attemptSidecar(2), health: { ...health, unknown: true } } }),
      loadedRepair({ includeAttempt: true, discoveryAttempt: { ...attemptSidecar(2), queryFootprint: { ...footprint, unknown: true } } }),
      loadedRepair({ includeAttempt: true, includeRecovery: true }),
      loadedRepair({ includeAttempt: true, includeRecovery: true, discoveryRecovery: { ...recovery, attemptCount: 2 } }),
      loadedRepair({ includeAttempt: true, includeRecovery: true, discoveryRecovery: { ...recovery, unknown: true } }),
      loadedRepair({ includeAttempt: true, extraResult: { unknownMetadata: true } }),
      loadedRepair({ includeAttempt: true, taskRole: "analyst" }),
      loadedRepair({ includeAttempt: true, taskType: "private_research" }),
    ]
    for (const fixture of invalid) {
      expect(currentTaskGraph(fixture).nodes[1]?.resultProjection?.availability).toBe("unavailable")
      expect(currentTaskGraph(fixture).nodes[1]).not.toHaveProperty("discoveryAttemptHealth")
      expect(currentTaskGraph(fixture).nodes[1]).not.toHaveProperty("discoveryQueryFootprint")
    }
  })

  it("keeps a repair result fail-closed when its persisted repair proof drifts", () => {
    const base = loadedRepair()
    const receipt = (base.tasks.get("repair-task")!.result as Record<string, unknown>).taskGraphRepairReceipt as Record<string, unknown>
    const missingReceipt = loadedRepair({ includeReceipt: false })
    const missingReport = loadedRepair({ report: undefined })
    const malformedReport = loadedRepair({ report: { ...report, unknown: true } })
    const mismatchedEvidence = loadedRepair({ report: { ...report, evidenceDigest: "c".repeat(64) } })
    const forgedReceipts = [
      { ...receipt, graphRootTaskId: "foreign-root" },
      { ...receipt, targetNodeKey: "foreign-target-node" },
      { ...receipt, targetTaskId: "foreign-target-task" },
      { ...receipt, criterionIds: ["foreign-criterion"] },
      { ...receipt, repairNodeKey: "foreign-repair-node" },
      { ...receipt, repairTaskId: "foreign-repair-task" },
      { ...receipt, evidenceDigest: "c".repeat(64) },
    ]

    expect(() => currentTaskGraph(missingReceipt)).toThrow("task_graph_verification_report_invalid")
    expect(() => currentTaskGraph(missingReport)).toThrow("task_graph_verification_report_invalid")
    expect(() => currentTaskGraph(malformedReport)).toThrow("task_graph_verification_report_invalid")
    expect(() => currentTaskGraph(mismatchedEvidence)).toThrow("task_graph_verification_report_invalid")
    for (const forged of forgedReceipts) {
      expect(() => currentTaskGraph(loadedRepair({ receipt: forged }))).toThrow("task_graph_verification_report_invalid")
    }
    expect(() => currentTaskGraph(loadedRepair({ repairRootTaskId: "foreign-root" })))
      .toThrow("task_graph_verification_report_invalid")
    expect(() => currentTaskGraph(loadedRepair({ repairTargetTaskId: "foreign-target-task" })))
      .toThrow("task_graph_snapshot_repair_invalid")
  })

  it("keeps the canonical envelope byte bound after removing a verified report", () => {
    const analystResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence: [], summary: "No findings" }
    const canonicalBase = { finalItemId: "final-analyst", finalText: "", status: "completed", stepCount: 1,
      structuredResult: analystResult, toolCallCount: 1 }
    const finalText = "x".repeat(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT - Buffer.byteLength(JSON.stringify(canonicalBase), "utf8") - 8)
    const canonicalEnvelope = { ...canonicalBase, finalText }
    const reportWithAnalystCriterion = { ...report, criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }] }
    const storedEnvelope = { ...canonicalEnvelope, taskGraphVerificationReport: reportWithAnalystCriterion }

    expect(Buffer.byteLength(JSON.stringify(canonicalEnvelope), "utf8")).toBe(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT - 8)
    expect(Buffer.byteLength(JSON.stringify(storedEnvelope), "utf8")).toBeGreaterThan(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT)
    expect(currentTaskGraph(loadedAnalyst(storedEnvelope)).nodes[0]?.resultProjection)
      .toEqual(projectTaskGraphResult("analyst", "completed", canonicalEnvelope))

    const oversizedCanonical = { ...canonicalEnvelope, finalText: `${finalText}${"x".repeat(16)}` }
    const oversizedStored = { ...oversizedCanonical, taskGraphVerificationReport: reportWithAnalystCriterion }
    expect(currentTaskGraph(loadedAnalyst(oversizedStored)).nodes[0]?.resultProjection?.availability).toBe("unavailable")
  })

  it("keeps the canonical repaired envelope boundary after validating all repair sidecars", () => {
    const canonicalBase = { ...canonicalScoutEnvelope, finalText: "" }
    const finalText = "x".repeat(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT - Buffer.byteLength(JSON.stringify(canonicalBase), "utf8") - 8)
    const canonicalEnvelope = { ...canonicalBase, finalText }
    expect(Buffer.byteLength(JSON.stringify(canonicalEnvelope), "utf8")).toBe(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT - 8)

    const fixture = loadedRepair({ includeAttempt: true, extraResult: { finalText } })
    const stored = fixture.tasks.get("repair-task")?.result
    expect(Buffer.byteLength(JSON.stringify(stored), "utf8")).toBeGreaterThan(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT)
    expect(currentTaskGraph(fixture).nodes[1]?.resultProjection)
      .toEqual(projectTaskGraphResult("scout", "completed", canonicalEnvelope))

    const oversizedFinalText = `${finalText}${"x".repeat(16)}`
    const oversizedCanonical = { ...canonicalBase, finalText: oversizedFinalText }
    expect(Buffer.byteLength(JSON.stringify(oversizedCanonical), "utf8")).toBeGreaterThan(TASK_GRAPH_RESULT_SOURCE_BYTE_LIMIT)
    expect(currentTaskGraph(loadedRepair({ includeAttempt: true, extraResult: { finalText: oversizedFinalText } }))
      .nodes[1]?.resultProjection?.availability).toBe("unavailable")
  })

  it("keeps malformed verification sidecars on the existing fail-closed path", () => {
    const malformedReport = { ...report, unexpected: "extra" }
    const malformed = loaded({ result: { ...validScoutResultWithSidecars, taskGraphVerificationReport: malformedReport } })
    expect(() => currentTaskGraph(malformed)).toThrow("task_graph_verification_report_invalid")

    const malformedReceipt = loaded({ result: { ...validScoutResultWithSidecars, taskGraphRepairReceipt: { unexpected: true } } })
    expect(() => currentTaskGraph(malformedReceipt)).toThrow("task_graph_verification_report_invalid")
  })

  it("leaves the existing non-Scout role projection unchanged", () => {
    const node = currentTaskGraph(loadedAnalyst()).nodes[0]!
    expect(node.resultProjection).toEqual(projectTaskGraphResult("analyst", "completed", {
      finalItemId: "final-analyst", finalText: JSON.stringify({ schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence: [], summary: "No findings" }),
      status: "completed", stepCount: 1,
      structuredResult: { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence: [], summary: "No findings" },
      toolCallCount: 1,
    }))
  })

  it("returns only an exact owner-read Objective Tailor marker and rejects task-role drift", () => {
    const current = objectiveWaveLoaded(), projection = currentTaskGraph(current)
    expect(projection.objectiveTailor).toEqual(current.snapshot?.objectiveTailor)
    expect(projection.revision).toBe(current.item?.revision)
    expect(projection.discoveryTurnEligibility).toBe("ordinary")
    const tasks = new Map(current.tasks)
    tasks.set("writer-task", { ...tasks.get("writer-task")!, role: "reviewer" })
    expect(() => currentTaskGraph({ ...current, tasks })).toThrow("task_graph_objective_tailor_current_invalid")
  })

  it("rejects a present marker missing from the state or a source plan projection mismatch", () => {
    const current = objectiveWaveLoaded()
    const { objectiveTailor: _marker, ...stateWithoutMarker } = current.state!
    expect(() => currentTaskGraph({ ...current, state: stateWithoutMarker as LoadedGraph["state"] }))
      .toThrow("task_graph_objective_tailor_current_invalid")
    const mutatedState = { ...current.state!, nodes: current.state!.nodes.map((node, index) => index === 1 ? { ...node, goal: "Changed source goal" } : node) }
    expect(() => currentTaskGraph({ ...current, state: mutatedState })).toThrow("task_graph_objective_tailor_current_invalid")
  })

  it("rejects a marked graph outside ordinary owner-read eligibility", () => {
    expect(() => currentTaskGraph({ ...objectiveWaveLoaded(), discoveryTurnEligibility: "scheduled" }))
      .toThrow("task_graph_objective_tailor_current_invalid")
  })
})

describe("current TaskGraph active child deadline advisory", () => {
  function withDeadline(status: string, deadlineAt: unknown, observedAt: unknown = "2026-11-23T12:00:00.000Z") {
    const base = loaded({ turn: "ordinary" }), task = base.tasks.get("child-1")!
    const liveTask = { ...task, status: status as typeof task.status, result: status === "completed" ? task.result : null, absoluteDeadlineAt: deadlineAt, deadlineObservedAt: observedAt }
    const state = taskGraphState(base.snapshot!, 2, new Map([["child-1", { status: liveTask.status, failureReason: null }]]), [])
    return currentTaskGraph({ ...base, state, tasks: new Map([["child-1", liveTask]]) })
  }

  it("projects only a future deadline for an active child outside the existing node shape", () => {
    const projected = withDeadline("running", "2026-11-23T12:30:00.000Z")
    expect(projected.activeChildDeadlines).toEqual({ revision: 2, observedAt: "2026-11-23T12:00:00.000Z",
      entries: [{ nodeKey: "scout", deadlineAt: "2026-11-23T12:30:00.000Z" }] })
    expect(projected.nodes[0]).not.toHaveProperty("absoluteDeadlineAt")
    expect(JSON.stringify(projected.activeChildDeadlines)).not.toContain("child-1")
  })

  it("keeps deadline entries in persisted graph node order independent of task row order", () => {
    const base = loaded({ turn: "ordinary" }), template = base.snapshot!.nodes[0]!
    const snapshot = { ...base.snapshot!, nodes: ["first", "second", "third"].map((key, index) => ({
      ...template, key, taskId: `child-${index + 1}`,
    })) }
    const task = (id: string) => ({ ...base.tasks.get("child-1")!, id, status: "running" as const, result: null,
      absoluteDeadlineAt: "2026-11-23T12:30:00.000Z", deadlineObservedAt: "2026-11-23T12:00:00.000Z" })
    const tasks = new Map([["child-3", task("child-3")], ["child-1", task("child-1")], ["child-2", task("child-2")]])
    const state = taskGraphState(snapshot, 2, new Map([...tasks].map(([id, row]) => [id, { status: row.status, failureReason: null }])), [])
    const projected = currentTaskGraph({ ...base, snapshot, state, tasks })
    expect(projected.activeChildDeadlines?.entries.map(entry => entry.nodeKey)).toEqual(["first", "second", "third"])
  })

  it.each(["queued", "running", "retrying", "waiting", "waiting_for_user"])("accepts only active status %s", status => {
    expect(withDeadline(status, "2026-11-23T12:30:00.000Z").activeChildDeadlines?.entries).toHaveLength(1)
  })

  it.each([
    ["completed", "2026-11-23T12:30:00.000Z", "2026-11-23T12:00:00.000Z"],
    ["running", "2026-11-23T11:59:59.999Z", "2026-11-23T12:00:00.000Z"],
    ["running", "not-a-date", "2026-11-23T12:00:00.000Z"],
    ["running", "2026-11-23T12:30:00.000Z", "not-a-date"],
    ["running", null, "2026-11-23T12:00:00.000Z"],
  ])("omits terminal, expired, malformed or absent deadline %s", (status, deadlineAt, observedAt) => {
    expect(withDeadline(status, deadlineAt, observedAt).activeChildDeadlines).toBeUndefined()
  })

  it("remains compatible with an older graph fixture that has no deadline columns", () => {
    expect(currentTaskGraph(loaded({ turn: "ordinary" })).activeChildDeadlines).toBeUndefined()
  })
})
