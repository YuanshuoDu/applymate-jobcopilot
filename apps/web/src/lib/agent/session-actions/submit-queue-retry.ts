import { isDeepStrictEqual } from "node:util"
import type { Prisma } from "@prisma/client"
import { db } from "@/lib/db"
import { applicationFillTerminalOnlyReceiptKey } from "@jobcopilot/shared"
import {
  OriginalFillCompletionAdmissionError, readCompletedFillAtQueueFailure, readOriginalFillCompletion,
} from "@/lib/auto-apply-submit-transaction"
import { lockAndReadReviewedSubmitMaterial } from "../approval/reviewed-submit-material"
import { acquireSourceMaterialFence } from "../source-material-fence"

export type SubmitQueueRetryAttempt = Readonly<{
  applicationTaskId: string
  userId: string
  sessionId: string
  jobId: string
  fillTurnId: string
  workerTaskId: string | null
}>

type SubmitQueueRetryInput = Omit<SubmitQueueRetryAttempt, "workerTaskId">
type SubmitQueueRetryFailure = Readonly<{ cause: unknown; message: string; approvalId: string; receiptNonce: string }>

const readyAttempt = { status: "waiting_for_authorization", checkpoint: "form_filled" } as const

export async function captureSubmitQueueRetryAttempt(input: SubmitQueueRetryInput): Promise<SubmitQueueRetryAttempt | null> {
  const task = await db.applicationTask.findFirst({
    where: {
      id: input.applicationTaskId, userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
      fillTurnId: input.fillTurnId, fillTurnSessionId: input.sessionId, fillTurnUserId: input.userId, ...readyAttempt,
    },
    select: { workerTaskId: true },
  })
  return task ? { ...input, workerTaskId: task.workerTaskId } : null
}

async function retryStillMatches(tx: Prisma.TransactionClient, attempt: SubmitQueueRetryAttempt,
  failure: SubmitQueueRetryFailure): Promise<boolean> {
  const { userId, sessionId, fillTurnId, applicationTaskId, jobId } = attempt
  const { approvalId, receiptNonce } = failure
  const completion = readCompletedFillAtQueueFailure(failure.cause)
  if (completion) {
    if (completion.userId !== userId || completion.sessionId !== sessionId || completion.fillTurnId !== fillTurnId
      || completion.applicationTaskId !== applicationTaskId || completion.jobId !== jobId || completion.approvalId !== approvalId) return false
    const proof = await lockAndReadReviewedSubmitMaterial(tx, { userId, sessionId, fillTurnId, applicationTaskId, jobId, approvalId, receiptNonce })
    if (proof.mode !== "reviewed" || proof.scopeHash !== completion.constraintHash) return false
    const current = await readOriginalFillCompletion(tx, {
      userId, sessionId, fillTurnId, applicationTaskId, jobId, receiptId: approvalId, constraintHash: proof.scopeHash,
    })
    return current.status === "completed" && isDeepStrictEqual(current.receipt, completion)
  }

  // Hold the guarded wake's source fence through the legacy retry CAS.
  await acquireSourceMaterialFence(tx, [userId])
  const receipt = await tx.agentOutbox.findUnique({
    where: { idempotencyKey: applicationFillTerminalOnlyReceiptKey(fillTurnId) }, select: { id: true },
  })
  return !receipt
}

export async function markSubmitQueueRetry(attempt: SubmitQueueRetryAttempt, failure: SubmitQueueRetryFailure): Promise<void> {
  if (failure.cause instanceof OriginalFillCompletionAdmissionError) return
  await db.$transaction(async tx => {
    if (!await retryStillMatches(tx, attempt, failure)) return
    await tx.applicationTask.updateMany({
      where: {
        id: attempt.applicationTaskId, userId: attempt.userId, sessionId: attempt.sessionId, jobId: attempt.jobId,
        fillTurnId: attempt.fillTurnId, fillTurnSessionId: attempt.sessionId, fillTurnUserId: attempt.userId,
        workerTaskId: attempt.workerTaskId, ...readyAttempt,
      },
      data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: failure.message },
    })
  })
}
