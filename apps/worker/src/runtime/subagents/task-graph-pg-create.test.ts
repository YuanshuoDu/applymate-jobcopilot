import { Buffer } from "node:buffer"
import { describe, expect, it, vi } from "vitest"
import type pg from "pg"
import { OBJECTIVE_TAILOR_GRAPH_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { createGraphTasks } from "./task-graph-pg-create.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, type TaskGraphScheduleInput } from "./task-graph-command-port.js"
import { createInitialTaskGraphState, TASK_GRAPH_LIMITS, type TaskGraphNodeProposal, type TaskGraphState } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2 } from "../planning/task-graph-verification.js"
import { parseTaskGraphSnapshot, taskGraphFingerprint, taskGraphSnapshot } from "./task-graph-snapshot.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-pg-verification.js"
import { taskGraphResultDigest } from "./task-graph-pg-verification.js"
import { ROLE_RESULT_SCHEMA } from "./role-results.js"
import { selectVerifiedScheduledDraftCandidate } from "./scheduled-draft-candidate.js"
import * as pgCreate from "./pg-store-create.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import { templatesForInteractiveScoutDelegation } from "./nested-scout-profile.js"
import * as objectiveTaskGraphAuthority from "./objective-task-graph-child-authority.js"
import { bindObjectiveTailorCandidateWitness, makeObjectiveTailorCandidateSelection } from "./objective-tailor-witness.js"
import { bindObjectiveTailorWaveCandidateWitness, makeObjectiveTailorWaveCandidateSelection } from "./objective-tailor-wave-witness.js"
import { prepareObjectiveTailorWaveCreatePlan } from "./task-graph-pg-create-objective-tailor-wave.js"
import { bindObjectiveTailorCorrectionProof } from "./objective-tailor-correction-proof.js"
import { prepareObjectiveTailorCorrectionPlan } from "./objective-tailor-correction-plan.js"
import { createTaskGraphPlanningTool } from "../tools/planning-executors.js"
import { ToolRegistry } from "../tools/registry.js"
import { ToolLifecycle, InMemoryToolLifecycleSink } from "../tools/lifecycle.js"
import { ToolRouter } from "../tools/router.js"
import { createCanonicalPolicy } from "../policy/canonical-policy.js"
import { createToolRouterExecutor } from "../turns/turn-engine-helpers.js"
import { executeTools } from "../turns/turn-execution-tools.js"
import { executeTurnToolStep } from "../turns/turn-execution-tool-step.js"
import { runAdmittedModelStep } from "../turns/admitted-model-step.js"
import { settleAndPersistModelUsage } from "../turns/turn-execution-budget-overrun.js"
import { publishCommentary, TurnExecutionEventWriter } from "../turns/turn-execution-events.js"
import { contextToModelMessages } from "../turns/turn-engine-messages.js"
import { restoreToolCallState } from "../turns/persisted-tool-call-state.js"
import { durableLifecycleSink } from "../turns/canonical-runtime-tool-recovery.js"
import { bindRepairRepetitionPrior, takeRepairRepetitionPrior } from "../turns/task-graph-repair-repetition-resume.js"
import { readTaskGraphRepairRepetitionPrior } from "../turns/task-graph-repair-repetition-items.js"
import type { RepairRepetitionPrior } from "./task-graph-repair-restart.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { StepContextSnapshot } from "../context/step-context-builder.js"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import type { CanonicalTurnState } from "../canonical-turn-state.js"
import type { TurnExecutionOptions } from "../turns/turn-execution-options.js"
import { toRepositoryJson } from "../turns/turn-engine-types.js"

vi.mock("./scheduled-draft-candidate.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./scheduled-draft-candidate.js")>()
  return { ...actual, selectVerifiedScheduledDraftCandidate: vi.fn() }
})

const analystVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
} as const
const scoutVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
  criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
} as const

function plannedNode(node: Omit<TaskGraphNodeProposal, "verification">): TaskGraphNodeProposal {
  return { ...node, verification: analystVerification }
}

type WriterReviewSeed = Readonly<{
  key: string
  templateId: "cover_letter_writer" | "cover_letter_reviewer"
  dependsOn: readonly string[]
  status?: TaskGraphState["nodes"][number]["status"]
}>

const writerReviewTemplates = {
  cover_letter_writer: { role: "writer", taskType: "cover_letter_draft", allowedActions: [] },
  cover_letter_reviewer: { role: "reviewer", taskType: "cover_letter_review", allowedActions: [] },
} as const

function writerReviewNode(seed: WriterReviewSeed): TaskGraphNodeProposal {
  return { key: seed.key, templateId: seed.templateId, goal: "Prepare a selected-job cover letter", successCriteria: ["Complete the task"], dependsOn: seed.dependsOn }
}

function writerReviewState(seeds: readonly WriterReviewSeed[], revision = 1): TaskGraphState {
  const byKey = new Map(seeds.map(seed => [seed.key, seed] as const))
  const depth = (seed: WriterReviewSeed): number => seed.dependsOn.length
    ? Math.max(...seed.dependsOn.map(key => depth(byKey.get(key)!))) + 1 : 1
  return {
    revision, appliedEvents: [],
    nodes: seeds.map(seed => ({ ...writerReviewNode(seed), depth: depth(seed), status: seed.status ?? "completed" })),
  }
}

function writerReviewInput(nodes: readonly WriterReviewSeed[], expectedRevision: number): TaskGraphScheduleInput {
  return {
    scope: {
      userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1,
    },
    proposal: { expectedRevision, nodes: nodes.map(writerReviewNode) },
    templates: writerReviewTemplates,
  }
}

function ownedTurnScopeRow(sql: string, values?: unknown[]) {
  if (sql.startsWith('SELECT "rootTaskId", "turnId" FROM "sub_agent_tasks"')) {
    return values?.[0] === "root-1" && values?.[1] === "session-1"
      ? { rows: [{ rootTaskId: "root-1", turnId: "turn-1" }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  if (sql.startsWith('SELECT root."id", root."turnId"') && sql.includes("FOR UPDATE")) {
    return values?.[0] === "root-1" && values?.[1] === "session-1"
      ? { rows: [{ id: "root-1", turnId: "turn-1", status: "running", interruptRequestedAt: null }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  if (sql.startsWith('SELECT "id", "rootTaskId", "parentTaskId", "path", "depth"') && sql.includes("FOR UPDATE")) {
    return values?.[0] === "root-1" && values?.[1] === "session-1"
      ? { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running",
        allowedActions: ["jobs.search", "jobs.get", "persona.retrieve", "resume.get_base"],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  if (sql.startsWith('SELECT "id" FROM "agent_turns"') && sql.includes("FOR UPDATE")) {
    return values?.[0] === "turn-1" && values?.[1] === "session-1" && values?.[2] === "user-1"
      ? { rows: [{ id: "turn-1" }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  if (sql.startsWith('SELECT session."id" FROM "agent_sessions"')) {
    return values?.[0] === "session-1" && values?.[1] === "user-1" && values?.[2] === "turn-1"
      ? { rows: [{ id: "session-1" }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  return undefined
}

describe("createGraphTasks", () => {
  it("rejects invalid canonical requirements before any database reads or child writes", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze results", successCriteria: ["done"], dependsOn: [] })] },
      templates: { analyst: { role: "analyst", taskType: "analysis", allowedActions: [] } },
      verificationRequirements: { status: "invalid" },
    }
    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_objective_requirements_invalid" })
    expect(query).not.toHaveBeenCalled()
  })

  it("strictly rejects an initial plan missing one canonical requirement before database work", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze results", successCriteria: ["done"], dependsOn: [] })] },
      templates: {
        analyst: { role: "analyst", taskType: "analysis", allowedActions: [] },
        scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] },
      },
      verificationRequirements: { status: "valid", requirements: [
        { id: "finding-count", kind: "finding_count_gte", minimum: 1 },
        { id: "candidate-count", kind: "candidate_count_gte", minimum: 2 },
      ] },
    }
    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [
        { id: "candidate-count", kind: "candidate_count_gte", role: "scout", minimum: 2 },
      ] })
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects a location objective without exact Scout coverage before child or outbox writes", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze results", successCriteria: ["done"], dependsOn: [] })] },
      templates: {
        analyst: { role: "analyst", taskType: "analysis", allowedActions: [] },
        scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] },
      },
      verificationRequirements: { status: "valid", requirements: [
        { id: "candidate-location", kind: "candidate_location_in", locations: ["dublin"] },
      ] },
    }
    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [
        { id: "candidate-location", kind: "candidate_location_in", role: "scout", locations: ["dublin"] },
      ] })
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects a mixed v2-location and v1-count Scout plan before child or outbox writes", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [
        { key: "location-scout", templateId: "scout", goal: "Find jobs in the requested location", successCriteria: ["Return matching jobs"], dependsOn: [], verification: {
          schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout",
          criteria: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["dublin"] } }],
        } },
        { key: "legacy-scout", templateId: "scout", goal: "Find additional jobs", successCriteria: ["Return jobs"], dependsOn: [], verification: scoutVerification },
      ] },
      templates: { scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] } },
      verificationRequirements: { status: "valid", requirements: [
        { id: "candidate-location", kind: "candidate_location_in", locations: ["dublin"] },
      ] },
    }
    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [
        { id: "candidate-location", kind: "candidate_location_in", role: "scout", locations: ["dublin"] },
      ] })
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects an uncovered revision after locking its repair target and before any writes", async () => {
    const fixture = repairFixture()
    const input: TaskGraphScheduleInput = { ...fixture.input, verificationRequirements: { status: "valid", requirements: [
      { id: "finding-count", kind: "finding_count_gte", minimum: 1 },
      { id: "candidate-count", kind: "candidate_count_gte", minimum: 1 },
    ] } }
    await expect(createGraphTasks(fixture.client, input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [
        { id: "candidate-count", kind: "candidate_count_gte", role: "scout", minimum: 1 },
      ] })
    expect(fixture.query.mock.calls.some(([sql]) => sql.includes('task."failureReason"'))).toBe(true)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("preserves the filler template's empty actions while generic roles keep parent action inheritance", async () => {
    const create = async (templateId: string, role: string, taskType: string) => {
      let insertedActions: unknown
      let insertedDeadlineOptIn: unknown
      const query = vi.fn(async (sql: string, values?: unknown[]) => {
        const admission = ownedTurnScopeRow(sql, values)
        if (admission) return admission
        if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
        if (sql.startsWith('SELECT "rootTaskId", "turnId"')) return { rows: [{ rootTaskId: "root-1", turnId: "turn-1" }], rowCount: 1 }
        if (sql.startsWith('SELECT root."id", root."turnId"')) return { rows: [{ id: "root-1", turnId: "turn-1", status: "running", interruptRequestedAt: null }], rowCount: 1 }
        if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) {
          insertedActions = JSON.parse(String(values?.[12])) as unknown
          insertedDeadlineOptIn = values?.[19]
          return { rows: [{ id: "child-1" }], rowCount: 1 }
        }
        if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [{ ...taskRow(), role, taskType, allowedActions: insertedActions }], rowCount: 1 }
        return { rows: [], rowCount: 1 }
      })
      const input: TaskGraphScheduleInput = {
        scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
        proposal: { expectedRevision: 0, nodes: [role === "analyst"
          ? plannedNode({ key: "work", templateId, goal: "Do bounded work", successCriteria: ["done"], dependsOn: [] })
          : { key: "work", templateId, goal: "Do bounded work", successCriteria: ["done"], dependsOn: [] }] },
        templates: { [templateId]: { role, taskType, allowedActions: [] } },
      }
      await createGraphTasks({ query } as unknown as Pick<pg.PoolClient, "query">, input,
        { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map())
      expect(insertedDeadlineOptIn).toBe(true)
      return insertedActions
    }

    await expect(create("application_filler", "application_filler", "application_fill_for_review")).resolves.toEqual([])
    await expect(create("analyst", "analyst", "research")).resolves.toEqual(["jobs.search", "jobs.get", "persona.retrieve", "resume.get_base"])
  })

  it("passes private Objective child authority only for exact registered templates on the opted normal path", async () => {
    const create = vi.spyOn(pgCreate, "createSubagentTask").mockResolvedValue(taskRow("scout") as never)
    const template = templatesForInteractiveScoutDelegation(TASK_GRAPH_TEMPLATES, TASK_GRAPH_TEMPLATES)!.scout!
    const schedule = (scout: NonNullable<typeof template>): TaskGraphScheduleInput => ({
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [{ key: "scout", templateId: "scout", goal: "Discover", successCriteria: ["done"], dependsOn: [], verification: scoutVerification }] },
      templates: { scout },
    })
    try {
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        schedule(template), { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map())
      expect(create.mock.calls[0]?.[3]).toMatchObject({ nestedScoutAuthority: "parent_template" })
      expect(create.mock.calls[0]?.[3]).not.toHaveProperty("objectiveTaskGraphChildAuthority")
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        schedule(template), { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map(), undefined, undefined, true)
      expect(create.mock.calls[1]?.[3]).toMatchObject({ objectiveTaskGraphChildAuthority: schedule(template).scope, nestedScoutAuthority: "parent_template" })
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        schedule({ ...template, constraints: [...(template.constraints ?? []), "forged sibling"] }),
        { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map(), undefined, undefined, true)
      expect(create.mock.calls[2]?.[3]).not.toHaveProperty("objectiveTaskGraphChildAuthority")
      expect(create.mock.calls[2]?.[3]).not.toHaveProperty("nestedScoutAuthority")
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        { ...schedule(template), proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze", successCriteria: ["done"], dependsOn: [] })] },
          templates: { analyst: TASK_GRAPH_TEMPLATES.analyst } },
        { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map(), undefined, undefined, true)
      expect(create.mock.calls[3]?.[3]).toMatchObject({ objectiveTaskGraphChildAuthority: schedule(template).scope })
      const analyst = TASK_GRAPH_TEMPLATES.analyst
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        { ...schedule(template), proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze", successCriteria: ["done"], dependsOn: [] })] },
          templates: { analyst: { ...analyst, allowedActions: [...analyst.allowedActions, "jobs.list"] } } },
        { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map(), undefined, undefined, true)
      expect(create.mock.calls[4]?.[3]).not.toHaveProperty("objectiveTaskGraphChildAuthority")
      await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        { ...schedule(template), proposal: { expectedRevision: 0, nodes: [plannedNode({ key: "analysis", templateId: "analyst", goal: "Analyze", successCriteria: ["done"], dependsOn: [] })] },
          templates: { analyst } },
        { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map())
      expect(create.mock.calls[5]?.[3]).not.toHaveProperty("objectiveTaskGraphChildAuthority")
      const objective: TaskGraphScheduleInput = {
        scope: schedule(template).scope,
        proposal: { expectedRevision: 0, nodes: [
          { key: "scout", templateId: "scout", goal: "Find candidates", successCriteria: ["Return candidates"], dependsOn: [], verification: scoutVerification },
          { key: "analyst", templateId: "analyst", goal: "Analyze candidates", successCriteria: ["Return findings"], dependsOn: ["scout"], verification: analystVerification },
        ] },
        templates: { scout: TASK_GRAPH_TEMPLATES.scout, analyst },
        verificationRequirements: { status: "valid", requirements: [
          { id: "candidate-count", kind: "candidate_count_gte", minimum: 1 },
          { id: "finding-count", kind: "finding_count_gte", minimum: 1 },
        ] },
      }
      create.mockResolvedValueOnce({ ...taskRow("scout"), id: "scout-task" } as never)
      create.mockResolvedValueOnce({ ...taskRow("analyst"), id: "analyst-task", taskType: analyst.taskType,
        allowedActions: analyst.allowedActions, expectedOutputSchema: analyst.expectedOutputSchema } as never)
      const result = await createGraphTasks({ query: vi.fn(async () => ({ rows: [], rowCount: 1 })) } as unknown as Pick<pg.PoolClient, "query">,
        objective, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 2, maxFanOut: 2, maxAttempts: 2 } } },
        createInitialTaskGraphState(), new Map(), undefined, undefined, true)
      expect(result.created.map(node => [node.key, node.status])).toEqual([["scout", "queued"], ["analyst", "waiting"]])
      expect(create.mock.calls[6]?.[3]).toMatchObject({ objectiveTaskGraphChildAuthority: objective.scope })
      expect(create.mock.calls[7]?.[3]).toMatchObject({ objectiveTaskGraphChildAuthority: objective.scope })
      expect(create.mock.calls[7]?.[1]?.allowedActions).toEqual(analyst.allowedActions)
    } finally { create.mockRestore() }
  })

  it("rejects a second application filler across the existing Turn graph and new proposal before database access", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const fillerNode = (key: string) => ({
      key, templateId: "application_filler", goal: "Prepare application for review",
      successCriteria: ["Review checkpoint is ready"], dependsOn: [],
    })
    const inputFor = (nodes: TaskGraphNodeProposal[], expectedRevision: number): TaskGraphScheduleInput => ({
      scope: {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1,
      },
      proposal: { expectedRevision, nodes },
      templates: { application_filler: { role: "application_filler", taskType: "application_fill_for_review", allowedActions: [] } },
    })
    const parent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 4, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }
    const initial = createInitialTaskGraphState()

    await expect(createGraphTasks(client, inputFor([fillerNode("fill-a"), fillerNode("fill-b")], 0), parent, initial, new Map()))
      .rejects.toMatchObject({ code: "task_graph_application_filler_limit" })

    const priorFill: TaskGraphState = {
      revision: 1,
      nodes: [{ ...fillerNode("fill-old"), depth: 1, status: "failed" }],
      appliedEvents: [],
    }
    await expect(createGraphTasks(client, inputFor([fillerNode("fill-new")], 1), parent, priorFill, new Map([["fill-old", "task-old"]])))
      .rejects.toMatchObject({ code: "task_graph_application_filler_limit" })

    expect(query).not.toHaveBeenCalled()
  })

  it("rejects one Reviewer reused by multiple Writers in the same proposal before database access", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input = writerReviewInput([
      { key: "writer-v1", templateId: "cover_letter_writer", dependsOn: [] },
      { key: "reviewer-v1", templateId: "cover_letter_reviewer", dependsOn: ["writer-v1"] },
      { key: "writer-v2", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1"] },
      { key: "writer-v3", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1"] },
    ], 0)

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_writer_review_conflict" })
    expect(query).not.toHaveBeenCalled()
  })

  it.each(["queued", "running", "retrying", "waiting", "waiting_for_user", "completed", "failed", "interrupted", "cancelled", "closed"] as const)(
    "rejects reusing a Reviewer across proposals when the prior Writer is %s", async status => {
      const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
      const client = { query } as unknown as Pick<pg.PoolClient, "query">
      const current = writerReviewState([
        { key: "writer-v1", templateId: "cover_letter_writer", dependsOn: [] },
        { key: "reviewer-v1", templateId: "cover_letter_reviewer", dependsOn: ["writer-v1"] },
        { key: "writer-v2", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1"], status },
      ])
      const input = writerReviewInput([
        { key: "writer-v3", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1"] },
      ], current.revision)

      await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, current,
        new Map([["writer-v1", "task-writer-v1"], ["reviewer-v1", "task-reviewer-v1"], ["writer-v2", "task-writer-v2"]])))
        .rejects.toMatchObject({ code: "task_graph_writer_review_conflict" })
      expect(query).not.toHaveBeenCalled()
    },
  )

  it("allows a later Writer after a fresh direct Reviewer", async () => {
    const query = vi.fn(async () => { throw new Error("expected_database_read") })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const current = writerReviewState([
      { key: "writer-v1", templateId: "cover_letter_writer", dependsOn: [] },
      { key: "reviewer-v1", templateId: "cover_letter_reviewer", dependsOn: ["writer-v1"] },
      { key: "writer-v2", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1"] },
      { key: "reviewer-v2", templateId: "cover_letter_reviewer", dependsOn: ["writer-v2"] },
    ])
    const input = writerReviewInput([
      { key: "writer-v3", templateId: "cover_letter_writer", dependsOn: ["reviewer-v2"] },
    ], current.revision)
    const priorIds = new Map(current.nodes.map(node => [node.key, `task-${node.key}`] as const))

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, current, priorIds))
      .rejects.toThrow("expected_database_read")
    expect(query).toHaveBeenCalledTimes(1)
  })

  it("rejects a Writer with multiple direct Reviewer prerequisites before database access", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input = writerReviewInput([
      { key: "writer-v1", templateId: "cover_letter_writer", dependsOn: [] },
      { key: "reviewer-v1", templateId: "cover_letter_reviewer", dependsOn: ["writer-v1"] },
      { key: "reviewer-v2", templateId: "cover_letter_reviewer", dependsOn: ["writer-v1"] },
      { key: "writer-v2", templateId: "cover_letter_writer", dependsOn: ["reviewer-v1", "reviewer-v2"] },
    ], 0)

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "task_graph_writer_review_conflict" })
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    { recipientRole: "analyst" as const, exposesSourceIntent: true },
    { recipientRole: "scout" as const, exposesSourceIntent: false },
  ])("persists scoped direct prerequisite evidence for a ready $recipientRole without leaking source intent", async ({ recipientRole, exposesSourceIntent }) => {
    const scoutResult = {
      schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
      candidates: [{ jobId: "job-1", source: "greenhouse", url: null, evidenceIds: ["job-evidence"] }],
      evidence: [{ id: "job-evidence", kind: "job", ref: "job-1", source: "greenhouse" }], summary: "Found one job",
    }
    let createdContext: unknown
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      const admission = ownedTurnScopeRow(sql, values)
      if (admission) return admission
      if (sql.includes('turn."executionMode" AS "turnExecutionMode"')) return { rows: [], rowCount: 0 }
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running",
        allowedActions: ["jobs.search", "jobs.get", "persona.retrieve", "resume.get_base"],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.includes('JOIN "agent_turns" AS turn')) return { rows: [{
        id: "source-1", status: "completed", role: "scout",
        expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
        result: {
          status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "item-source", finalText: "Found one job", structuredResult: scoutResult,
          taskGraphVerificationReport: {
            verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
            criteria: [{ criterionId: "candidate-count", status: "passed", reasonCode: "criteria_met" }],
            evidenceDigest: "a".repeat(64), resultDigest: taskGraphResultDigest(scoutResult),
          },
        },
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) {
        createdContext = JSON.parse(String(values?.[13])) as unknown
        return { rows: [{ id: "child-2" }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [taskRow()], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const recipientVerification = recipientRole === "analyst" ? analystVerification : scoutVerification
    const input: TaskGraphScheduleInput = {
      scope: {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        stepId: "step-2", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "parent-owner", parentAttemptCount: 1,
      },
      proposal: { expectedRevision: 1, nodes: [{
        ...plannedNode({ key: "analysis", templateId: recipientRole, goal: "Analyze source", successCriteria: ["done"], dependsOn: ["source"] }),
        verification: recipientVerification,
      }] },
      templates: { [recipientRole]: {
        role: recipientRole, taskType: "job_analysis", allowedActions: ["jobs.search", "jobs.get", "persona.retrieve", "resume.get_base"],
        expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: recipientRole },
      } },
    }
    const current: TaskGraphState = {
      revision: 1, nodes: [{ key: "source", templateId: "scout", goal: "Find source", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed", verificationDisposition: "typed", verification: scoutVerification }], appliedEvents: [],
    }

    const receipt = await createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current, new Map([["source", "source-1"]]), {
      sourceInputCheckpointByNodeKey: new Map([["source", { inputThroughSequence: 3n }]]),
      currentInputCheckpoint: { inputThroughSequence: 4n },
    })

    const stored = createdContext as Record<string, unknown>
    const dependencyEvidence = stored.taskGraphDependencyResults as Record<string, unknown>
    const evidenceItems = dependencyEvidence.items as Array<Record<string, unknown>>
    expect(receipt.readyTaskIds).toEqual(["child-2"])
    expect(evidenceItems).toMatchObject([{
      dependencyKey: "source", role: "scout", taskStatus: "completed",
      result: {
        availability: "available", trust: "untrusted", role: "scout", status: "completed",
        candidateCount: 1, evidenceCount: 1,
        candidates: [{ jobId: "job-1", source: "greenhouse", evidenceKinds: ["job"] }],
      },
    }])
    expect(evidenceItems[0]?.sourceIntent).toEqual(exposesSourceIntent ? {
      goal: "Find source", successCriteria: ["done"], inputRelation: "predates_current_inputs",
    } : undefined)
    expect(JSON.stringify(dependencyEvidence)).not.toContain("job-evidence")
    expect(query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBeDefined()
    const turnLock = query.mock.calls.findIndex(([sql]) => sql.startsWith('SELECT "id" FROM "agent_turns"') && sql.includes("FOR UPDATE"))
    const admissionCheck = query.mock.calls.findIndex(([sql]) => sql.startsWith('SELECT session."id" FROM "agent_sessions"'))
    const taskInsert = query.mock.calls.findIndex(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))
    expect(turnLock).toBeGreaterThanOrEqual(0)
    expect(turnLock).toBeLessThan(admissionCheck)
    expect(admissionCheck).toBeLessThan(taskInsert)
  })

  it("rejects a plan transitively dependent on a completed legacy-unverified source", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running", allowedActions: [],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: "child-2" }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [taskRow()], rowCount: 1 }
      if (sql.includes('SET "status" = \'waiting\'')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 1, nodes: [
        plannedNode({ key: "after-next", templateId: "analyst", goal: "Continue again", successCriteria: ["done"], dependsOn: ["next"] }),
        plannedNode({ key: "next", templateId: "analyst", goal: "Continue", successCriteria: ["done"], dependsOn: ["source"] }),
      ] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const current: TaskGraphState = {
      revision: 1, nodes: [{ key: "source", templateId: "scout", goal: "Find source", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed", verificationDisposition: "legacy_unverified" }], appliedEvents: [],
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 2, maxAttempts: 2 } } }, current, new Map([["source", "source-1"]])))
      .rejects.toThrow("task_graph_dependency_unverified")

    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("rejects a proposal depending on a completed typed node tainted by a legacy source", async () => {
    const query = vi.fn(async (_sql: string) => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 2, nodes: [plannedNode({ key: "follow-up", templateId: "analyst", goal: "Continue", successCriteria: ["done"], dependsOn: ["typed-intermediary"] })] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const current: TaskGraphState = {
      revision: 2, nodes: [
        { key: "legacy-source", templateId: "scout", goal: "Find source", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed", verificationDisposition: "legacy_unverified" },
        { key: "typed-intermediary", templateId: "analyst", goal: "Analyze source", successCriteria: ["done"], dependsOn: ["legacy-source"], depth: 2, status: "completed", verificationDisposition: "typed", verification: analystVerification },
      ], appliedEvents: [],
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current,
      new Map([["legacy-source", "source-1"], ["typed-intermediary", "intermediary-1"]])))
      .rejects.toThrow("task_graph_dependency_unverified")

    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("allows a typed follow-up across a specialized boundary after a tainted typed node", async () => {
    const artifactRef = {
      artifactId: "artifact-1", version: 1,
      contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}`,
    }
    const writerResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "writer", status: "completed", artifactRef }
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      const admission = ownedTurnScopeRow(sql, values)
      if (admission) return admission
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running", allowedActions: [],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.includes('task."expectedOutputSchema"')) return { rows: [{
        id: "writer-1", status: "completed", role: "writer", failureReason: null,
        expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "writer" },
        result: { status: "completed", stepCount: 1, toolCallCount: 1, finalItemId: "item-writer", finalText: "Draft saved", structuredResult: writerResult },
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: "follow-up-1" }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [{ ...taskRow(), id: "follow-up-1" }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 3, nodes: [plannedNode({ key: "follow-up", templateId: "analyst", goal: "Continue from the reviewed draft", successCriteria: ["done"], dependsOn: ["specialized-boundary"] })] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const current: TaskGraphState = {
      revision: 3, nodes: [
        { key: "legacy-source", templateId: "scout", goal: "Find source", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed", verificationDisposition: "legacy_unverified" },
        { key: "typed-intermediary", templateId: "analyst", goal: "Analyze source", successCriteria: ["done"], dependsOn: ["legacy-source"], depth: 2, status: "completed", verificationDisposition: "typed", verification: analystVerification },
        { key: "specialized-boundary", templateId: "cover_letter_writer", goal: "Save draft", successCriteria: ["Persist draft"], dependsOn: ["typed-intermediary"], depth: 3, status: "completed", verificationDisposition: "specialized" },
      ], appliedEvents: [],
    }

    const receipt = await createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current,
      new Map([["legacy-source", "source-1"], ["typed-intermediary", "intermediary-1"], ["specialized-boundary", "writer-1"]]))

    expect(receipt.created).toMatchObject([{ key: "follow-up", taskId: "follow-up-1", status: "queued" }])
    expect(receipt.readyTaskIds).toEqual(["follow-up-1"])
  })

  it("rejects a typed completed source when its persisted passed report is missing", async () => {
    const scoutResult = {
      schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed",
      candidates: [{ jobId: "job-1", source: "greenhouse", url: null, evidenceIds: ["job-evidence"] }],
      evidence: [{ id: "job-evidence", kind: "job", ref: "job-1", source: "greenhouse" }], summary: "Found one job",
    }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running", allowedActions: [],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.includes('JOIN "agent_turns" AS turn')) return { rows: [{
        id: "source-1", status: "completed", role: "scout", expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout" },
        result: { status: "completed", stepCount: 1, toolCallCount: 1, finalItemId: "item-source", finalText: "Found one job", structuredResult: scoutResult },
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: "child-2" }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [taskRow()], rowCount: 1 }
      if (sql.includes('SET "status" = \'waiting\'')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 1, nodes: [plannedNode({ key: "next", templateId: "analyst", goal: "Continue", successCriteria: ["done"], dependsOn: ["source"] })] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const current: TaskGraphState = {
      revision: 1, nodes: [{ key: "source", templateId: "scout", goal: "Find source", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed", verificationDisposition: "typed", verification: scoutVerification }], appliedEvents: [],
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current, new Map([["source", "source-1"]])))
      .rejects.toThrow("task_graph_dependency_result_invalid")

    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("allows a new bounded plan after an earlier child completed", async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = []
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      const admission = ownedTurnScopeRow(sql, values)
      if (admission) return admission
      calls.push({ sql, values })
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running", allowedActions: [],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: "child-2" }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [taskRow()], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const current: TaskGraphState = {
      revision: 1,
      nodes: [{ key: "first", templateId: "analyst", goal: "Inspect prior result", successCriteria: ["done"], dependsOn: [], depth: 1, status: "completed" }],
      appliedEvents: [],
    }
    const input: TaskGraphScheduleInput = {
      scope: {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        stepId: "step-2", turnLeaseOwner: "turn-owner", turnLeaseVersion: 1, parentLeaseOwner: "parent-owner", parentAttemptCount: 1,
      },
      proposal: { expectedRevision: 1, nodes: [plannedNode({ key: "second", templateId: "analyst", goal: "Continue after prior result", successCriteria: ["done"], dependsOn: [] })] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }

    const result = await createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current, new Map([["first", "child-1"]]))

    expect(result.state.nodes).toHaveLength(2)
    expect(result.created).toMatchObject([{ key: "second", taskId: "child-2", status: "queued" }])
    expect(result.snapshot.nodes).toMatchObject([
      { key: "first", verificationDisposition: "legacy_unverified" },
      { key: "second", verificationDisposition: "typed", verification: analystVerification },
    ])
    expect(calls.filter(call => call.sql.startsWith('INSERT INTO "agent_outbox"'))).toHaveLength(1)
    expect(calls.find(call => call.sql.includes("COUNT(*)::int"))?.sql).toContain("NOT IN ('completed', 'failed', 'interrupted', 'cancelled', 'closed')")
  })

  it("keeps a single proposal within the active fan-out cap", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 1, nodes: [
        plannedNode({ key: "second", templateId: "analyst", goal: "one", successCriteria: ["done"], dependsOn: [] }),
        plannedNode({ key: "third", templateId: "analyst", goal: "two", successCriteria: ["done"], dependsOn: [] }),
      ] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    } satisfies TaskGraphScheduleInput

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, { revision: 1, nodes: [], appliedEvents: [] }, new Map()))
      .rejects.toThrow("task_graph_proposal_fan_out_limit")
    expect(query).not.toHaveBeenCalled()
  })

  it("keeps the proposal cap at 32,000 UTF-8 bytes", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const proposal = {
      expectedRevision: 0,
      nodes: Array.from({ length: 8 }, (_, index) => ({
        key: `node-${index}`,
        templateId: "analyst",
        goal: "😀".repeat(600),
        successCriteria: Array.from({ length: 8 }, () => "😀".repeat(160)),
        dependsOn: index === 0 ? [] : [`node-${index - 1}`],
      })).map(node => plannedNode(node)),
    }
    expect(Buffer.byteLength(JSON.stringify(proposal), "utf8")).toBeGreaterThan(TASK_GRAPH_LIMITS.maxProposalBytes)
    const input = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal,
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    } satisfies TaskGraphScheduleInput

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toThrow("task_graph_proposal_too_large")
    expect(query).not.toHaveBeenCalled()
  })

  it("checks the 40,000-byte snapshot cap before inserting child tasks", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const keys = Array.from({ length: 7 }, (_, index) => `prior-${index}`)
    const current: TaskGraphState = {
      revision: 7,
      nodes: keys.map((key, index) => ({
        key,
        templateId: "analyst",
        goal: "😀".repeat(400),
        successCriteria: Array.from({ length: 8 }, () => "😀".repeat(120)),
        dependsOn: index === 0 ? [] : [keys[index - 1]!],
        depth: index + 1,
        status: "completed",
      })),
      appliedEvents: [],
    }
    const priorIds = new Map(keys.map((key, index) => [key, `subagent-prior-${index}`] as const))
    expect(() => taskGraphSnapshot(current, priorIds)).not.toThrow()
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 7, nodes: [{
        key: "next", templateId: "cover_letter_writer", goal: "g".repeat(1200),
        successCriteria: Array.from({ length: 8 }, () => "c".repeat(320)), dependsOn: [keys[6]!],
      }] },
      templates: { cover_letter_writer: { role: "writer", taskType: "cover_letter_draft", allowedActions: [] } },
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, current, priorIds))
      .rejects.toThrow("task_graph_snapshot_too_large")
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects a registered unsupported template before creating or scheduling a child", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1,
      },
      proposal: { expectedRevision: 0, nodes: [{
        key: "custom", templateId: "custom_agent", goal: "Do custom work", successCriteria: ["Complete custom work"], dependsOn: [],
      }] },
      templates: { custom_agent: { role: "analyst", taskType: "research", allowedActions: [] } },
    }

    await expect(createGraphTasks(client, input, {
      budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } },
    }, createInitialTaskGraphState(), new Map()))
      .rejects.toThrow("task_graph_snapshot_template_unsupported")
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    ["wrong task type", "application_filler", "application_filler", "application_fill", []],
    ["caller-controlled action", "application_filler", "application_filler", "application_fill_for_review", ["application.fill"]],
    ["caller template id", "caller_template", "application_filler", "application_fill_for_review", []],
    ["reserved id with another role", "application_filler", "analyst", "application_fill_for_review", []],
  ] as const)("rejects Application Filler template admission with %s before database access", async (_reason, templateId, role, taskType, allowedActions) => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 0, nodes: [{ key: "fill", templateId, goal: "Prepare the application for review", successCriteria: ["Form is ready for user review"], dependsOn: [] }] },
      templates: { [templateId]: { role, taskType, allowedActions } },
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, createInitialTaskGraphState(), new Map()))
      .rejects.toThrow("task_graph_template_policy_rejected")
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects a new node whose prerequisite already failed", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 2, nodes: [plannedNode({ key: "next", templateId: "analyst", goal: "continue", successCriteria: ["done"], dependsOn: ["failed"] })] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const current: TaskGraphState = {
      revision: 2, nodes: [{ key: "failed", templateId: "analyst", goal: "prior", successCriteria: ["done"], dependsOn: [], depth: 1, status: "failed" }], appliedEvents: [],
    }

    await expect(createGraphTasks(client, input, { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 1, maxAttempts: 2 } } }, current, new Map([["failed", "child-1"]])))
      .rejects.toThrow("task_graph_dependency_blocked")
    expect(query).not.toHaveBeenCalled()
  })

  it("rejects direct persistence inputs outside the canonical snapshot bounds before any database write", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const oversizedTemplateId = "t".repeat(129)
    const templates = {
      analyst: { role: "analyst", taskType: "research", allowedActions: [] },
      [oversizedTemplateId]: { role: "analyst", taskType: "research", allowedActions: [] },
    }
    const valid: TaskGraphNodeProposal = plannedNode({ key: "bounded", templateId: "analyst", goal: "valid", successCriteria: ["valid"], dependsOn: [] })
    const invalidNodes: TaskGraphNodeProposal[] = [
      { ...valid, goal: "g".repeat(1201) },
      { ...valid, successCriteria: ["c".repeat(321)] },
      { ...valid, successCriteria: Array.from({ length: 9 }, (_, index) => `criterion ${index}`) },
      { ...valid, key: "k".repeat(129) },
      { ...valid, templateId: oversizedTemplateId },
    ]
    const parent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 8, maxAttempts: 2 } } }
    const initial = createInitialTaskGraphState()

    for (const node of invalidNodes) {
      const input: TaskGraphScheduleInput = {
        scope: {
          userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
          stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1,
        },
        proposal: { expectedRevision: 0, nodes: [node] },
        templates,
      }
      await expect(createGraphTasks(client, input, parent, initial, new Map())).rejects.toThrow()
    }

    expect(query).not.toHaveBeenCalled()
  })

  it("round-trips a maximum valid proposal through the persisted snapshot parser", async () => {
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      const admission = ownedTurnScopeRow(sql, values)
      if (admission) return admission
      if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{
        id: "root-1", rootTaskId: "root-1", path: "/root-1", depth: 0, status: "running", allowedActions: [],
        modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {},
      }], rowCount: 1 }
      if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: "child-1" }], rowCount: 1 }
      if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [taskRow()], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const node: TaskGraphNodeProposal = plannedNode({
      key: "k".repeat(128), templateId: "analyst", goal: "g".repeat(1200),
      successCriteria: Array.from({ length: 8 }, () => "c".repeat(320)), dependsOn: [],
    })
    const input: TaskGraphScheduleInput = {
      scope: {
        userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
        stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1,
      },
      proposal: { expectedRevision: 0, nodes: [node] },
      templates: { analyst: { role: "analyst", taskType: "research", allowedActions: [] } },
    }
    const result = await createGraphTasks(client, input, {
      budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } },
    }, createInitialTaskGraphState(), new Map())

    expect(parseTaskGraphSnapshot(result.snapshot)).toEqual(result.snapshot)
    expect(result.snapshot.nodes[0]).toMatchObject({ verificationDisposition: "typed", verification: analystVerification })
    expect(result.state.nodes[0]?.verification).toEqual(analystVerification)
  })

  it("rejects ordinary growth at seven typed nodes before database reads", async () => {
    const fixture = repairFixture({ additionalTypedNodes: 6, ordinaryOnly: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toMatchObject({ code: "node_limit" })
    const fullTypedInput: TaskGraphScheduleInput = {
      ...fixture.input,
      proposal: { expectedRevision: 0, nodes: Array.from({ length: 8 }, (_, index) => plannedNode({
        key: `typed-${index}`, templateId: "analyst", goal: `Analyze ${index}`, successCriteria: ["done"], dependsOn: [],
      })) },
    }
    const fullPlanParent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }
    await expect(createGraphTasks(fixture.client, fullTypedInput, fullPlanParent, createInitialTaskGraphState(), new Map()))
      .rejects.toMatchObject({ code: "node_limit" })
    expect(fixture.query).not.toHaveBeenCalled()
  })

  it("denies the Objective Tailor pair when only one of eight graph slots remains", async () => {
    const fixture = repairFixture({ additionalTypedNodes: 6, ordinaryOnly: true })
    const selection = makeObjectiveTailorCandidateSelection({ scope: fixture.input.scope, sourceGraphRevision: fixture.current.revision,
      sourceGraphDigest: "a".repeat(64), sourceStatusDigest: "b".repeat(64), analystProofDigest: "c".repeat(64),
      candidate: { jobId: "f47ac10b-58cc-4372-a567-0e02b2c3d479", score: 8.4, materialDigest: `sha256:${"d".repeat(64)}` },
      sourceAnalystKeys: ["filler-0"] })!
    const keys = objectiveTaskGraphAuthority.objectiveTailorNodeKeysForCandidate(selection.candidateRef)!
    const witness = bindObjectiveTailorCandidateWitness(selection, { ...keys, admittedRevision: fixture.current.revision + 1 })!
    const plan = objectiveTaskGraphAuthority.objectiveTailorPlan(witness)!
    const input: TaskGraphScheduleInput = { ...fixture.input, proposal: plan.proposal, templates: plan.templates }

    expect(fixture.current.nodes).toHaveLength(TASK_GRAPH_LIMITS.maxNodes - 1)
    expect(plan.proposal.nodes).toHaveLength(2)
    await expect(createGraphTasks(fixture.client, input, fixture.parent, fixture.current, fixture.taskIds,
      undefined, undefined, true, undefined, true)).rejects.toMatchObject({ code: "node_limit" })
    expect(fixture.query).not.toHaveBeenCalled()
  })

  it("schedules an Objective Tailor pair from the exact typed Scout and near-limit Analyst prefix", async () => {
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 }
    const scoutWithLocation = { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2, role: "scout", criteria: [
      { id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } },
      { id: "candidate-location", check: { kind: "candidate_location_in", locations: ["dublin"] } },
    ] } as const
    const current: TaskGraphState = { revision: 2, appliedEvents: [], nodes: [
      { key: "scout-source", templateId: "scout", goal: "Find matching jobs", successCriteria: ["Return candidates"], dependsOn: [],
        depth: 1, status: "completed", taskId: "scout-task", verificationDisposition: "typed", verification: scoutWithLocation },
      { key: "analyst-source", templateId: "analyst", goal: "Analyze matching jobs", successCriteria: ["Return findings"], dependsOn: ["scout-source"],
        depth: 2, status: "completed", taskId: "analyst-task", verificationDisposition: "typed", verification: analystVerification },
    ] }
    const selection = makeObjectiveTailorCandidateSelection({ scope, sourceGraphRevision: current.revision,
      sourceGraphDigest: "a".repeat(64), sourceStatusDigest: "b".repeat(64), analystProofDigest: "c".repeat(64),
      candidate: { jobId: "f47ac10b-58cc-4372-a567-0e02b2c3d479", score: 8.4, materialDigest: `sha256:${"d".repeat(64)}` },
      sourceAnalystKeys: ["analyst-source"] })!
    const keys = objectiveTaskGraphAuthority.objectiveTailorNodeKeysForCandidate(selection.candidateRef)!
    const witness = bindObjectiveTailorCandidateWitness(selection, { ...keys, admittedRevision: current.revision + 1 })!
    const plan = objectiveTaskGraphAuthority.objectiveTailorPlan(witness)!
    const input: TaskGraphScheduleInput = { scope, proposal: plan.proposal, templates: plan.templates,
      verificationRequirements: { status: "valid", requirements: [
        { id: "candidate-count", kind: "candidate_count_gte", minimum: 1 },
        { id: "finding-count", kind: "finding_count_gte", minimum: 1 },
        { id: "candidate-location", kind: "candidate_location_in", locations: ["dublin"] },
      ] } }
    const parent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 4, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } }
    const priorIds = new Map([["scout-source", "scout-task"], ["analyst-source", "analyst-task"]])
    const analystResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [
      { jobId: "f47ac10b-58cc-4372-a567-0e02b2c3d479", score: 8.4, evidenceIds: ["evidence-1"] },
    ], evidence: [{ id: "evidence-1", kind: "job", ref: "f47ac10b-58cc-4372-a567-0e02b2c3d479", source: "greenhouse" }], summary: "" }
    analystResult.summary = "x".repeat(8098 - Buffer.byteLength(JSON.stringify(analystResult), "utf8"))
    const analystEnvelope = { finalItemId: "analyst-item", finalText: JSON.stringify(analystResult), status: "completed", stepCount: 1, toolCallCount: 1,
      structuredResult: analystResult, taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed",
        reasonCode: "criteria_met", criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }],
        evidenceDigest: "e".repeat(64), resultDigest: taskGraphResultDigest(analystResult) } }
    expect(Buffer.byteLength(analystEnvelope.finalText, "utf8")).toBe(8098)
    expect(Buffer.byteLength(JSON.stringify(analystEnvelope), "utf8")).toBeGreaterThan(16 * 1024)
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('WHERE task."id" = ANY($1::text[])')) return { rows: [{
        id: "analyst-task", status: "completed", role: "analyst", failureReason: null, attemptCount: 1,
        taskType: "job_analysis", allowedActions: TASK_GRAPH_TEMPLATES.analyst.allowedActions,
        expectedOutputSchema: TASK_GRAPH_TEMPLATES.analyst.expectedOutputSchema, result: analystEnvelope, context: {},
        sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
        parentTaskId: scope.parentTaskId, userId: scope.userId,
      }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const withoutScoutProof: TaskGraphState = { ...current, nodes: current.nodes.map(node => {
      if (node.key !== "scout-source") return node
      const { verification: _verification, ...legacy } = node
      return { ...legacy, verificationDisposition: "legacy_unverified" as const }
    }) }
    const withoutAnalystProof: TaskGraphState = { ...current, nodes: current.nodes.map(node => {
      if (node.key !== "analyst-source") return node
      const { verification: _verification, ...legacy } = node
      return { ...legacy, verificationDisposition: "legacy_unverified" as const }
    }) }
    await expect(createGraphTasks(client, input, parent, withoutScoutProof, priorIds, undefined, undefined, true, undefined, true))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [
        { id: "candidate-count", role: "scout" }, { id: "candidate-location", role: "scout" },
      ] })
    await expect(createGraphTasks(client, input, parent, withoutAnalystProof, priorIds, undefined, undefined, true, undefined, true))
      .rejects.toMatchObject({ code: "task_graph_objective_coverage_incomplete", requirements: [{ id: "finding-count", role: "analyst" }] })
    expect(query).not.toHaveBeenCalled()

    const create = vi.spyOn(pgCreate, "createSubagentTask")
      .mockResolvedValueOnce({ id: "writer-task", rootTaskId: scope.rootTaskId } as never)
      .mockResolvedValueOnce({ id: "reviewer-task", rootTaskId: scope.rootTaskId } as never)
    try {
      const result = await createGraphTasks(client, input, parent, current, priorIds, undefined, undefined, true, undefined, true)
      expect(result.created.map(node => [node.key, node.status])).toEqual([
        [keys.writerNodeKey, "queued"], [keys.reviewerNodeKey, "waiting"],
      ])
      expect(result.state.nodes.filter(node => node.key === keys.writerNodeKey || node.key === keys.reviewerNodeKey)).toHaveLength(2)
      expect(Object.keys(input.templates).sort()).toEqual(["cover_letter_reviewer", "cover_letter_writer"])
      expect(input.templates).toEqual(plan.templates)
      expect(create).toHaveBeenCalledTimes(2)
      const writerContext = create.mock.calls[0]?.[1].context
      expect(writerContext).toMatchObject({ taskGraphDependencyResults: { items: [
        { dependencyKey: "analyst-source", role: "analyst",
          verification: { resultDigest: analystEnvelope.taskGraphVerificationReport.resultDigest },
          result: { findings: [{ jobId: selection.candidate.jobId, score: 8.4 }] } },
      ] } })
      expect(JSON.stringify(writerContext)).not.toContain(analystResult.summary)
      expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(true)
    } finally { create.mockRestore() }
  })

  it("passes each V2 wave Job context to the actual per-node row creation input", async () => {
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 }
    const current: TaskGraphState = { revision: 1, appliedEvents: [], nodes: [
      { key: "scout-source", templateId: "scout", goal: "Find candidates", successCriteria: ["Return candidates"], dependsOn: [], depth: 1,
        status: "completed", taskId: "scout-task", verificationDisposition: "typed", verification: scoutVerification },
      { key: "analyst-source", templateId: "analyst", goal: "Verify candidates", successCriteria: ["Return findings"], dependsOn: ["scout-source"], depth: 2,
        status: "completed", taskId: "analyst-task", verificationDisposition: "typed", verification: analystVerification },
    ] }
    const jobIds = ["f47ac10b-58cc-4372-a567-0e02b2c3d471", "f47ac10b-58cc-4372-a567-0e02b2c3d472"]
    const witnesses = jobIds.map((jobId, index) => {
      const selection = makeObjectiveTailorWaveCandidateSelection({ scope, sourceGraphRevision: 1, sourceGraphDigest: "a".repeat(64),
        sourceStatusDigest: "b".repeat(64), analystProofDigest: String(index + 1).repeat(64),
        candidate: { jobId, score: 8.4, materialDigest: `sha256:${"d".repeat(64)}` }, sourceAnalystKey: "analyst-source" })!
      return bindObjectiveTailorWaveCandidateWitness(selection, { slotId: `tailor-${index + 1}`, admittedRevision: 2 })!
    })
    const marker = { schemaVersion: OBJECTIVE_TAILOR_GRAPH_SCHEMA_VERSION, sourceNodeCount: 2,
      slots: witnesses.map(witness => ({ slotId: witness.slotId, sourceAnalystNodeKey: "analyst-source",
        writerNodeKey: witness.writerNodeKey, reviewerNodeKey: witness.reviewerNodeKey })) }
    const plan = prepareObjectiveTailorWaveCreatePlan({ current, witnesses, nextMarker: marker })!
    const findings = jobIds.map((jobId, index) => ({ jobId, score: 8.4, evidenceIds: [`evidence-${index + 1}`] }))
    const analystResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings,
      evidence: jobIds.map((jobId, index) => ({ id: `evidence-${index + 1}`, kind: "job", ref: jobId, source: "greenhouse" })), summary: "Verified findings" }
    const analystEnvelope = { finalItemId: "analyst-item", finalText: "Verified findings", status: "completed", stepCount: 1,
      toolCallCount: 1, structuredResult: analystResult, taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
        status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }],
        evidenceDigest: "e".repeat(64), resultDigest: taskGraphResultDigest(analystResult) } }
    const query = vi.fn(async (sql: string) => sql.includes('WHERE task."id" = ANY($1::text[])') ? { rows: [{ id: "analyst-task",
      status: "completed", role: "analyst", failureReason: null, attemptCount: 1, taskType: "research",
      allowedActions: TASK_GRAPH_TEMPLATES.analyst.allowedActions, expectedOutputSchema: TASK_GRAPH_TEMPLATES.analyst.expectedOutputSchema,
      result: analystEnvelope, context: {}, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
      parentTaskId: scope.parentTaskId, userId: scope.userId }], rowCount: 1 } : { rows: [], rowCount: 1 })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const admit = vi.spyOn(objectiveTaskGraphAuthority, "admitOwnedObjectiveTaskGraphChild").mockResolvedValue(true)
    const create = vi.spyOn(pgCreate, "createSubagentTask")
      .mockResolvedValueOnce({ id: "child-1", rootTaskId: scope.rootTaskId } as never)
      .mockResolvedValueOnce({ id: "child-2", rootTaskId: scope.rootTaskId } as never)
      .mockResolvedValueOnce({ id: "child-3", rootTaskId: scope.rootTaskId } as never)
      .mockResolvedValueOnce({ id: "child-4", rootTaskId: scope.rootTaskId } as never)
    try {
      const result = await createGraphTasks(client, { scope, proposal: plan.proposal, templates: plan.templates,
        verificationRequirements: { status: "valid", requirements: [] } },
      { budgetSnapshot: { subagentPolicy: { maxConcurrency: 4, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, current,
      new Map([["scout-source", "scout-task"], ["analyst-source", "analyst-task"]]), undefined, undefined, true, undefined, false,
      { marker: plan.marker, templatesByNodeKey: plan.templatesByNodeKey })
      const rowInputs = create.mock.calls.map(([, input]) => input.context as Record<string, unknown>)
      const actualJobIds = rowInputs.map(context => (context.selectedJobPreparation as { jobId: string }).jobId)
      expect(result.created.map(node => node.status)).toEqual(["queued", "waiting", "queued", "waiting"])
      expect(actualJobIds).toEqual([jobIds[0], jobIds[0], jobIds[1], jobIds[1]])
      expect(rowInputs.map(context => (context.objectiveTailorCandidateWitness as { candidate: { jobId: string } }).candidate.jobId))
        .toEqual(actualJobIds)
      expect(admit).toHaveBeenCalledTimes(4)
    } finally { create.mockRestore(); admit.mockRestore() }
  })

  it("materializes a correction Writer from the exact Reviewer receipt without advisory source intent", async () => {
    const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
      stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 }
    const jobId = "f47ac10b-58cc-4372-a567-0e02b2c3d479", materialDigest = `sha256:${"e".repeat(64)}`
    const source: TaskGraphState = { revision: 1, appliedEvents: [], nodes: [
      { key: "scout-source", templateId: "scout", goal: "Find candidates", successCriteria: ["Return candidates"], dependsOn: [],
        depth: 1, status: "completed", taskId: "scout-task", verificationDisposition: "typed", verification: scoutVerification },
      { key: "analyst-source", templateId: "analyst", goal: "Verify candidate", successCriteria: ["Return evidence"], dependsOn: ["scout-source"],
        depth: 2, status: "completed", taskId: "analyst-task", verificationDisposition: "typed", verification: analystVerification },
    ] }
    const sourceTaskIds = new Map(source.nodes.map(node => [node.key, node.taskId!] as const))
    const selection = makeObjectiveTailorWaveCandidateSelection({ scope, sourceGraphRevision: 1,
      sourceGraphDigest: taskGraphFingerprint(taskGraphSnapshot(source, sourceTaskIds)),
      sourceStatusDigest: taskGraphFingerprint(source.nodes.map(node => ({ key: node.key, status: node.status }))),
      analystProofDigest: "c".repeat(64), candidate: { jobId, score: 8, materialDigest },
      sourceAnalystKey: "analyst-source" })!
    const witness = bindObjectiveTailorWaveCandidateWitness(selection, { slotId: "tailor-1", admittedRevision: 2 })!
    const initial = prepareObjectiveTailorWaveCreatePlan({ current: source, witnesses: [witness], nextMarker: {
      schemaVersion: OBJECTIVE_TAILOR_GRAPH_SCHEMA_VERSION, sourceNodeCount: 2,
      slots: [{ slotId: "tailor-1", sourceAnalystNodeKey: "analyst-source", writerNodeKey: witness.writerNodeKey,
        reviewerNodeKey: witness.reviewerNodeKey }],
    } })!
    const initialWriterTaskId = "initial-writer", initialReviewerTaskId = "initial-reviewer"
    const current: TaskGraphState = { revision: 2, objectiveTailor: initial.marker, appliedEvents: [], nodes: [...source.nodes,
      { ...initial.proposal.nodes[0]!, depth: 3, status: "completed", taskId: initialWriterTaskId, verificationDisposition: "specialized" },
      { ...initial.proposal.nodes[1]!, depth: 4, status: "completed", taskId: initialReviewerTaskId, verificationDisposition: "specialized" },
    ] }
    const artifactRef = { artifactId: "artifact-1", version: 3, contentHash: `sha256:${"d".repeat(64)}`, sourceDigest: materialDigest }
    const proof = bindObjectiveTailorCorrectionProof({ graphRevision: 2, slotId: "tailor-1", candidateWitness: witness,
      writerTaskId: initialWriterTaskId, reviewerTaskId: initialReviewerTaskId, artifactRef,
      artifactVersion: { ...artifactRef, artifactType: "cover_letter", taskId: initialWriterTaskId, previousHash: null },
      reviewReceipt: { jobId, ...artifactRef, currentSourceDigest: materialDigest, status: "needs_revision",
        taskId: initialReviewerTaskId, toolCallId: "review-call", reviewHash: `sha256:${"f".repeat(64)}` },
    })!
    const plan = prepareObjectiveTailorCorrectionPlan({ current, proof })!
    const reviewResult = { schemaVersion: ROLE_RESULT_SCHEMA, role: "reviewer", status: "completed", artifactRef,
      reviewStatus: "needs_revision", reviewHash: proof.prior.reviewReceipt.reviewHash }
    const reviewerTemplate = initial.templatesByNodeKey.get(witness.reviewerNodeKey)!
    const query = vi.fn(async (sql: string) => sql.includes('WHERE task."id" = ANY($1::text[])') ? { rows: [{
      id: initialReviewerTaskId, status: "completed", role: "reviewer", failureReason: null, attemptCount: 1,
      taskType: "cover_letter_review", allowedActions: [], expectedOutputSchema: reviewerTemplate.expectedOutputSchema,
      result: { finalItemId: null, finalText: "Review complete", status: "completed", stepCount: 1, toolCallCount: 1, structuredResult: reviewResult },
      context: reviewerTemplate.context, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
      parentTaskId: scope.parentTaskId, userId: scope.userId,
    }], rowCount: 1 } : { rows: [], rowCount: 1 })
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const admit = vi.spyOn(objectiveTaskGraphAuthority, "admitOwnedObjectiveTaskGraphChild").mockResolvedValue(true)
    const create = vi.spyOn(pgCreate, "createSubagentTask").mockImplementation(async (_client, input) => ({
      id: input.role === "writer" ? "correction-writer" : "correction-reviewer", rootTaskId: scope.rootTaskId,
    } as never))
    try {
      const result = await createGraphTasks(client, { scope, proposal: plan.proposal, templates: plan.templates,
        verificationRequirements: { status: "valid", requirements: [] } },
      { budgetSnapshot: { subagentPolicy: { maxConcurrency: 4, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }, current,
      new Map([["scout-source", "scout-task"], ["analyst-source", "analyst-task"], [witness.writerNodeKey, initialWriterTaskId], [witness.reviewerNodeKey, initialReviewerTaskId]]),
      { sourceInputCheckpointByNodeKey: new Map([[witness.reviewerNodeKey, { inputThroughSequence: 3n }]]), currentInputCheckpoint: { inputThroughSequence: 4n } },
      undefined, true, undefined, false, { marker: plan.marker, templatesByNodeKey: plan.templatesByNodeKey })
      const writerContext = create.mock.calls[0]?.[1].context as Record<string, unknown>
      const evidence = writerContext.taskGraphDependencyResults as { items: Array<Record<string, unknown>> }
      expect(result.created.map(item => [item.key, item.status])).toEqual([
        [plan.proof.writerNodeKey, "queued"], [plan.proof.reviewerNodeKey, "waiting"],
      ])
      expect(evidence.items).toMatchObject([{ dependencyKey: witness.reviewerNodeKey, dependencyTaskId: initialReviewerTaskId,
        role: "reviewer", taskStatus: "completed", result: { reviewStatus: "needs_revision", reviewHash: proof.prior.reviewReceipt.reviewHash } }])
      expect(evidence.items[0]).not.toHaveProperty("sourceIntent")
      expect(admit).toHaveBeenCalledTimes(2)
    } finally { create.mockRestore(); admit.mockRestore() }
  })

  it("admits a mixed first-repair batch through the reserved eighth position", async () => {
    const fixture = repairFixture({ additionalTypedNodes: 5, mixedBatch: true })
    const result = await createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds)
    expect(result.state.nodes).toHaveLength(8)
    expect(result.state.nodes.find(node => node.key === "repair-next")?.repairOf).toMatchObject({
      graphRootTaskId: "root-1", nodeKey: "target", taskId: "target-1", criterionIds: ["finding-count"],
    })
    expect(result.created.map(node => node.key)).toEqual(["repair-next", "ordinary-next"])
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toHaveLength(2)

    const reversed = repairFixture({ additionalTypedNodes: 5, mixedBatch: true, repairLast: true })
    const reversedResult = await createGraphTasks(reversed.client, reversed.input, reversed.parent, reversed.current, reversed.taskIds)
    expect(reversedResult.state.nodes).toHaveLength(8)
    expect(reversedResult.created.map(node => node.key)).toEqual(["ordinary-next", "repair-next"])
  })

  it("rejects an invalid repair mixed with ordinary work before child or outbox inserts", async () => {
    const fixture = repairFixture({ rootId: "root-foreign", additionalTypedNodes: 5, mixedBatch: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toThrow("task_graph_repair_target_unresolved")
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("locks the exact failed target and schedules a repair only for unresolved criteria", async () => {
    const fixture = repairFixture()
    const result = await createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds)
    const targetLock = fixture.query.mock.calls.findIndex(([sql]) => sql.includes('task."failureReason"') && sql.includes("FOR UPDATE OF task"))
    const insert = fixture.query.mock.calls.findIndex(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))
    expect(result.created).toMatchObject([{ key: "repair-next", status: "queued" }])
    expect(targetLock).toBeGreaterThan(-1)
    expect(insert).toBeGreaterThan(targetLock)
  })

  it("rejects an overlapping in-flight repair before any database write with a fixed code", async () => {
    const fixture = repairFixture({ priorRepairStatus: "running", mixedBatch: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toMatchObject({ code: "task_graph_repair_conflict" })
    expect(fixture.query).not.toHaveBeenCalled()
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
  })

  it("rejects a criterion already passed by the failed target report", async () => {
    const fixture = repairFixture({ resolved: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toThrow("task_graph_repair_criteria_resolved")
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
  })

  it("rejects a target row outside the exact user/session/turn/root scope", async () => {
    const fixture = repairFixture({ targetMissing: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toThrow("task_graph_repair_target_unresolved")
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
  })

  it("rejects a stale graph-root relation before child writes", async () => {
    const fixture = repairFixture({ rootId: "root-foreign" })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toThrow("task_graph_repair_target_unresolved")
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
  })

  it("rejects criteria already resolved by a prior server-authored repair receipt", async () => {
    const fixture = repairFixture({ priorReceipt: true })
    await expect(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds))
      .rejects.toThrow("task_graph_repair_criteria_resolved")
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
  })

  it("allows a one-node failed-target repair while retaining the other canonical objective requirement", async () => {
    const fixture = repairFixture({ scoutRepair: true, analystRequirement: true })
    const input: TaskGraphScheduleInput = {
      ...fixture.input,
      verificationRequirements: { status: "valid", requirements: [
        { id: "candidate-count", kind: "candidate_count_gte", minimum: 1 },
        { id: "finding-count", kind: "finding_count_gte", minimum: 1 },
      ] },
    }
    const result = await createGraphTasks(fixture.client, input, fixture.parent, fixture.current, fixture.taskIds)
    expect(result.created).toMatchObject([{ key: "repair-next", status: "queued" }])
    expect(result.snapshot.nodes.some(node => node.key === "analyst-source")).toBe(true)
  })

  it("allows an unsuccessful terminal repair to be retried against the same target", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed" })
    const result = await createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds)
    expect(result.created).toMatchObject([{ key: "repair-next", status: "queued" }])
  })

  it("rejects a renamed third repair when only the Root input sequence advanced", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, consumedInputResult: "empty" })
    const changedPlan = renamedRepair(fixture.input)
    expect(fixture.current.revision).toBe(3)
    expect(changedPlan.proposal.expectedRevision).toBe(3)
    expect(fixture.current.nodes.filter(node => node.repairOf?.taskId === "target-1" && node.status === "failed")).toHaveLength(2)
    await expectTaskGraphError(createGraphTasks(fixture.client, changedPlan, fixture.parent, fixture.current,
      fixture.taskIds, retryProvenance()), "task_graph_repair_retry_exhausted")
    expectConsumedInputRead(fixture)
    expectNoRepairWrites(fixture)
  })

  it("rejects a sequence-only increase without a consumed Root steer receipt", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, consumedInputResult: "no-match" })
    await expectTaskGraphError(createGraphTasks(fixture.client, renamedRepair(fixture.input), fixture.parent, fixture.current,
      fixture.taskIds, retryProvenance()), "task_graph_repair_retry_exhausted")
    expectConsumedInputRead(fixture)
    expectNoRepairWrites(fixture)
  })

  it("allows a third repair only after the current Root Step consumed a newer steer", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, consumedInputResult: "matched" })
    const result = await createGraphTasks(fixture.client, renamedRepair(fixture.input), fixture.parent, fixture.current,
      fixture.taskIds, retryProvenance())
    expectConsumedInputRead(fixture)
    expect(result.created).toMatchObject([{ key: "repair-renamed", status: "queued" }])
    expect(result.state.nodes.find(node => node.key === "target")?.status).toBe("failed")
    expect(result.state.repairSatisfiedNodeKeys).not.toContain("target")
  })

  it("does not reset the retry bound when each failed repair retargets the previous repair", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, nestedRepairChain: true })
    await expectTaskGraphError(createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds),
      "task_graph_repair_retry_exhausted")
    expectNoRepairWrites(fixture)
  })

  it.each([
    ["without dependent descendants", false, false],
    ["with direct and transitive descendants", true, false],
    ["after the same exhausted repair is reworded in another Root Step", false, true],
  ] as const)("reloads paired retry positions so the model can drop only exhausted work and schedule independent work (%s)", async (_scenario, hasRepairDependents, repeatExhaustedRepair) => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, consumedInputResult: "no-match",
      mixedBatch: !repeatExhaustedRepair, repairLast: true, dependentRepairChain: !repeatExhaustedRepair && hasRepairDependents })
    const persisted = new Map<string, { id: string; stepId: string | null; type: string; status: string; content: unknown; revision: number }>()
    const persistedEvents: Array<{ id: string; type: string; itemId: string | null; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown }> = []
    const createdStates: TaskGraphState[] = []
    const portInputs: TaskGraphScheduleInput[] = []
    const creatorInputs: TaskGraphScheduleInput[] = []
    const append = vi.fn(async (input: TaskGraphScheduleInput) => {
      creatorInputs.push(input)
      const created = await createGraphTasks(fixture.client, input, fixture.parent, fixture.current, fixture.taskIds, retryProvenance())
      createdStates.push(created.state)
      return { status: "accepted" as const, revision: created.state.revision, nodes: created.created, readyTaskIds: created.readyTaskIds }
    })
    const commandPort = {
      appendAndSchedule: append,
      appendAndScheduleWithReconciliation: async (input: TaskGraphScheduleInput) => {
        portInputs.push(input)
        return append(input)
      },
      readCurrent: async () => ({ revision: fixture.current.revision, nodes: [] }),
    }
    const tool = createTaskGraphPlanningTool({
      commandPort,
      templates: fixture.input.templates,
      turnLeaseOwner: "turn-owner",
      turnLeaseVersion: 1,
      parentLeaseOwner: "parent-owner",
      parentAttemptCount: () => 1,
    })
    const lifecycleSink = new InMemoryToolLifecycleSink()
    const router = new ToolRouter(new ToolRegistry([tool]), new ToolLifecycle({ sink: lifecycleSink }), createCanonicalPolicy(undefined, true, true))
    const routePlanningTool = createToolRouterExecutor(router)
    let fixtureId = 0
    const owner = {
      kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
      ownerId: "worker-1", leaseVersion: 1, leaseExpiresAt: new Date("2026-12-12T00:00:00.000Z"),
    }
    const options = {
      identity: owner,
      scope: { userId: "user-1" },
      goal: "Continue independent analysis without repeating exhausted repair work",
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      store: {
        createItem: async (input: { itemId: string; stepId: string | null; type: string; status: string; content: unknown }) => {
          persisted.set(input.itemId, { id: input.itemId, stepId: input.stepId, type: input.type, status: input.status, content: input.content, revision: 0 })
          return { id: input.itemId, revision: 0 }
        },
        updateItem: async (input: { itemId: string; expectedRevision: number; status: string; content: unknown }) => {
          const previous = persisted.get(input.itemId)
          if (!previous || previous.revision !== input.expectedRevision) throw new Error("fixture_item_revision_conflict")
          const updated = { ...previous, status: input.status, content: input.content, revision: previous.revision + 1 }
          persisted.set(input.itemId, updated)
          return { id: updated.id, revision: updated.revision }
        },
        appendEvent: async (input: { id: string; type: string; itemId: string | null; correlationId: string; causationId: string | null; idempotencyKey: string; payload: unknown }) => {
          persistedEvents.push(input)
          return { id: input.id }
        },
      },
      model: {} as never,
      tools: [],
      executeTool: (input: Parameters<typeof routePlanningTool>[0]) => routePlanningTool({ ...input, remainingTurnSteps: 2 }),
      actorRole: "orchestrator" as const,
      capabilities: ["coordination", "canManageChildren"],
      signal: new AbortController().signal,
      idFactory: (prefix: string) => `${prefix}:repair-feedback-fixture:${++fixtureId}`,
    } as unknown as TurnExecutionOptions
    const writer = new TurnExecutionEventWriter(options)
    const blockedInput = { expectedRevision: fixture.input.proposal.expectedRevision, nodes: fixture.input.proposal.nodes }
    const deniedCall = { id: "plan-denied", name: "agent.plan", arguments: blockedInput }
    const modelStep = (call: { id: string; name: string; arguments: unknown }) => ({
      text: "", reasoningSummary: "", toolCalls: [call], provider: "fixture", model: "fixture-model",
      finishReason: "tool_calls" as const, usage: null, continuation: null,
    })
    const seenCalls = new Set<string>()
    const denied = await executeTools(options, writer, { id: "step-denied", ordinal: 0 }, modelStep(deniedCall), options.snapshot,
      seenCalls, options.signal!, () => new Date("2026-12-12T00:00:00.000Z"), undefined, vi.fn())

    expect(denied.wait).toBeNull()
    expect(append).toHaveBeenCalledTimes(1)
    expect(creatorInputs[0]?.proposal).toBe(portInputs[0]?.proposal)
    expect(creatorInputs[0]?.proposal.nodes.map(node => node.key)).toEqual(repeatExhaustedRepair
      ? ["repair-next"]
      : hasRepairDependents ? ["ordinary-next", "repair-next", "repair-dependent-next", "repair-downstream-next"]
        : ["ordinary-next", "repair-next"])
    if (hasRepairDependents) {
      expect(creatorInputs[0]?.proposal.nodes[2]?.dependsOn).toEqual(["repair-next"])
      expect(creatorInputs[0]?.proposal.nodes[3]?.dependsOn).toEqual(["repair-dependent-next"])
    }
    expect(createdStates).toHaveLength(0)
    expectNoRepairWrites(fixture)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)

    const callItem = [...persisted.values()].find(item => item.type === "tool_call" && (item.content as Record<string, unknown>).toolCallId === deniedCall.id)
    const resultItem = [...persisted.values()].find(item => item.type === "tool_result" && (item.content as Record<string, unknown>).toolCallId === deniedCall.id)
    expect(callItem).toBeDefined()
    expect(resultItem).toBeDefined()
    const callContent = callItem?.content as Record<string, unknown>
    const resultContent = resultItem?.content as Record<string, unknown>
    expect(callContent).toMatchObject({ toolCallId: deniedCall.id, toolName: "agent.plan", status: "failed", input: blockedInput,
      errorCode: "task_graph_repair_retry_exhausted" })
    const repairNodeIndex = repeatExhaustedRepair ? 0 : 1
    const expectedFeedback = { code: "task_graph_repair_retry_exhausted", repairBlocks: [{ nodeIndex: repairNodeIndex, criterionIndexes: [0] }],
      ...(hasRepairDependents ? { deferredNodeIndexes: [2, 3] } : {}) }
    expect(resultContent).toEqual({ toolCallId: deniedCall.id,
      output: expectedFeedback,
      errorCode: "task_graph_repair_retry_exhausted" })
    expect(lifecycleSink.replay().some(event => event.phase === "failed" && event.item.type === "tool_result"
      && event.item.toolCallId === deniedCall.id && JSON.stringify(event.item.output).includes(`"nodeIndex":${repairNodeIndex}`))).toBe(true)
    expect(persistedEvents.some(event => event.type.endsWith("tool_call.failed"))).toBe(true)

    let secondDeniedCall: { id: string; name: string; arguments: unknown } | undefined
    let secondExpectedFeedback: typeof expectedFeedback & { nextAction?: "change_strategy" } | undefined
    let secondCallItemId: string | undefined
    let secondResultItemId: string | undefined
    let secondCallContent: Record<string, unknown> | undefined
    let secondResultContent: Record<string, unknown> | undefined
    let independentSnapshot = denied.snapshot
    if (repeatExhaustedRepair) {
      const firstProposalNode = blockedInput.nodes[0]!
      const rewordedInput = { expectedRevision: blockedInput.expectedRevision, nodes: [{ ...firstProposalNode,
        key: "repair-reworded", goal: "Try a newly phrased route to the same target", successCriteria: ["Find evidence using another description"],
      }] }
      secondDeniedCall = { id: "plan-denied-reworded", name: "agent.plan", arguments: rewordedInput }
      const secondDenied = await executeTools(options, writer, { id: "step-denied-reworded", ordinal: 1 }, modelStep(secondDeniedCall), denied.snapshot,
        seenCalls, options.signal!, () => new Date("2026-12-12T00:00:01.000Z"), undefined, vi.fn())
      independentSnapshot = secondDenied.snapshot
      expect(secondDenied.wait).toBeNull()
      expect(creatorInputs).toHaveLength(2)
      expect(creatorInputs[0]?.proposal.expectedRevision).toBe(fixture.current.revision)
      expect(creatorInputs[1]?.proposal.expectedRevision).toBe(creatorInputs[0]?.proposal.expectedRevision)
      expect(creatorInputs[0]?.proposal.nodes[0]).toMatchObject({ key: "repair-next", repairOf: creatorInputs[1]?.proposal.nodes[0]?.repairOf })
      expect(creatorInputs[1]?.proposal.nodes[0]).toMatchObject({ key: "repair-reworded", goal: rewordedInput.nodes[0]!.goal,
        successCriteria: rewordedInput.nodes[0]!.successCriteria, repairOf: creatorInputs[0]?.proposal.nodes[0]?.repairOf })
      expect(creatorInputs[0]?.scope.stepId).toBe("step-denied")
      expect(creatorInputs[1]?.scope.stepId).toBe("step-denied-reworded")
      expect(fixture.consumedInputQueries).toHaveLength(2)
      expect(fixture.consumedInputQueries.map(query => query.values.slice(7, 9))).toEqual([["9", "5"], ["9", "5"]])
      expect(creatorInputs[0]?.proposal.nodes[0]?.goal).not.toBe(creatorInputs[1]?.proposal.nodes[0]?.goal)
      expect(creatorInputs[0]?.proposal.nodes[0]?.successCriteria).not.toEqual(creatorInputs[1]?.proposal.nodes[0]?.successCriteria)
      expect(creatorInputs[0]?.proposal.nodes[0]?.key).toBe("repair-next")
      expect(createdStates).toHaveLength(0)
      expectNoRepairWrites(fixture)
      expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
      expect(fixture.current.revision).toBe(creatorInputs[1]?.proposal.expectedRevision)

      const secondCallItem = [...persisted.values()].find(item => item.type === "tool_call"
        && (item.content as Record<string, unknown>).toolCallId === secondDeniedCall!.id)
      const secondResultItem = [...persisted.values()].find(item => item.type === "tool_result"
        && (item.content as Record<string, unknown>).toolCallId === secondDeniedCall!.id)
      expect(secondCallItem).toBeDefined()
      expect(secondResultItem).toBeDefined()
      expect(secondCallItem?.stepId).toBe("step-denied-reworded")
      secondCallItemId = secondCallItem!.id
      secondResultItemId = secondResultItem!.id
      const storedSecondCallContent = secondCallItem?.content as Record<string, unknown>
      const storedSecondResultContent = secondResultItem?.content as Record<string, unknown>
      secondCallContent = storedSecondCallContent
      secondResultContent = storedSecondResultContent
      secondExpectedFeedback = { ...expectedFeedback, nextAction: "change_strategy" }
      expect(storedSecondCallContent).toMatchObject({ toolCallId: secondDeniedCall.id, toolName: "agent.plan", status: "failed",
        input: rewordedInput, errorCode: "task_graph_repair_retry_exhausted" })
      expect(storedSecondResultContent).toEqual({ toolCallId: secondDeniedCall.id, output: secondExpectedFeedback,
        errorCode: "task_graph_repair_retry_exhausted" })
      expect(Object.keys(storedSecondResultContent.output as Record<string, unknown>).sort()).toEqual(["code", "nextAction", "repairBlocks"])
      expect(lifecycleSink.replay().some(event => event.phase === "failed" && event.item.type === "tool_result"
        && event.item.toolCallId === secondDeniedCall!.id
        && JSON.stringify(event.item.output).includes('"nextAction":"change_strategy"'))).toBe(true)
      expect(persistedEvents.some(event => event.type.endsWith("tool_call.failed") && event.correlationId === secondDeniedCall!.id
        && event.itemId === secondCallItem!.id)).toBe(true)
    }

    const reloaded = restoreToolCallState([...persisted.values()], persistedEvents)
    expect(reloaded.pending).toEqual([])
    expect(reloaded.observations).toHaveLength(repeatExhaustedRepair ? 2 : 1)
    const firstRestoredObservation = reloaded.observations.find(observation => observation.content.toolCallId === deniedCall.id)!.content
    expect(firstRestoredObservation).toMatchObject({ toolCallId: deniedCall.id, toolName: "agent.plan", input: blockedInput,
      status: "failed", output: expectedFeedback,
      errorCode: "task_graph_repair_retry_exhausted" })
    if (secondDeniedCall) {
      expect(reloaded.observations.find(observation => observation.content.toolCallId === secondDeniedCall!.id)?.content).toMatchObject({
        toolCallId: secondDeniedCall.id, toolName: "agent.plan", input: secondDeniedCall.arguments, status: "failed",
        output: secondExpectedFeedback, errorCode: "task_graph_repair_retry_exhausted",
      })
    }
    const deniedCallItemId = callItem!.id
    const deniedResultItemId = resultItem!.id
    expect(callItem?.stepId).toBe("step-denied")
    const reloadedContext: StepContext = {
      schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1", stepId: "step-independent",
      inputThroughSequence: repeatExhaustedRepair ? retryProvenance().currentInputCheckpoint.inputThroughSequence : 0n,
      consumedInputIds: [], canonicalJson: "{}",
      blocks: reloaded.observations.map(observation => ({ id: `tool-result:${observation.content.toolCallId}`, layer: "tool_observation" as const,
        role: "data" as const, trust: "external_untrusted" as const, source: "tool_or_subagent" as const,
        content: toRepositoryJson(observation.content) })),
    }
    const messages = contextToModelMessages(reloadedContext)
    const parts = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    const toolUses = parts.filter(part => part.type === "tool_use")
    const toolResults = parts.filter(part => part.type === "tool_result")
    expect(toolUses).toHaveLength(repeatExhaustedRepair ? 2 : 1)
    expect(toolResults).toHaveLength(repeatExhaustedRepair ? 2 : 1)
    for (const [id, input, feedback] of [
      [deniedCall.id, blockedInput, expectedFeedback] as const,
      ...(secondDeniedCall ? [[secondDeniedCall.id, secondDeniedCall.arguments, secondExpectedFeedback!] as const] : []),
    ]) {
      expect(toolUses.find(part => part.type === "tool_use" && part.id === id)).toMatchObject({ id, name: "agent.plan", input })
      const pairedResult = toolResults.find(part => part.type === "tool_result" && part.toolUseId === id)
      expect(pairedResult).toMatchObject({ toolUseId: id, isError: true })
      const modelFeedback = JSON.parse(String(pairedResult && "content" in pairedResult ? pairedResult.content : "null")) as {
      code?: string
      repairBlocks?: readonly { nodeIndex: number; criterionIndexes: readonly number[] }[]
      deferredNodeIndexes?: readonly number[]
      nextAction?: "change_strategy"
      }
      expect(modelFeedback).toEqual(feedback)
    }
    const latestToolResult = toolResults.find(part => part.type === "tool_result" && part.toolUseId === (secondDeniedCall?.id ?? deniedCall.id))
    const modelFeedback = JSON.parse(String(latestToolResult && "content" in latestToolResult ? latestToolResult.content : "null")) as {
      code?: string
      repairBlocks?: readonly { nodeIndex: number; criterionIndexes: readonly number[] }[]
      deferredNodeIndexes?: readonly number[]
      nextAction?: "change_strategy"
    }
    const blockedIndexes = new Set((modelFeedback.repairBlocks ?? []).map(block => block.nodeIndex))
    const deferredIndexes = new Set(modelFeedback.deferredNodeIndexes ?? [])
    const naiveNodes = blockedInput.nodes.filter((_node, index) => !blockedIndexes.has(index))
    if (hasRepairDependents) {
      const naiveProposal = { ...fixture.input.proposal, nodes: naiveNodes }
      await expectTaskGraphError(createGraphTasks(fixture.client, { ...fixture.input, proposal: naiveProposal }, fixture.parent,
        fixture.current, fixture.taskIds, retryProvenance()), "missing_dependency")
      expectNoRepairWrites(fixture)
      expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)
    }
    expect([...deferredIndexes]).toEqual(hasRepairDependents ? [2, 3] : [])
    const revisedNodes = repeatExhaustedRepair
      ? [plannedNode({ key: "ordinary-next", templateId: "analyst", goal: "Continue independent analysis", successCriteria: ["done"], dependsOn: [] })]
      : blockedInput.nodes.filter((_node, index) => !blockedIndexes.has(index) && !deferredIndexes.has(index))
    expect(revisedNodes.map(node => node.key)).toEqual(["ordinary-next"])

    const independentCall = { id: "plan-independent", name: "agent.plan", arguments: { expectedRevision: blockedInput.expectedRevision, nodes: revisedNodes } }
    const accepted = await executeTools(options, writer, { id: "step-independent", ordinal: repeatExhaustedRepair ? 2 : 1 }, modelStep(independentCall), independentSnapshot,
      seenCalls, options.signal!, () => new Date("2026-12-12T00:00:02.000Z"), undefined, vi.fn())

    expect(accepted.wait).toBeNull()
    expect(append).toHaveBeenCalledTimes(repeatExhaustedRepair ? 3 : 2)
    const acceptedInputIndex = repeatExhaustedRepair ? 2 : 1
    expect(creatorInputs[acceptedInputIndex]?.proposal.nodes.map(node => node.key)).toEqual(["ordinary-next"])
    expect(createdStates).toHaveLength(1)
    expect(createdStates[0]?.nodes.find(node => node.key === "target")?.status).toBe("failed")
    expect(createdStates[0]?.repairSatisfiedNodeKeys).not.toContain("target")
    expect(createdStates[0]?.nodes.filter(node => node.repairOf?.taskId === "target-1" && node.status === "failed")).toHaveLength(2)
    expect(persisted.get(deniedCallItemId)?.content).toEqual(callContent)
    expect(persisted.get(deniedResultItemId)?.content).toEqual(resultContent)
    if (secondCallItemId && secondResultItemId) {
      expect(persisted.get(secondCallItemId)?.content).toEqual(secondCallContent)
      expect(persisted.get(secondResultItemId)?.content).toEqual(secondResultContent)
    }
    expect([...persisted.values()].filter(item => item.type === "tool_call" || item.type === "tool_result")).toHaveLength(repeatExhaustedRepair ? 6 : 4)
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toHaveLength(1)
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toHaveLength(1)
  })

  it("revalidates one persisted exhausted repair after Worker takeover and preserves independent planning", async () => {
    const fixture = repairFixture({ priorRepairStatus: "failed", priorFailedRepairCount: 2, consumedInputResult: "no-match" })
    type PersistedItem = { id: string; sessionId: string; turnId: string; stepId: string | null; taskId: string | null
      type: string; status: string; revision: number; content: unknown }
    type RootIdentity = { kind: "turn"; userId: string; sessionId: string; turnId: string; taskId: string; rootTaskId: string
      ownerId: string; leaseVersion: number; leaseExpiresAt: Date }
    const persisted = new Map<string, PersistedItem>()
    const persistedEvents: Array<Record<string, unknown>> = []
    const steps = new Map<string, Record<string, unknown>>()
    const createdStates: TaskGraphState[] = []
    const creatorInputs: TaskGraphScheduleInput[] = []
    let eventSequence = 0, idSequence = 0
    const persistEvent = async (value: Record<string, unknown>) => {
      const owner = (value.owner ?? value.identity) as RootIdentity
      const itemId = typeof value.itemId === "string" ? value.itemId : null
      const item = itemId ? persisted.get(itemId) : undefined
      const id = String(value.id)
      persistedEvents.push({
        id, type: value.type, actor: owner.kind === "turn" ? "orchestrator" : "subagent", userId: owner.userId,
        sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, itemId,
        sequence: String(++eventSequence), correlationId: value.correlationId, causationId: value.causationId ?? null,
        idempotencyKey: value.idempotencyKey, payload: value.payload ?? null,
        eventItemType: item?.type ?? null, eventItemStepId: item?.stepId ?? null, eventItemTaskId: item?.taskId ?? null,
      })
      return { id }
    }
    const store = {
      createItem: async (input: { identity: RootIdentity; itemId: string; stepId: string | null; type: string; status: string; content: unknown }) => {
        persisted.set(input.itemId, { id: input.itemId, sessionId: input.identity.sessionId, turnId: input.identity.turnId,
          stepId: input.stepId, taskId: input.identity.taskId, type: input.type, status: input.status, revision: 0, content: input.content })
        return { id: input.itemId, revision: 0 }
      },
      updateItem: async (input: { itemId: string; expectedRevision: number; status: string; content: unknown }) => {
        const previous = persisted.get(input.itemId)
        if (!previous || previous.revision !== input.expectedRevision) throw new Error("fixture_item_revision_conflict")
        const next = { ...previous, status: input.status, content: input.content, revision: previous.revision + 1 }
        persisted.set(input.itemId, next)
        return { id: next.id, revision: next.revision }
      },
      updateStep: async (input: { stepId: string; status: string; finishReason: string | null; errorCode: string | null
        inputTokens: number; outputTokens: number; estimatedCostUsd: number }) => {
        const previous = steps.get(input.stepId)
        if (!previous) throw new Error("fixture_step_missing")
        steps.set(input.stepId, { ...previous, status: input.status, finishReason: input.finishReason,
          errorCode: input.errorCode, inputTokens: input.inputTokens, outputTokens: input.outputTokens,
          estimatedCostUsd: input.estimatedCostUsd })
      },
      appendEvent: persistEvent,
    }
    const append = async (input: TaskGraphScheduleInput) => {
      creatorInputs.push(input)
      const created = await createGraphTasks(fixture.client, input, fixture.parent, fixture.current, fixture.taskIds, retryProvenance())
      if (created.created.length) createdStates.push(created.state)
      return { status: "accepted" as const, revision: created.state.revision, nodes: created.created, readyTaskIds: created.readyTaskIds }
    }
    const commandPort = {
      appendAndSchedule: append,
      appendAndScheduleWithReconciliation: async (input: TaskGraphScheduleInput) => append(input),
      readCurrent: async () => ({ revision: fixture.current.revision, nodes: [] }),
    }
    const snapshot: StepContextSnapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    const makeWorker = (generation: 1 | 2, toolSnapshot = snapshot, repairRepetitionPrior?: RepairRepetitionPrior) => {
      const identity: RootIdentity = {
        kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
        ownerId: generation === 1 ? "worker-before" : "worker-after", leaseVersion: generation,
        leaseExpiresAt: new Date(generation === 1 ? "2026-12-12T00:01:00.000Z" : "2026-12-12T00:02:00.000Z"),
      }
      const tool = createTaskGraphPlanningTool({ commandPort, templates: fixture.input.templates,
        turnLeaseOwner: identity.ownerId, turnLeaseVersion: identity.leaseVersion,
        parentLeaseOwner: generation === 1 ? "root-owner-before" : "root-owner-after",
        parentAttemptCount: () => generation, ...(repairRepetitionPrior ? { repairRepetitionPrior } : {}) })
      const memorySink = new InMemoryToolLifecycleSink()
      const durableSink = durableLifecycleSink({ appendEvent: persistEvent } as never, identity)
      const lifecycle = new ToolLifecycle({ sink: { append: async event => { await memorySink.append(event); await durableSink.append(event) } } })
      const router = new ToolRouter(new ToolRegistry([tool]), lifecycle, createCanonicalPolicy(undefined, true, true))
      const routePlanningTool = createToolRouterExecutor(router)
      const options = {
        identity, scope: { userId: "user-1" }, goal: "Continue independent analysis without repeating exhausted repair work",
        snapshot: toolSnapshot, store, model: {} as never, tools: [],
        executeTool: (input: Parameters<typeof routePlanningTool>[0]) => routePlanningTool({ ...input, remainingTurnSteps: 2 }),
        actorRole: "orchestrator" as const, capabilities: ["coordination", "canManageChildren"], signal: new AbortController().signal,
        idFactory: (prefix: string) => `${prefix}:cross-worker-repair-fixture:${generation}:${++idSequence}`,
      } as unknown as TurnExecutionOptions
      return { identity, options, writer: new TurnExecutionEventWriter(options), seenCalls: new Set<string>(), memorySink }
    }
    const runCanonicalPlanStep = async (worker: ReturnType<typeof makeWorker>, stepId: string, ordinal: number,
      call: { id: string; name: string; arguments: unknown }) => {
      steps.set(stepId, { id: stepId, taskId: "root-1", ordinal, attempt: 1, status: "streaming", finishReason: null,
        errorCode: null, inputThroughSequence: "9", consumedInputIds: [], inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 })
      const output = await runAdmittedModelStep({ writer: worker.writer, stepId, taskId: "root-1", provider: "fixture", model: "fixture-model",
        invoke: async () => ({ text: "", reasoningSummary: "", toolCalls: [call], provider: "fixture", model: "fixture-model",
          finishReason: "tool_calls" as const, usage: { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 }, continuation: null }) })
      await settleAndPersistModelUsage({ reservation: { settle: vi.fn() } as never, output, stepId, taskId: "root-1",
        writer: worker.writer, onUsageAccepted: vi.fn() })
      if (stepId === "step-before-restart") await publishCommentary(worker.writer, worker.options, { id: stepId, ordinal },
        "I will try a different path for the blocked finding.", () => new Date("2026-12-12T00:00:00.000Z"))
      let outcome: Awaited<ReturnType<typeof executeTools>> | undefined
      const result = await executeTurnToolStep({ options: worker.options, executeOptions: worker.options, writer: worker.writer,
        step: { id: stepId, ordinal }, output, snapshot: worker.options.snapshot, seenCallIds: worker.seenCalls,
        signal: worker.options.signal!, now: () => new Date("2026-12-12T00:00:00.000Z"), steeringMarkerState: undefined,
        questionIntentCallId: null, closedSteps: new Set(), excludedToolCallIds: new Set(), resetContinuation: vi.fn(),
        onToolCallsSettled: vi.fn(), onOutcome: value => { outcome = value } })
      if (result.kind !== "settled" || !outcome) throw new Error("fixture_tool_step_not_settled")
      return { wait: result.wait, snapshot: outcome.snapshot }
    }

    const first = makeWorker(1)
    const priorWaitStepId = "step-prior-dependency-wait"
    steps.set(priorWaitStepId, { id: priorWaitStepId, taskId: "root-1", ordinal: 0, attempt: 1, status: "waiting_for_tool",
      finishReason: "tool_calls", errorCode: null, inputThroughSequence: "8", consumedInputIds: [],
      inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 })
    await first.writer.append("step.completed", priorWaitStepId, null,
      { stepId: priorWaitStepId, status: "waiting_for_dependency", taskId: "root-1" }, `step-completed:${priorWaitStepId}`)
    const originalInput = { expectedRevision: fixture.input.proposal.expectedRevision, nodes: fixture.input.proposal.nodes }
    const firstCall = { id: "plan-before-restart", name: "agent.plan", arguments: originalInput }
    const firstResult = await runCanonicalPlanStep(first, "step-before-restart", 1, firstCall)
    expect(firstResult.wait).toBeNull()
    expect(creatorInputs).toHaveLength(1)
    expect(creatorInputs[0]?.proposal.nodes[0]?.repairOf?.graphRootTaskId).toBe("root-1")
    expectNoRepairWrites(fixture)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)

    const firstStep = steps.get("step-before-restart")!
    expect(steps.get(priorWaitStepId)).toMatchObject({ status: "waiting_for_tool", finishReason: "tool_calls", ordinal: 0 })
    expect(persistedEvents.find(event => event.type === "step.completed" && event.correlationId === priorWaitStepId))
      .toMatchObject({ actor: "orchestrator", taskId: "root-1", payload: { stepId: priorWaitStepId,
        status: "waiting_for_dependency", taskId: "root-1" } })
    expect(firstStep).toMatchObject({ status: "completed", finishReason: "tool_calls", errorCode: null, attempt: 1, ordinal: 1,
      inputThroughSequence: "9", consumedInputIds: [] })
    const firstCallItem = [...persisted.values()].find(item => item.type === "tool_call"
      && (item.content as Record<string, unknown>).toolCallId === firstCall.id)!
    const firstResultItem = [...persisted.values()].find(item => item.type === "tool_result"
      && (item.content as Record<string, unknown>).toolCallId === firstCall.id)!
    const firstCallContent = firstCallItem.content as Record<string, unknown>
    const firstResultContent = firstResultItem.content as Record<string, unknown>
    const firstFailure = firstResultContent.output as Record<string, unknown>
    expect(firstCallItem).toMatchObject({ stepId: firstStep.id, taskId: "root-1", status: "completed" })
    expect(firstCallContent).toMatchObject({ toolCallId: firstCall.id, toolName: "agent.plan", toolVersion: "1", status: "failed",
      errorCode: "task_graph_repair_retry_exhausted", input: originalInput })
    expect(firstResultItem).toMatchObject({ stepId: firstStep.id, taskId: "root-1", status: "completed" })
    expect(firstResultContent).toMatchObject({ toolCallId: firstCall.id, output: { code: "task_graph_repair_retry_exhausted",
      repairBlocks: [{ nodeIndex: 0, criterionIndexes: [0] }] }, errorCode: "task_graph_repair_retry_exhausted" })
    expect(firstFailure).not.toHaveProperty("nextAction")
    const writerFailure = persistedEvents.filter(event => event.type === "tool_call.failed" && event.correlationId === firstCall.id)
    expect(writerFailure).toHaveLength(2)
    expect(writerFailure.find(event => event.itemId === firstCallItem.id)).toMatchObject({ taskId: "root-1", actor: "orchestrator",
      payload: { toolCallId: firstCall.id, toolName: "agent.plan", status: "failed", errorCode: "task_graph_repair_retry_exhausted", taskId: "root-1" } })
    const lifecycleFailure = writerFailure.find(event => event.itemId === null)
    expect(lifecycleFailure).toMatchObject({ taskId: "root-1", actor: "orchestrator", correlationId: firstCall.id,
      payload: { toolCallId: firstCall.id, toolName: "agent.plan", toolVersion: "1", status: "failed", failureKind: "safe_output",
        output: firstFailure, errorCode: "task_graph_repair_retry_exhausted" } })
    expect(String(lifecycleFailure?.id)).toMatch(/^tool-lifecycle:turn:root-1:plan-before-restart:failed:[a-f0-9]{24}$/)
    expect(String(lifecycleFailure?.idempotencyKey)).toMatch(/^turn:root-1:tool-lifecycle:plan-before-restart:failed:[a-f0-9]{24}$/)

    const loaderEvents = persistedEvents.map(event => ["item.started", "item.delta", "item.completed", "tool_call.started"].includes(String(event.type))
      ? { ...event, payload: null } : event)
    expect(loaderEvents.filter(event => event.type === "tool_call.started").every(event => event.payload === null)).toBe(true)
    expect(loaderEvents.filter(event => ["item.started", "item.delta", "item.completed"].includes(String(event.type)))
      .every(event => event.payload === null)).toBe(true)
    const sourceScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
    const recoveredState: CanonicalTurnState = {
      scope: { userId: "user-1" }, source: "user", ordinaryObjectiveContextBinding: true,
      goal: "Continue independent analysis without repeating exhausted repair work",
      turnInput: { goal: "Continue independent analysis", clientMessageId: "client-1", content: [{ type: "text", text: "Continue independent analysis" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
      modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {}, rootTaskId: "root-1",
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      resume: { nextOrdinal: 2, stepCount: 2, toolCallCount: 1, inputThroughSequence: 9n, consumedInputIds: [],
        usage: { inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0.001 } },
    }
    const sealedPrior = readTaskGraphRepairRepetitionPrior({ scope: sourceScope, steps: [steps.get(priorWaitStepId)!, firstStep],
      items: [...persisted.values()].filter(item => item.stepId === firstStep.id && (item.type === "tool_call" || item.type === "tool_result")), events: loaderEvents,
      nextOrdinal: 2, resumeInputThroughSequence: 9n })
    expect(sealedPrior).toBeDefined()
    bindRepairRepetitionPrior(recoveredState, sourceScope, sealedPrior)
    const prior = takeRepairRepetitionPrior(recoveredState)
    expect(prior).toBeDefined()
    expect(takeRepairRepetitionPrior(recoveredState)).toBeUndefined()

    const restored = restoreToolCallState([...persisted.values()].filter(item => item.stepId === firstStep.id), loaderEvents)
    expect(restored.pending).toEqual([])
    expect(restored.observations).toHaveLength(1)
    expect(restored.observations[0]?.content).toMatchObject({ toolCallId: firstCall.id, toolName: "agent.plan",
      input: originalInput, status: "failed", output: firstFailure, errorCode: "task_graph_repair_retry_exhausted" })
    const restoredSnapshot: StepContextSnapshot = { ...snapshot, toolObservations: restored.observations.map(observation => ({
      id: `tool-result:${observation.content.toolCallId}`, content: toRepositoryJson(observation.content),
    })) }
    const restoredContext: StepContext = { schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1",
      stepId: "step-after-restart", inputThroughSequence: 9n, consumedInputIds: [], canonicalJson: "{}",
      blocks: restored.observations.map(observation => ({ id: `tool-result:${observation.content.toolCallId}`,
        layer: "tool_observation" as const, role: "data" as const, trust: "external_untrusted" as const, source: "tool_or_subagent" as const,
        content: toRepositoryJson(observation.content) })) }
    const priorParts = contextToModelMessages(restoredContext).flatMap(message => Array.isArray(message.content) ? message.content : [])
    expect(priorParts.find(part => part.type === "tool_use" && part.id === firstCall.id)).toMatchObject({ id: firstCall.id, name: "agent.plan", input: originalInput })
    const priorResult = priorParts.find(part => part.type === "tool_result" && part.toolUseId === firstCall.id)
    expect(priorResult).toMatchObject({ toolUseId: firstCall.id, isError: true })
    expect(JSON.parse(String(priorResult && "content" in priorResult ? priorResult.content : "null"))).toEqual(firstFailure)

    const second = makeWorker(2, restoredSnapshot, prior)
    expect(second.identity.ownerId).not.toBe(first.identity.ownerId)
    expect(second.identity.leaseVersion).toBeGreaterThan(first.identity.leaseVersion)
    const originalNode = fixture.input.proposal.nodes[0]!
    const rewordedInput = { expectedRevision: fixture.input.proposal.expectedRevision, nodes: [{ ...originalNode,
      key: "repair-reworded-after-restart", goal: "Try a different route to the same finding",
      successCriteria: ["Find the same evidence using another method"],
    }] }
    const secondCall = { id: "plan-after-restart", name: "agent.plan", arguments: rewordedInput }
    const secondResult = await runCanonicalPlanStep(second, "step-after-restart", 2, secondCall)
    expect(secondResult.wait).toBeNull()
    expect(creatorInputs).toHaveLength(2)
    expect(creatorInputs[0]?.scope).toMatchObject({ stepId: "step-before-restart", turnLeaseOwner: "worker-before",
      turnLeaseVersion: 1, parentLeaseOwner: "root-owner-before", parentAttemptCount: 1 })
    expect(creatorInputs[1]?.scope).toMatchObject({ stepId: "step-after-restart", turnLeaseOwner: "worker-after",
      turnLeaseVersion: 2, parentLeaseOwner: "root-owner-after", parentAttemptCount: 2 })
    expect(creatorInputs[1]?.proposal.nodes[0]).toMatchObject({ key: rewordedInput.nodes[0]!.key,
      goal: rewordedInput.nodes[0]!.goal, successCriteria: rewordedInput.nodes[0]!.successCriteria,
      repairOf: creatorInputs[0]?.proposal.nodes[0]?.repairOf })
    expect(fixture.consumedInputQueries).toHaveLength(2)
    expect(fixture.consumedInputQueries[1]?.values).toEqual(["step-after-restart", "session-1", "turn-1", "root-1", "user-1",
      "worker-after", 2, "9", "5", "root-owner-after", 2])
    const secondResultItem = [...persisted.values()].find(item => item.type === "tool_result"
      && (item.content as Record<string, unknown>).toolCallId === secondCall.id)!
    const secondFeedback = (secondResultItem.content as Record<string, unknown>).output as Record<string, unknown>
    expect(secondFeedback).toEqual({ ...firstFailure, nextAction: "change_strategy" })
    expect(Object.keys(secondFeedback).sort()).toEqual(["code", "nextAction", "repairBlocks"])
    expectNoRepairWrites(fixture)
    expect(fixture.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toBe(false)

    const independentCall = { id: "plan-independent-after-restart", name: "agent.plan", arguments: { expectedRevision: fixture.current.revision,
      nodes: [plannedNode({ key: "ordinary-after-restart", templateId: "analyst", goal: "Continue independent analysis",
        successCriteria: ["done"], dependsOn: [] })] } }
    const accepted = await runCanonicalPlanStep(second, "step-independent-after-restart", 3, independentCall)
    expect(accepted.wait).toBeNull()
    expect(creatorInputs).toHaveLength(3)
    expect(creatorInputs[2]?.proposal.nodes.map(node => node.key)).toEqual(["ordinary-after-restart"])
    expect(createdStates).toHaveLength(1)
    expect(createdStates[0]?.nodes.find(node => node.key === "target")?.status).toBe("failed")
    expect(createdStates[0]?.repairSatisfiedNodeKeys).not.toContain("target")
    expect([...persisted.values()].filter(item => item.type === "tool_call" || item.type === "tool_result")).toHaveLength(6)
    expect(steps.get("step-before-restart")?.status).toBe("completed")
    expect(steps.get("step-after-restart")?.status).toBe("completed")
    expect(steps.get("step-independent-after-restart")?.status).toBe("completed")
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toHaveLength(1)
    expect(fixture.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO "agent_outbox"'))).toHaveLength(1)
    expect(persisted.get(firstCallItem.id)?.content).toEqual(firstCallContent)
    expect(persisted.get(firstResultItem.id)?.content).toEqual(firstResultContent)
    expect((persisted.get(secondResultItem.id)?.content as Record<string, unknown>).output).toEqual(secondFeedback)
  })

  it("queues a newly planned dependent with the receipt-backed composite while the original row stays failed", async () => {
    const fixture = repairFixture({ priorReceipt: true, scheduleDependent: true })
    const result = await createGraphTasks(fixture.client, fixture.input, fixture.parent, fixture.current, fixture.taskIds, {
      sourceInputCheckpointByNodeKey: new Map([["target", { inputThroughSequence: 3n }]]),
      currentInputCheckpoint: { inputThroughSequence: 4n },
    })
    expect(result.created).toMatchObject([{ key: "after-target", status: "queued" }])
    expect(result.state.nodes.find(node => node.key === "target")?.status).toBe("failed")
    const insert = fixture.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))
    const context = JSON.parse(String(insert?.[1]?.[13])) as Record<string, unknown>
    const evidence = context.taskGraphDependencyResults as { items: Array<Record<string, unknown>> }
    expect(evidence.items[0]).toMatchObject({ dependencyKey: "target", taskStatus: "completed", repairLineage: [{ criterionIds: ["finding-count"] }],
      sourceIntent: { goal: "Find evidence", successCriteria: ["find evidence"], inputRelation: "predates_current_inputs" } })
    expect(evidence.items[0]?.result).toMatchObject({ role: "analyst", findingCount: 1, evidenceCount: 1 })
  })

  it("rejects a Writer that omits the server-selected 10-point source in favor of its 9-point dependency", async () => {
    const query = vi.fn(async (_sql: string) => ({ rows: [], rowCount: 1 }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    const current: TaskGraphState = { revision: 2, appliedEvents: [], nodes: [10, 9].map(score => ({
      key: `analyst-${score}`, templateId: "analyst", taskId: `task-${score}`, goal: `Analyze ${score}`,
      successCriteria: ["Return findings"], dependsOn: [], depth: 1, status: "completed" as const,
      verificationDisposition: "typed" as const, verification: analystVerification,
    })) }
    vi.mocked(selectVerifiedScheduledDraftCandidate).mockResolvedValueOnce({
      candidate: { jobId: "job-high", score: 10 }, sourceAnalystKeys: ["analyst-10"], witness: {} as never,
    })
    const input: TaskGraphScheduleInput = {
      scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
      proposal: { expectedRevision: 2, nodes: [
        { key: "new-analyst", templateId: "analyst", goal: "Analyze the new batch", successCriteria: ["Return findings"], dependsOn: [], verification: analystVerification },
        writerReviewNode({ key: "writer", templateId: "cover_letter_writer", dependsOn: ["analyst-9"] }),
        writerReviewNode({ key: "reviewer", templateId: "cover_letter_reviewer", dependsOn: ["writer"] }),
      ] },
      templates: {
        analyst: { role: "analyst", taskType: "research", allowedActions: [] },
        cover_letter_writer: { role: "writer", taskType: "cover_letter_draft", allowedActions: [], context: { scheduledDraftMode: true } },
        cover_letter_reviewer: { role: "reviewer", taskType: "cover_letter_review", allowedActions: [], context: { scheduledDraftMode: true } },
      },
    }
    const parent = { budgetSnapshot: { subagentPolicy: { maxConcurrency: 8, maxDepth: 8, maxFanOut: 8, maxAttempts: 2 } } }
    const priorIds = new Map([["analyst-10", "task-10"], ["analyst-9", "task-9"]])
    await expect(createGraphTasks(client, input, parent, current, priorIds)).rejects.toMatchObject({ code: "task_graph_scheduled_draft_candidate_dependency_missing" })
    expect(vi.mocked(selectVerifiedScheduledDraftCandidate).mock.calls[0]?.[4]).toEqual(["analyst-10", "analyst-9"])
    expect(vi.mocked(selectVerifiedScheduledDraftCandidate).mock.calls[0]?.[6]).toEqual(["new-analyst"])
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO "sub_agent_tasks"'))).toBe(false)
  })
})

const repairVerification = {
  schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
  criteria: [
    { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
    { id: "evidence-count", check: { kind: "evidence_count_gte", minimum: 1 } },
  ],
} as const
type RepairFixtureOptions = { resolved?: boolean; targetMissing?: boolean; rootId?: string; priorReceipt?: boolean; priorRepairStatus?: TaskGraphState["nodes"][number]["status"]; priorFailedRepairCount?: number; consumedInputResult?: "matched" | "no-match" | "empty"; nestedRepairChain?: boolean; scheduleDependent?: boolean; additionalTypedNodes?: number; mixedBatch?: boolean; repairLast?: boolean; dependentRepairChain?: boolean; ordinaryOnly?: boolean; scoutRepair?: boolean; analystRequirement?: boolean }
function repairFixture(options: RepairFixtureOptions = {}) {
  const repairTemplateId = options.scoutRepair ? "scout" : "analyst"
  const repairCriterionId = options.scoutRepair ? "candidate-count" : "finding-count"
  const targetVerification = options.scoutRepair ? scoutVerification : repairVerification
  const repairNodeVerification = options.scoutRepair ? scoutVerification : analystVerification
  const relation = { graphRootTaskId: options.rootId ?? "root-1", nodeKey: "target", taskId: "target-1", criterionIds: [repairCriterionId] }
  const report = {
    verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
    criteria: targetVerification.criteria.map(item => ({
      criterionId: item.id,
      status: item.id === repairCriterionId && options.resolved ? "passed" : "failed",
      reasonCode: item.id === repairCriterionId && options.resolved ? "criteria_met" : "criterion_not_met",
    })), evidenceDigest: "a".repeat(64), resultDigest: "e".repeat(64),
  }
  const target = { key: "target", templateId: repairTemplateId, goal: "Find evidence", successCriteria: ["find evidence"], dependsOn: [], depth: 1, status: "failed" as const, taskId: "target-1", verificationDisposition: "typed" as const, verification: targetVerification }
  const priorRepairCount = Math.max(options.priorRepairStatus === undefined && !options.priorReceipt ? 0 : 1, options.priorFailedRepairCount ?? 0)
  const priorRepairs = Array.from({ length: priorRepairCount }, (_, index) => ({
    key: index === 0 ? "repair-old" : `repair-old-${index + 1}`,
    templateId: repairTemplateId, goal: "Repair finding", successCriteria: ["repair"], dependsOn: [], depth: 1,
    status: options.priorRepairStatus ?? (options.priorReceipt ? "completed" : "failed"), taskId: `repair-old-${index + 1}`,
    verificationDisposition: "typed" as const, verification: repairNodeVerification,
    repairOf: index === 1 && options.nestedRepairChain
      ? { graphRootTaskId: "root-1", nodeKey: "repair-old", taskId: "repair-old-1", criterionIds: [repairCriterionId] }
      : { ...relation, graphRootTaskId: "root-1" },
  }))
  const fillers = Array.from({ length: options.additionalTypedNodes ?? 0 }, (_, index) => ({
    key: `filler-${index}`, templateId: "analyst", goal: "Prior typed work", successCriteria: ["done"], dependsOn: [],
    depth: 1, status: "completed" as const, taskId: `filler-task-${index}`, verificationDisposition: "typed" as const, verification: analystVerification,
  }))
  const analyst = options.analystRequirement ? {
    key: "analyst-source", templateId: "analyst", goal: "Analyze candidates", successCriteria: ["Return findings"], dependsOn: [],
    depth: 1, status: "completed" as const, taskId: "analyst-task", verificationDisposition: "typed" as const, verification: analystVerification,
  } : undefined
  const currentNodes = [target, ...fillers, ...(analyst ? [analyst] : []), ...priorRepairs]
  const current: TaskGraphState = { revision: 1 + priorRepairs.length, nodes: currentNodes, appliedEvents: [], repairSatisfiedNodeKeys: options.priorReceipt ? ["target"] : [] }
  const taskIds = new Map<string, string>(currentNodes.map(node => [node.key, node.taskId!] as const))
  const snapshot = taskGraphSnapshot(current, taskIds)
  const repairNode = { key: "repair-next", templateId: repairTemplateId, goal: "Repair the missing finding", successCriteria: ["Resolve the finding"], dependsOn: [], verification: repairNodeVerification,
    repairOf: options.nestedRepairChain
      ? { graphRootTaskId: "root-1", nodeKey: "repair-old-2", taskId: "repair-old-2", criterionIds: [repairCriterionId] }
      : relation }
  const ordinaryNode = plannedNode({ key: "ordinary-next", templateId: "analyst", goal: "Continue bounded analysis", successCriteria: ["done"], dependsOn: [] })
  const dependentRepairNodes = options.dependentRepairChain ? [
    plannedNode({ key: "repair-dependent-next", templateId: "analyst", goal: "Analyze the repaired finding", successCriteria: ["done"], dependsOn: ["repair-next"] }),
    plannedNode({ key: "repair-downstream-next", templateId: "analyst", goal: "Continue dependent analysis", successCriteria: ["done"], dependsOn: ["repair-dependent-next"] }),
  ] : []
  const input: TaskGraphScheduleInput = {
    scope: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", stepId: "step", turnLeaseOwner: "turn", turnLeaseVersion: 1, parentLeaseOwner: "parent", parentAttemptCount: 1 },
    proposal: { expectedRevision: current.revision, nodes: options.scheduleDependent
      ? [plannedNode({ key: "after-target", templateId: "analyst", goal: "Continue from repaired evidence", successCriteria: ["done"], dependsOn: ["target"] })]
      : options.ordinaryOnly ? [plannedNode({ key: "ordinary-next", templateId: "analyst", goal: "Continue bounded analysis", successCriteria: ["done"], dependsOn: [] })]
        : options.mixedBatch ? options.repairLast ? [ordinaryNode, repairNode, ...dependentRepairNodes] : [repairNode, ordinaryNode]
          : [repairNode] },
    templates: {
      analyst: { role: "analyst", taskType: "research", allowedActions: [] },
      ...(options.scoutRepair ? { scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] } } : {}),
    },
  }
  const evidence = [{ id: "read:job:job-1", kind: "job", ref: "job-1", source: "greenhouse" }]
  const targetStructured = repairTemplateId === "scout"
    ? { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [], evidence, summary: "Original incomplete result" }
    : { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [], evidence, summary: "Original incomplete result" }
  const repairStructured = repairTemplateId === "scout"
    ? { schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", candidates: [{ jobId: "job-1", evidenceIds: ["read:job:job-1"] }], evidence, summary: "Repair result" }
    : { schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: [{ jobId: "job-1", score: 7, evidenceIds: ["read:job:job-1"] }], evidence, summary: "Repair result" }
  const receipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: "root-1", targetNodeKey: "target", targetTaskId: "target-1", criterionIds: ["finding-count"], repairNodeKey: "repair-old", repairTaskId: "repair-old-1", verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: "b".repeat(64) }
  const priorResult = {
    finalItemId: "repair-item", finalText: "Repair result", status: "completed", stepCount: 1, toolCallCount: 1,
    structuredResult: repairStructured,
    taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met", criteria: repairNodeVerification.criteria.map(item => ({ criterionId: item.id, status: "passed", reasonCode: "criteria_met" })), evidenceDigest: "b".repeat(64), resultDigest: taskGraphResultDigest(repairStructured) },
    taskGraphRepairReceipt: receipt,
  }
  const targetResult = {
    finalItemId: "target-item", finalText: "Incomplete", status: "completed", stepCount: 1, toolCallCount: 1, structuredResult: targetStructured,
    taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met", criteria: targetVerification.criteria.map(item => ({
      criterionId: item.id, status: item.id === repairCriterionId ? "failed" : "passed",
      reasonCode: item.id === repairCriterionId ? "criterion_not_met" : "criteria_met",
    })), evidenceDigest: "a".repeat(64), resultDigest: taskGraphResultDigest(targetStructured) },
  }
  const failedRepairResult = {
    finalItemId: "failed-repair-item", finalText: "Repair result did not satisfy the criterion", status: "failed", stepCount: 1, toolCallCount: 1,
    structuredResult: repairStructured,
    taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "failed", reasonCode: "criterion_not_met",
      criteria: repairNodeVerification.criteria.map(item => ({ criterionId: item.id, status: "failed", reasonCode: "criterion_not_met" })),
      evidenceDigest: "c".repeat(64), resultDigest: taskGraphResultDigest(repairStructured) },
  }
  let insertedChildren = 0
  const consumedInputQueries: Array<{ sql: string; values: unknown[] }> = []
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    const admission = ownedTurnScopeRow(sql, values)
    if (admission) return admission
    if (sql.includes('SELECT item."content"')) return { rows: [{ content: snapshot }], rowCount: 1 }
    if (sql.includes("WITH current_step AS MATERIALIZED")) {
      consumedInputQueries.push({ sql, values: values ?? [] })
      const exactRootLease = sql.includes('root."parentTaskId" IS NULL')
        && values?.[9] === input.scope.parentLeaseOwner && values?.[10] === input.scope.parentAttemptCount
      if (options.consumedInputResult === "matched" && exactRootLease) return { rows: [{ hasProgress: true }], rowCount: 1 }
      if (options.consumedInputResult === "empty") return { rows: [], rowCount: 0 }
      return { rows: [{ hasProgress: false }], rowCount: 1 }
    }
    if (sql.includes("ANY($1::text[])")) return options.scheduleDependent
      ? { rows: [
        { id: "target-1", status: "failed", failureReason: "task_graph_verification_failed", role: repairTemplateId, expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: repairTemplateId }, result: targetResult, ...input.scope, userId: "user-1" },
        { id: "repair-old-1", status: "completed", failureReason: null, role: repairTemplateId, expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role: repairTemplateId }, result: priorResult, ...input.scope, userId: "user-1" },
      ], rowCount: 2 }
      : { rows: priorRepairs.map(repair => ({ id: repair.taskId, status: repair.status,
        result: options.priorReceipt ? priorResult : repair.status === "failed" ? failedRepairResult : { ...priorResult, taskGraphRepairReceipt: undefined },
        context: {}, failureReason: repair.status === "failed" ? "task_graph_verification_failed" : null,
        rootTaskId: "root-1", parentTaskId: "root-1", sessionId: "session-1", turnId: "turn-1", userId: "user-1" })), rowCount: priorRepairs.length }
    if (sql.includes('task."failureReason"')) {
      const targetId = String(values?.[0] ?? "target-1")
      const targetNode = currentNodes.find(node => node.taskId === targetId)
      if (options.targetMissing || !targetNode) return { rows: [], rowCount: 0 }
      return { rows: [{ id: targetId, status: targetNode.status, role: repairTemplateId, failureReason: "task_graph_verification_failed",
        result: { taskGraphVerificationReport: targetNode.key === "target" ? report : failedRepairResult.taskGraphVerificationReport },
        rootTaskId: "root-1", parentTaskId: "root-1", sessionId: "session-1", turnId: "turn-1" }], rowCount: 1 }
    }
    if (sql.includes("COUNT(*)::int")) return { rows: [{ count: 0 }], rowCount: 1 }
    if (sql.startsWith('INSERT INTO "sub_agent_tasks"')) return { rows: [{ id: `repair-next-${++insertedChildren}` }], rowCount: 1 }
    if (sql.startsWith('SELECT task.*, session."userId"')) return { rows: [{ ...taskRow(repairTemplateId), id: `repair-next-${insertedChildren}`, goal: insertedChildren === 1 ? repairNode.goal : "Continue bounded analysis" }], rowCount: 1 }
    if (sql.startsWith('INSERT INTO "agent_outbox"')) return { rows: [{ id: "outbox-1" }], rowCount: 1 }
    if (sql.includes('SELECT "id", "rootTaskId", "parentTaskId", "path"')) return { rows: [{ id: "root-1", rootTaskId: "root-1", parentTaskId: null, path: "/root-1", depth: 0, status: "running", allowedActions: [], modelProfileSnapshot: {}, budgetSnapshot: {}, toolPolicySnapshot: {} }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query, consumedInputQueries, input, current, taskIds,
    parent: { budgetSnapshot: { subagentPolicy: { maxConcurrency: 2, maxDepth: 4, maxFanOut: 4, maxAttempts: 2 } } } }
}

function retryProvenance() {
  return {
    sourceInputCheckpointByNodeKey: new Map([
      ["repair-old", { inputThroughSequence: 3n }], ["repair-old-2", { inputThroughSequence: 5n }],
    ]),
    currentInputCheckpoint: { inputThroughSequence: 9n },
  }
}

async function expectTaskGraphError(promise: Promise<unknown>, code: string): Promise<void> {
  const outcome = await promise.then(() => ({ rejected: false as const }), (error: unknown) => ({ rejected: true as const, error }))
  expect(outcome.rejected).toBe(true)
  if (outcome.rejected) expect(outcome.error).toMatchObject({ code })
}

function renamedRepair(input: TaskGraphScheduleInput): TaskGraphScheduleInput {
  return { ...input, proposal: { ...input.proposal, nodes: input.proposal.nodes.map(node => ({ ...node,
    key: "repair-renamed", goal: "Use a differently worded plan", successCriteria: ["Produce the missing finding by another route"],
  })) } }
}

function expectConsumedInputRead(fixture: ReturnType<typeof repairFixture>): void {
  expect(fixture.consumedInputQueries).toHaveLength(1)
  const query = fixture.consumedInputQueries[0]!
  expect(query.sql).toContain('input."delivery" IN (\'steer\', \'follow_up\')')
  expect(query.sql).toContain('input."status" = \'consumed\'')
  expect(query.sql).toContain('input."cancelledAt" IS NULL')
  expect(query.sql).toContain('consumed."consumedInputIds" @> jsonb_build_array(input."id")')
  expect(query.sql).toContain('root."parentTaskId" IS NULL')
  expect(query.sql).toContain('root."leaseOwner" = $10')
  expect(query.sql).toContain('root."attemptCount" = $11')
  expect(query.values).toEqual(["step", "session-1", "turn-1", "root-1", "user-1", "turn", 1, "9", "5", "parent", 1])
}

function expectNoRepairWrites(fixture: ReturnType<typeof repairFixture>): void {
  const writes = fixture.query.mock.calls.some(([sql]) => {
    const statement = sql.trimStart()
    return /^(?:WITH\b[\s\S]*?\b)?(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"(?:sub_agent_tasks|agent_outbox|agent_items)"\b/i.test(statement)
  })
  expect(writes).toBe(false)
}

function taskRow(role: "analyst" | "scout" = "analyst") {
  return {
    id: "child-2", userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1",
    path: "/root-1/child-2", depth: 1, role, taskType: role === "scout" ? "job_discovery" : "research", status: "queued", goal: "Continue after prior result",
    constraints: [], successCriteria: ["done"], allowedActions: role === "scout" ? ["jobs.search"] : [], context: {}, expectedOutputSchema: { schemaVersion: ROLE_RESULT_SCHEMA, role }, result: null, failureReason: null,
    attemptCount: 0, maxAttempts: 2, leaseOwner: null, leaseExpiresAt: null, interruptRequestedAt: null,
    budgetSnapshot: {}, modelProfileSnapshot: {}, toolPolicySnapshot: {},
  }
}
