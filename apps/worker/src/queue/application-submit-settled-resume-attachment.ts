import type { PoolClient } from "pg"
import type { ApplicationSubmitTerminalObservation } from "./application-submit-fence.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import {
  persistSuccessfulSubmitTerminalObservation,
  readExactSuccessfulSubmitTerminalObservationId,
} from "./application-submit-success-terminal-observation.js"

export const settledFillResumeAttachment = Symbol("settledFillResumeAttachment")
export type SettledFillResumeAttachment = typeof settledFillResumeAttachment

/** Attaches a private continuation to an accepted observation on the caller's fenced client. */
export async function persistSuccessfulSubmitWithResumeAttachment(
  client: PoolClient, intent: SubmitOutboxIntent, observation?: ApplicationSubmitTerminalObservation,
  attachment?: SettledFillResumeAttachment,
): Promise<boolean> {
  const accepted = await persistSuccessfulSubmitTerminalObservation(client, intent, observation)
  if (!accepted || attachment !== settledFillResumeAttachment) return accepted
  const eventId = await readExactSuccessfulSubmitTerminalObservationId(client, intent, observation)
  if (!eventId) throw new Error("settled_fill_resume_observation_unconfirmed")

  // The BullMQ callback also carries flattened delivery fields. Stage only the closed native envelope.
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId, submitPayload } = intent
  const { stageSettledApprovedFillResumeInTransaction } = await import("./settled-approved-fill-resume-outbox.js")
  await stageSettledApprovedFillResumeInTransaction(client, {
    applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId, submitPayload,
  }, eventId)
  return true
}
