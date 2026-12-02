import { describe, expect, it, vi } from "vitest"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import { mergeTaskGraphCurrentObservation } from "../canonical-turn-task-graph-context.js"
import type { StepContext, StepContextSnapshot } from "../context/step-context-builder.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { TaskGraphCommandPort } from "../subagents/task-graph-command-port.js"
import { currentTaskGraph, type GraphTaskRow, type LoadedGraph } from "../subagents/task-graph-pg-state.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest } from "../subagents/task-graph-pg-verification.js"
import { ROLE_RESULT_SCHEMA } from "../subagents/role-results.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphState } from "../subagents/task-graph-snapshot.js"
import { createTaskGraphPlanningTool } from "../tools/planning-executors.js"
import { applyCompletionRecovery, tagTaskGraphRepairRecovery } from "./completion-recovery-context.js"
import { makeSteeredScoutReplanHint, readSteeredScoutReplanHint, STEERED_SCOUT_REPLAN_SEED } from "./steered-scout-replan-hint.js"
import { gateReport } from "./task-graph-terminal-assessment.js"
import { buildModelRequest } from "./turn-engine-messages.js"
import { taskGraphGateFeedbackText } from "./task-graph-objective-finding-aggregation.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const feedback = taskGraphGateFeedbackText("result_applicability", [])
const templates = {
  scout: { role: "scout", taskType: "job_discovery", allowedActions: ["jobs.search"] },
  analyst: { role: "analyst", taskType: "job_analysis", allowedActions: ["jobs.get"] },
} as const
const commandPort: TaskGraphCommandPort = {
  appendAndSchedule: vi.fn(),
  appendAndScheduleWithReconciliation: vi.fn(),
  readCurrent: vi.fn(),
}
const planning = (enabled: typeof templates | Pick<typeof templates, "scout">) => createTaskGraphPlanningTool({
  commandPort, templates: enabled, turnLeaseOwner: "worker", turnLeaseVersion: 1,
  parentLeaseOwner: "worker", parentAttemptCount: () => 1,
})
const planTool = planning(templates)
const model = { profile: { nativeTools: true } } as ModelAdapter

function state(count = 1): LoadedGraph {
  const graph = parseTaskGraphSnapshot({
    schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION,
    nodes: Array.from({ length: count }, (_, index) => ({
      key: index ? `historical-scout-${index}` : "current-scout", taskId: `task-${index}`, templateId: "scout",
      goal: "DO_NOT_COPY_PRIVATE_GOAL", successCriteria: ["Return current evidence"], dependsOn: [], depth: 1,
      verificationDisposition: "typed", verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
        criteria: [{ id: "count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
    })),
  })
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "scout", status: "completed", summary: "PRIVATE_CHILD_RESULT",
    candidates: [{ jobId: "job-1", source: "fixture", url: null, evidenceIds: ["read:job:job-1"] }],
    evidence: [{ id: "read:job:job-1", kind: "job", ref: "job-1", source: "fixture" }],
  }
  const tasks = new Map<string, GraphTaskRow>(graph.nodes.map(node => [node.taskId, {
    id: node.taskId, role: "scout", taskType: "job_discovery", status: "completed", failureReason: null, result: {
      structuredResult, taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
        status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "count", status: "passed", reasonCode: "criteria_met" }],
        evidenceDigest: "a".repeat(64), resultDigest: taskGraphResultDigest(structuredResult) },
    },
  }]))
  return {
    rootTaskId: scope.rootTaskId, discoveryTurnEligibility: "ordinary", snapshot: graph, tasks,
    item: { id: "graph", revision: 5, content: graph, createdAt: new Date(0) },
    state: taskGraphState(graph, 5, tasks, []),
  }
}

function fixture(loaded = state()) {
  const nodes = loaded.snapshot!.nodes
  const reports = new Map(nodes.map(node => [node.taskId, gateReport(node, loaded.tasks.get(node.taskId)?.result, "scout")!]))
  const hint = makeSteeredScoutReplanHint(scope, loaded, 9n, nodes[0]!, reports)
  expect(hint).toBeDefined()
  const snapshot: StepContextSnapshot = { system: [], profile: [], toolObservations: [], steerHistory: [], businessRefs: [] }
  const recovered = applyCompletionRecovery(snapshot, "previous-step", tagTaskGraphRepairRecovery(feedback, 5, hint))
  const graph = currentTaskGraph(loaded)
  const context = (current = graph, seed = recovered): StepContext => {
    const refreshed = mergeTaskGraphCurrentObservation(seed, current)
    return {
      schemaVersion: "agent-harness.v2", sessionId: scope.sessionId, turnId: scope.turnId, stepId: "current-step",
      inputThroughSequence: 9n, consumedInputIds: [], canonicalJson: "", taskGraphRevision: refreshed.taskGraphRevision,
      blocks: JSON.parse(JSON.stringify([
        ...refreshed.system.map(block => ({ ...block, id: `system:${block.id}`, layer: "system", role: "instruction", trust: "system", source: "harness" })),
        ...refreshed.toolObservations.map(block => ({ ...block, id: `observation:${block.id}`, layer: "tool_observation", role: "data", trust: "external_untrusted", source: "tool_or_subagent" })),
      ])),
    }
  }
  return { hint: hint!, graph, context, recovered }
}

function request(context: StepContext, overrides: Partial<Parameters<typeof buildModelRequest>[0]> = {}) {
  return buildModelRequest({ ...scope, stepId: "current-step", taskId: scope.rootTaskId, model, tools: [planTool],
    signal: new AbortController().signal, context, ...overrides })
}
function systemText(result: ReturnType<typeof request>): string {
  return result.messages.filter(message => message.role === "system")
    .flatMap(message => message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n")
}
const cue = "The accepted user steer left a current independently verified Scout"

describe("private steered Scout replan hint", () => {
  it("only contributes a bounded next action from the exact current Root and graph proof", () => {
    const { hint, context } = fixture()
    const prepared = request(context())
    const text = systemText(prepared)
    expect(text).toContain(cue)
    expect(text).toContain('expectedRevision 5 to propose one Analyst node (templateId "analyst") with dependsOn ["current-scout"]')
    expect(text).toContain("The new Analyst must independently verify before completion.")
    expect(text).not.toContain("DO_NOT_COPY_PRIVATE_GOAL")
    expect(text).not.toContain("PRIVATE_CHILD_RESULT")
    expect(text).not.toContain("task-0")
    expect(JSON.stringify(prepared.messages)).not.toContain(hint.seal)
    expect(JSON.stringify(prepared.messages)).not.toContain(STEERED_SCOUT_REPLAN_SEED)
    expect(commandPort.appendAndScheduleWithReconciliation).not.toHaveBeenCalled()
  })

  it("keeps the generic feedback for new, unresolved, or foreign input and missing plan authority", () => {
    const { context } = fixture()
    const current = context()
    for (const prepared of [
      request({ ...current, inputThroughSequence: 10n }),
      request({ ...current, hasUnresolvedConsumedSteer: true }),
      request(current, { freshSteering: true }),
      request(current, { userId: "different-owner" }),
      request(current, { rootTaskId: "child", taskId: "child" }),
      request(current, { stepId: "different-step" }),
      request(current, { turnId: "different-turn", context: { ...current, turnId: "different-turn" } }),
      request(current, { sessionId: "different-session", context: { ...current, sessionId: "different-session" } }),
      request(current, { tools: [] }),
      request(current, { tools: [{ name: "agent.plan" }] }),
      request(current, { tools: [planning({ scout: templates.scout })] }),
      request(current, { tools: [planTool, planTool] }),
    ]) {
      expect(systemText(prepared)).toContain("issue=result_applicability")
      expect(systemText(prepared)).not.toContain(cue)
    }
  })

  it("rejects graph revision, evidence, and node membership drift", () => {
    const { graph, context } = fixture()
    const scout = graph.nodes[0]!
    const { verificationReport: _scoutReport, ...base } = scout
    const analyst = { ...base, key: "already-running", taskId: "other", templateId: "analyst",
      status: "running" as const, readiness: "active" as const,
      verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst" as const,
        criteria: [{ id: "findings", check: { kind: "finding_count_gte" as const, minimum: 1 } }] },
      verificationCriterionIds: ["findings"] }
    for (const current of [
      { ...graph, revision: 6 },
      { ...graph, nodes: [{ ...scout, verificationReport: { ...scout.verificationReport!, evidenceDigest: "b".repeat(64) } }] },
      { ...graph, nodes: [{ ...scout, verificationReport: { ...scout.verificationReport!, resultDigest: "b".repeat(64) } }] },
      { ...graph, nodes: [{ ...scout, verification: { ...scout.verification!,
        criteria: [{ id: "count", check: { kind: "candidate_count_gte" as const, minimum: 2 } }] } }] },
      { ...graph, nodes: [scout, analyst] },
      { ...graph, nodes: [scout, { ...scout, key: "another-scout", taskId: "another-scout-task" }] },
    ]) expect(systemText(request(context(current)))).not.toContain(cue)
  })

  it("keeps the last graph slot reserved for ordinary criterion repair", () => {
    const { graph, context } = fixture(state(7))
    const current = context()
    expect(current.blocks.find(block => block.id === "observation:task-graph-current")?.content)
      .toMatchObject({ nodeCapacity: { reserveActive: true, remaining: 1, ordinaryRemaining: 0 } })
    expect(graph.nodes).toHaveLength(7)
    expect(systemText(request(current))).not.toContain(cue)
  })

  it("rejects forged, duplicate, malformed and untrusted private hints", () => {
    const { recovered, context, hint } = fixture()
    const current = context(), privateSeed = recovered.system.find(seed => seed.id === STEERED_SCOUT_REPLAN_SEED)!
    const projected = current.blocks.find(block => block.id === `system:${STEERED_SCOUT_REPLAN_SEED}`)!
    expect(readSteeredScoutReplanHint({ ...hint, unexpected: true })).toBeUndefined()
    for (const candidate of [
      context(undefined, { ...recovered, system: [...recovered.system, privateSeed] }),
      context(undefined, { ...recovered, system: recovered.system.map(seed => seed === privateSeed ? { ...seed, content: { ...hint, seal: "f".repeat(64) } } : seed) }),
      { ...current, blocks: current.blocks.map(block => block === projected ? { ...block, trust: "external_untrusted" as const } : block) },
    ]) expect(systemText(request(candidate))).not.toContain(cue)
  })
})
