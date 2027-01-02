import { isDeepStrictEqual } from "node:util"
import type pg from "pg"
import { createPgApprovalStore } from "./approval/pg-store.js"
import { readApprovedFillSettledTerminalProof, type ApprovedFillSettledApprovalInspector, type ApprovedFillSettledTerminalProof } from "./turns/approved-fill-settled-terminal-proof.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import { executionOwnerFence } from "./execution-owner.js"
import { finalizeTurn, serializeFinalResponse, taskGraphFinalSummaryCopiesMatch } from "./finalizer.js"
import { sessionTerminalAdmissionKindFor } from "./session-gate.js"
import type { RootTaskStore } from "./subagents/root-task-store.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { buildGroundedTaskGraphFinalResponse } from "./subagents/task-graph-final-response.js"
import { formatTaskGraphFinalSummary } from "./subagents/task-graph-final-summary-format.js"
import { buildTaskGraphFinalSourceManifest } from "./subagents/task-graph-final-source-manifest.js"
import { approvedFillResumeTerminalStepId, createApprovedFillResumeTerminalStepDescriptor } from "./turns/approved-fill-resume-terminal-step.js"
import { getApprovedFillTerminalClaim } from "./turns/approved-fill-terminal-claim.js"
import type { TurnLease } from "./turns/lease.js"
import { turnEngineTenantTransaction } from "./turns/turn-engine-owner-sql.js"
import { commitTurnTerminal, type TurnEngineTerminalGuard } from "./turns/turn-engine-terminal-commit.js"
import { toRepositoryJson, type AtomicTurnCompletionInput, type AtomicTurnCompletionResult } from "./turns/turn-engine-types.js"
import { verifyCandidateFinal } from "./verifier.js"

type Input = Readonly<{ pool: Pick<pg.Pool, "connect">; lease: TurnLease; state: CanonicalTurnState; proof: ApprovedFillSettledTerminalProof;
  rootTasks: Pick<RootTaskStore, "checkCompletion">; signal: AbortSignal; now: () => Date }>
type TerminalStep = Readonly<{ id: string; ordinal: number; inputThroughSequence: bigint }>
type PreparedTerminal = Readonly<{ step: TerminalStep; commit(): Promise<AtomicTurnCompletionResult> }>
const DENIED = { ok: false as const, blocker: "approved_application_fill_settled_unverified", feedback: "The completed application submission is no longer verified." }

/** Prepare a deterministic response for an already settled submission; this function never dispatches it. */
export async function prepareCanonicalApprovedApplicationSubmitSettledResume(input: Input): Promise<PreparedTerminal> {
  const { pool, lease, state, proof, signal, now } = input
  const { rootTaskId } = proof
  const claim = getApprovedFillTerminalClaim(lease)
  if (!claim || claim !== proof || !sameProof(claim, proof) || !validScope(lease, state, proof, rootTaskId)) throw new Error("approved_application_fill_settled_scope_invalid")
  const checkCompletion = input.rootTasks.checkCompletion
  if (!checkCompletion || signal.aborted) throw new Error("approved_application_fill_settled_unavailable")
  const resume = state.resume
  if (!resume || !Number.isSafeInteger(resume.nextOrdinal) || resume.nextOrdinal < 1
    || !Number.isSafeInteger(resume.stepCount + 1) || resume.stepCount < 1 || !Number.isSafeInteger(resume.toolCallCount) || resume.toolCallCount < 0) {
    throw new Error("approved_application_fill_settled_count_invalid")
  }
  const approvals = createPgApprovalStore(pool as pg.Pool, { userId: lease.userId })
  const current = await revalidate(pool, lease, rootTaskId, proof, approvals, now())
  if (!current) throw new Error("approved_application_fill_settled_not_admitted")
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
  if (owner.kind !== "turn" || owner.rootTaskId !== rootTaskId) throw new Error("approved_application_fill_settled_owner_invalid")
  const graphScope = { lease, rootTaskId, taskGraphVerification: true, nativeVerificationPassed: false, requireTaskGraph: true }
  const graph = await checkCompletion({ ...graphScope, now: now() })
  const binding = graph.ok ? graph[TASK_GRAPH_FINAL_SUMMARY_BINDING] : undefined
  if (!binding || !matchesFillGraph(binding, proof)) throw new Error("approved_application_fill_settled_graph_unverified")
  const step = Object.freeze({ id: approvedFillResumeTerminalStepId(lease, resume.nextOrdinal), ordinal: resume.nextOrdinal,
    inputThroughSequence: resume.inputThroughSequence })
  const finalItemId = `turn:${lease.turnId}:item:final:${step.id}`
  const message = buildGroundedTaskGraphFinalResponse(binding, "settled_submission_verified")
  const evidenceRef = "approved-application-submit-settled"
  const verification = verifyCandidateFinal({ goal: state.goal, candidate: { text: message, finishReason: "stop", evidenceRefs: [evidenceRef] },
    evidence: [{ id: evidenceRef, status: "verified" }] })
  if (!verification.ok) throw new Error("approved_application_fill_settled_verification_failed")
  const stepCount = resume.stepCount + 1, toolCallCount = resume.toolCallCount, usage = resume.usage
  const descriptor = createApprovedFillResumeTerminalStepDescriptor({ proof, approvals, lease, rootTaskId, ordinal: step.ordinal,
    inputThroughSequence: step.inputThroughSequence, modelProfileSnapshot: state.modelProfileSnapshot, stepCount, toolCallCount })
  const final = finalizeTurn({ goal: state.goal, verification, terminalReason: "goal_satisfied", response: message,
    summaryOverride: formatTaskGraphFinalSummary(binding.summary), usage, stepCount, toolCallCount })
  const response = serializeFinalResponse(final), manifest = buildTaskGraphFinalSourceManifest(binding, finalItemId)
  const terminal: AtomicTurnCompletionInput = { stepId: step.id, finalItemId, stepCount, toolCallCount, usage,
    finalContent: toRepositoryJson({ text: message, final: toRepositoryJson(final), ...(manifest ? { taskGraphSources: manifest } : {}) }),
    [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }
  const guard: TurnEngineTerminalGuard = async (client, candidate, admission) => {
    if (signal.aborted || !admission || candidate.owner.userId !== owner.userId || candidate.owner.sessionId !== owner.sessionId
      || candidate.owner.turnId !== owner.turnId || candidate.owner.taskId !== rootTaskId || candidate.owner.rootTaskId !== rootTaskId
      || candidate.owner.ownerId !== lease.ownerId || candidate.owner.leaseVersion !== lease.leaseVersion || candidate.stepId !== step.id
      || candidate.finalItemId !== finalItemId || candidate.response !== response || candidate.stepCount !== stepCount || candidate.toolCallCount !== toolCallCount
      || await sessionTerminalAdmissionKindFor(admission, client, owner) !== "approved_fill") return DENIED
    const latest = await readApprovedFillSettledTerminalProof(client as unknown as pg.PoolClient, { lease, rootTaskId, applicationTaskId: proof.applicationTaskId,
      approvalId: proof.approvalId, approvals })
    if (!latest || !sameProof(proof, latest)) return DENIED
    const checked = await checkCompletion({ ...graphScope, now: now(), client, terminalAdmission: admission })
    const latestBinding = checked.ok ? checked[TASK_GRAPH_FINAL_SUMMARY_BINDING] : undefined
    return !signal.aborted && latestBinding && matchesFillGraph(latestBinding, latest)
      && taskGraphFinalSummaryCopiesMatch(candidate[TASK_GRAPH_FINAL_SUMMARY_BINDING], latestBinding,
        candidate.finalContent, candidate.response, candidate.finalItemId, "settled_submission_verified") ? { ok: true } : DENIED
  }
  return Object.freeze({ step, async commit() {
    if (signal.aborted) throw new Error("approved_application_fill_settled_interrupted")
    return commitTurnTerminal(pool as pg.Pool, { ...terminal, owner, response, now: now() }, guard, { approvedFillResumeStep: descriptor })
  } })
}

async function revalidate(pool: Input["pool"], lease: TurnLease, rootTaskId: string, proof: ApprovedFillSettledTerminalProof,
  approvals: ApprovedFillSettledApprovalInspector, checkedAt: Date): Promise<ApprovedFillSettledTerminalProof | null> {
  return turnEngineTenantTransaction(pool as pg.Pool, lease.userId, async client => {
    const row = await client.query<{ id: string }>(`SELECT turn."id" FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4 AND turn."status"='in_progress'
        AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseExpiresAt">$7
        AND session."status" IN ('running','waiting_for_user','completed') LIMIT 2`,
    [lease.turnId, lease.sessionId, lease.userId, rootTaskId, lease.ownerId, lease.leaseVersion, checkedAt])
    if (row.rows.length !== 1 || row.rows[0]?.id !== lease.turnId) return null
    const latest = await readApprovedFillSettledTerminalProof(client as unknown as pg.PoolClient, { lease, rootTaskId, applicationTaskId: proof.applicationTaskId,
      approvalId: proof.approvalId, approvals })
    return latest && sameProof(proof, latest) ? latest : null
  })
}

function validScope(lease: TurnLease, state: CanonicalTurnState, proof: ApprovedFillSettledTerminalProof, rootTaskId: string): boolean {
  return state.rootTaskId === rootTaskId && state.scope.userId === lease.userId && state.source === "user" && state.automationRunMode === undefined
    && proof.userId === lease.userId && proof.sessionId === lease.sessionId && proof.fillTurnId === lease.turnId
    && proof.rootTaskId === rootTaskId && proof.turnOwnerId === lease.ownerId && proof.turnLeaseVersion === lease.leaseVersion
}
function sameProof(left: ApprovedFillSettledTerminalProof, right: ApprovedFillSettledTerminalProof): boolean {
  return isDeepStrictEqual(left, right)
}
function matchesFillGraph(binding: TaskGraphFinalSummaryBinding, proof: ApprovedFillSettledTerminalProof): boolean {
  const member = binding.members?.[0]
  return binding.rootTaskId === proof.rootTaskId && Number.isSafeInteger(binding.graphRevision) && binding.graphRevision > 0
    && binding.members?.length === 1 && member?.taskId === proof.fillerTaskId && member.templateId === "application_filler"
    && member.role === "application_filler" && member.taskType === "application_fill_for_review" && member.taskStatus === "completed"
}
