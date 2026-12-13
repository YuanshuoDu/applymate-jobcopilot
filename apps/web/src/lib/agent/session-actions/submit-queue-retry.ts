import type { PrismaClient } from "@prisma/client"

type Identity = { userId: string; sessionId: string; applicationTaskId: string; jobId: string; fillTurnId: string; approvalId: string }
type Snapshot = Identity & { workerTaskId: string | null; checkpoint: "form_filled" | "queue_retry"; updatedAt: Date }

function scope(input: Identity) {
  return {
    id: input.applicationTaskId, userId: input.userId, sessionId: input.sessionId, jobId: input.jobId,
    fillTurnId: input.fillTurnId, fillTurnUserId: input.userId, fillTurnSessionId: input.sessionId,
    status: "waiting_for_authorization",
    fillTurn: { is: { id: input.fillTurnId, userId: input.userId, sessionId: input.sessionId, approvals: { some: {
      id: input.approvalId, userId: input.userId, sessionId: input.sessionId, turnId: input.fillTurnId,
      taskId: input.applicationTaskId, jobId: input.jobId, type: "submit_application", status: "approved", consumedAt: null,
    } } } },
  }
}

/** A missing or unreadable snapshot never grants a later failure write. */
export async function readSubmitQueueRetrySnapshot(db: PrismaClient, input: Identity): Promise<Snapshot | null> {
  const task = await db.applicationTask.findFirst({
    where: { ...scope(input), checkpoint: { in: ["form_filled", "queue_retry"] } },
    select: { workerTaskId: true, checkpoint: true, updatedAt: true },
  })
  if (!task || (task.checkpoint !== "form_filled" && task.checkpoint !== "queue_retry")) return null
  return { ...input, checkpoint: task.checkpoint, workerTaskId: task.workerTaskId, updatedAt: task.updatedAt }
}

export async function markSubmitQueueRetry(db: PrismaClient, snapshot: Snapshot | null, message: string): Promise<void> {
  if (!snapshot) return
  await db.applicationTask.updateMany({
    where: { ...scope(snapshot), checkpoint: snapshot.checkpoint, workerTaskId: snapshot.workerTaskId, updatedAt: snapshot.updatedAt },
    data: { status: "waiting_for_authorization", checkpoint: "queue_retry", error: message },
  })
}
