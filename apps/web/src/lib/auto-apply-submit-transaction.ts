import { Prisma } from "@prisma/client"

import { consumeNewSubmitMaterialProof, type ReviewedSubmitMaterialResult } from "./agent/approval/reviewed-submit-material"
import { relatedSubmitQueueEvents } from "./agent/approval/workbench-submit-enqueue-recovery"
import type { createSubmitIntent } from "./apply-queue-client"
import { AutoApplyError } from "./auto-apply-guards"

type Intent = ReturnType<typeof createSubmitIntent>
type Tx = Prisma.TransactionClient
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

export function exactSubmitTaskWhere(scope: Pick<Intent["payload"], "userId" | "sessionId" | "applicationTaskId" | "fillTurnId" | "jobId">) {
  const { applicationTaskId, userId, sessionId, jobId, fillTurnId } = scope
  return { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId }
}

export async function writeAuthorizedSubmitIntent(tx: Tx, input: {
  intent: Intent; proof: ReviewedSubmitMaterialResult; current: CurrentSubmitTask; expectedJobUrl: string
}): Promise<string> {
  const { intent, proof, current, expectedJobUrl } = input
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId: approvalId, constraintHash, workerTaskId } = intent.payload
  const expiresAt = consumeNewSubmitMaterialProof(tx, proof, intent.payload)
  if (expiresAt === null) throw new SubmitIntentAdmissionError("conflict", SUBMIT_SCOPE_CHANGED)

  const [outbox, event] = await Promise.all([
    tx.agentOutbox.findUnique({ where: { idempotencyKey: intent.idempotencyKey }, select: { id: true } }),
    tx.applicationTaskEvent.findFirst({ where: relatedSubmitQueueEvents(intent), select: { id: true } }),
  ])
  if (outbox || event) throw new SubmitIntentAdmissionError("conflict", SUBMIT_NOT_READY)
  if (expiresAt <= Date.now()) throw new SubmitIntentAdmissionError("expired", SUBMIT_EXPIRED)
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
