import type { PoolClient } from "pg"
import {
  markSubmitOutboxPublished, type SubmitOutboxOwner, type SubmitOutboxRow,
} from "./application-submit-outbox-owner-scope.js"
import {
  inspectSubmitDelivery, observedTerminalJob, type SubmitOutboxIntent, type SubmitOutboxQueue,
} from "./application-submit-outbox-terminal-recovery.js"
import {
  persistSuccessfulSubmitTerminalObservation, readExactSuccessfulSubmitTerminalObservationId, sameSubmitTerminalObservation,
} from "./application-submit-success-terminal-observation.js"
import { stageSettledApprovedFillResumeInTransaction } from "./settled-approved-fill-resume-outbox.js"

/** Recover a pending dispatch on the publisher's already-fenced transaction. */
export async function recoverSettledSubmitDispatchAck(
  client: PoolClient, queue: SubmitOutboxQueue, row: SubmitOutboxRow, intent: SubmitOutboxIntent, owner: SubmitOutboxOwner,
): Promise<boolean> {
  const delivery = await inspectSubmitDelivery(queue, intent, true)
  if (delivery !== "terminal" && delivery !== "absent") return false
  const terminal = delivery === "terminal" ? await observedTerminalJob(queue, intent) : undefined
  if (terminal && (terminal.kind !== "observed" || terminal.observation.terminalState !== "completed")) return false

  const observation = terminal?.observation
  if (!await persistSuccessfulSubmitTerminalObservation(client, intent, observation)) return false
  const terminalEventId = await readExactSuccessfulSubmitTerminalObservationId(client, intent, observation)
  if (!terminalEventId) throw new Error("settled_fill_dispatch_ack_observation_unconfirmed")

  // Staging must read the real acknowledgement on this client while it can still be rolled back.
  await markSubmitOutboxPublished(client, row, owner)
  const staged = await stageSettledApprovedFillResumeInTransaction(client, intent, terminalEventId)
  if (staged !== "staged" && staged !== "duplicate") throw new Error("settled_fill_dispatch_ack_handoff_unconfirmed")
  const latest = await observedTerminalJob(queue, intent)
  const stillExact = observation
    ? latest.kind === "observed" && sameSubmitTerminalObservation(observation, latest.observation)
    : latest.kind === "absent"
  if (!stillExact || await queue.isPaused() || await (await queue.client).get(queue.toKey(`${intent.workerTaskId}:lock`)) !== null)
    throw new Error("settled_fill_dispatch_ack_delivery_changed")
  return true
}
