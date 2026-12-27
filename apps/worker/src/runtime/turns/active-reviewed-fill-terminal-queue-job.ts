import type { Pool } from "pg"
import type { LeasePool, TurnJobPayload } from "./lease.js"
import type { ActiveReviewedFillAccountingSigner } from "./active-reviewed-fill-accounting-signature.js"
import type { ActiveReviewedFillTerminalStage } from "./active-reviewed-fill-terminal-claim.js"

type Result = { status: "completed" } | { status: "skipped"; reasonCode: string; terminalStage: ActiveReviewedFillTerminalStage }

/** A reserved owner is only a routing hint; the transactional consumer proves authority. */
export async function routeActiveReviewedFillQueueJob(input: Readonly<{
  pool: LeasePool; terminalPool?: Pool; payload: TurnJobPayload; jobId: string | undefined; now: () => Date; leaseMs: number
  accountingSigner?: ActiveReviewedFillAccountingSigner
}>): Promise<Result | undefined> {
  const { isActiveReviewedFillRecoveryOwner } = await import("./active-reviewed-fill-dispatch-link.js")
  if (!isActiveReviewedFillRecoveryOwner(input.payload.ownerId)) return undefined
  if (!input.terminalPool || input.terminalPool !== input.pool) return { status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage: "worker_capability" }
  let terminalStage: ActiveReviewedFillTerminalStage = "input"
  const { consumeActiveReviewedFillTerminal } = await import("./active-reviewed-fill-terminal-consumer.js")
  const completed = await consumeActiveReviewedFillTerminal({ pool: input.terminalPool, payload: input.payload,
    jobId: input.jobId, now: input.now(), leaseMs: input.leaseMs,
    onStage: stage => { terminalStage = stage },
    ...(input.accountingSigner !== undefined ? { accountingSigner: input.accountingSigner } : {}) })
  return completed ? { status: "completed" } : { status: "skipped", reasonCode: "active_reviewed_fill_unavailable", terminalStage }
}
