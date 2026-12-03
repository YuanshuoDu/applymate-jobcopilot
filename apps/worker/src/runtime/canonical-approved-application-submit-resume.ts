import type { Pool, PoolClient } from "pg"
import { parseReviewedApplicationFillSource } from "@jobcopilot/shared"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import {
  readCanonicalApprovedApplicationSubmitResumeProof,
  sameCanonicalApprovedApplicationSubmitResumeProof,
  type CanonicalApprovedApplicationSubmitResumeProof,
} from "./canonical-approved-application-submit-resume-proof.js"
import { executionOwnerFence } from "./execution-owner.js"
import { finalizeTurn, serializeFinalResponse, taskGraphFinalSummaryCopiesMatch } from "./finalizer.js"
import { sessionTerminalAdmissionKindFor } from "./session-gate.js"
import type { RootTaskStore } from "./subagents/root-task-store.js"
import { buildGroundedTaskGraphFinalResponse } from "./subagents/task-graph-final-response.js"
import { TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "./subagents/task-graph-final-summary-binding.js"
import { formatTaskGraphFinalSummary } from "./subagents/task-graph-final-summary-format.js"
import { buildTaskGraphFinalSourceManifest } from "./subagents/task-graph-final-source-manifest.js"
import { approvedFillResumeTerminalStepId, createApprovedFillResumeTerminalStepDescriptor } from "./turns/approved-fill-resume-terminal-step.js"
import { getApplicationFillTerminalOnlyClaim, getApprovedFillTerminalClaim } from "./turns/approved-fill-terminal-claim.js"
import type { TurnLease } from "./turns/lease.js"
import { turnEngineTenantTransaction } from "./turns/turn-engine-owner-sql.js"
import { commitTurnTerminal, type TurnEngineTerminalGuard } from "./turns/turn-engine-terminal-commit.js"
import { toRepositoryJson, type AtomicTurnCompletionInput, type AtomicTurnCompletionResult } from "./turns/turn-engine-types.js"
import { verifyCandidateFinal } from "./verifier.js"
import { acknowledgeApplicationFillTerminalOnlyReceipt, revalidateApplicationFillTerminalOnlyClaim } from "./wakeup/application-fill-terminal-only-receipt.js"

type Input = Readonly<{
  pool: Pick<Pool, "connect">
  lease: TurnLease
  state: CanonicalTurnState
  proof: CanonicalApprovedApplicationSubmitResumeProof
  rootTasks: Pick<RootTaskStore, "checkCompletion">
  signal: AbortSignal
  now: () => Date
}>
type TerminalStep = Readonly<{ id: string; ordinal: number; inputThroughSequence: bigint }>
type PreparedTerminal = Readonly<{
  step: TerminalStep
  commit(): Promise<AtomicTurnCompletionResult>
}>

const DENIED = {
  ok: false as const,
  blocker: "approved_application_fill_resume_unverified",
  feedback: "The completed application fill is no longer verified.",
}

/** Prepares the grounded Fill receipt. A completion-only claim binds its Step to the terminal transaction. */
export async function prepareApprovedApplicationFillTerminal(input: Input): Promise<PreparedTerminal> {
  const { pool, lease, state, proof, signal, now } = input
  const { rootTaskId } = proof
  const claim = getApprovedFillTerminalClaim(lease)
  const terminalOnly = claim ? getApplicationFillTerminalOnlyClaim(lease) : undefined
  if (claim && claim !== proof) throw new Error("approved_application_fill_resume_claim_mismatch")
  const { checkCompletion } = input.rootTasks
  if (!checkCompletion || state.rootTaskId !== rootTaskId || state.scope.userId !== lease.userId || state.source !== "user"
    || state.automationRunMode !== undefined || proof.userId !== lease.userId || proof.sessionId !== lease.sessionId
    || proof.turnId !== lease.turnId || proof.turnOwnerId !== lease.ownerId || proof.turnLeaseVersion !== lease.leaseVersion) {
    throw new Error("approved_application_fill_resume_scope_invalid")
  }
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
  if (owner.kind !== "turn" || owner.rootTaskId !== rootTaskId) throw new Error("approved_application_fill_resume_owner_invalid")
  const resume = state.resume
  if (!resume || !Number.isSafeInteger(resume.nextOrdinal) || resume.nextOrdinal < 1
    || !Number.isSafeInteger(resume.stepCount + 1) || resume.stepCount < 1
    || !Number.isSafeInteger(resume.toolCallCount) || resume.toolCallCount < 0) {
    throw new Error("approved_application_fill_resume_count_invalid")
  }
  if (signal.aborted) throw new Error("approved_application_fill_resume_interrupted")
  const sessionStatus = claim ? `session."status" IN ('running','waiting_for_user')` : `session."status"='running'`
  const current = await turnEngineTenantTransaction(pool, lease.userId, async client => {
    const turn = await client.query<{ input: unknown }>(`SELECT turn."input" FROM "agent_turns" AS turn
      JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
      WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND turn."rootTaskId"=$4
        AND turn."status"='in_progress' AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseExpiresAt">$7
        AND ${sessionStatus} LIMIT 2`,
    [lease.turnId, lease.sessionId, lease.userId, rootTaskId, lease.ownerId, lease.leaseVersion, now()])
    if (turn.rows.length !== 1) return null
    const selector = parseReviewedApplicationFillSource(turn.rows[0]!.input)
    if (selector.kind === "invalid") return null
    const latest = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease, rootTaskId, now: now() })
    return latest && (!terminalOnly || latest.state === "form_filled") && sameCanonicalApprovedApplicationSubmitResumeProof(proof, latest)
      ? { proof: latest, reviewed: selector.kind === "selected" } : null
  })
  if (!current) throw new Error("approved_application_fill_resume_not_admitted")

  const graphScope = { lease, rootTaskId, taskGraphVerification: true, nativeVerificationPassed: false, requireTaskGraph: true }
  const graph = await checkCompletion({ ...graphScope, now: now() })
  const binding = graph.ok ? graph[TASK_GRAPH_FINAL_SUMMARY_BINDING] : undefined
  if (!binding || !matchesFillGraph(binding, current.proof)) throw new Error("approved_application_fill_resume_graph_unverified")
  const step = Object.freeze({ id: approvedFillResumeTerminalStepId(lease, resume.nextOrdinal),
    ordinal: resume.nextOrdinal, inputThroughSequence: resume.inputThroughSequence })
  const finalItemId = `turn:${lease.turnId}:item:final:${step.id}`
  const message = buildGroundedTaskGraphFinalResponse(binding)
  const evidenceRef = "approved-application-fill-completed"
  const verification = verifyCandidateFinal({ goal: state.goal, candidate: { text: message, finishReason: "stop", evidenceRefs: [evidenceRef] },
    evidence: [{ id: evidenceRef, status: "verified" }] })
  if (!verification.ok) throw new Error("approved_application_fill_resume_verification_failed")
  const stepCount = resume.stepCount + 1, toolCallCount = resume.toolCallCount, usage = resume.usage
  const descriptor = claim && createApprovedFillResumeTerminalStepDescriptor({ proof: claim, lease, rootTaskId,
    ordinal: step.ordinal, inputThroughSequence: step.inputThroughSequence, modelProfileSnapshot: state.modelProfileSnapshot, stepCount, toolCallCount })
  const final = finalizeTurn({ goal: state.goal, verification, terminalReason: "goal_satisfied", response: message,
    summaryOverride: formatTaskGraphFinalSummary(binding.summary), usage, stepCount, toolCallCount })
  const response = serializeFinalResponse(final)
  const manifest = buildTaskGraphFinalSourceManifest(binding, finalItemId)
  const terminal: AtomicTurnCompletionInput = { stepId: step.id, finalItemId, stepCount, toolCallCount, usage,
    finalContent: toRepositoryJson({ text: message, final: toRepositoryJson(final), ...(manifest ? { taskGraphSources: manifest } : {}) }),
    [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }

  const guard: TurnEngineTerminalGuard = async (client, candidate, admission) => {
    if (signal.aborted || !admission
      || candidate.owner.userId !== owner.userId || candidate.owner.sessionId !== owner.sessionId || candidate.owner.turnId !== owner.turnId
      || candidate.owner.taskId !== rootTaskId || candidate.owner.rootTaskId !== rootTaskId || candidate.owner.ownerId !== lease.ownerId
      || candidate.owner.leaseVersion !== lease.leaseVersion || candidate.stepId !== step.id || candidate.finalItemId !== finalItemId
      || candidate.response !== response || candidate.stepCount !== stepCount || candidate.toolCallCount !== toolCallCount) return DENIED
    if (await sessionTerminalAdmissionKindFor(admission, client, owner) !== (descriptor ? "approved_fill" : "work")) return DENIED
    const latest = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease, rootTaskId, now: now() })
    if (!latest || !sameCanonicalApprovedApplicationSubmitResumeProof(current.proof, latest)
      || (terminalOnly && !await revalidateApplicationFillTerminalOnlyClaim(client, lease, terminalOnly, latest))
      || (!descriptor && !await hasCompletedTerminalStep(client, lease, rootTaskId, step))) return DENIED
    const graph = await checkCompletion({ ...graphScope, now: now(), client, terminalAdmission: admission })
    const latestBinding = graph.ok ? graph[TASK_GRAPH_FINAL_SUMMARY_BINDING] : undefined
    if (signal.aborted || !latestBinding || !matchesFillGraph(latestBinding, latest)
      || !taskGraphFinalSummaryCopiesMatch(candidate[TASK_GRAPH_FINAL_SUMMARY_BINDING], latestBinding,
        candidate.finalContent, candidate.response, candidate.finalItemId)) return DENIED
    return !terminalOnly || await acknowledgeApplicationFillTerminalOnlyReceipt(client, terminalOnly.receipt, lease,
      terminalOnly.dispatchGeneration, latest.turnRevision) ? { ok: true } : DENIED
  }
  return Object.freeze({
    step,
    async commit() {
      if (signal.aborted) throw new Error("approved_application_fill_resume_interrupted")
      return commitTurnTerminal(pool, { ...terminal, owner, response, now: now() }, guard,
        descriptor ? { approvedFillResumeStep: descriptor } : current.reviewed ? { reviewedFillSourceFence: true } : undefined)
    },
  })
}

function matchesFillGraph(binding: TaskGraphFinalSummaryBinding, proof: CanonicalApprovedApplicationSubmitResumeProof): boolean {
  const { members } = binding
  const member = members?.[0]
  return binding.rootTaskId === proof.rootTaskId && binding.graphRevision === proof.graphRevision
    && members?.length === 1 && member?.taskId === proof.fillerTaskId && member.templateId === "application_filler"
    && member.role === "application_filler" && member.taskType === "application_fill_for_review" && member.taskStatus === "completed"
}

async function hasCompletedTerminalStep(client: Pick<PoolClient, "query">, lease: TurnLease, rootTaskId: string, step: TerminalStep): Promise<boolean> {
  const result = await client.query<{ id: string }>(`SELECT step."id" FROM "agent_steps" AS step
    JOIN "agent_events" AS completed ON completed."sessionId"=step."sessionId" AND completed."turnId"=step."turnId"
      AND completed."taskId"=step."taskId" AND completed."type"='step.completed' AND completed."actor"='orchestrator'
      AND completed."correlationId"=step."id" AND completed."idempotencyKey"=$7
      AND completed."payload"->>'stepId'=step."id" AND completed."payload"->>'status'='completed'
      AND completed."payload"->>'taskId'=step."taskId"
    WHERE step."id"=$1 AND step."sessionId"=$2 AND step."turnId"=$3 AND step."taskId"=$4 AND step."ordinal"=$5
      AND step."inputThroughSequence"=$6 AND step."attempt"=1 AND step."status"='completed' AND step."completedAt" IS NOT NULL
      AND step."finishReason"='stop' AND step."errorCode" IS NULL AND step."consumedInputIds"='[]'::jsonb
      AND step."inputTokens"=0 AND step."outputTokens"=0 AND step."estimatedCostUsd"=0 LIMIT 2`,
  [step.id, lease.sessionId, lease.turnId, rootTaskId, step.ordinal, step.inputThroughSequence.toString(),
    `turn:${lease.turnId}:event:step-completed:${step.id}`])
  return result.rows.length === 1 && result.rows[0]?.id === step.id
}
