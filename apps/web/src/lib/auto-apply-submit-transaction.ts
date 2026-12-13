import { Prisma } from "@prisma/client"
import {
  applicationFillTerminalOnlyReceiptKey, parseApplicationFillTerminalOnlyReceiptRow, type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"

import { consumeNewSubmitMaterialProof, type ReviewedSubmitMaterialResult } from "./agent/approval/reviewed-submit-material"
import { relatedSubmitQueueEvents } from "./agent/approval/workbench-submit-enqueue-recovery"
import type { createSubmitIntent } from "./apply-queue-client"
import { AutoApplyError } from "./auto-apply-guards"

type Intent = ReturnType<typeof createSubmitIntent>
type Tx = Prisma.TransactionClient
type FillCompletionScope = Pick<Intent["payload"], "userId" | "sessionId" | "fillTurnId" | "applicationTaskId" | "jobId" | "receiptId" | "constraintHash">
export type CurrentSubmitTask = {
  status: string; checkpoint: string | null; workerTaskId: string | null
  resumeId: string | null; coverLetterId: string | null; confirmedAnswers: Prisma.JsonValue; question: Prisma.JsonValue
}
export const SUBMIT_SCOPE_CHANGED = "The approved submission receipt changed or its material proof is unavailable."
export const SUBMIT_EXPIRED = "The approval expired before its submit intent was committed."
export const SUBMIT_NOT_READY = "This application is no longer ready for the approved submission step."

export class SubmitIntentAdmissionError extends AutoApplyError {
  constructor(readonly reason: "conflict" | "expired", message: string) { super(message) }
}

export class OriginalFillCompletionAdmissionError extends SubmitIntentAdmissionError {}

const completedFillQueueFailures = new WeakMap<object, ApplicationFillTerminalOnlyReceipt>()

export function newSubmitQueueWriteError(completion: ApplicationFillTerminalOnlyReceipt | undefined): AutoApplyError {
  const error = new AutoApplyError("Application submission is temporarily unavailable.")
  if (completion) completedFillQueueFailures.set(error, completion)
  return error
}

export function readCompletedFillAtQueueFailure(error: unknown): ApplicationFillTerminalOnlyReceipt | undefined {
  return error !== null && typeof error === "object" ? completedFillQueueFailures.get(error) : undefined
}

export function exactSubmitTaskWhere(scope: Pick<Intent["payload"], "userId" | "sessionId" | "applicationTaskId" | "fillTurnId" | "jobId">) {
  const { applicationTaskId, userId, sessionId, jobId, fillTurnId } = scope
  return { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId }
}

/** Call under the existing owner source and entity locks. */
export async function readOriginalFillCompletion(tx: Tx, scope: FillCompletionScope) {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId, receiptId, constraintHash } = scope
  const row = await tx.agentOutbox.findUnique({
    where: { idempotencyKey: applicationFillTerminalOnlyReceiptKey(fillTurnId) },
    select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
      publishedAt: true, attemptCount: true, lastError: true },
  })
  if (!row) return { status: "absent" } as const
  const { publishedAt, attemptCount, lastError, ...projection } = row
  const receipt = parseApplicationFillTerminalOnlyReceiptRow(projection)
  if (!receipt || receipt.userId !== userId || receipt.sessionId !== sessionId || receipt.fillTurnId !== fillTurnId
    || receipt.applicationTaskId !== applicationTaskId || receipt.jobId !== jobId
    || receipt.approvalId !== receiptId || receipt.constraintHash !== constraintHash) {
    return { status: "scope_changed" } as const
  }
  // Only the canonical terminal transaction can acknowledge the private receipt.
  if (!(publishedAt instanceof Date) || !Number.isFinite(publishedAt.getTime()) || attemptCount !== 1 || lastError !== null) {
    return { status: "not_ready" } as const
  }
  const turn = await tx.agentTurn.findFirst({
    where: { id: fillTurnId, sessionId, userId, rootTaskId: receipt.rootTaskId, status: "completed" }, select: { id: true },
  })
  return turn?.id === fillTurnId ? { status: "completed", receipt } as const : { status: "not_ready" } as const
}

export async function writeAuthorizedSubmitIntent(tx: Tx, input: {
  intent: Intent; proof: ReviewedSubmitMaterialResult; current: CurrentSubmitTask; expectedJobUrl: string
  beforeCompletedFillWrite?: (completion: ApplicationFillTerminalOnlyReceipt) => void
}): Promise<string> {
  const { intent, proof, current, expectedJobUrl } = input
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId: approvalId, constraintHash, workerTaskId } = intent.payload
  const expiresAt = consumeNewSubmitMaterialProof(tx, proof, intent.payload)
  if (expiresAt === null) throw new SubmitIntentAdmissionError("conflict", SUBMIT_SCOPE_CHANGED)
  const completion = await readOriginalFillCompletion(tx, intent.payload)
  if (completion.status === "scope_changed") throw new OriginalFillCompletionAdmissionError("conflict", SUBMIT_SCOPE_CHANGED)
  if (completion.status === "not_ready") throw new OriginalFillCompletionAdmissionError("conflict", SUBMIT_NOT_READY)

  const [outbox, event] = await Promise.all([
    tx.agentOutbox.findUnique({ where: { idempotencyKey: intent.idempotencyKey }, select: { id: true } }),
    tx.applicationTaskEvent.findFirst({ where: relatedSubmitQueueEvents(intent), select: { id: true } }),
  ])
  if (outbox || event) throw new SubmitIntentAdmissionError("conflict", SUBMIT_NOT_READY)
  if (expiresAt <= Date.now()) throw new SubmitIntentAdmissionError("expired", SUBMIT_EXPIRED)
  if (completion.status === "completed") input.beforeCompletedFillWrite?.(completion.receipt)
  const claim = await tx.applicationTask.updateMany({
    where: { ...exactSubmitTaskWhere(intent.payload), workerTaskId: current.workerTaskId, status: "waiting_for_authorization", checkpoint: current.checkpoint,
      resumeId: current.resumeId, coverLetterId: current.coverLetterId,
      confirmedAnswers: { equals: current.confirmedAnswers === null ? Prisma.DbNull : current.confirmedAnswers as Prisma.InputJsonValue },
      question: { equals: Prisma.DbNull } },
    data: { status: "filling", checkpoint: "submission_authorized", question: Prisma.DbNull, workerTaskId, startedAt: new Date() },
  })
  if (claim.count !== 1) throw new SubmitIntentAdmissionError("conflict", SUBMIT_NOT_READY)
  const job = await tx.job.updateMany({
    where: { id: jobId, userId, url: expectedJobUrl, status: "saved", workflowState: "ready_to_apply", appliedAt: null },
    data: { workflowState: "queued", analysisNote: "[Approved submission] Applying in the background after explicit user authorization." },
  })
  if (job.count !== 1) throw new SubmitIntentAdmissionError("conflict", SUBMIT_NOT_READY)
  await tx.applicationTaskEvent.create({ data: {
    taskId: applicationTaskId, type: "submission_queued", actor: "user", body: "User approved this job for background submission.",
    data: { applicationTaskId, userId, jobId, sessionId, fillTurnId, approvalId, receiptId: approvalId, constraintHash, workerTaskId },
  } })
  await tx.agentOutbox.create({ data: { ...intent, payload: intent.payload as unknown as Prisma.InputJsonObject } })
  await tx.activity.create({ data: { userId, jobId, type: "agent_action",
    text: "Agent queued this application after explicit per-job user authorization.", color: "#7C3AED" } })
  return workerTaskId
}
