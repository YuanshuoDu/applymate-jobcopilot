import { describe, expect, it, vi } from "vitest"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { TaskGraphNodeProposal } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "./task-graph-pg-verification.js"
import type { TaskGraphSourceCheckpoint } from "./task-graph-pg-source-provenance.js"
import type { Queryable } from "./pg-store-persistence.js"
import { materializeTaskGraphDependencyContext } from "./task-graph-dependency-context.js"
import type { ScopedDependencyResult } from "./task-graph-dependency-context.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import type { TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { collectTaskGraphRepairRetryExhaustedCriteria, findTaskGraphRepairRootTarget } from "./task-graph-repair-retry-witness.js"
import type { TaskGraphSnapshot } from "./task-graph-snapshot.js"

type Node = TaskGraphSnapshot["nodes"][number]
type Attempt = Readonly<{ node: Node; status: string; result: unknown; context: unknown; checkpoint: TaskGraphSourceCheckpoint | null | undefined }>
const identity = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const execution = { ...identity, stepId: "step-1", turnLeaseOwner: "turn-owner", turnLeaseVersion: 4,
  parentLeaseOwner: "root-owner", parentAttemptCount: 1 }
const sourceVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout" as const,
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte" as const, minimum: 1 } }],
}
const targetVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
  criteria: [{ id: "membership", check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: "scout-source" } }],
}
const repairRelation = { graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-task", criterionIds: ["membership"] }

function node(options: Partial<Node> & Pick<Node, "key" | "taskId" | "templateId">): Node {
  const contract = options.templateId === "scout" ? sourceVerification : targetVerification
  return {
    key: options.key, taskId: options.taskId, templateId: options.templateId,
    goal: options.goal ?? `Goal for ${options.key}`, successCriteria: options.successCriteria ?? ["Return verified evidence"],
    dependsOn: options.dependsOn ?? [], depth: options.depth ?? 1, verificationDisposition: "typed",
    verification: options.verification ?? contract,
    ...(options.repairOf ? { repairOf: options.repairOf } : {}),
  } as Node
}

function scoutDependency(key: string, taskId: string, jobId: string, evidenceDigest = "a".repeat(64), sourceIntent?: ScopedDependencyResult["sourceIntent"]): ScopedDependencyResult {
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
    candidates: [{ jobId, source: "greenhouse", url: null, evidenceIds: [`read:job:${jobId}`] }],
    evidence: [{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "greenhouse" }], summary: "One candidate",
  }
  const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
    criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
    evidenceDigest, resultDigest: taskGraphResultDigest(structuredResult) }
  return {
    ...identity, key, taskId, status: "completed", role: "scout",
    expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
    verificationDisposition: "typed", verification: sourceVerification,
    result: { finalItemId: `final-${taskId}`, finalText: JSON.stringify(structuredResult), status: "completed",
      stepCount: 1, toolCallCount: 1, structuredResult, taskGraphVerificationReport: report },
    ...(sourceIntent ? { sourceIntent } : {}),
  }
}

function projectHistory(dependencies: readonly ScopedDependencyResult[]): unknown {
  return materializeTaskGraphDependencyContext({}, identity, dependencies.map(item => item.key), dependencies)
}

function attempt(options: { key: string; taskId: string; repairOf?: typeof repairRelation; dependsOn?: readonly string[];
  result?: unknown; context?: unknown; checkpoint?: TaskGraphSourceCheckpoint | null }): Attempt {
  const attemptNode = node({ key: options.key, taskId: options.taskId, templateId: "analyst",
    dependsOn: options.dependsOn ?? ["scout-source"], repairOf: options.repairOf ?? repairRelation })
  return { node: attemptNode, status: "failed", result: options.result ?? {}, context: options.context ?? {}, checkpoint: options.checkpoint }
}

function scheduleInput(dependencies: readonly string[] = ["scout-source"]): TaskGraphScheduleInput {
  const proposalNode: TaskGraphNodeProposal = {
    key: "repair-next", templateId: "analyst", goal: "Repair the unresolved membership result",
    successCriteria: ["Return verified evidence"], dependsOn: dependencies, verification: targetVerification, repairOf: repairRelation,
  }
  return { scope: execution, proposal: { expectedRevision: 4, nodes: [proposalNode] }, templates: {} }
}

function queryClient(options: { dependencies: readonly ScopedDependencyResult[]; consumedInput?: boolean; scope?: Partial<typeof identity>;
  rowIdByKey?: Readonly<Record<string, string>> }): { client: Queryable; query: ReturnType<typeof vi.fn> } {
  const rows = new Map(options.dependencies.map(dependency => [dependency.taskId, {
    id: options.rowIdByKey?.[dependency.key] ?? dependency.taskId, status: dependency.status, role: dependency.role,
    failureReason: null, attemptCount: 1, taskType: "research", allowedActions: [],
    expectedOutputSchema: dependency.expectedOutputSchema, result: dependency.result, context: {},
    sessionId: options.scope?.sessionId ?? identity.sessionId, turnId: options.scope?.turnId ?? identity.turnId,
    rootTaskId: options.scope?.rootTaskId ?? identity.rootTaskId, parentTaskId: identity.parentTaskId,
    userId: options.scope?.userId ?? identity.userId,
  }] as const))
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("WITH current_step AS MATERIALIZED")) return { rows: [{ hasProgress: options.consumedInput === true }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS task') && sql.includes("ANY($1::text[])")) {
      const ids = Array.isArray(values?.[0]) ? values[0] as string[] : []
      return { rows: ids.flatMap(id => rows.has(id) ? [rows.get(id)] : []), rowCount: ids.length }
    }
    return { rows: [], rowCount: 0 }
  })
  return { client: { query } as unknown as Queryable, query }
}

function retryOptions(options: { dependencies?: readonly ScopedDependencyResult[]; attempts?: readonly Attempt[];
  proposalDependencies?: readonly string[]; consumedInput?: boolean; currentInputCheckpoint?: TaskGraphSourceCheckpoint | null;
  checkpointByNode?: ReadonlyMap<string, TaskGraphSourceCheckpoint | null>; rowScope?: Partial<typeof identity>;
  rowIdByKey?: Readonly<Record<string, string>> } = {}) {
  const source = node({ key: "scout-source", taskId: "scout-task", templateId: "scout" })
  const target = node({ key: "target", taskId: "target-task", templateId: "analyst", dependsOn: ["scout-source"] })
  const dependencies = options.dependencies ?? [scoutDependency("scout-source", "scout-task", "job-old")]
  const { client, query } = queryClient({ dependencies, consumedInput: options.consumedInput,
    scope: options.rowScope, rowIdByKey: options.rowIdByKey })
  return {
    client, query, target, graphNodes: [source, target], proposal: scheduleInput(options.proposalDependencies).proposal.nodes[0]!,
    priorAttempts: options.attempts ?? [
      attempt({ key: "repair-1", taskId: "repair-task-1", context: projectHistory([scoutDependency("scout-source", "scout-task", "job-old")]), checkpoint: { inputThroughSequence: 3n } }),
      attempt({ key: "repair-2", taskId: "repair-task-2", context: projectHistory([scoutDependency("scout-source", "scout-task", "job-old")]), checkpoint: { inputThroughSequence: 5n } }),
    ],
    currentInputCheckpoint: options.currentInputCheckpoint,
    sourceInputCheckpointByNodeKey: options.checkpointByNode,
  }
}

describe("TaskGraph repair retry witness", () => {
  it("resolves a nested repair target to the original node and task identity", () => {
    const target = node({ key: "target", taskId: "target-task", templateId: "analyst" })
    const r1 = node({ key: "repair-1", taskId: "repair-task-1", templateId: "analyst", repairOf: repairRelation })
    const r2 = node({ key: "repair-2", taskId: "repair-task-2", templateId: "analyst",
      repairOf: { graphRootTaskId: "root-1", nodeKey: r1.key, taskId: r1.taskId!, criterionIds: ["membership"] } })
    const r3 = node({ key: "repair-3", taskId: "repair-task-3", templateId: "analyst",
      repairOf: { graphRootTaskId: "root-1", nodeKey: r2.key, taskId: r2.taskId!, criterionIds: ["membership"] } })
    const graph = [target, r1, r2, r3]
    expect(findTaskGraphRepairRootTarget(r3, graph, "root-1")).toEqual(target)
    expect(findTaskGraphRepairRootTarget(r3, graph, "another-root")).toBeUndefined()
    expect(findTaskGraphRepairRootTarget({ ...r3, repairOf: { ...r3.repairOf!, taskId: "wrong-task" } }, graph, "root-1")).toBeUndefined()
  })

  it("allows a third equivalent repair only when a current typed Scout proof changed", async () => {
    const current = scoutDependency("scout-source", "scout-task", "job-new", "b".repeat(64))
    const options = retryOptions({ dependencies: [current] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toEqual({ exhaustedCriterionIds: [], canReportPositions: true })
    expect(options.query).toHaveBeenCalledTimes(1)
    expect(options.query.mock.calls[0]?.[0]).toContain('task."id" = ANY($1::text[])')
  })

  it("rejects unchanged verified evidence after cosmetic repair key and wording changes", async () => {
    const options = retryOptions({ proposalDependencies: ["scout-source"] })
    const proposal = { ...options.proposal, key: "repair-renamed", goal: "Use a revised explanation", successCriteria: ["Another wording"] }
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, proposal, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("rejects progress that exists only in an unrelated dependency", async () => {
    const source = scoutDependency("scout-source", "scout-task", "job-old")
    const unrelated = scoutDependency("unrelated-scout", "unrelated-task", "job-new", "c".repeat(64))
    const history = projectHistory([source, scoutDependency("unrelated-scout", "unrelated-task", "job-old", "d".repeat(64))])
    const options = retryOptions({ dependencies: [source, unrelated], proposalDependencies: ["scout-source", "unrelated-scout"],
      attempts: [attempt({ key: "repair-1", taskId: "repair-task-1", context: history }),
        attempt({ key: "repair-2", taskId: "repair-task-2", context: history })] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(["scout-source", "unrelated-scout"]), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("rejects a relevant dependency that was missing from either failed repair context", async () => {
    const source = scoutDependency("scout-source", "scout-task", "job-old")
    const options = retryOptions({ dependencies: [source], attempts: [
      attempt({ key: "repair-1", taskId: "repair-task-1", dependsOn: [], context: {} }),
      attempt({ key: "repair-2", taskId: "repair-task-2", context: projectHistory([source]) }),
    ] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("rejects a forged historical result digest", async () => {
    const source = scoutDependency("scout-source", "scout-task", "job-old")
    const forged = projectHistory([source]) as { taskGraphDependencyResults: { items: Array<Record<string, unknown>> } }
    forged.taskGraphDependencyResults.items[0]!.verification = { ...(forged.taskGraphDependencyResults.items[0]!.verification as object),
      resultDigest: "not-a-sha256-digest" }
    const options = retryOptions({ dependencies: [scoutDependency("scout-source", "scout-task", "job-new", "b".repeat(64))], attempts: [
      attempt({ key: "repair-1", taskId: "repair-task-1", context: forged }),
      attempt({ key: "repair-2", taskId: "repair-task-2", context: projectHistory([source]) }),
    ] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("rejects malformed historical Scout projections even when current verified evidence changed", async () => {
    const old = scoutDependency("scout-source", "scout-task", "job-old")
    const changed = scoutDependency("scout-source", "scout-task", "job-new", "b".repeat(64))
    const valid = projectHistory([old]) as { taskGraphDependencyResults: { items: Array<Record<string, unknown>> } }
    const item = valid.taskGraphDependencyResults.items[0]!, projection = item.result as Record<string, unknown>
    const candidate = (projection.candidates as Array<Record<string, unknown>>)[0]!
    const malformed = [
      { ...projection, candidateCount: 2 },
      { ...projection, candidates: [] },
      { ...projection, candidates: [{ ...candidate, source: ["lever"] }] },
      { ...projection, candidates: [{ ...candidate, evidenceKinds: [["job"]] }] },
    ]
    for (const badProjection of malformed) {
      const history = JSON.parse(JSON.stringify(valid)) as typeof valid
      history.taskGraphDependencyResults.items[0]!.result = badProjection
      const options = retryOptions({ dependencies: [changed], attempts: [
        attempt({ key: "repair-1", taskId: "repair-task-1", context: history }),
        attempt({ key: "repair-2", taskId: "repair-task-2", context: history }),
      ] })
      await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
        currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined }))
        .resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
    }
  })

  it("rejects malformed current Scout rows instead of counting them as new evidence", async () => {
    const old = scoutDependency("scout-source", "scout-task", "job-old")
    const current = scoutDependency("scout-source", "scout-task", "job-new", "b".repeat(64))
    const envelope = current.result as Record<string, unknown>, structured = envelope.structuredResult as Record<string, unknown>
    const candidates = structured.candidates as Array<Record<string, unknown>>
    const malformedCurrent = { ...current, result: { ...envelope, structuredResult: {
      ...structured, candidates: candidates.map(candidate => ({ ...candidate, source: ["lever"] })),
    } } }
    const options = retryOptions({ dependencies: [malformedCurrent], attempts: [
      attempt({ key: "repair-1", taskId: "repair-task-1", context: projectHistory([old]) }),
      attempt({ key: "repair-2", taskId: "repair-task-2", context: projectHistory([old]) }),
    ] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined }))
      .resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("treats a reordered projection as the same per-key evidence", async () => {
    const scoutA = scoutDependency("scout-a", "scout-task-a", "job-a")
    const scoutB = scoutDependency("scout-b", "scout-task-b", "job-b", "b".repeat(64))
    const contract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
      criteria: [{ id: "membership", check: { kind: "findings_from_scout_union" as const, dependencyNodeKeys: ["scout-a", "scout-b"] } }] }
    const target = node({ key: "target", taskId: "target-task", templateId: "analyst", verification: contract,
      dependsOn: ["scout-a", "scout-b"] })
    const graphNodes = [node({ key: "scout-a", taskId: "scout-task-a", templateId: "scout" }),
      node({ key: "scout-b", taskId: "scout-task-b", templateId: "scout" }), target]
    const history = projectHistory([scoutB, scoutA])
    const attempts = [attempt({ key: "repair-1", taskId: "repair-task-1", context: history, dependsOn: ["scout-b", "scout-a"] }),
      attempt({ key: "repair-2", taskId: "repair-task-2", context: history, dependsOn: ["scout-b", "scout-a"] })]
    const { client } = queryClient({ dependencies: [scoutA, scoutB] })
    const proposal = { ...scheduleInput().proposal.nodes[0]!, dependsOn: ["scout-a", "scout-b"] }
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ client, input: scheduleInput(), rootTarget: target, proposal, graphNodes, priorAttempts: attempts,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("requires fresh proof for every criterion in a grouped repair", async () => {
    const contract = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
      criteria: [
        { id: "membership-a", check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: "scout-a" } },
        { id: "membership-b", check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: "scout-b" } },
      ] }
    const relation = { ...repairRelation, criterionIds: ["membership-a", "membership-b"] }
    const sourceA = scoutDependency("scout-a", "scout-task-a", "job-a")
    const sourceB = scoutDependency("scout-b", "scout-task-b", "job-b", "b".repeat(64))
    const target = node({ key: "target", taskId: "target-task", templateId: "analyst", verification: contract,
      dependsOn: ["scout-a", "scout-b"] })
    const graphNodes = [node({ key: "scout-a", taskId: "scout-task-a", templateId: "scout" }),
      node({ key: "scout-b", taskId: "scout-task-b", templateId: "scout" }), target]
    const history = projectHistory([sourceA, sourceB])
    const attempts = [attempt({ key: "repair-1", taskId: "repair-task-1", repairOf: relation, dependsOn: ["scout-a", "scout-b"], context: history }),
      attempt({ key: "repair-2", taskId: "repair-task-2", repairOf: relation, dependsOn: ["scout-a", "scout-b"], context: history })]
    const currentA = scoutDependency("scout-a", "scout-task-a", "job-a-new", "c".repeat(64))
    const { client } = queryClient({ dependencies: [currentA, sourceB] })
    const input = scheduleInput(["scout-a", "scout-b"])
    const proposal = { ...input.proposal.nodes[0]!, repairOf: relation }
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ client, input, rootTarget: target, proposal, graphNodes, priorAttempts: attempts,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined }))
      .resolves.toEqual({ exhaustedCriterionIds: ["membership-b"], canReportPositions: false })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ client, input, rootTarget: target, proposal, graphNodes, priorAttempts: attempts,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined }))
      .resolves.toEqual({ exhaustedCriterionIds: ["membership-b"], canReportPositions: false })
  })

  it("reuses one exact consumed-input proof for grouped criteria at the same checkpoint", async () => {
    const relation = { ...repairRelation, criterionIds: ["membership-a", "membership-b"] }
    const verification = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
      criteria: ["membership-a", "membership-b"].map(id => ({ id,
        check: { kind: "findings_from_scout_dependency" as const, dependencyNodeKey: "scout-source" } })) }
    const source = node({ key: "scout-source", taskId: "scout-task", templateId: "scout" })
    const target = node({ key: "target", taskId: "target-task", templateId: "analyst", verification })
    const graphNodes = [source, target], input = scheduleInput()
    const proposal = { ...input.proposal.nodes[0]!, repairOf: relation }
    const old = scoutDependency("scout-source", "scout-task", "job-old")
    const attempts = [attempt({ key: "repair-1", taskId: "repair-task-1", repairOf: relation, context: projectHistory([old]), checkpoint: { inputThroughSequence: 3n } }),
      attempt({ key: "repair-2", taskId: "repair-task-2", repairOf: relation, context: projectHistory([old]), checkpoint: { inputThroughSequence: 5n } })]
    const { client, query } = queryClient({ dependencies: [old], consumedInput: true })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ client, input, rootTarget: target, proposal, graphNodes, priorAttempts: attempts,
      currentInputCheckpoint: { inputThroughSequence: 9n }, sourceInputCheckpointByNodeKey: new Map([
        ["repair-1", { inputThroughSequence: 3n }], ["repair-2", { inputThroughSequence: 5n }],
      ]) })).resolves.toEqual({ exhaustedCriterionIds: [], canReportPositions: true })
    expect(query.mock.calls.filter(([sql]) => sql.includes("WITH current_step AS MATERIALIZED"))).toHaveLength(1)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("withholds positional feedback when provenance is future-dated or mismatched", async () => {
    const options = retryOptions({ currentInputCheckpoint: { inputThroughSequence: 9n }, checkpointByNode: new Map([
      ["repair-1", { inputThroughSequence: 3n }], ["repair-2", { inputThroughSequence: 10n }],
    ]) })
    const input = scheduleInput()
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input, rootTarget: options.target,
      currentInputCheckpoint: { inputThroughSequence: 9n },
      sourceInputCheckpointByNodeKey: new Map([["repair-1", { inputThroughSequence: 3n }], ["repair-2", { inputThroughSequence: 10n }]]) }))
      .resolves.toEqual({ exhaustedCriterionIds: ["membership"], canReportPositions: false })
  })

  it("counts nested repair attempts against their original target and criterion", async () => {
    const source = scoutDependency("scout-source", "scout-task", "job-old")
    const target = node({ key: "target", taskId: "target-task", templateId: "analyst" })
    const first = node({ key: "repair-1", taskId: "repair-task-1", templateId: "analyst", repairOf: repairRelation })
    const secondRelation = { ...repairRelation, nodeKey: first.key, taskId: first.taskId! }
    const second = node({ key: "repair-2", taskId: "repair-task-2", templateId: "analyst", repairOf: secondRelation })
    const graphNodes = [node({ key: "scout-source", taskId: "scout-task", templateId: "scout" }), target, first, second]
    const history = projectHistory([source])
    const attempts = [attempt({ key: first.key, taskId: first.taskId!, repairOf: repairRelation, context: history }),
      attempt({ key: second.key, taskId: second.taskId!, repairOf: secondRelation, context: history })]
    const input = scheduleInput()
    const proposal = { ...input.proposal.nodes[0]!, repairOf: { ...repairRelation, nodeKey: second.key, taskId: second.taskId! } }
    const { client } = queryClient({ dependencies: [source] })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ client, input, rootTarget: target, proposal, graphNodes, priorAttempts: attempts,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("rejects current dependency rows outside the exact owner and task identity", async () => {
    const current = scoutDependency("scout-source", "scout-task", "job-new", "b".repeat(64))
    const options = retryOptions({ dependencies: [current], rowScope: { userId: "foreign-user" } })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input: scheduleInput(), rootTarget: options.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
    const wrongTask = retryOptions({ dependencies: [current], rowIdByKey: { "scout-source": "different-task" } })
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...wrongTask, input: scheduleInput(), rootTarget: wrongTask.target,
      currentInputCheckpoint: undefined, sourceInputCheckpointByNodeKey: undefined })).resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
  })

  it("does not treat a newer cursor with no consumed Root input receipt as progress", async () => {
    const source = scoutDependency("scout-source", "scout-task", "job-old")
    const options = retryOptions({ dependencies: [source], currentInputCheckpoint: { inputThroughSequence: 9n },
      attempts: [attempt({ key: "repair-1", taskId: "repair-task-1", context: projectHistory([source]), checkpoint: { inputThroughSequence: 3n } }),
        attempt({ key: "repair-2", taskId: "repair-task-2", context: projectHistory([source]), checkpoint: { inputThroughSequence: 5n } })] })
    const input = scheduleInput()
    await expect(collectTaskGraphRepairRetryExhaustedCriteria({ ...options, input, rootTarget: options.target,
      currentInputCheckpoint: { inputThroughSequence: 9n },
      sourceInputCheckpointByNodeKey: new Map([["repair-1", { inputThroughSequence: 3n }], ["repair-2", { inputThroughSequence: 5n }]]) }))
      .resolves.toMatchObject({ exhaustedCriterionIds: ["membership"] })
    const query = options.query.mock.calls.find(([sql]) => sql.includes("WITH current_step AS MATERIALIZED"))
    expect(query?.[0]).toContain('input."status" = \'consumed\'')
    expect(query?.[0]).toContain('input."cancelledAt" IS NULL')
    expect(query?.[0]).toContain('consumed."consumedInputIds" @> jsonb_build_array(input."id")')
  })
})
