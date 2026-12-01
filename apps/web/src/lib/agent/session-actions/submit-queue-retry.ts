import { db } from "@/lib/db"

export type SubmitQueueRetryAttempt = Readonly<{
  applicationTaskId: string
  userId: string
  sessionId: string
  jobId: string
  fillTurnId: string
  workerTaskId: string | null
}>

type SubmitQueueRetryInput = Omit<SubmitQueueRetryAttempt, "workerTaskId">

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

export async function markSubmitQueueRetry(attempt: SubmitQueueRetryAttempt, error: string): Promise<void> {
  await db.applicationTask.updateMany({
    where: {
      id: attempt.applicationTaskId, userId: attempt.userId, sessionId: attempt.sessionId, jobId: attempt.jobId,
      fillTurnId: attempt.fillTurnId, fillTurnSessionId: attempt.sessionId, fillTurnUserId: attempt.userId,
      workerTaskId: attempt.workerTaskId, ...readyAttempt,
    },
    data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error },
  })
}
