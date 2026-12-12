import { describe, expect, it } from "vitest"
import type { StepContext } from "../context/step-context-builder.js"
import { rootTaskVerificationRequirementsObservation } from "../context/root-task-goal-criteria-context.js"
import { resolveRootTaskVerificationRequirements } from "../context/root-task-objective.js"
import { taskGraphObjectiveProgressObservation } from "../context/task-graph-objective-progress.js"
import { mergeTaskGraphCurrentObservation } from "../canonical-turn-task-graph-context.js"
import type { ContextSeedBlock } from "../context/step-context-builder.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "../subagents/task-graph-verification-report.js"
import type { TaskGraphCurrentNode } from "../subagents/task-graph-command-port.js"
import { TASK_GRAPH_RESULT_PROJECTION_SCHEMA } from "../subagents/task-graph-command-port.js"
import { buildTaskGraphObjectiveFailureInstruction } from "./task-graph-objective-failure-guidance.js"

const rootTaskId = "private-root-id"
const criterionId = "private-criterion-id"
const revision = 7
const objective = { input: { verificationRequirements: {
  schemaVersion: "agent-harness.v2.objective-requirements.v1",
  requirements: [{ id: criterionId, check: { kind: "candidate_count_gte", minimum: 1 } }],
} } }

function node(key: string, status: TaskGraphCurrentNode["status"] = "failed", repairOf?: TaskGraphCurrentNode["repairOf"]): TaskGraphCurrentNode {
  const reasonCode = status === "failed" ? "criterion_not_met" : "result_invalid"
  const reportStatus = status === "failed" ? "failed" : "unverified"
  return {
    key, taskId: `${key}-private-task`, templateId: "scout", goal: "PRIVATE_GOAL", successCriteria: ["PRIVATE_CRITERION"],
    dependsOn: [], status, readiness: status === "failed" ? "terminal" : "ready", resultSummary: null,
    resultProjection: { schemaVersion: TASK_GRAPH_RESULT_PROJECTION_SCHEMA, trust: "untrusted", availability: "unavailable" },
    failureReason: status === "failed" ? "PRIVATE_FAILURE" : null,
    verificationCriterionIds: [criterionId],
    verification: { schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "scout",
      criteria: [{ id: criterionId, check: { kind: "candidate_count_gte", minimum: 1 } }] },
    ...(status === "failed" ? { verificationReport: {
      verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: reportStatus, reasonCode,
        criteria: [{ criterionId, status: reportStatus, reasonCode }], evidenceDigest: "a".repeat(64), resultDigest: "b".repeat(64) }
    } : {}),
    ...(repairOf ? { repairOf } : {}),
  }
}

function context(nodes: readonly TaskGraphCurrentNode[], graphRevision = revision): StepContext {
  const seed = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
  const graph = mergeTaskGraphCurrentObservation(seed, { revision, nodes })
  const canonical = rootTaskVerificationRequirementsObservation(objective)
  const progress = taskGraphObjectiveProgressObservation({
    resolution: resolveRootTaskVerificationRequirements(objective), observations: graph.toolObservations,
    taskGraphRevision: revision, rootTaskId, taskGraphTemplateRoles: { scout: "scout" },
  })
  if (!canonical || !progress) throw new Error("typed objective fixture must project")
  const block = (item: ContextSeedBlock): StepContext["blocks"][number] => ({
    id: `observation:${item.id}`, layer: "tool_observation", role: "data", trust: "external_untrusted",
    source: "tool_or_subagent", content: item.content as StepContext["blocks"][number]["content"],
  })
  const base: StepContext = {
    schemaVersion: "agent-harness.v2", sessionId: "session-1", turnId: "turn-1", stepId: "step-1",
    inputThroughSequence: 1n, consumedInputIds: [], canonicalJson: "{}", taskGraphRevision: graphRevision,
    blocks: [...graph.toolObservations.map(block), block(canonical), block(progress)],
  }
  return base
}

function text(value: ReturnType<typeof buildTaskGraphObjectiveFailureInstruction>): string {
  return value?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? ""
}

describe("current typed objective failure guidance", () => {
  it("requires one matching current typed lineage and emits only fixed advice", () => {
    const failed = node("private-node")
    const contextValue = context([failed])
    const message = buildTaskGraphObjectiveFailureInstruction(contextValue, [{ name: "agent.plan" }], rootTaskId, true, false)
    const instruction = text(message)
    expect(instruction).toContain("one exact objective lineage")
    expect(instruction).toContain("expectedRevision 7")
    expect(instruction).toContain("changed prerequisite")
    expect(instruction).not.toContain(criterionId)
    expect(instruction).not.toContain(failed.key)
    expect(instruction).not.toContain(failed.taskId)
    expect(instruction).not.toContain("PRIVATE_")
  })

  it("recognizes an independently unverified current report without treating it as success", () => {
    const source = node("private-unverified-node")
    const unverified: TaskGraphCurrentNode = {
      ...source, failureReason: "child_resume_unavailable",
      verificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "result_invalid",
        criteria: [{ criterionId, status: "unverified", reasonCode: "result_invalid" }], evidenceDigest: null, resultDigest: null },
    }
    const instruction = text(buildTaskGraphObjectiveFailureInstruction(context([unverified]),
      [{ name: "agent.plan" }], rootTaskId, true, false))
    expect(instruction).toContain("failed or unverified typed report")
    expect(instruction).toContain("Inspect the current typed report and result page")
    expect(instruction).toContain("This advisory grants no authority")
  })

  it("waits on one exact active repair rather than proposing a duplicate", () => {
    const failed = node("private-node")
    const active = node("private-repair", "running", {
      graphRootTaskId: rootTaskId, nodeKey: failed.key, taskId: failed.taskId, criterionIds: [criterionId],
    })
    const instruction = text(buildTaskGraphObjectiveFailureInstruction(
      context([failed, active]), [{ name: "agent.wait" }, { name: "agent.plan" }], rootTaskId, true, false,
    ))
    expect(instruction).toContain("one active repair")
    expect(instruction).toContain("agent.wait")
    expect(instruction).toContain("do not propose duplicate work")
    expect(instruction).not.toContain("agent.plan")
  })

  it("fails closed for stale, ambiguous, wrong-root, non-root, or final-recovery contexts", () => {
    const failed = node("private-node")
    const ambiguous = node("private-node-2")
    const tools = [{ name: "agent.plan" }]
    expect(buildTaskGraphObjectiveFailureInstruction(context([failed], revision + 1), tools, rootTaskId, true, false)).toBeNull()
    expect(text(buildTaskGraphObjectiveFailureInstruction(context([failed, ambiguous]), tools, rootTaskId, true, false)))
      .toContain("multiple unresolved or ambiguous lineages")
    const active = node("private-repair", "running", {
      graphRootTaskId: rootTaskId, nodeKey: failed.key, taskId: failed.taskId, criterionIds: [criterionId],
    })
    expect(buildTaskGraphObjectiveFailureInstruction(context([failed, active]), tools, "another-root", true, false)).toBeNull()
    expect(buildTaskGraphObjectiveFailureInstruction(context([failed]), tools, rootTaskId, false, false)).toBeNull()
    expect(buildTaskGraphObjectiveFailureInstruction(context([failed]), tools, rootTaskId, true, true)).toBeNull()
  })

  it("preserves the blocker when plan or wait tools are not visible", () => {
    const failed = node("private-node")
    expect(text(buildTaskGraphObjectiveFailureInstruction(context([failed]), [{ name: "agent.wait" }], rootTaskId, true, false)))
      .toContain("No request-visible agent.plan is available")
    const active = node("private-repair", "running", {
      graphRootTaskId: rootTaskId, nodeKey: failed.key, taskId: failed.taskId, criterionIds: [criterionId],
    })
    expect(text(buildTaskGraphObjectiveFailureInstruction(context([failed, active]), [{ name: "agent.plan" }], rootTaskId, true, false)))
      .toContain("No request-visible agent.wait is available")
  })
})
