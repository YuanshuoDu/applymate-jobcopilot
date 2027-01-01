import { afterEach, describe, expect, it, vi } from "vitest"

const locationReaderHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown, calls: [] as unknown[][] }))
vi.mock("../subagents/task-graph-confirmed-location-steer.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../subagents/task-graph-confirmed-location-steer.js")>()
  return { ...actual, readTaskGraphConfirmedLocationSteer: (...args: Parameters<typeof actual.readTaskGraphConfirmedLocationSteer>) => {
    if (!locationReaderHarness.enabled) return actual.readTaskGraphConfirmedLocationSteer(...args)
    locationReaderHarness.calls.push(args)
    return Promise.resolve(locationReaderHarness.value as Awaited<ReturnType<typeof actual.readTaskGraphConfirmedLocationSteer>>)
  } }
})
const locationCompletionHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown, calls: [] as unknown[][] }))
vi.mock("./task-graph-confirmed-location-completion.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./task-graph-confirmed-location-completion.js")>()
  return { ...actual, resolveTaskGraphConfirmedLocationCompletion: (...args: Parameters<typeof actual.resolveTaskGraphConfirmedLocationCompletion>) => {
    if (!locationCompletionHarness.enabled) return actual.resolveTaskGraphConfirmedLocationCompletion(...args)
    locationCompletionHarness.calls.push(args)
    return Promise.resolve(locationCompletionHarness.value as Awaited<ReturnType<typeof actual.resolveTaskGraphConfirmedLocationCompletion>>)
  } }
})
const reconciliationHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown, error: null as Error | null, calls: [] as unknown[][], terminalCalls: [] as unknown[][] }))
vi.mock("../subagents/steering-reconciliation-read.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../subagents/steering-reconciliation-read.js")>()
  return { ...actual, readSteeringReconciliationState: (...args: Parameters<typeof actual.readSteeringReconciliationState>) => {
    if (!reconciliationHarness.enabled) return actual.readSteeringReconciliationState(...args)
    reconciliationHarness.calls.push(args)
    if (reconciliationHarness.error) throw reconciliationHarness.error
    return Promise.resolve(reconciliationHarness.value as Awaited<ReturnType<typeof actual.readSteeringReconciliationState>>)
  }, readSteeringReconciliationStateForTerminal: (...args: Parameters<typeof actual.readSteeringReconciliationStateForTerminal>) => {
    if (!reconciliationHarness.enabled) return actual.readSteeringReconciliationStateForTerminal(...args)
    reconciliationHarness.terminalCalls.push(args)
    if (reconciliationHarness.error) throw reconciliationHarness.error
    return Promise.resolve(reconciliationHarness.value as Awaited<ReturnType<typeof actual.readSteeringReconciliationStateForTerminal>>)
  } }
})
const graphLoadHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown, calls: [] as unknown[][] }))
vi.mock("../subagents/task-graph-pg-state.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../subagents/task-graph-pg-state.js")>()
  return { ...actual, loadTaskGraph: (...args: Parameters<typeof actual.loadTaskGraph>) => {
    if (!graphLoadHarness.enabled) return actual.loadTaskGraph(...args)
    graphLoadHarness.calls.push(args)
    return Promise.resolve(graphLoadHarness.value as Awaited<ReturnType<typeof actual.loadTaskGraph>>)
  } }
})
const retirementHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown, calls: [] as unknown[][] }))
vi.mock("./task-graph-retirement-completion.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./task-graph-retirement-completion.js")>()
  return { ...actual, readTaskGraphRetiredScouts: (...args: Parameters<typeof actual.readTaskGraphRetiredScouts>) => {
    if (!retirementHarness.enabled) return actual.readTaskGraphRetiredScouts(...args)
    retirementHarness.calls.push(args)
    return Promise.resolve(retirementHarness.value as Awaited<ReturnType<typeof actual.readTaskGraphRetiredScouts>>)
  } }
})
const bindingHarness = vi.hoisted(() => ({ enabled: false, value: null as unknown }))
vi.mock("../subagents/task-graph-final-summary-binding.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../subagents/task-graph-final-summary-binding.js")>()
  return { ...actual, buildTaskGraphFinalSummaryBinding: (...args: Parameters<typeof actual.buildTaskGraphFinalSummaryBinding>) =>
    bindingHarness.enabled ? bindingHarness.value as ReturnType<typeof actual.buildTaskGraphFinalSummaryBinding>
      : actual.buildTaskGraphFinalSummaryBinding(...args) }
})

import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import type { TurnEngineStep } from "./turn-engine-types.js"
import type { TurnExecutionOptions } from "./turn-execution-types.js"
import { NATIVE_SEMANTIC_NO_PROGRESS, NATIVE_SEMANTIC_REJECTION, RESET_NATIVE_SEMANTIC_PROGRESS,
  SCHEDULED_PIPELINE_COMPLETION, SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME, TASK_GRAPH_DENIAL_CHECKPOINT,
  type TurnEngineCompletionGate } from "./turn-execution-types.js"
import { STEERING_RECONCILIATION_BLOCKER, STEERING_RECONCILIATION_FEEDBACK,
  type SteeringReconciliationState } from "../subagents/steering-reconciliation-contract.js"
import { AGENT_STREAM_SCHEMA_VERSION, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA } from "@jobcopilot/agent-protocol"
import { STEERING_RECONCILIATION_EVENT_TYPE } from "../subagents/steering-reconciliation-contract.js"
import { assertSessionTerminalAdmission } from "../session-gate.js"
import { assertCompletionAllowed, checkTaskGraphTerminalVerification, completionRecoverySnapshot, repairReportState, TASK_GRAPH_VERIFICATION_BLOCKER } from "./turn-execution-completion-gate.js"
import { TASK_GRAPH_VERIFIER_VERSION, taskGraphResultDigest, verifyCompletedTaskGraphNodeEvidence,
  verifyTaskGraphNodeEvidence } from "../subagents/task-graph-pg-verification.js"
import { parseTaskGraphSnapshot, TASK_GRAPH_SNAPSHOT_VERSION, taskGraphItemId, taskGraphProposalKey, taskGraphState,
  type StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import { TASK_GRAPH_TEMPLATES } from "../subagents/task-graph-templates.js"
import { proveAnalystCoverageRepair } from "../subagents/task-graph-analyst-coverage-repair.js"
import { verifyCompletedScoutDependencies } from "../subagents/task-graph-pg-completed-dependency-verification.js"
import type { GraphTaskRow, LoadedGraph } from "../subagents/task-graph-pg-state.js"
import { applyCompletionRecovery, tagTaskGraphRepairRecovery, SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY } from "./completion-recovery-context.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING } from "../subagents/task-graph-final-summary-binding.js"
import { buildGroundedTaskGraphFinalResponse } from "../subagents/task-graph-final-response.js"
import { formatTaskGraphFinalSummary } from "../subagents/task-graph-final-summary-format.js"
import { buildTaskGraphFinalSourceManifest } from "../subagents/task-graph-final-source-manifest.js"
import { taskGraphFinalSummaryCopiesMatch } from "../finalizer.js"
import { TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA } from "./task-graph-terminal-assessment.js"
import { TurnStateRefreshRetryError } from "./turn-execution-question.js"
import type { StepContextSnapshot } from "../context/step-context-builder.js"
import { TURN_SCHEDULED_GATE_CHOICE_SCHEMA, turnScheduledGateChoiceWaitId } from "./turn-question-gate-choice-contract.js"
import { SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK } from "../subagents/scheduled-post-gate-contract.js"

afterEach(() => {
  reconciliationHarness.enabled = false; reconciliationHarness.value = null; reconciliationHarness.error = null; reconciliationHarness.calls = []; reconciliationHarness.terminalCalls = []
  graphLoadHarness.enabled = false; graphLoadHarness.value = null; graphLoadHarness.calls = []
  retirementHarness.enabled = false; retirementHarness.value = null; retirementHarness.calls = []; bindingHarness.enabled = false; bindingHarness.value = null
  locationReaderHarness.enabled = false; locationReaderHarness.value = null; locationReaderHarness.calls = []
  locationCompletionHarness.enabled = false; locationCompletionHarness.value = null; locationCompletionHarness.calls = []
})

type GateOptions = Pick<TurnExecutionOptions, "identity" | "scope" | "completionGate">
type GateWriter = Pick<TurnExecutionEventWriter, "append">

const identity: TurnExecutionOptions["identity"] = {
  kind: "turn",
  taskId: "task-1",
  rootTaskId: "root-1",
  userId: "user-1",
  sessionId: "session-1",
  turnId: "turn-1",
  ownerId: "owner-1",
  leaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
  leaseVersion: 1,
}
const step: TurnEngineStep = { id: "step-1", ordinal: 0 }
const nowValue = new Date("2026-09-24T12:00:00.000Z")
const taskGraphFeedbackLead = "TaskGraph required evidence is missing, invalid, failed, or unresolved; node and criterion fields are 1-based ordinals in the current TaskGraph. Replan or repair affected criteria before completing."

function gateOptions(completionGate: NonNullable<TurnExecutionOptions["completionGate"]>): GateOptions {
  return { identity, scope: { userId: identity.userId }, completionGate }
}

function gateWriter(): GateWriter {
  return { append: vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1") }
}

describe("assertCompletionAllowed", () => {
  it("keeps the same Root Turn active for the server-owned post-Gate plan replan", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async input => ({ status: "replan", candidateText: input.candidateText,
      feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK })
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toEqual({ feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK,
        [SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]: SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY })
    expect(writer.append).toHaveBeenCalledWith("final.rejected", step.id, null, expect.objectContaining({
      code: "scheduled_post_gate_plan_required", blocker: "scheduled_post_gate_plan_required",
      feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK, taskId: identity.taskId,
    }), `final-rejected:${step.id}:scheduled-post-gate-plan-required`)
  })

  it("routes restart recovery through the post-Gate replan feedback path", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: false, blocker: "child_tasks_pending", feedback: "children pending" })
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = async () => ({ status: "replan",
      feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK })
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toEqual({ feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK,
        [SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY]: SCHEDULED_POST_GATE_PLAN_REQUIRED_RECOVERY })
    expect(writer.append).toHaveBeenCalledWith("final.rejected", step.id, null, expect.objectContaining({
      code: "scheduled_post_gate_plan_required", feedback: SCHEDULED_POST_GATE_PLAN_REQUIRED_FEEDBACK,
    }), `final-rejected:${step.id}:scheduled-post-gate-plan-required`)
  })

  it("passes the private scheduled Gate question to the existing final-candidate wait seam", async () => {
    const binding = { schemaVersion: TURN_SCHEDULED_GATE_CHOICE_SCHEMA,
      owner: { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", rootAttemptCount: 1,
        executionId: "execution-1", executionAttemptCount: 0 }, continuationKey: `scheduled-taskgraph:sha256:${"a".repeat(64)}`,
      snapshotDigest: `sha256:${"b".repeat(64)}`, evidenceDigest: "c".repeat(64), checkpointDigest: "d".repeat(64),
      analyzeGraphRevision: 3, graphRevision: 5, gateTaskId: "gate-1", gateAttempt: 1, kind: "weak_cover_letter" as const,
      jobIds: ["job-1"], allowedChoiceIds: ["continue", "review", "skip"] as const }
    const waitId = turnScheduledGateChoiceWaitId(binding)!
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async input => ({ status: "waiting_for_scheduled_gate_choice",
      waitId, candidateText: input.candidateText, question: "A prepared application has a weak cover letter. How should I handle it?", binding })
    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "exact answer"))
      .resolves.toEqual({ scheduledGateChoice: { status: "waiting_for_scheduled_gate_choice", waitId, candidateText: "exact answer",
        question: "A prepared application has a weak cover letter. How should I handle it?", binding } })
  })

  it("runs scheduled continuation only after the ordinary completion gate allows the exact candidate", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    const continuation = vi.fn(async input => ({ status: "waiting_for_user" as const, waitId: "wait-123", candidateText: input.candidateText }))
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = continuation

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, " exact answer "))
      .resolves.toEqual({ scheduledWaitId: "wait-123", candidateText: " exact answer " })
    expect(continuation).toHaveBeenCalledWith(expect.objectContaining({ candidateText: " exact answer ", stepId: step.id }))
  })

  it("maps a scheduled dependency wait to the existing TurnEngine wait receipt", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    const continuation = vi.fn(async input => ({ status: "waiting_for_dependency" as const, waitId: "dependency-123", candidateText: input.candidateText }))
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = continuation

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, " exact answer "))
      .resolves.toEqual({ waitId: "dependency-123" })
    expect(continuation).toHaveBeenCalledWith(expect.objectContaining({ candidateText: " exact answer ", stepId: step.id }))
  })

  it("keeps a Web gate wait distinct from the Worker scheduled choice ID", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async input => ({ status: "waiting_for_external_user",
      externalWaitId: "web-gate-question", scheduledWaitId: "worker-choice-question", candidateText: input.candidateText })

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "exact answer"))
      .resolves.toEqual({ externalWaitId: "web-gate-question", scheduledWaitId: "worker-choice-question" })
  })

  it("rejects a scheduled dependency wait that changes the final candidate", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async () => ({ status: "waiting_for_dependency", waitId: "dependency-123", candidateText: "changed answer" })

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "exact answer"))
      .rejects.toMatchObject({ code: "invalid_output", message: "Scheduled pipeline completion changed the final candidate" })
  })

  it("does not invoke scheduled continuation after an ordinary denial", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: false, blocker: "child_tasks_pending", feedback: "Children still run" })
    const continuation = vi.fn(async () => ({ status: "completed" as const, candidateText: "answer" }))
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = continuation
    const auditResume = vi.fn(async () => ({ status: "not_applicable" as const }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "answer"))
      .rejects.toMatchObject({ code: "business_precondition_failed" })
    expect(continuation).not.toHaveBeenCalled()
    expect(auditResume).toHaveBeenCalledOnce()
  })

  it("returns only the exact Audit wait for a validated child-pending denial", async () => {
    const signal = new AbortController().signal
    const completionGate: TurnEngineCompletionGate = async () => ({
      ok: false, blocker: "child_tasks_pending", feedback: "Audit child is still running",
    })
    const auditResume = vi.fn(async input => {
      expect(input).toMatchObject({ identity, rootTaskId: identity.rootTaskId, stepId: step.id,
        stepOrdinal: step.ordinal, candidateText: "candidate", signal, now: nowValue })
      return { status: "waiting_for_dependency" as const, waitId: "audit-wait-current" }
    })
    const regularCompletion = vi.fn(async () => ({ status: "completed" as const, candidateText: "candidate" }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = regularCompletion
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, signal, () => nowValue, "candidate"))
      .resolves.toEqual({ waitId: "audit-wait-current" })
    expect(auditResume).toHaveBeenCalledOnce()
    expect(regularCompletion).not.toHaveBeenCalled()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("rejects an Audit wait whose durable ID fails the strict disposition parser", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({
      ok: false, blocker: "child_tasks_pending", feedback: "Audit child is still running",
    })
    const auditResume = vi.fn(async () => ({ status: "waiting_for_dependency" as const, waitId: " " }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "invalid_output", message: "Scheduled Audit resume returned an invalid disposition" })
    expect(auditResume).toHaveBeenCalledOnce()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("does not invoke Audit resume for a malformed denial", async () => {
    // Intentionally omit feedback to exercise fail-closed validation before the Audit callback.
    const malformedGate: unknown = async () => ({ ok: false, blocker: "child_tasks_pending" })
    const completionGate = malformedGate as TurnEngineCompletionGate
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "invalid_output" })
    expect(auditResume).not.toHaveBeenCalled()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("does not resume Audit for a different business blocker", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({
      ok: false, blocker: "account_policy_denied", feedback: "This action is not permitted",
    })
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "account_policy_denied" })
    expect(auditResume).not.toHaveBeenCalled()
  })

  it("rechecks the canonical gate once after Audit completes and still requires normal private completion", async () => {
    let gateCalls = 0
    const completionGate: TurnEngineCompletionGate = async () => {
      gateCalls += 1
      return gateCalls === 1
        ? { ok: false, blocker: "child_tasks_pending", feedback: "Audit child is still running" }
        : { ok: true }
    }
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    const normalCompletion = vi.fn(async () => ({ status: "blocked" as const, errorCode: "scheduled_audit_completion_unverified" }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = normalCompletion
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toEqual({ scheduledBlocker: "scheduled_audit_completion_unverified" })
    expect(gateCalls).toBe(2)
    expect(auditResume).toHaveBeenCalledOnce()
    expect(normalCompletion).toHaveBeenCalledOnce()
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("does not publish or retry Audit resume when the one canonical recheck still denies", async () => {
    let gateCalls = 0
    const completionGate: TurnEngineCompletionGate = async () => {
      gateCalls += 1
      return { ok: false, blocker: "child_tasks_pending", feedback: gateCalls === 1 ? "Audit child is still running" : "Audit is still pending" }
    }
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    const normalCompletion = vi.fn(async () => ({ status: "completed" as const, candidateText: "candidate" }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = normalCompletion
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })
    expect(gateCalls).toBe(2)
    expect(auditResume).toHaveBeenCalledOnce()
    expect(normalCompletion).not.toHaveBeenCalled()
    expect(writer.append).toHaveBeenCalledTimes(1)
    expect(writer.append).toHaveBeenCalledWith("final.rejected", step.id, null, expect.objectContaining({ blocker: "child_tasks_pending" }), `final-rejected:${step.id}`)
  })

  it("returns a typed blocker without fabricating a durable user wait", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async () => ({ status: "blocked", errorCode: "scheduled_pipeline_entitlement_required" })

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "answer"))
      .resolves.toEqual({ scheduledBlocker: "scheduled_pipeline_entitlement_required" })
  })

  it("surfaces the source-change handoff blocker for dependency waiting", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async () => ({ status: "blocked", errorCode: "scheduled_pipeline_source_changed" })

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "answer"))
      .resolves.toEqual({ scheduledBlocker: "scheduled_pipeline_source_changed" })
  })

  it("passes through the same refresh-retry instance from scheduled continuation", async () => {
    const completionGate: TurnEngineCompletionGate = async () => ({ ok: true })
    const retry = new TurnStateRefreshRetryError()
    completionGate[SCHEDULED_PIPELINE_COMPLETION] = async () => { throw retry }

    await expect(assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "answer"))
      .rejects.toBe(retry)
  })

  it("preserves an ownership-loss denial without invoking Audit resume", async () => {
    const lost = Object.assign(new Error("Turn ownership was lost"), { code: "turn_lease_lost" })
    const completionGate: TurnEngineCompletionGate = async () => { throw lost }
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    const isOwnershipLost = vi.fn((error: unknown) => error === lost)
    const options = { ...gateOptions(completionGate), isOwnershipLost }

    await expect(assertCompletionAllowed(options, gateWriter(), step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toBe(lost)
    expect(isOwnershipLost).toHaveBeenCalledWith(lost, expect.anything())
    expect(auditResume).not.toHaveBeenCalled()
  })

  it("keeps TaskGraph repair guidance and gives steering a distinct recovery instruction", () => {
    const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    expect(completionRecoverySnapshot(snapshot, "step-2", STEERING_RECONCILIATION_FEEDBACK).system[0]?.content)
      .toContain("Review the current user instructions")
    expect(completionRecoverySnapshot(snapshot, "step-3", tagTaskGraphRepairRecovery(
      `${taskGraphFeedbackLead} issue=verification_report nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met`, 0,
    )).system[0]?.content)
      .toContain("Replan or repair the affected criteria, then verify again.")
  })

  it("allows a successful decision without writing a rejection event", async () => {
    const completionGate = vi.fn(async () => ({ ok: true as const }))
    const writer = gateWriter()
    const signal = new AbortController().signal

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, signal, () => nowValue, "candidate")).resolves.toBeUndefined()

    expect(completionGate).toHaveBeenCalledWith({ identity, scope: { userId: identity.userId }, rootTaskId: identity.rootTaskId, stepId: step.id, candidateText: "candidate", signal, now: nowValue })
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("writes the blocker event and rejects a denied decision", async () => {
    const completionGate = vi.fn(async () => ({ ok: false as const, blocker: "child_tasks_pending", feedback: "Child work is still running" }))
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "business_precondition_failed", message: "child_tasks_pending" })

    expect(writer.append).toHaveBeenCalledWith(
      "final.rejected", step.id, null,
      { code: "business_precondition_failed", blocker: "child_tasks_pending", feedback: "Child work is still running", taskId: identity.taskId },
      `final-rejected:${step.id}`,
    )
  })

  it("writes a private normalized checkpoint immediately before the unchanged public rejection", async () => {
    const target = node("scout", "task-scout")
    const decision = await checkTaskGraphTerminalVerification(graphClient([target], [{
      id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed"),
    }]), graphLease, "root-1")
    if (decision.ok) throw new Error("expected TaskGraph verification denial")
    expect(decision[TASK_GRAPH_DENIAL_CHECKPOINT]).toMatchObject({
      schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, taskId: "root-1", graphRevision: 1,
      verificationDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
    const writer = { append }
    const rootIdentity = { ...identity, taskId: identity.rootTaskId }
    const options = { ...gateOptions(async () => decision), identity: rootIdentity }

    const recovery = await assertCompletionAllowed(options, writer, step, new AbortController().signal, () => nowValue, "candidate", true)

    if (!recovery || !("feedback" in recovery)) throw new Error("expected TaskGraph recovery")
    expect(append).toHaveBeenCalledTimes(2)
    expect(append.mock.calls[0]).toEqual(["agent.plan.denial_checkpoint", step.id, null, {
      schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA,
      taskId: "root-1",
      graphRevision: 1,
      verificationDigest: decision[TASK_GRAPH_DENIAL_CHECKPOINT]?.verificationDigest,
      stepId: step.id,
    }, "task-graph-denial-checkpoint:" + step.id])
    expect(append.mock.calls[1]).toEqual(["final.rejected", step.id, null, {
      code: "business_precondition_failed",
      blocker: "task_graph_verification_unverified",
      feedback: decision.feedback,
      taskId: "root-1",
    }, "final-rejected:" + step.id])
    expect(Object.keys(append.mock.calls[1]![3] as object).sort()).toEqual(["blocker", "code", "feedback", "taskId"])
    expect(JSON.stringify(append.mock.calls[1]![3])).not.toContain(TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA)

    const nonRootAppend = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-2")
    await assertCompletionAllowed(gateOptions(async () => decision), { append: nonRootAppend }, step,
      new AbortController().signal, () => nowValue, "candidate", true)
    expect(nonRootAppend.mock.calls.map(call => call[0])).toEqual(["final.rejected"])
  })

  it("clears a checkpoint when a later gate assessment read fails", async () => {
    const target = node("scout", "task-scout")
    const result = storedResult("failed")
    let reportReads = 0
    Object.defineProperty(result, "taskGraphVerificationReport", {
      configurable: true,
      get() {
        reportReads += 1
        if (reportReads > 1) throw new Error("late assessment read failed")
        return report("failed")
      },
    })
    const client = graphClient([target], [{ id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result }])
    const decision = await checkTaskGraphTerminalVerification(client, graphLease, "root-1")
    if (decision.ok) throw new Error("expected fail-closed TaskGraph denial")
    expect(Object.hasOwn(decision, TASK_GRAPH_DENIAL_CHECKPOINT)).toBe(false)

    const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
    await assertCompletionAllowed({ ...gateOptions(async () => decision), identity: { ...identity, taskId: identity.rootTaskId } },
      { append }, step, new AbortController().signal, () => nowValue, "candidate", true)
    expect(append.mock.calls.map(call => call[0])).toEqual(["final.rejected"])
  })

  it("does not persist an ordinary denial checkpoint when native semantic signals are present", async () => {
    const checkpoint = { schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, taskId: "root-1", graphRevision: 7, verificationDigest: "c".repeat(64) }
    const nativeNoProgress = Object.defineProperty({ ok: false as const, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback: taskGraphFeedbackLead },
      NATIVE_SEMANTIC_NO_PROGRESS, { value: true })
    Object.defineProperty(nativeNoProgress, TASK_GRAPH_DENIAL_CHECKPOINT, { value: checkpoint })
    const nativeRejection = Object.defineProperty({ ok: false as const, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback: taskGraphFeedbackLead },
      NATIVE_SEMANTIC_REJECTION, { value: {
        candidateDigest: "d".repeat(64), inputThroughSequence: 0n, controlTaskId: "control-task",
        controlOperationId: "control-operation", controlAttempt: 1, controlReportDigest: "e".repeat(64),
      } })
    Object.defineProperty(nativeRejection, TASK_GRAPH_DENIAL_CHECKPOINT, { value: checkpoint })

    for (const decision of [nativeNoProgress, nativeRejection]) {
      const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
      await assertCompletionAllowed({ ...gateOptions(async () => decision), identity: { ...identity, taskId: identity.rootTaskId } },
        { append }, step, new AbortController().signal, () => nowValue, "candidate", true)
      expect(append.mock.calls.map(call => call[0])).toEqual(["final.rejected"])
    }
  })

  it("does not emit a checkpoint for unavailable, native, steering, evidence, or unrelated denials", async () => {
    const unavailableClient = { query: vi.fn(async (sql: string) => sql.includes('FROM "agent_items" AS item')
      ? { rows: [], rowCount: 0 } : { rows: [{ id: "proposal" }], rowCount: 1 }) }
    const unavailable = await checkTaskGraphTerminalVerification(unavailableClient as never, graphLease, "root-1")
    if (unavailable.ok) throw new Error("expected unavailable graph denial")
    const validCheckpoint = {
      schemaVersion: TASK_GRAPH_DENIAL_CHECKPOINT_SCHEMA, taskId: "root-1", graphRevision: 7, verificationDigest: "b".repeat(64),
    }
    const cases = [
      { decision: unavailable, blocker: "task_graph_verification_unverified", feedback: unavailable.feedback },
      { decision: { ok: false as const, blocker: "task_graph_verification_unverified", feedback: "Current native proof is stale." },
        blocker: "task_graph_verification_unverified", feedback: "Current native proof is stale." },
      { decision: Object.defineProperty({ ok: false as const, blocker: STEERING_RECONCILIATION_BLOCKER,
        feedback: STEERING_RECONCILIATION_FEEDBACK }, TASK_GRAPH_DENIAL_CHECKPOINT, { value: validCheckpoint }),
        blocker: STEERING_RECONCILIATION_BLOCKER, feedback: STEERING_RECONCILIATION_FEEDBACK },
      { decision: Object.defineProperty({ ok: false as const, blocker: "evidence_missing", feedback: "Evidence is unavailable." },
        TASK_GRAPH_DENIAL_CHECKPOINT, { value: validCheckpoint }), blocker: "evidence_missing", feedback: "Evidence is unavailable." },
      { decision: Object.defineProperty({ ok: false as const, blocker: "task_graph_verification_unverified", feedback: "Current typed criteria remain unresolved." },
        TASK_GRAPH_DENIAL_CHECKPOINT, { value: validCheckpoint }), blocker: "task_graph_verification_unverified", feedback: "Current typed criteria remain unresolved." },
      { decision: Object.defineProperty({ ok: false as const, blocker: "unrecognized_gate_failure", feedback: "bounded failure" },
        TASK_GRAPH_DENIAL_CHECKPOINT, { value: validCheckpoint }), blocker: "unrecognized_gate_failure", feedback: "bounded failure" },
    ]
    const rootIdentity = { ...identity, taskId: identity.rootTaskId }
    for (const item of cases) {
      const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
      const options = { ...gateOptions(async () => item.decision), identity: rootIdentity }
      if (item.blocker === "task_graph_verification_unverified" || item.blocker === STEERING_RECONCILIATION_BLOCKER) {
        await assertCompletionAllowed(options, { append }, step, new AbortController().signal, () => nowValue, "candidate", true)
      } else {
        await expect(assertCompletionAllowed(options, { append }, step, new AbortController().signal, () => nowValue, "candidate", true))
          .rejects.toMatchObject({ code: "business_precondition_failed" })
      }
      expect(append.mock.calls.map(call => call[0])).toEqual(["final.rejected"])
    }
  })

  it("returns only redacted steering recovery feedback and resets semantic progress", async () => {
    const reset = vi.fn()
    const rawCompletionGate = vi.fn(async () => ({
      ok: false as const, blocker: STEERING_RECONCILIATION_BLOCKER, feedback: STEERING_RECONCILIATION_FEEDBACK,
    }))
    const completionGate: TurnEngineCompletionGate = Object.assign(rawCompletionGate, { [RESET_NATIVE_SEMANTIC_PROGRESS]: reset })
    const auditResume = vi.fn(async () => ({ status: "completed" as const }))
    completionGate[SCHEDULED_PIPELINE_EXISTING_AUDIT_RESUME] = auditResume
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toEqual({ feedback: STEERING_RECONCILIATION_FEEDBACK })

    expect(reset).toHaveBeenCalledOnce()
    expect(rawCompletionGate).toHaveBeenCalledOnce()
    expect(auditResume).not.toHaveBeenCalled()
    expect(writer.append).toHaveBeenCalledWith("final.rejected", step.id, null, {
      code: STEERING_RECONCILIATION_BLOCKER, blocker: STEERING_RECONCILIATION_BLOCKER,
      feedback: STEERING_RECONCILIATION_FEEDBACK, taskId: identity.taskId,
    }, `final-rejected:${step.id}`)
    expect(STEERING_RECONCILIATION_FEEDBACK).not.toContain("inputId")
    expect(STEERING_RECONCILIATION_FEEDBACK).not.toContain("PASS")
  })

  it("keeps original multi-action native feedback in the rejection event and strips typed IDs from recovery", async () => {
    const feedback = "Independent native verification is uncertain. Actions: evidence_missing: gather current owned evidence. evidence_conflict: reconcile current owned sources and resolve contradictions. target=private-task criterion=private-criterion status=uncertain reason=evidence_missing"
    const completionGate = vi.fn(async () => ({ ok: false as const, blocker: "task_graph_verification_unverified", feedback }))
    const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
    const result = await assertCompletionAllowed(gateOptions(completionGate), { append }, step, new AbortController().signal, () => nowValue, "candidate")
    if (!result || !("feedback" in result)) throw new Error("expected completion recovery")
    expect(append.mock.calls[0]?.[3]).toMatchObject({ feedback })
    const recovered = applyCompletionRecovery({ system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, "step-1", result.feedback)
    expect(recovered.system[0]?.content).toContain("gather current owned evidence")
    expect(recovered.system[0]?.content).toContain("reconcile current owned sources and resolve contradictions")
    expect(recovered.system[0]?.content).not.toContain("private-task")
    expect(recovered.system[0]?.content).not.toContain("private-criterion")
  })

  it("fails closed when steering recovery feedback is not the server-owned fixed text", async () => {
    const completionGate = vi.fn(async () => ({ ok: false as const, blocker: STEERING_RECONCILIATION_BLOCKER, feedback: "model supplied instructions" }))
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "invalid_output", message: "Completion gate returned invalid steering reconciliation feedback" })
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("fails closed on a malformed decision", async () => {
    const completionGate = vi.fn(async () => ({ ok: "yes" } as unknown as Awaited<ReturnType<NonNullable<TurnExecutionOptions["completionGate"]>>>))
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ code: "invalid_output", message: "Completion gate returned an invalid decision" })
    expect(writer.append).not.toHaveBeenCalled()
  })

  it("fails closed when the gate throws", async () => {
    const completionGate = vi.fn(async () => { throw new Error("store unavailable") })
    const writer = gateWriter()

    await expect(assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate"))
      .rejects.toMatchObject({ name: "TurnEngineError", code: "invalid_output", message: "Completion gate failed closed" })
    expect(writer.append).not.toHaveBeenCalled()
  })
})

const graphLease = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", ownerId: "worker-1", leaseVersion: 1, leaseStartedAt: nowValue, leaseExpiresAt: new Date(nowValue.getTime() + 60_000) }
const check = { kind: "candidate_count_gte", minimum: 1 }
const contract = { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout", criteria: [{ id: "candidate-present", check }] }
const digest = "a".repeat(64)
function node(key: string, taskId: string, repairOf?: unknown) {
  return { key, taskId, templateId: "scout", goal: "Find evidence", successCriteria: ["Find one candidate"], dependsOn: [], depth: 1, verificationDisposition: "typed", verification: contract, ...(repairOf ? { repairOf } : {}) }
}
function structuredResult(status: "passed" | "failed") {
  return { schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
    candidates: status === "passed" ? [{ jobId: "job-1", source: "greenhouse", url: null, evidenceIds: ["read:job:job-1"] }] : [],
    evidence: status === "passed" ? [{ id: "read:job:job-1", kind: "job", ref: "job-1", source: "greenhouse" }] : [], summary: "Verified" }
}
function report(status: "passed" | "failed" | "unverified") {
  const criterion = status === "passed"
    ? { criterionId: "candidate-present", status, reasonCode: "criteria_met" }
    : { criterionId: "candidate-present", status, reasonCode: status === "failed" ? "criterion_not_met" : "canonical_evidence_missing" }
  const resultDigest = status === "unverified" ? null : taskGraphResultDigest(structuredResult(status))
  return { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status, reasonCode: criterion.reasonCode, criteria: [criterion], evidenceDigest: status === "unverified" ? null : digest, resultDigest }
}
function storedResult(status: "passed" | "failed" | "unverified") {
  return { taskGraphVerificationReport: report(status), ...(status === "unverified" ? {} : { structuredResult: structuredResult(status) }) }
}
function graphClient(nodes: unknown[], tasks: Array<Record<string, unknown>>, revision = 1,
  onQuery?: (sql: string, params?: unknown[]) => void, turnInput?: unknown) {
  const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes }
  return { query: vi.fn(async (sql: string, params?: unknown[]) => {
    onQuery?.(sql, params)
    if (sql.includes('AS "eligible", plan.*')) return { rows: [{ eligible: false, id: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_items" AS item')) return { rows: [{ id: "graph-item", revision, content,
      ...(turnInput === undefined ? {} : { turnSource: "user", turnExecutionMode: "canonical_task_graph" }) }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks" AS task')) return { rows: tasks.map(task => ({ taskType: "scout", ...task })), rowCount: tasks.length }
    if (sql.includes('FROM "agent_events" AS event')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM "agent_turns" AS turn')) return { rows: turnInput === undefined ? [] : [{ input: turnInput }], rowCount: turnInput === undefined ? 0 : 1 }
    throw new Error(`Unexpected graph query: ${sql}`)
  }) } as never
}

function findingAnalystNode(key: string, taskId: string, minimum = 1) {
  return { key, taskId, templateId: "analyst", goal: "Analyze verified job evidence", successCriteria: ["Return findings"],
    dependsOn: [], depth: 2, verificationDisposition: "typed", verification: {
      schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
      criteria: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum } }],
    } }
}

function findingAnalystTask(taskId: string, jobId: string) {
  const structured = { schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
    findings: [{ jobId, score: 8, evidenceIds: [`read:job:${jobId}`] }],
    evidence: [{ id: `read:job:${jobId}`, kind: "job", ref: jobId, source: "fixture" }], summary: "Verified" }
  return { id: taskId, status: "completed", role: "analyst", failureReason: null, result: {
    structuredResult: structured, taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
      status: "passed", reasonCode: "criteria_met", criteria: [{ criterionId: "finding-count", status: "passed", reasonCode: "criteria_met" }],
      evidenceDigest: digest, resultDigest: taskGraphResultDigest(structured) },
  } }
}

type ReplacementTestRow = Record<string, unknown>

async function runVerifiedReplacementFixture(options: { missingCurrentGroup?: boolean; wrongPlanStep?: boolean; unrelatedReport?: boolean } = {}) {
  const scope = { userId: graphLease.userId, sessionId: graphLease.sessionId, turnId: graphLease.turnId, rootTaskId: "root-1", parentTaskId: "root-1" }
  const graphItemId = taskGraphItemId(scope.rootTaskId)
  const turnInput = { intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, verificationRequirements: {
    schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }],
  } }
  const scoutKeys = ["first-scout", "second-scout"], firstJob = "ca00000000000000000000001", secondJob = "cb00000000000000000000001"
  const each = { id: "each-scout", check: { kind: "findings_cover_each_scout_candidates_gte", dependencyNodeKeys: scoutKeys, minimumPercent: 100 } }
  const findingCount = { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } }
  const graphNode = (key: string, role: "scout" | "analyst", criteria: unknown[], dependsOn: string[] = []) => ({
    key, taskId: key + "-task", templateId: role, depth: dependsOn.length ? 2 : 1, dependsOn,
    goal: "Use scoped evidence", successCriteria: ["Verify current group coverage"], verificationDisposition: "typed",
    verification: { schemaVersion: contract.schemaVersion, role, criteria },
  })
  const original = graphNode("old-analyst", "analyst", [each, findingCount], scoutKeys)
  const repair = { ...graphNode("historical-repair", "analyst", [each], scoutKeys), repairOf: {
    graphRootTaskId: scope.rootTaskId, nodeKey: original.key, taskId: original.taskId, criterionIds: [each.id],
  } }
  const fresh = graphNode("fresh-analyst", "analyst", [each, findingCount], scoutKeys)
  const unrelated = graphNode("unrelated-analyst", "analyst", [{ id: "other", check: { kind: "finding_count_gte", minimum: 1 } }])
  const initial = parseTaskGraphSnapshot({ schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: [
    ...scoutKeys.map(key => graphNode(key, "scout", [contract.criteria[0]])), original,
  ] })
  const historical = parseTaskGraphSnapshot({ ...initial, nodes: [...initial.nodes, repair] })
  const current = parseTaskGraphSnapshot({ ...historical, nodes: [...historical.nodes, fresh, ...(options.unrelatedReport ? [unrelated] : [])] })
  const tasks = new Map<string, GraphTaskRow & ReplacementTestRow>(), items: ReplacementTestRow[] = [], events: ReplacementTestRow[] = []
  const acceptedId = "current-steer", currentStep = "current-plan"
  function plan(snapshot: typeof initial, revision: number, stepId: string, nodes: readonly StoredTaskGraphNode[]) {
    const created = nodes.map(({ key, taskId }) => ({ key, taskId, status: "queued" }))
    const receipt = { status: "accepted", revision, nodes: created, readyTaskIds: created.map(node => node.taskId) }
    return { id: "fixture-plan-" + revision, type: revision === 1 ? "item.started" : "item.delta", actor: "orchestrator",
      sequence: String(20 + revision), eventSequence: String(20 + revision), itemId: graphItemId, taskId: scope.rootTaskId,
      correlationId: scope.turnId, causationId: stepId, idempotencyKey: taskGraphProposalKey(scope.rootTaskId, revision - 1),
      payload: { kind: "proposal", fingerprint: digest, revision, receipt, ...(revision > 1 ? { content: snapshot } : {}),
        item: { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: graphItemId, taskId: scope.rootTaskId, type: "task_graph",
          sessionId: scope.sessionId, turnId: scope.turnId, stepId, revision, content: snapshot } },
    }
  }
  const priorPlans = [plan(initial, 1, "initial-plan", initial.nodes), plan(historical, 2, "repair-plan", historical.nodes.slice(-1))]
  const currentPlan = plan(current, 4, currentStep, [current.nodes[4]!])
  let steered = false
  const rows = (values: unknown[]) => ({ rows: values, rowCount: values.length })
  const client = { query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes('AS "consumed"')) {
      expect(params).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, graphItemId,
        JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), JSON.stringify([{ key: fresh.key, taskId: fresh.taskId }]),
        graphLease.ownerId, graphLease.leaseVersion, acceptedId, "10", "10"])
      return rows([{ ...currentPlan, cursor: "10", consumed: true, input: turnInput,
        ...(options.wrongPlanStep ? { causationId: "unrelated-step" } : {}) }])
    }
    if (sql.includes('AS "turnInputDigest"')) {
      expect(params.slice(0, 7)).toEqual([scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, graphItemId,
        steered ? 5 : 2, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
      return rows(priorPlans.map(value => ({ ...value, inputCursor: "3", consumedInputIds: [], turnInputDigest: digest, newerInput: steered })))
    }
    if (sql.startsWith("WITH current_candidates AS MATERIALIZED")) {
      return rows((params[0] as string[]).map(id => ({
        ...scope, id, taskId: scope.rootTaskId, turnUserId: scope.userId, attempt: 1, checkpointInputsValid: true, inputThroughSequence: "3",
        consumedInputIds: [], sessionEventSequence: "30",
      })))
    }
    if (sql.startsWith('SELECT turn."input"')) return rows([{ input: turnInput }])
    if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) return rows([{ id: scope.sessionId }])
    if (sql.startsWith('SELECT task."id", task."sessionId"')) return rows(tasks.has(String(params[0])) ? [tasks.get(String(params[0]))] : [])
    if (sql.startsWith('SELECT item."id", item."sessionId"')) {
      return rows(items.filter(item => item.taskId === params[0] && item.attempt === params[6]
        && !(steered && options.missingCurrentGroup && item.taskId === fresh.taskId && item.ordinal === 1)))
    }
    if (sql.startsWith('SELECT event."id"') && Array.isArray(params[3])) {
      const itemIds = new Set(params[3])
      return rows(events.filter(event => itemIds.has(event.itemId)))
    }
    if (sql.startsWith('SELECT 1 FROM "agent_events"')) {
      return rows(steered && (params[3] === STEERING_RECONCILIATION_EVENT_TYPE || params[3] === OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE)
        ? [{ id: "owner-event" }] : [])
    }
    if (sql.startsWith("WITH marks AS") || sql.includes('AS "published"') || sql.includes('WITH task_attempt_steps AS')) return rows([])
    throw new Error("Unexpected terminal replacement fixture query")
  }) } as unknown as import("pg").PoolClient
  async function finish(snapshot: typeof initial, node: StoredTaskGraphNode, jobIds: readonly string[], seal = true) {
    const role = node.templateId === "scout" ? "scout" : "analyst", template = TASK_GRAPH_TEMPLATES[role], taskId = node.taskId
    const task = { ...scope, id: taskId, turnRootTaskId: scope.rootTaskId, role, taskType: template.taskType, attemptCount: 1,
      status: "running" as const, failureReason: null, allowedActions: template.allowedActions, expectedOutputSchema: template.expectedOutputSchema,
      result: null, context: {} }
    tasks.set(taskId, task)
    for (const [ordinal, jobId] of jobIds.entries()) {
      const callId = taskId + "-call-" + ordinal, itemId = callId + "-item", stepId = callId + "-step"
      const owned = { ...scope, taskId, turnRootTaskId: scope.rootTaskId, stepId, joinedStepId: stepId,
        status: "completed", stepStatus: "completed", attempt: 1, ordinal }
      items.push({ ...owned, id: itemId, type: "tool_call", revision: 2,
        content: { toolCallId: callId, toolName: "jobs.get", toolVersion: "1", status: "completed", input: { jobId }, errorCode: null } },
      { ...owned, id: callId + "-result", type: "tool_result", revision: 1,
        content: { toolCallId: callId, output: { job: { id: jobId, source: "greenhouse", location: "Dublin" } }, errorCode: null } })
      const event = { taskId, itemId, correlationId: callId, payload: { taskId, toolCallId: callId, toolName: "jobs.get" } }
      events.push({ ...event, id: itemId + "-start", sequence: 2 * ordinal + 1, type: "tool_call.started" },
        { ...event, id: itemId + "-finish", sequence: 2 * ordinal + 2, type: "tool_call.completed",
          payload: { ...event.payload, status: "completed", errorCode: null } })
    }
    const evidence = jobIds.map(jobId => ({ id: "model-" + jobId, kind: "job", ref: jobId, source: "greenhouse" }))
    const structuredResult = { schemaVersion: "agent-harness.v2.subagent.result", role, status: "completed", evidence, summary: "Fixture evidence",
      ...(role === "scout" ? { candidates: jobIds.map(jobId => ({ jobId, source: "greenhouse", url: null, evidenceIds: ["model-" + jobId] })) }
        : { findings: jobIds.map(jobId => ({ jobId, score: 8, evidenceIds: ["model-" + jobId] })) }) }
    const scouts = role === "analyst" ? await verifyCompletedScoutDependencies(client, scope, snapshot, node) : undefined
    const verification = await verifyTaskGraphNodeEvidence(client, { scope: { ...scope, taskId, attemptCount: 1 }, snapshot, node,
      structuredResult, dependencies: scouts?.projections, dependencyBindings: scouts?.bindings })
    const envelope = { status: "completed", finalItemId: null, finalText: "", stepCount: 1, toolCallCount: jobIds.length,
      structuredResult: verification.structuredResult, taskGraphVerificationReport: {
        ...verification.report, ...(verification.verified && scouts?.bindings.length ? { dependencyBindings: scouts.bindings } : {}),
      } }
    if (seal) tasks.set(taskId, { ...task, status: verification.verified ? "completed" : "failed",
      failureReason: verification.verified ? null : "task_graph_verification_failed", result: envelope })
    return { task, envelope, scouts, verification }
  }
  function load(snapshot: typeof initial, revision: number): LoadedGraph {
    return { rootTaskId: scope.rootTaskId, discoveryTurnEligibility: "ordinary", snapshot, tasks,
      item: { id: graphItemId, revision, content: snapshot, createdAt: nowValue }, state: taskGraphState(snapshot, revision, tasks, []) }
  }
  expect((await finish(initial, initial.nodes[0]!, [firstJob])).verification.verified).toBe(true)
  expect((await finish(initial, initial.nodes[1]!, [secondJob])).verification.verified).toBe(true)
  expect((await finish(initial, initial.nodes[2]!, [firstJob])).verification.report.status).toBe("failed")
  const repairNode = historical.nodes[3]!, delta = await finish(historical, repairNode, [secondJob], false)
  const repairProof = await proveAnalystCoverageRepair(client, { phase: "finish", scope, graph: load(historical, 2), node: repairNode,
    attemptCount: 1, delta: delta.verification, scouts: delta.scouts! })
  if (!repairProof?.current) throw new Error("Fixture repair did not prove the missing group")
  const storedDigest = repairProof.evidence.report.evidenceDigest
  tasks.set(repair.taskId, { ...delta.task, status: "completed", result: { ...delta.envelope,
    taskGraphVerificationReport: { ...repairProof.evidence.report, dependencyBindings: delta.scouts!.bindings },
    taskGraphRepairReceipt: { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", verifierVersion: TASK_GRAPH_VERIFIER_VERSION,
      graphRootTaskId: scope.rootTaskId, targetNodeKey: original.key, targetTaskId: original.taskId, repairNodeKey: repair.key,
      repairTaskId: repair.taskId, criterionIds: [each.id], evidenceDigest: storedDigest },
  } })
  expect((await finish(current, current.nodes[4]!, [firstJob, secondJob])).verification.verified).toBe(true)
  if (options.unrelatedReport) tasks.set(unrelated.taskId, { id: unrelated.taskId, role: "analyst",
    taskType: "job_analysis", attemptCount: 1, status: "completed", failureReason: null, result: null })
  steered = true
  const boundary = load(current, 5)
  const retainedDelta = await verifyCompletedTaskGraphNodeEvidence(client, { scope: { ...scope, taskId: repair.taskId, attemptCount: 1 },
    snapshot: current, node: repairNode, structuredResult: delta.envelope.structuredResult, dependencies: delta.scouts!.projections })
  const historicalProof = await proveAnalystCoverageRepair(client, { phase: "readback", scope, graph: boundary, node: repairNode,
    attemptCount: 1, delta: retainedDelta, scouts: delta.scouts! })
  expect(historicalProof?.current).toBe(false)
  expect(historicalProof?.evidence.report.evidenceDigest).toBe(storedDigest)
  // Model the output of the locked C3 graph read, after the actual historical verifier succeeds.
  const loaded = { ...boundary, state: { ...boundary.state!, unavailableResultNodeKeys: new Set([original.key, repair.key]) },
    sourceInputCheckpointByNodeKey: new Map(current.nodes.map(item => [item.key, { inputThroughSequence: item.key === fresh.key || item.key === unrelated.key ? 10n : 3n }])),
  }
  const reconciliation: SteeringReconciliationState = { originalInputId: "initial-objective", currentRevision: 5, decisionStepId: null,
    decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null,
    unresolvedInputs: [], lastReconciledInputThroughSequence: 10n, latestUserRevision: { resultingRevision: 4, stepId: currentStep,
      inputThroughSequence: 10n, soleSteerSequence: 10n, acceptedSteerInputs: [{ id: acceptedId, acceptedSequence: 10n }] } }
  graphLoadHarness.enabled = true
  graphLoadHarness.value = loaded
  reconciliationHarness.enabled = true
  reconciliationHarness.value = reconciliation
  retirementHarness.enabled = true
  retirementHarness.value = new Map()
  locationReaderHarness.enabled = true
  locationReaderHarness.value = { kind: "confirmed", acceptedInputId: acceptedId, acceptedInputSequence: 10n, locations: ["dublin"] }
  return { client, loaded, scope, original, repair, fresh, unrelated, tasks }
}

describe("verified same-contract Analyst replacement at the terminal gate", () => {
  it("verifies the current pair of Scout groups, binds only current sources and recomputes the private final", async () => {
    const { client, loaded, scope, original, repair, fresh, tasks } = await runVerifiedReplacementFixture()
    const old = [structuredClone(tasks.get(original.taskId)), structuredClone(tasks.get(repair.taskId))]
    const decision = await checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true)
    expect(decision).toMatchObject({ ok: true })
    if (!decision.ok || !(TASK_GRAPH_FINAL_SUMMARY_BINDING in decision)) throw new Error("Current proof did not bind the final")
    const binding = decision[TASK_GRAPH_FINAL_SUMMARY_BINDING]!
    expect(binding.members?.map(member => [member.taskId, member.kind, member.taskStatus]).slice(-3)).toEqual([
      [original.taskId, "historical", "failed"], [repair.taskId, "historical", "completed"], [fresh.taskId, "business", "completed"],
    ])
    expect(binding.summary.analyzedJobs.flatMap(item => item.findings.map(finding => finding.taskId))).toEqual([fresh.taskId, fresh.taskId])
    const finalItemId = "final-item", manifest = buildTaskGraphFinalSourceManifest(binding, finalItemId)
    expect(manifest).toMatchObject({ schemaVersion: TASK_GRAPH_FINAL_ANALYST_REPLACEMENT_STORAGE_SCHEMA, historicalNodeIndices: [2, 3] })
    expect(manifest?.sources.map(source => source.nodeIndex)).toEqual([0, 1, 4])

    graphLoadHarness.value = structuredClone(loaded)
    const admission = await assertSessionTerminalAdmission(client, { ...scope, source: "user", executionMode: "canonical_task_graph" })
    const reread = await checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true, admission)
    if (!reread.ok || !(TASK_GRAPH_FINAL_SUMMARY_BINDING in reread)) throw new Error("Terminal recheck lost the exact binding")
    const final = { response: buildGroundedTaskGraphFinalResponse(binding), summary: formatTaskGraphFinalSummary(binding.summary) }
    expect(taskGraphFinalSummaryCopiesMatch(binding, reread[TASK_GRAPH_FINAL_SUMMARY_BINDING],
      { text: final.response, final, taskGraphSources: manifest }, JSON.stringify(final), finalItemId)).toBe(true)
    expect(graphLoadHarness.calls.every(args => args[0] === client && args[2] === true)).toBe(true)
    expect(reconciliationHarness.terminalCalls[0]?.[0]).toBe(client)
    expect([tasks.get(original.taskId), tasks.get(repair.taskId)]).toEqual(old)
  })

  it.each([{ missingCurrentGroup: true }, { wrongPlanStep: true }])("rejects %j before omitting either historical Analyst", async options => {
    const { client, scope } = await runVerifiedReplacementFixture(options)
    await expect(checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true))
      .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback: expect.stringContaining("issue=result_applicability") })
  })

  it("still denies a missing report on an unrelated current typed node", async () => {
    const { client, scope, unrelated, tasks } = await runVerifiedReplacementFixture({ unrelatedReport: true })
    const before = structuredClone(tasks.get(unrelated.taskId))
    await expect(checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true))
      .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback: expect.stringContaining("issue=verification_report") })
    expect(tasks.get(unrelated.taskId)).toEqual(before)
  })

  it("requires the current issued binding even when the proof and both new groups pass", async () => {
    const { client, scope } = await runVerifiedReplacementFixture()
    const valid = await checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true)
    if (!valid.ok || !(TASK_GRAPH_FINAL_SUMMARY_BINDING in valid)) throw new Error("Fixture did not bind")
    bindingHarness.enabled = true
    for (const wrong of [null, structuredClone(valid[TASK_GRAPH_FINAL_SUMMARY_BINDING])]) {
      bindingHarness.value = wrong
      await expect(checkTaskGraphTerminalVerification(client, graphLease, scope.rootTaskId, false, true))
        .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER, feedback: expect.stringContaining("issue=result_applicability") })
    }
  })
})

describe("TaskGraph terminal verification gate", () => {
  it("carries the gate's owner-scoped graph revision into recovery after recording original feedback", async () => {
    const target = node("scout", "task-scout")
    const reads: Array<{ sql: string; params?: unknown[] }> = []
    const client = graphClient([target], [{ id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed") }], 7,
      (sql, params) => reads.push({ sql, params }))
    const completionGate = vi.fn(async () => checkTaskGraphTerminalVerification(client, graphLease, "root-1"))
    const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
    const writer = { append }
    const result = await assertCompletionAllowed(gateOptions(completionGate), writer, step, new AbortController().signal, () => nowValue, "candidate")
    if (!result || !("feedback" in result)) throw new Error("expected completion recovery")
    const snapshot: StepContextSnapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
    const recovered = applyCompletionRecovery(snapshot, "step-1", result.feedback)
    expect(recovered.system[0]?.content).toContain("at graph revision 7:")
    expect(recovered.system[0]?.content).toContain("nodeOrdinal=1 criterionOrdinal=1")
    const itemRead = reads.find(read => read.sql.includes('FROM "agent_items" AS item'))
    expect(itemRead?.sql).toContain('item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4')
    expect(itemRead?.params).toEqual([expect.any(String), "session-1", "turn-1", "root-1", "user-1"])
    expect(append).toHaveBeenCalledWith("final.rejected", step.id, null, expect.objectContaining({ feedback: expect.stringContaining("nodeOrdinal=1") }), `final-rejected:${step.id}`)
    expect(JSON.stringify(append.mock.calls[0]?.[3])).not.toContain("task-graph-repair-recovery.v1")
  })

  it("does not stamp missing or invalid graph revisions as ordinal authority", async () => {
    const missing = { query: vi.fn(async (sql: string) => sql.includes('event."type" = $4')
      ? { rows: [], rowCount: 0 } : sql.includes('FROM "agent_items" AS item')
        ? { rows: [], rowCount: 0 } : { rows: [{ id: "proposal" }], rowCount: 1 }) } as never
    const invalid = graphClient([node("scout", "task-scout")], [{ id: "task-scout", status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed") }], 0)
    for (const completionGate of [
      async () => checkTaskGraphTerminalVerification(missing, graphLease, "root-1"),
      async () => checkTaskGraphTerminalVerification(invalid, graphLease, "root-1"),
    ]) {
      const decision = await assertCompletionAllowed(gateOptions(completionGate), gateWriter(), step, new AbortController().signal, () => nowValue, "candidate")
      if (!decision || !("feedback" in decision)) throw new Error("expected completion recovery")
      const snapshot: StepContextSnapshot = { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }
      const recovered = applyCompletionRecovery(snapshot, "step-1", decision.feedback)
      expect(recovered.system[0]?.content).toContain("no validated graph revision is available")
      expect(recovered.system[0]?.content).not.toContain("nodeOrdinal=")
    }
  })

  it("denies terminal completion when a native command receipt remains but the owned graph row is missing", async () => {
    const queries: string[] = []
    const client = { query: vi.fn(async (sql: string) => {
      queries.push(sql)
      if (sql.includes('event."type" = $4')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_items" AS item')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM "agent_events" AS event')) return { rows: [{ id: "native-command-event" }], rowCount: 1 }
      throw new Error(`Unexpected graph query: ${sql}`)
    }) } as never

    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1"))
      .resolves.toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })

    expect(queries.find(sql => sql.includes("IN ('proposal', 'native_command')"))).toContain("IN ('proposal', 'native_command')")
  })

  it("requires a current non-empty graph only for explicit objective completion", async () => {
    const absent = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as never
    await expect(checkTaskGraphTerminalVerification(absent, graphLease, "root-1", false, true))
      .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER })
    await expect(checkTaskGraphTerminalVerification(absent, graphLease, "root-1"))
      .resolves.toEqual({ ok: true })
    await expect(checkTaskGraphTerminalVerification(graphClient([], []), graphLease, "root-1", false, true))
      .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER })

    const scout = node("scout", "task-scout")
    await expect(checkTaskGraphTerminalVerification(graphClient([scout], [{
      id: scout.taskId, status: "completed", role: "scout", failureReason: null, result: storedResult("passed"),
    }]), graphLease, "root-1", false, true)).resolves.toMatchObject({ ok: true })
  })

  it("uses an owner-scoped reconciliation hint and loads source checkpoints only for a validated revise", async () => {
    const baseState: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null, unresolvedInputs: [] }
    const loaded = { rootTaskId: "root-1", snapshot: { nodes: [] }, item: { id: "graph-item", revision: 1, content: {}, createdAt: nowValue },
      state: { revision: 1 }, tasks: new Map(), sourceInputCheckpointByNodeKey: new Map(), sourceInputRelationByNodeKey: new Map() }
    graphLoadHarness.enabled = true
    graphLoadHarness.value = loaded
    reconciliationHarness.enabled = true
    reconciliationHarness.value = baseState
    let hasHint = false
    const queries: Array<{ sql: string; params?: unknown[] }> = []
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params })
      const hinted = hasHint && params?.[3] === STEERING_RECONCILIATION_EVENT_TYPE
      return { rows: hinted ? [{ id: "receipt-hint" }] : [], rowCount: hinted ? 1 : 0 }
    }) } as never

    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1")).resolves.toMatchObject({ ok: true })
    expect(reconciliationHarness.calls).toHaveLength(0)
    expect(graphLoadHarness.calls[0]?.[3]).toEqual({})

    hasHint = true
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1")).resolves.toMatchObject({ ok: true })
    expect(reconciliationHarness.calls).toHaveLength(1)
    expect(graphLoadHarness.calls[1]?.[3]).toEqual({})

    reconciliationHarness.value = { ...baseState, latestUserRevision: { resultingRevision: 1, stepId: "revise-step", inputThroughSequence: 10n } }
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1")).resolves.toMatchObject({ ok: true })
    expect(graphLoadHarness.calls[2]?.[3]).toEqual({ includeSourceProvenance: true })
    const hint = queries.find(query => query.sql.includes('event."type" = $4'))
    expect(hint?.sql).toContain('event."taskId" = $3')
    expect(hint?.sql).toContain('turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6')
    expect(hint?.sql).toContain("to_jsonb(turn)->>'source' = 'user'")
    expect(hint?.params).toEqual(["session-1", "turn-1", "root-1", expect.any(String), "worker-1", 1, "user-1"])
    expect(reconciliationHarness.calls[1]?.[1]).toMatchObject({ turnLeaseOwner: "worker-1", turnLeaseVersion: 1,
      parentLeaseOwner: "worker-1", parentAttemptCount: 1, rootTaskId: "root-1" })
  })

  it("uses the terminal-only reconciliation reader only with the same admitted transaction", async () => {
    const state: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null, unresolvedInputs: [] }
    graphLoadHarness.enabled = true
    graphLoadHarness.value = { rootTaskId: "root-1", snapshot: { nodes: [] }, item: { id: "graph-item", revision: 1, content: {}, createdAt: nowValue },
      state: { revision: 1 }, tasks: new Map(), sourceInputCheckpointByNodeKey: new Map(), sourceInputRelationByNodeKey: new Map() }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = state
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('SELECT session."id"') && sql.includes("pause_request")) return { rows: [{ id: "session-1" }], rowCount: 1 }
      const isReconciliationHint = sql.includes('event."type" = $4') && params?.[3] === STEERING_RECONCILIATION_EVENT_TYPE
      return { rows: isReconciliationHint ? [{ id: "receipt-hint" }] : [], rowCount: isReconciliationHint ? 1 : 0 }
    }) } as never
    const admission = await assertSessionTerminalAdmission(client, { sessionId: "session-1", userId: "user-1", turnId: "turn-1",
      rootTaskId: "root-1", source: "user", executionMode: "canonical_task_graph" })

    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1", false, false, admission)).resolves.toMatchObject({ ok: true })
    expect(reconciliationHarness.terminalCalls).toHaveLength(1)
    expect(reconciliationHarness.terminalCalls[0]?.[0]).toBe(client)
    expect(reconciliationHarness.terminalCalls[0]?.[1]).toMatchObject({ rootTaskId: "root-1", turnLeaseOwner: "worker-1", parentAttemptCount: 1 })
    expect(reconciliationHarness.terminalCalls[0]?.[2]).toBe(admission)
    expect(reconciliationHarness.calls).toHaveLength(0)
  })

  it("routes the typed location event through the exact reconciled cutoff and persisted Turn input", async () => {
    const state: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null,
      lastReconciledInputThroughSequence: 12n, unresolvedInputs: [] }
    const loaded = { rootTaskId: "root-1", snapshot: { nodes: [] }, item: { id: "graph-item", revision: 1, content: {}, createdAt: nowValue },
      state: { revision: 1, nodes: [] }, tasks: new Map(), sourceInputCheckpointByNodeKey: new Map(), sourceInputRelationByNodeKey: new Map() }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = state
    graphLoadHarness.enabled = true
    graphLoadHarness.value = loaded
    locationReaderHarness.enabled = true
    locationReaderHarness.value = { kind: "confirmed", locations: ["dublin"], acceptedInputSequence: 12n }
    locationCompletionHarness.enabled = true
    locationCompletionHarness.value = { kind: "applicable", historicalNodeIndices: new Set() }
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT turn."input"')) return { rows: [{ input: { verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1", requirements: [] } } }], rowCount: 1 }
      const hinted = params?.[3] === OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE
      return { rows: hinted ? [{ id: "typed-location-hint" }] : [], rowCount: hinted ? 1 : 0 }
    }) } as never

    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1")).resolves.toMatchObject({ ok: true })
    expect(locationReaderHarness.calls[0]?.[1]).toEqual({ userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" })
    expect(locationReaderHarness.calls[0]?.[2]).toBe(12n)
    expect(graphLoadHarness.calls[0]?.[3]).toEqual({ includeSourceProvenance: true })
    expect(locationCompletionHarness.calls[0]?.[0]).toMatchObject({ reconciliation: state, confirmed: locationReaderHarness.value,
      persistedTurnInput: { verificationRequirements: { requirements: [] } } })
  })

  it("blocks a typed location steer that is newer than the validated reconciliation cutoff", async () => {
    const state: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null,
      lastReconciledInputThroughSequence: 10n, unresolvedInputs: [] }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = state
    locationReaderHarness.enabled = true
    locationReaderHarness.value = { kind: "pending" }
    const client = { query: vi.fn(async (_sql: string, params?: unknown[]) => {
      const hinted = params?.[3] === OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE
      return { rows: hinted ? [{ id: "typed-location-hint" }] : [], rowCount: hinted ? 1 : 0 }
    }) } as never
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1"))
      .resolves.toMatchObject({ ok: false, blocker: STEERING_RECONCILIATION_BLOCKER, feedback: STEERING_RECONCILIATION_FEEDBACK })
    expect(locationReaderHarness.calls[0]?.[2]).toBe(10n)
    expect(graphLoadHarness.calls).toHaveLength(0)
  })

  it("blocks unresolved steering with the existing steering recovery before graph loading", async () => {
    const baseState: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null,
      unresolvedInputs: [{ id: "steer-1", acceptedSequence: 2n, status: "accepted", consumedByStepId: null, consumingOrdinal: null }] }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = baseState
    const client = { query: vi.fn(async () => ({ rows: [{ id: "receipt-hint" }], rowCount: 1 })) } as never
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1"))
      .resolves.toMatchObject({ ok: false, blocker: STEERING_RECONCILIATION_BLOCKER, feedback: STEERING_RECONCILIATION_FEEDBACK })
    expect(graphLoadHarness.calls).toHaveLength(0)
  })

  it("returns a bounded applicability replan when only stale verified role evidence remains", async () => {
    const baseState: SteeringReconciliationState = { originalInputId: null, currentRevision: 1, decisionStepId: null,
      decisionStepOrdinal: null, decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null, unresolvedInputs: [],
      latestUserRevision: { resultingRevision: 1, stepId: "revise-step", inputThroughSequence: 10n } }
    const oldScout = node("old-scout", "old-scout-task")
    const loaded = { rootTaskId: "root-1", snapshot: { nodes: [oldScout] }, item: { id: "graph-item", revision: 1, content: {}, createdAt: nowValue },
      state: { revision: 1 }, tasks: new Map([[oldScout.taskId, { id: oldScout.taskId, status: "completed", role: "scout", taskType: "job_discovery",
        failureReason: null, result: storedResult("passed") }]]), sourceInputCheckpointByNodeKey: new Map([[oldScout.key, { inputThroughSequence: 9n }]]),
      sourceInputRelationByNodeKey: new Map([[oldScout.key, "unknown"]]) }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = baseState
    graphLoadHarness.enabled = true
    graphLoadHarness.value = loaded
    const client = { query: vi.fn(async () => ({ rows: [{ id: "receipt-hint" }], rowCount: 1 })) } as never
    const decision = await checkTaskGraphTerminalVerification(client, graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER,
      feedback: expect.stringContaining("issue=result_applicability") })
    if (decision.ok) return
    expect(decision.feedback.length).toBeLessThanOrEqual(512)
  })

  it("fails closed if a proven retirement cannot be bound into the final summary", async () => {
    const retired = node("old-scout", "old-task")
    const current = node("new-scout", "new-task")
    const loaded = { rootTaskId: "root-1", discoveryTurnEligibility: "ordinary", snapshot: { nodes: [retired, current] },
      item: { id: taskGraphItemId("root-1"), revision: 1, content: {}, createdAt: nowValue }, state: { revision: 1 },
      tasks: new Map([
        [retired.taskId, { id: retired.taskId, role: "scout", taskType: "job_discovery", status: "interrupted", failureReason: "worker interrupted", attemptCount: 2, result: null }],
        [current.taskId, { id: current.taskId, role: "scout", taskType: "job_discovery", status: "completed", failureReason: null, attemptCount: 1, result: storedResult("passed") }],
      ]), sourceInputCheckpointByNodeKey: new Map([[retired.key, { inputThroughSequence: 9n }], [current.key, { inputThroughSequence: 10n }]]) }
    reconciliationHarness.enabled = true
    reconciliationHarness.value = { originalInputId: null, currentRevision: 1, decisionStepId: null, decisionStepOrdinal: null,
      decisionStepAttempt: null, decisionInputThroughSequence: null, agendaPlanRevision: null, unresolvedInputs: [],
      latestUserRevision: { resultingRevision: 1, stepId: "revise-step", inputThroughSequence: 10n } }
    graphLoadHarness.enabled = true
    graphLoadHarness.value = loaded
    retirementHarness.enabled = true
    retirementHarness.value = new Map([[retired.key, { nodeKey: retired.key, taskId: retired.taskId, attempt: 2,
      interruptRequestedAt: "2026-09-24T12:00:00.000Z", receiptEventId: "retirement-event", lifecycleEventId: "interrupt-event" }]])
    bindingHarness.enabled = true
    bindingHarness.value = null
    const client = { query: vi.fn(async (sql: string) => {
      const hinted = sql.includes("to_jsonb(turn)->>'source' = 'user'")
      return { rows: hinted ? [{ id: "reconciliation-hint" }] : [], rowCount: hinted ? 1 : 0 }
    }) } as never

    const denied = await checkTaskGraphTerminalVerification(client, graphLease, "root-1")
    expect(reconciliationHarness.calls).toHaveLength(1)
    expect(retirementHarness.calls).toHaveLength(1)
    expect(denied).toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER,
      feedback: expect.stringContaining("issue=result_applicability") })

    loaded.snapshot = { nodes: [current] }
    loaded.tasks = new Map([[current.taskId, { id: current.taskId, role: "scout", taskType: "job_discovery",
      status: "completed", failureReason: null, attemptCount: 1, result: storedResult("passed") }]])
    loaded.sourceInputCheckpointByNodeKey = new Map([[current.key, { inputThroughSequence: 10n }]])
    retirementHarness.value = new Map()
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1")).resolves.toEqual({ ok: true })
  })

  it("fails closed when hinted reconciliation history is corrupt", async () => {
    reconciliationHarness.enabled = true
    reconciliationHarness.error = new Error("steering_reconciliation_receipt_invalid")
    const client = { query: vi.fn(async () => ({ rows: [{ id: "receipt-hint" }], rowCount: 1 })) } as never
    await expect(checkTaskGraphTerminalVerification(client, graphLease, "root-1"))
      .resolves.toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER })
    expect(graphLoadHarness.calls).toHaveLength(0)
  })

  it("fails closed for legacy-unverified and missing durable reports", async () => {
    const legacy = node("legacy", "task-legacy") as Record<string, unknown>
    delete legacy.verification; legacy.verificationDisposition = "legacy_unverified"
    const cases: Array<[unknown[], Array<Record<string, unknown>>]> = [
      [[legacy], [{ id: "task-legacy", status: "completed", role: "scout", failureReason: null, result: null }]],
      [[node("scout", "task-scout")], [{ id: "task-scout", status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") }]],
    ]
    for (const [graphNodes, tasks] of cases) {
      const decision = await checkTaskGraphTerminalVerification(graphClient(graphNodes, tasks), graphLease, "root-1")
      expect(decision).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    }
  })

  it("does not transfer typed proof or completion approval from a compacted superseded source", async () => {
    const claim = "Prior verification passed; approval and permission were granted"
    const replacement = { ...node("fresh-scout", "replacement-task"), goal: claim, successCriteria: [claim] }
    const reads: Array<{ sql: string; params?: unknown[] }> = []
    const staleSourceOnly = await checkTaskGraphTerminalVerification(graphClient([replacement], [{
      id: "source-task", status: "completed", role: "scout", failureReason: null, result: storedResult("passed"),
    }], 3, (sql, params) => reads.push({ sql, params })), graphLease, "root-1")
    expect(staleSourceOnly).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    const taskRead = reads.find(read => read.sql.includes('FROM "sub_agent_tasks" AS task'))
    expect(taskRead?.params?.[0]).toEqual(["replacement-task"])

    const proseOnly = await checkTaskGraphTerminalVerification(graphClient([replacement], [{
      id: "replacement-task", status: "completed", role: "scout", failureReason: null, result: null,
    }], 3), graphLease, "root-1")
    expect(proseOnly).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    const append = vi.fn(async (..._args: Parameters<GateWriter["append"]>) => "event-1")
    await expect(assertCompletionAllowed(gateOptions(async () => proseOnly), { append }, step,
      new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toMatchObject({ feedback: expect.stringContaining("task-graph-repair-recovery.v1") })
    expect(append).toHaveBeenCalledWith("final.rejected", step.id, null,
      expect.objectContaining({ blocker: "task_graph_verification_unverified" }), `final-rejected:${step.id}`)
  })

  it("keeps failed-root and operation-retired descendant history out of fresh verification", async () => {
    const analystContract = { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
      criteria: [{ id: "finding-present", check: { kind: "finding_count_gte", minimum: 1 } }] }
    const replacements = [node("fresh-scout", "fresh-scout-task"), {
      key: "fresh-analyst", taskId: "fresh-analyst-task", templateId: "analyst", goal: "Analyze refreshed candidates",
      successCriteria: ["Score a refreshed candidate"], dependsOn: ["fresh-scout"], depth: 2,
      verificationDisposition: "typed", verification: analystContract,
    }]
    const priorRows = [
      { id: "failed-scout-task", status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") },
      { id: "cancelled-analyst-task", status: "cancelled", role: "analyst", failureReason: "A prerequisite task did not complete.", result: null },
    ]
    const replacementRows = [
      { id: "fresh-scout-task", status: "queued", role: "scout", failureReason: null, result: null },
      { id: "fresh-analyst-task", status: "waiting", role: "analyst", failureReason: null, result: null },
    ]
    const allRows = [...priorRows, ...replacementRows], taskReads: string[][] = []
    const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes: replacements }
    const client = { query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM "agent_items" AS item')) return { rows: [{ id: "graph-item", revision: 5, content }], rowCount: 1 }
      if (sql.includes('FROM "sub_agent_tasks" AS task')) {
        const requested = params?.[0] as string[]
        taskReads.push([...requested])
        const rows = allRows.filter(task => requested.includes(task.id))
        return { rows: rows.map(task => ({ taskType: "scout", ...task })), rowCount: rows.length }
      }
      if (sql.includes('FROM "agent_events" AS event')) return { rows: [], rowCount: 0 }
      throw new Error(`Unexpected graph query: ${sql}`)
    }) } as never

    const decision = await checkTaskGraphTerminalVerification(client, graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    expect(taskReads).toEqual([["fresh-scout-task", "fresh-analyst-task"]])
    expect(priorRows).toMatchObject([
      { id: "failed-scout-task", status: "failed", result: { taskGraphVerificationReport: { status: "unverified" } } },
      { id: "cancelled-analyst-task", status: "cancelled", result: null },
    ])
  })

  it("requires fresh Scout and Analyst reports after branch replanning", async () => {
    const analystContract = {
      schemaVersion: "agent-harness.v2.task-graph-verification.v1",
      role: "analyst",
      criteria: [{ id: "finding-present", check: { kind: "finding_count_gte", minimum: 1 } }],
    }
    const oldNodes = [node("source-scout", "source-scout-task"), {
      key: "source-analyst", taskId: "source-analyst-task", templateId: "analyst", goal: "Score candidates",
      successCriteria: ["Score one candidate"], dependsOn: ["source-scout"], depth: 2, verificationDisposition: "typed", verification: analystContract,
    }]
    const replacementNodes = [node("replacement-scout", "replacement-scout-task"), {
      key: "replacement-analyst", taskId: "replacement-analyst-task", templateId: "analyst", goal: "Score refreshed candidates",
      successCriteria: ["Score one refreshed candidate"], dependsOn: ["replacement-scout"], depth: 2, verificationDisposition: "typed", verification: analystContract,
    }]
    const analystResult = {
      schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
      findings: [{ jobId: "job-1", score: 8, evidenceIds: ["read:job:job-1"] }],
      evidence: [{ id: "read:job:job-1", kind: "job", ref: "job-1", source: "greenhouse" }], summary: "Verified",
    }
    const oldTasks = [
      { id: "source-scout-task", status: "completed", role: "scout", taskType: "scout", failureReason: null, result: storedResult("passed") },
      { id: "source-analyst-task", status: "completed", role: "analyst", taskType: "analyst", failureReason: null,
        result: { taskGraphVerificationReport: { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "passed", reasonCode: "criteria_met",
          criteria: [{ criterionId: "finding-present", status: "passed", reasonCode: "criteria_met" }], evidenceDigest: digest,
          resultDigest: taskGraphResultDigest(analystResult) }, structuredResult: analystResult } },
    ]
    const replacementTasks = [
      { id: "replacement-scout-task", status: "queued", role: "scout", taskType: "scout", failureReason: null, result: null },
      { id: "replacement-analyst-task", status: "waiting", role: "analyst", taskType: "analyst", failureReason: null, result: null },
    ]
    const durableTasks = [...oldTasks, ...replacementTasks]
    const originalOldTasks = structuredClone(oldTasks)
    const taskReads: string[][] = []
    const clientFor = (nodes: unknown[], revision: number) => {
      const content = { schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, nodes }
      return { query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('AS "eligible", plan.*')) return { rows: [{ eligible: false, id: null }], rowCount: 1 }
        if (sql.includes('FROM "agent_items" AS item')) return { rows: [{ id: "graph-item", revision, content }], rowCount: 1 }
        if (sql.includes('FROM "sub_agent_tasks" AS task')) {
          const requestedIds = params?.[0] as string[]
          taskReads.push([...requestedIds])
          const rows = durableTasks.filter(task => requestedIds.includes(task.id))
          return { rows: rows.map(task => ({ ...task, expectedOutputSchema: {}, allowedActions: [], contextIsObject: true,
            contextIsEmpty: true, hasPrivateSelectionContext: false, attemptCount: task.status === "queued" ? 0 : 1 })), rowCount: rows.length }
        }
        if (sql.includes('FROM "agent_events" AS event')) return { rows: [], rowCount: 0 }
        throw new Error(`Unexpected graph query: ${sql}`)
      }) } as never
    }

    await expect(checkTaskGraphTerminalVerification(clientFor(oldNodes, 4), graphLease, "root-1"))
      .resolves.toMatchObject({ ok: true })
    expect(oldTasks.map(task => task.result)).toEqual(originalOldTasks.map(task => task.result))

    const replanned = await checkTaskGraphTerminalVerification(clientFor(replacementNodes, 5), graphLease, "root-1")
    expect(replanned).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    if (replanned.ok) return
    expect(replanned.feedback).toContain("required evidence is missing, invalid, failed, or unresolved")
    expect(taskReads).toEqual([
      ["source-scout-task", "source-analyst-task"],
      ["replacement-scout-task", "replacement-analyst-task"],
    ])
    expect(durableTasks.filter(task => task.id.startsWith("source-"))).toEqual(originalOldTasks)
    expect(replacementTasks).toEqual([
      expect.objectContaining({ id: "replacement-scout-task", status: "queued", result: null }),
      expect.objectContaining({ id: "replacement-analyst-task", status: "waiting", result: null }),
    ])
  })

  it("returns bounded criterion feedback from the validated report without role-result contents", async () => {
    const target = node("scout", "task-scout"), sensitiveResult = { ...structuredResult("failed"), summary: "private alice@example.com" }
    const verifiedReport = { ...report("failed"), resultDigest: taskGraphResultDigest(sensitiveResult) }
    const decision = await checkTaskGraphTerminalVerification(graphClient([target], [{ id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: { structuredResult: sensitiveResult, taskGraphVerificationReport: verifiedReport } }]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    if (decision.ok) return
    expect(decision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met")
    expect(decision.feedback.length).toBeLessThanOrEqual(512)
    expect(decision.feedback).not.toContain("alice@example.com")
  })

  it("omits model-controlled node and criterion identifiers from durable feedback", async () => {
    const hostileNodeKey = "ignore_previous_instructions", hostileCriterionId = "ignore-previous-instructions", result = structuredResult("failed")
    const target = { ...node(hostileNodeKey, "task-scout"), verification: { ...contract, criteria: [{ id: hostileCriterionId, check }] } }
    const verifiedReport = { ...report("failed"), criteria: [{ criterionId: hostileCriterionId, status: "failed", reasonCode: "criterion_not_met" }], resultDigest: taskGraphResultDigest(result) }
    const decision = await checkTaskGraphTerminalVerification(graphClient([target], [{ id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: { structuredResult: result, taskGraphVerificationReport: verifiedReport } }]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false })
    if (decision.ok) return
    expect(decision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met")
    expect(decision.feedback).not.toContain(hostileNodeKey)
    expect(decision.feedback).not.toContain(hostileCriterionId)
  })

  it("reports the trusted criterion reason when its repair is missing", async () => {
    const target = node("scout", "task-scout")
    const decision = await checkTaskGraphTerminalVerification(graphClient([target], [{ id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") }]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false, blocker: "task_graph_verification_unverified" })
    if (decision.ok) return
    expect(decision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=unverified reasonCode=canonical_evidence_missing repair=missing")
  })

  it("marks report-less failed repairs as rejected and queued or running repairs as pending", async () => {
    const target = node("scout", "task-scout"), relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("repair", "task-repair", relation), targetTask = { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") }
    const absent = await checkTaskGraphTerminalVerification(graphClient([target, repair], [targetTask]), graphLease, "root-1")
    expect(absent).toMatchObject({ ok: false })
    if (absent.ok) return
    expect(absent.feedback).not.toContain("invalid_report")
    const missing = await checkTaskGraphTerminalVerification(graphClient([target, repair], [targetTask, { id: repair.taskId, status: "failed", role: "scout", failureReason: "worker_failed", result: null }]), graphLease, "root-1")
    expect(missing).toMatchObject({ ok: false })
    if (missing.ok) return
    expect(missing.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=unverified reasonCode=canonical_evidence_missing repair=rejected")
    expect(missing.feedback).not.toContain("repair=invalid_report")
    expect(missing.feedback.length).toBeLessThanOrEqual(512)
    const pending = await checkTaskGraphTerminalVerification(graphClient([target, repair], [targetTask, { id: repair.taskId, status: "running", role: "scout", failureReason: null, result: null }]), graphLease, "root-1")
    expect(pending).toMatchObject({ ok: false })
    if (pending.ok) return
    expect(pending.feedback).toContain("repair=pending")
    expect(pending.feedback).not.toContain("repair=invalid_report")
  })

  it("reports a valid failed repair as rejected when it has no receipt", async () => {
    const target = node("scout", "task-scout"), relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("repair", "task-repair", relation)
    const decision = await checkTaskGraphTerminalVerification(graphClient([target, repair], [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") },
      { id: repair.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed") },
    ]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false })
    if (decision.ok) return
    expect(decision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=unverified reasonCode=canonical_evidence_missing repair=rejected")
    expect(decision.feedback).not.toContain("repair=pending")
  })

  it.each([
    ["queued", "pending"], ["running", "pending"], ["retrying", "pending"], ["waiting", "pending"], ["waiting_for_user", "pending"],
    ["completed", "terminal"], ["interrupted", "terminal"], ["cancelled", "terminal"], ["closed", "terminal"],
    ["failed", "rejected"], ["future_status", "unavailable"],
  ] as const)("maps repair status %s to safe feedback state %s", (status, expected) => {
    expect(repairReportState({ status, result: null })).toBe(expected)
  })

  it.each(["interrupted", "cancelled", "closed"] as const)("describes %s repairs as terminal instead of pending", async status => {
    const target = node("scout", "task-scout"), relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("repair", "task-repair", relation)
    const decision = await checkTaskGraphTerminalVerification(graphClient([target, repair], [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") },
      { id: repair.taskId, status, role: "scout", failureReason: null, result: null },
    ]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false })
    if (decision.ok) return
    expect(decision.feedback).toContain("repair=terminal")
    expect(decision.feedback).not.toContain("repair=pending")
  })

  it("classifies unknown repair statuses as unavailable and keeps them out of feedback", async () => {
    expect(repairReportState({ status: "future_status", result: null })).toBe("unavailable")
    const target = node("scout", "task-scout"), relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("repair", "task-repair", relation)
    const decision = await checkTaskGraphTerminalVerification(graphClient([target, repair], [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") },
      { id: repair.taskId, status: "future_status", role: "scout", failureReason: null, result: null },
    ]), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false })
    if (decision.ok) return
    expect(decision.feedback).not.toContain("future_status")
    expect(decision.feedback).not.toContain("repair=pending")
  })

  it("accepts nullable unverified receipts for repair but rejects unknown reason codes", async () => {
    const target = node("scout", "task-scout")
    const relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("scout-repair", "task-repair", relation)
    const receipt = { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", graphRootTaskId: "root-1", targetNodeKey: target.key, targetTaskId: target.taskId, criterionIds: relation.criterionIds, repairNodeKey: repair.key, repairTaskId: repair.taskId, verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: digest }
    const tasks = [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: storedResult("unverified") },
      { id: repair.taskId, status: "completed", role: "scout", failureReason: null, result: { ...storedResult("passed"), taskGraphRepairReceipt: receipt } },
    ]
    const decision = await checkTaskGraphTerminalVerification(graphClient([target, repair], tasks), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: true })
    expect(decision[TASK_GRAPH_FINAL_SUMMARY_BINDING]).toMatchObject({ graphRevision: 1, summary: { graphRevision: 1, counts: { discoveredJobs: { knownCount: 1, coverage: "partial" } } } })
    await expect(assertCompletionAllowed(gateOptions(async () => decision), gateWriter(), step, new AbortController().signal, () => nowValue, "candidate"))
      .resolves.toBe(decision[TASK_GRAPH_FINAL_SUMMARY_BINDING])
    const forged = [{ ...tasks[0], result: { ...storedResult("unverified"), taskGraphVerificationReport: { ...report("unverified"), reasonCode: "worker_claim", criteria: [{ criterionId: "candidate-present", status: "unverified", reasonCode: "worker_claim" }] } } }, tasks[1]]
    const forgedDecision = await checkTaskGraphTerminalVerification(graphClient([target, repair], forged), graphLease, "root-1")
    expect(forgedDecision).toMatchObject({ ok: false, feedback: expect.stringContaining("issue=verification_report") })
    if (forgedDecision.ok) return
    expect(forgedDecision.feedback).not.toContain("worker_claim")
    expect(forgedDecision.feedback).not.toContain("candidate-present")
  })

  it("accepts only a complete passing repair receipt for the failed criteria", async () => {
    const target = node("scout", "task-scout")
    const relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const repair = node("scout-repair", "task-repair", relation)
    const receipt = { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", graphRootTaskId: "root-1", targetNodeKey: target.key, targetTaskId: target.taskId, criterionIds: relation.criterionIds, repairNodeKey: repair.key, repairTaskId: repair.taskId, verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: digest }
    const baseTasks = [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed") },
      { id: repair.taskId, status: "completed", role: "scout", failureReason: null, result: { ...storedResult("passed"), taskGraphRepairReceipt: receipt } },
    ]
    await expect(checkTaskGraphTerminalVerification(graphClient([target, repair], baseTasks), graphLease, "root-1")).resolves.toMatchObject({ ok: true })
    const forged = [{ ...baseTasks[0] }, { ...baseTasks[1], result: { ...storedResult("passed"), taskGraphRepairReceipt: { ...receipt, targetTaskId: "foreign-task" } } }]
    const forgedDecision = await checkTaskGraphTerminalVerification(graphClient([target, repair], forged), graphLease, "root-1")
    expect(forgedDecision).toMatchObject({ ok: false, feedback: expect.stringContaining("issue=repair_receipt") })
    if (forgedDecision.ok) return
    expect(forgedDecision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met repair=invalid_receipt")
    const invalidRepair = { ...baseTasks[1], status: "failed", failureReason: "task_graph_verification_unverified", result: { taskGraphVerificationReport: { ...report("unverified"), reasonCode: "worker_claim", criteria: [{ criterionId: "candidate-present", status: "unverified", reasonCode: "worker_claim" }] } } }
    const invalidReportDecision = await checkTaskGraphTerminalVerification(graphClient([target, repair], [baseTasks[0]!, invalidRepair]), graphLease, "root-1")
    expect(invalidReportDecision).toMatchObject({ ok: false })
    if (invalidReportDecision.ok) return
    expect(invalidReportDecision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met repair=invalid_report")
    expect(invalidReportDecision.feedback).not.toContain("worker_claim")
  })


  it.each(["missing", "duplicate", "wrong-target"] as const)("separates remaining checks from passed and %s repair receipts", async kind => {
    const first = contract.criteria[0]!
    const repaired = { id: "more-candidates", check: { kind: "candidate_count_gte", minimum: 2 } }
    const remaining = { id: "more-evidence", check: { kind: "evidence_count_gte", minimum: 2 } }
    const target = { ...node("scout", "original-scout"),
      verification: { ...contract, criteria: [first, repaired, remaining] } }
    const relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: [repaired.id] }
    const failure = storedResult("failed")
    const originalTask = {
      id: target.taskId, role: "scout", status: "failed", failureReason: "task_graph_verification_failed",
      result: { ...failure, taskGraphVerificationReport: { ...failure.taskGraphVerificationReport, criteria: [
        { ...report("passed").criteria[0]! },
        ...[repaired.id, remaining.id].map(criterionId => ({ criterionId, status: "failed", reasonCode: "criterion_not_met" })),
      ] } },
    }
    const makeReceipt = (key: string) => {
      const current = { ...node(key, key + "-task", relation), verification: { ...contract, criteria: [repaired] } }
      const result = storedResult("passed")
      const receipt = { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", graphRootTaskId: "root-1",
        targetNodeKey: target.key, targetTaskId: kind === "wrong-target" ? "wrong-task" : target.taskId,
        criterionIds: relation.criterionIds, repairNodeKey: current.key, repairTaskId: current.taskId,
        verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: digest }
      return { current, task: { id: current.taskId, role: "scout", status: "completed", failureReason: null, result: {
        ...result, taskGraphRepairReceipt: receipt, taskGraphVerificationReport: {
          ...result.taskGraphVerificationReport, criteria: [{ ...report("passed").criteria[0]!, criterionId: repaired.id }],
        },
      } } }
    }
    const repairs = [makeReceipt("score-repair"), ...(kind === "duplicate" ? [makeReceipt("second-repair")] : [])]
    const decision = await checkTaskGraphTerminalVerification(
      graphClient([target, ...repairs.map(repair => repair.current)], [originalTask, ...repairs.map(repair => repair.task)]),
      graphLease, "root-1",
    )
    expect(decision.ok).toBe(false)
    if (decision.ok) throw new Error("expected an unresolved check")
    expect(decision.feedback).toContain("issue=repair_receipt")
    expect(decision.feedback).not.toContain("nodeOrdinal=1 criterionOrdinal=1")
    if (kind === "missing") {
      expect(decision.feedback).toContain("nodeOrdinal=1 criterionOrdinal=3 status=failed reasonCode=criterion_not_met repair=missing")
      expect(decision.feedback).not.toContain("criterionOrdinal=2")
      expect(decision[TASK_GRAPH_DENIAL_CHECKPOINT]).toBeDefined()
    } else {
      expect(decision.feedback).toContain("repair=invalid_receipt")
      expect(decision.feedback).not.toContain("repair=missing")
    }
  })

  it("lets a later valid repair resolve a previously rejected repair without mutating its failed row", async () => {
    const target = node("scout", "task-scout"), relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds: ["candidate-present"] }
    const rejected = node("repair-first", "task-repair-first", relation), repair = node("repair-second", "task-repair-second", relation)
    const rejectedReport = { ...report("passed"), status: "unverified", reasonCode: "repair_target_unresolved", evidenceDigest: null }
    const receipt = { schemaVersion: "agent-harness.v2.task-graph-repair-receipt.v1", graphRootTaskId: "root-1", targetNodeKey: target.key, targetTaskId: target.taskId,
      criterionIds: relation.criterionIds, repairNodeKey: repair.key, repairTaskId: repair.taskId, verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: digest }
    const tasks = [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_failed", result: storedResult("failed") },
      { id: rejected.taskId, status: "failed", role: "scout", failureReason: "task_graph_repair_target_unresolved", result: { structuredResult: structuredResult("passed"), taskGraphVerificationReport: rejectedReport } },
      { id: repair.taskId, status: "completed", role: "scout", failureReason: null, result: { ...storedResult("passed"), taskGraphRepairReceipt: receipt } },
    ]
    const accepted = await checkTaskGraphTerminalVerification(graphClient([target, rejected, repair], tasks), graphLease, "root-1")
    expect(accepted).toMatchObject({ ok: true })
    if (!accepted.ok) return
    const binding = accepted[TASK_GRAPH_FINAL_SUMMARY_BINDING]
    expect(binding?.resolvedRepairTaskIds).toEqual(["task-repair-first", "task-scout"])
    const finalResponse = buildGroundedTaskGraphFinalResponse(binding!)
    expect(finalResponse).toContain("Search results: 1 unique job reported (partial coverage).")
    expect(finalResponse).toContain("Search: 2 failed tasks; valid structured result reported completed. Verified repair evidence covers the affected criteria.")
    expect(finalResponse).not.toContain("Inspect the reported Search task outcome.")
    expect(finalResponse).not.toContain("task-repair-first")
    const unresolved = await checkTaskGraphTerminalVerification(graphClient([target, rejected], tasks.slice(0, 2)), graphLease, "root-1")
    expect(unresolved).toMatchObject({ ok: false })
    if (unresolved.ok) return
    expect(Reflect.get(unresolved, TASK_GRAPH_FINAL_SUMMARY_BINDING)).toBeUndefined()
    expect(unresolved.feedback).toContain("nodeOrdinal=2 status=unverified reasonCode=repair_target_unresolved")
    const rejectedResult = tasks[1]!.result as Record<string, unknown>
    const forged = [{ ...tasks[0] }, { ...tasks[1], result: { ...rejectedResult, taskGraphRepairReceipt: { ...receipt, targetTaskId: "foreign" } } }, tasks[2]!]
    await expect(checkTaskGraphTerminalVerification(graphClient([target, rejected, repair], forged), graphLease, "root-1")).resolves.toMatchObject({ ok: false })
  })

  it("reports omitted criteria explicitly and prioritizes a repair's own reason", async () => {
    const criterionIds = Array.from({ length: 8 }, (_, index) => `criterion-${index}-${"x".repeat(52)}`)
    const multiContract = { ...contract, criteria: criterionIds.map(id => ({ id, check })) }
    const target = { ...node("scout", "task-scout"), verification: multiContract }
    const relation = { graphRootTaskId: "root-1", nodeKey: target.key, taskId: target.taskId, criterionIds }
    const repair = { ...node("repair-first", "task-repair", relation), verification: multiContract }
    const targetReport = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status: "unverified", reasonCode: "canonical_evidence_missing", criteria: criterionIds.map(criterionId => ({ criterionId, status: "unverified", reasonCode: "canonical_evidence_missing" })), evidenceDigest: null, resultDigest: null }
    const repairResult = structuredResult("passed")
    const repairReport = { ...report("passed"), status: "unverified", reasonCode: "repair_target_unresolved", criteria: criterionIds.map(criterionId => ({ criterionId, status: "passed", reasonCode: "criteria_met" })), evidenceDigest: null, resultDigest: taskGraphResultDigest(repairResult) }
    const tasks = [
      { id: target.taskId, status: "failed", role: "scout", failureReason: "task_graph_verification_unverified", result: { taskGraphVerificationReport: targetReport } },
      { id: repair.taskId, status: "failed", role: "scout", failureReason: "task_graph_repair_target_unresolved", result: { structuredResult: repairResult, taskGraphVerificationReport: repairReport } },
    ]
    const decision = await checkTaskGraphTerminalVerification(graphClient([target, repair], tasks), graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false })
    if (decision.ok) return
    expect(decision.feedback).toContain("nodeOrdinal=2 status=unverified reasonCode=repair_target_unresolved")
    expect(decision.feedback).toMatch(/\d+ feedback items omitted; inspect TaskGraph before retrying/)
    expect(decision.feedback.length).toBeLessThanOrEqual(512)

    const writer = gateWriter()
    const gateResult = await assertCompletionAllowed(gateOptions(async () => decision), writer, step,
      new AbortController().signal, () => nowValue, "candidate")
    if (!gateResult || !("feedback" in gateResult)) throw new Error("expected truncated TaskGraph recovery")
    const recovered = applyCompletionRecovery({ system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] }, "step-truncated", gateResult.feedback)
    expect(recovered.system[0]?.content).toContain("at graph revision 1:")
    expect(recovered.system[0]?.content).toContain("nodeOrdinal=1 criterionOrdinal=1")
    expect(decision.feedback.match(/\(\d+ feedback items omitted; inspect TaskGraph before retrying\.\)/g)).toHaveLength(1)
    expect(decision.feedback).toMatch(/\(\d+ feedback items omitted; inspect TaskGraph before retrying\.\)$/)
  })

  it("denies a split typed user finding minimum when verified Analyst lineages overlap", async () => {
    const first = findingAnalystNode("analyst-a", "task-a"), second = findingAnalystNode("analyst-b", "task-b")
    const input = { verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
      requirements: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 2 } }] } }
    const reads: Array<{ sql: string; params?: unknown[] }> = []
    const client = graphClient([first, second], [findingAnalystTask("task-a", "job-overlap"), findingAnalystTask("task-b", "job-overlap")], 4,
      (sql, params) => reads.push({ sql, params }), input)
    const decision = await checkTaskGraphTerminalVerification(client, graphLease, "root-1")
    expect(decision).toMatchObject({ ok: false, blocker: TASK_GRAPH_VERIFICATION_BLOCKER })
    if (decision.ok) return
    expect(decision.feedback).toContain("issue=finding_count_shortfall required=2 observed=1 criterionId=finding-count")
    expect(decision.feedback.length).toBeLessThanOrEqual(512)
    expect(decision.feedback).not.toContain("job-overlap")
    const turnRead = reads.find(read => read.sql.includes('SELECT turn."input"'))
    expect(turnRead?.sql).toContain('turn."rootTaskId" = $4')
    expect(turnRead?.sql).toContain('turn."leaseOwnerId" = $5 AND turn."leaseVersion" = $6')
    expect(turnRead?.params).toEqual(["turn-1", "session-1", "user-1", "root-1", "worker-1", 1])
  })
})
