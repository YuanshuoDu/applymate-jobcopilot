import { Prisma } from "@prisma/client"
import { isApprovalHash } from "@jobcopilot/agent-protocol"
import { canonicalJson, parseReviewedApplicationFillSource } from "@jobcopilot/shared"

import { createSubmitIntent, resolveExistingSubmitIntent } from "../../apply-queue-client"
import { AutoApplyError, validateAutoApplyUrl } from "../../auto-apply-guards"
import { evaluateApplicationSubmissionEvidence, type SubmissionEvidenceEventType } from "../application-submission-evidence"
import { waitItemId } from "../broker/item-ids"
import {
  matchesWorkbenchSubmitEnqueueDecision, parseWorkbenchSubmitEnqueueHandoff, sameWorkbenchSubmitEnqueueHandoff,
  workbenchSubmitEnqueueHandoffIdentity, WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC, type WorkbenchSubmitEnqueueHandoff,
} from "./workbench-submit-enqueue-handoff"

type Tx = Prisma.TransactionClient
type Handoff = WorkbenchSubmitEnqueueHandoff
type Outbox = Pick<Prisma.AgentOutboxGetPayload<{}>, "id" | "aggregateId" | "topic" | "idempotencyKey" | "payload" | "publishedAt" | "attemptCount" | "lastError">
type Candidate = Readonly<{ id: string; handoff: Handoff; acknowledged: boolean }>
type Intent = ReturnType<typeof createSubmitIntent>
type Failure = "unavailable" | "conflict" | "expired" | "stopped" | "ineligible" | "retryable"
export type WorkbenchSubmitEnqueueRecoveryResult = Readonly<{ status: Failure | "enqueued" | "acknowledged" }>
const WITNESS: unique symbol = Symbol()
export type LockedWorkbenchSubmitEnqueueWitness = Readonly<{ [WITNESS]: true }>
const witnesses = new WeakMap<LockedWorkbenchSubmitEnqueueWitness, {
  tx: Tx; candidate: Candidate; expiresAt: number; phase: "initial" | "queued" | "submitted"; intent: Intent
}>()
const OUTCOME_EVENTS: SubmissionEvidenceEventType[] = ["submission_queued", "submission_execution_started", "submission_execution_settled", "submission_evidence_recorded"]

export class SubmitEnqueueRecoveryError extends Error {
  constructor(readonly status: Failure) { super("Workbench submit enqueue recovery unavailable") }
}
function refuse(status: Failure): never { throw new SubmitEnqueueRecoveryError(status) }
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : null
}
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }

export async function currentReviewedReceipt(tx: Tx, input: Pick<Handoff, "sessionId" | "fillTurnId" | "applicationTaskId" | "approvalId">, revision: number): Promise<boolean> {
  const { sessionId, fillTurnId, applicationTaskId, approvalId } = input
  const request = await tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, taskId: applicationTaskId,
    type: "approval.requested", actor: "orchestrator", correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested" },
    select: { sequence: true, payload: true } })
  const payload = record(request?.payload)
  if (!request || !payload || payload.approvalId !== approvalId || payload.action !== "submit_application"
    || payload.revision !== revision || !isApprovalHash(payload.scopeHash)) return false
  return !await tx.agentEvent.findFirst({
    where: { sessionId, type: "goal.revision", sequence: { gt: request.sequence } }, select: { id: true },
  })
}

export async function readWorkbenchSubmitEnqueueCandidate(tx: Tx, ownerId: string, candidateId: string, previous?: Candidate): Promise<Candidate> {
  if (!/^application-submit-enqueue-handoff-[a-f0-9]{64}$/.test(candidateId)) refuse("unavailable")
  const rows = await tx.$queryRaw<Outbox[]>(Prisma.sql`SELECT outbox."id", outbox."aggregateId", outbox."topic", outbox."idempotencyKey",
    outbox."payload", outbox."publishedAt", outbox."attemptCount", outbox."lastError"
    FROM "agent_outbox" AS outbox JOIN "agent_sessions" AS session
      ON session."id" = outbox."aggregateId" AND session."userId" = ${ownerId}
    WHERE outbox."id" = ${candidateId} AND outbox."topic" = ${WORKBENCH_SUBMIT_ENQUEUE_HANDOFF_TOPIC}
    ${previous ? Prisma.sql`FOR UPDATE OF outbox` : Prisma.empty}`)
  if (rows.length === 0) refuse("unavailable")
  const row = rows[0], handoff = parseWorkbenchSubmitEnqueueHandoff(row?.payload)
  if (rows.length !== 1 || !handoff || handoff.userId !== ownerId || !row) refuse("conflict")
  const expected = workbenchSubmitEnqueueHandoffIdentity(handoff)
  if (row.id !== candidateId || row.id !== expected.id || row.aggregateId !== expected.aggregateId
    || row.topic !== expected.topic || row.idempotencyKey !== expected.idempotencyKey || row.attemptCount !== 0 || row.lastError !== null
    || (row.publishedAt !== null && !validDate(row.publishedAt))
    || (previous && (!sameWorkbenchSubmitEnqueueHandoff(handoff, previous.handoff)
      || (previous.acknowledged && row.publishedAt === null)))) refuse("conflict")
  return Object.freeze({ id: row.id, handoff, acknowledged: row.publishedAt !== null })
}

/** Rebind the actual immutable decision and its approved Wait to the owned receipt. */
export async function readWorkbenchSubmitDecision(tx: Tx, h: Handoff) {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, scopeHash, decisionEventId } = h
  const itemId = waitItemId("approval", approvalId), toolCallId = "application-submit:" + applicationTaskId
  const [approval, wait, decision, request] = await Promise.all([
    tx.agentApproval.findFirst({ where: { id: approvalId, userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, jobId,
      type: "submit_application", toolCallId, scopeHash }, select: { id: true, userId: true, sessionId: true, turnId: true, taskId: true,
        jobId: true, type: true, toolCallId: true, scopeHash: true, revision: true, status: true, expiresAt: true, decidedAt: true,
        consumedAt: true, title: true, body: true, payload: true, resourceHash: true } }),
    tx.agentItem.findFirst({ where: { id: itemId, sessionId, turnId: fillTurnId, type: "approval_request", status: "completed",
      phase: "commentary", stepId: null, taskId: null, revision: 1, completedAt: { not: null } }, select: { content: true } }),
    tx.agentEvent.findFirst({ where: { id: decisionEventId, sessionId, turnId: fillTurnId, type: "approval.resolved" } }),
    tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, taskId: applicationTaskId, itemId: null, type: "approval.requested",
      actor: "orchestrator", correlationId: approvalId, idempotencyKey: "approval:" + approvalId + ":requested" },
      select: { sequence: true, payload: true } }),
  ])
  const content = record(wait?.content), payload = record(approval?.payload), issued = record(request?.payload), impact = record(content?.impact)
  if (!approval || !decision || decision.id !== decisionEventId || !matchesWorkbenchSubmitEnqueueDecision(decision, { ...h, toolCallId })
    || !request || request.sequence >= decision.sequence || !issued || Object.keys(issued).length !== 4
    || issued.approvalId !== approvalId || issued.action !== "submit_application" || issued.revision !== approval.revision || !isApprovalHash(issued.scopeHash)
    || !Number.isSafeInteger(approval.revision) || approval.revision < 0 || h.approvedTurnRevision !== approval.revision + 2
    || !validDate(approval.expiresAt) || !validDate(approval.decidedAt) || approval.decidedAt >= approval.expiresAt || approval.decidedAt.getTime() > Date.now()
    || !content || Object.keys(content).length !== 13 || content.waitKind !== "approval" || content.approvalId !== approvalId
    || content.toolCallId !== toolCallId || content.action !== "submit_application" || content.decision !== "approved"
    || content.responseAvailable !== true || content.scopeHash !== scopeHash || content.receiptRevision !== approval.revision
    || content.title !== approval.title || content.body !== approval.body || content.expiresAt !== approval.expiresAt.toISOString()
    || content.respondedAt !== approval.decidedAt.toISOString() || impact?.externalSubmission !== true || impact.jobId !== jobId || Object.keys(impact).length !== 2
    || payload?.applicationTaskId !== applicationTaskId || payload.jobId !== jobId || Object.keys(payload).length !== 4
    || typeof payload.resumeId !== "string" || (payload.coverLetterId !== null && typeof payload.coverLetterId !== "string")) refuse("conflict")
  if (approval.expiresAt.getTime() <= Date.now() || approval.status === "expired") refuse("expired")
  if (!["approved", "consumed"].includes(approval.status)) refuse("conflict")
  if (await tx.agentEvent.findFirst({ where: { sessionId, type: "goal.revision", sequence: { gt: request.sequence } }, select: { id: true } })) refuse("ineligible")
  return { ...approval, expiresAt: approval.expiresAt, decidedAt: approval.decidedAt, material: payload }
}

/** Call only after the canonical source, Session, Turn, ApplicationTask, Job and receipt locks. */
export async function lockWorkbenchSubmitEnqueueWitness(tx: Tx, candidate: Candidate, expectedJobUrl: string) {
  const h = candidate.handoff, { userId, sessionId, fillTurnId, applicationTaskId, jobId } = h
  const locked = await readWorkbenchSubmitEnqueueCandidate(tx, userId, candidate.id, candidate)
  const approval = await readWorkbenchSubmitDecision(tx, h)
  const [session, fill, task, job, pause, interrupt, stop] = await Promise.all([
    tx.agentSession.findFirst({ where: { id: sessionId, userId }, select: { status: true } }),
    tx.agentTurn.findFirst({ where: { id: fillTurnId, userId, sessionId, source: "user", executionMode: "canonical_task_graph" },
      select: { status: true, revision: true, rootTaskId: true, input: true } }),
    tx.applicationTask.findFirst({ where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId },
      select: { id: true, userId: true, sessionId: true, jobId: true, fillTurnId: true, fillTurnSessionId: true, fillTurnUserId: true, workerTaskId: true,
        status: true, checkpoint: true, resumeId: true, coverLetterId: true, confirmedAnswers: true, question: true } }),
    tx.job.findFirst({ where: { id: jobId, userId }, select: { status: true, workflowState: true, appliedAt: true, url: true } }),
    tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, type: { in: ["session.pause_requested", "session.resume_requested"] } },
      orderBy: { sequence: "desc" }, select: { type: true } }),
    tx.agentEvent.findFirst({ where: { sessionId, turnId: fillTurnId, type: { in: ["turn.interrupt.requested", "turn.interrupted"] } }, select: { id: true } }),
    tx.applicationTaskEvent.findFirst({ where: { taskId: applicationTaskId, type: "submission_execution_stopped_before_release",
      data: { path: ["fillTurnId"], equals: fillTurnId } }, select: { id: true } }),
  ])
  if (interrupt || stop || pause?.type === "session.pause_requested" || task?.status === "cancelled" || task?.checkpoint === "turn_stopped_before_submit"
    || ["aborted", "archived", "paused", "pausing", "failed", "closed", "cancelled"].includes(session?.status ?? "")
    || ["failed", "interrupted", "cancelled"].includes(fill?.status ?? "")) refuse("stopped")
  if (!task || !fill?.rootTaskId || !session || !job || job.url !== expectedJobUrl || !Number.isSafeInteger(fill.revision) || fill.revision < h.approvedTurnRevision
    || approval.material.resumeId !== task.resumeId || approval.material.coverLetterId !== task.coverLetterId
    || (fill.status === "waiting_for_approval" && fill.revision !== h.approvedTurnRevision)) refuse("ineligible")
  const source = parseReviewedApplicationFillSource(fill.input)
  if (source.kind !== "selected" || source.sourceTurnId === fillTurnId) refuse("ineligible")
  const root = await tx.subAgentTask.findFirst({ where: { id: fill.rootTaskId, sessionId, turnId: fillTurnId, rootTaskId: fill.rootTaskId,
    parentTaskId: null, role: "orchestrator", taskType: "root" }, select: { interruptRequestedAt: true, status: true } })
  if (!root) refuse("conflict")
  if (root.interruptRequestedAt || ["interrupted", "cancelled", "failed"].includes(root.status)) refuse("stopped")

  const submitted = task.status === "submitted" && task.checkpoint === "submission_verified"
  const active = ["waiting_for_approval", "queued", "in_progress"].includes(fill.status) && ["running", "waiting_for_user"].includes(session.status)
  const progress = await tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: OUTCOME_EVENTS.slice(1) },
    data: { path: ["fillTurnId"], equals: fillTurnId } }, take: 4, select: { id: true, type: true, actor: true, data: true } })
  let phase: "initial" | "queued" | "submitted"
  if (submitted) {
    if ((!active && !(fill.status === "completed" && ["running", "waiting_for_user", "completed"].includes(session.status)))
      || approval.status !== "consumed" || !validDate(approval.consumedAt) || approval.consumedAt < approval.decidedAt
      || approval.consumedAt >= approval.expiresAt || job.status !== "applied" || job.workflowState !== "submitted" || !validDate(job.appliedAt)) refuse("conflict")
    const queued = await tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: "submission_queued",
      data: { path: ["fillTurnId"], equals: fillTurnId } }, take: 2, select: { id: true, type: true, actor: true, data: true } })
    const evidence = evaluateApplicationSubmissionEvidence({ task, approvals: [approval],
      events: [...queued, ...progress].map(event => ({ ...event, type: event.type as SubmissionEvidenceEventType })) })
    if (evidence.workerReport !== "submitted" || evidence.localRecord !== "recorded") refuse("conflict")
    phase = "submitted"
  } else {
    if (!active || approval.status !== "approved" || approval.consumedAt !== null || progress.length || !task.resumeId || task.question !== null
      || job.status !== "saved" || job.appliedAt !== null) refuse("ineligible")
    if (task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" && task.workerTaskId === null
      && job.workflowState === "ready_to_apply" && !locked.acknowledged) phase = "initial"
    else if (task.status === "filling" && task.checkpoint === "submission_authorized" && task.workerTaskId && job.workflowState === "queued") phase = "queued"
    else refuse("conflict")
  }
  const intent = createSubmitIntent({ userId, sessionId, fillTurnId, applicationTaskId, jobId, receiptId: h.approvalId, constraintHash: h.scopeHash,
    operation: "submit", applyUrl: validateAutoApplyUrl(expectedJobUrl), personaId: "server-side", resumePath: "" })
  if (phase !== "initial" && task.workerTaskId !== intent.payload.workerTaskId) refuse("conflict")
  Object.freeze(intent.payload.submitPayload); Object.freeze(intent.payload); Object.freeze(intent)
  const witness = Object.freeze({ [WITNESS]: true as const })
  witnesses.set(witness, { tx, candidate: locked, expiresAt: approval.expiresAt.getTime(), phase, intent })
  return { witness, task, phase, intent }
}

export function relatedSubmitQueueEvents(intent: Intent): Prisma.ApplicationTaskEventWhereInput {
  const { applicationTaskId, fillTurnId, receiptId, workerTaskId } = intent.payload
  return { taskId: applicationTaskId, type: "submission_queued", OR: [
    { data: { path: ["fillTurnId"], equals: fillTurnId } }, { data: { path: ["receiptId"], equals: receiptId } },
    { data: { path: ["workerTaskId"], equals: workerTaskId } },
  ] }
}

export function getLockedWorkbenchSubmitEnqueueWitness(tx: Tx, witness: LockedWorkbenchSubmitEnqueueWitness) {
  const proof = witnesses.get(witness)
  return proof?.tx === tx ? { handoff: proof.candidate.handoff, phase: proof.phase } : null
}

export async function acknowledgeWorkbenchSubmitEnqueueHandoff(tx: Tx, witness: LockedWorkbenchSubmitEnqueueWitness): Promise<void> {
  const proof = witnesses.get(witness)
  if (!proof || proof.tx !== tx) refuse("conflict")
  if (proof.expiresAt <= Date.now()) refuse("expired")
  witnesses.delete(witness)
  const { intent } = proof, h = proof.candidate.handoff
  const [task, outbox, events] = await Promise.all([
    tx.applicationTask.findFirst({ where: { id: h.applicationTaskId, userId: h.userId, sessionId: h.sessionId, jobId: h.jobId,
      fillTurnId: h.fillTurnId, fillTurnSessionId: h.sessionId, fillTurnUserId: h.userId, workerTaskId: intent.payload.workerTaskId,
      status: proof.phase === "submitted" ? "submitted" : "filling",
      checkpoint: proof.phase === "submitted" ? "submission_verified" : "submission_authorized" }, select: { id: true } }),
    tx.agentOutbox.findUnique({ where: { idempotencyKey: intent.idempotencyKey } }),
    tx.applicationTaskEvent.findMany({ where: relatedSubmitQueueEvents(intent), take: 2, select: { actor: true } }),
  ])
  if (task?.id !== h.applicationTaskId || !outbox || outbox.lastError !== null || canonicalJson(outbox.payload) !== canonicalJson(intent.payload)
    || events.length !== 1 || events[0]?.actor !== "user") refuse("conflict")
  try { await resolveExistingSubmitIntent(tx, intent) }
  catch (error) { if (error instanceof AutoApplyError) refuse("conflict"); throw error }
  if (proof.expiresAt <= Date.now()) refuse("expired")
  if (proof.candidate.acknowledged) return
  const key = workbenchSubmitEnqueueHandoffIdentity(h)
  const changed = await tx.$executeRaw(Prisma.sql`UPDATE "agent_outbox" SET "publishedAt" = clock_timestamp()
    WHERE "id" = ${key.id} AND "topic" = ${key.topic} AND "aggregateId" = ${key.aggregateId} AND "idempotencyKey" = ${key.idempotencyKey}
      AND "publishedAt" IS NULL AND "attemptCount" = 0 AND "lastError" IS NULL AND "payload" = ${JSON.stringify(h)}::jsonb
      AND EXISTS (SELECT 1 FROM "agent_approvals" WHERE "id" = ${h.approvalId} AND "userId" = ${h.userId} AND "sessionId" = ${h.sessionId}
        AND "scopeHash" = ${h.scopeHash} AND "expiresAt" > clock_timestamp())`)
  if (changed !== 1) refuse(proof.expiresAt <= Date.now() ? "expired" : "conflict")
}
