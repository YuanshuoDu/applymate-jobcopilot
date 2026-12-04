import type { Pool } from "pg"
import type { ApplicationSubmissionStartScope } from "../../db/application-task-state.js"
import { readSubmissionTurnState } from "../../db/reviewed-application-submit-request-fence.js"

export type ReviewedSubmitStopObservation = "turn_completed" | "durable_stop" | "clear"
export type ReviewedSubmitStopMarker = Exclude<ReviewedSubmitStopObservation, "clear"> | "probe_unavailable"

export function classifyReviewedSubmitStopState(state: {
  sessionStatus: string | undefined; turnStatus: string | undefined; interrupted: boolean | undefined
}): ReviewedSubmitStopObservation {
  if (!state.sessionStatus || ["aborted", "archived", "closed", "completed", "failed", "cancelled"].includes(state.sessionStatus)
    || !state.turnStatus || ["interrupted", "cancelled", "failed"].includes(state.turnStatus) || state.interrupted === true) return "durable_stop"
  if (state.turnStatus === "completed") return "turn_completed"
  return "clear"
}

export async function inspectApplicationSubmissionStop(pool: Pool, scope: ApplicationSubmissionStartScope): Promise<ReviewedSubmitStopObservation> {
  const client = await pool.connect()
  let open = false
  try {
    await client.query("BEGIN"); open = true
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const state = await readSubmissionTurnState(client, scope)
    const observation = classifyReviewedSubmitStopState(state)
    await client.query("COMMIT"); open = false
    return observation
  } catch (error: unknown) {
    if (open) await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally { client.release() }
}

export async function isApplicationSubmissionStopped(pool: Pool, scope: ApplicationSubmissionStartScope): Promise<boolean> {
  return await inspectApplicationSubmissionStop(pool, scope) !== "clear"
}

export function emitReviewedSubmitStopObservation(marker: ReviewedSubmitStopMarker): void {
  if (process.env.CI !== "true" || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true") return
  try { process.stdout.write(`REVIEWED_SUBMIT_STOP_PROBE ${marker}\n`) } catch { /* Diagnostics do not change probe behavior. */ }
}
