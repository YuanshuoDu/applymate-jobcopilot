import type { Pool } from "pg"
import { parseTurnJobPayload, type LeasePool, type TurnJobPayload } from "./lease.js"
import type { ActiveReviewedFillAccountingSigner } from "./active-reviewed-fill-accounting-signature.js"

type RoutedResult = Readonly<{ status: "completed" }>

export class ActiveReviewedFillQueueUnavailableError extends Error {
  constructor() { super("active_reviewed_fill_unavailable"); this.name = "ActiveReviewedFillQueueUnavailableError" }
}

/** A reserved owner is only a routing hint; the transactional consumer proves authority. */
export async function routeActiveReviewedFillQueueJob(input: Readonly<{
  pool: LeasePool; terminalPool?: Pool; payload: unknown; jobId: string | undefined; now: () => Date; leaseMs: number
  accountingSigner?: ActiveReviewedFillAccountingSigner
}>): Promise<RoutedResult | undefined> {
  const { isActiveReviewedFillRecoveryOwner } = await import("./active-reviewed-fill-dispatch-link.js")
  const marker = ownerMarker(input.payload)
  if (marker.kind === "accessor") throw new ActiveReviewedFillQueueUnavailableError()
  if (marker.kind !== "value" || typeof marker.value !== "string" || !isActiveReviewedFillRecoveryOwner(marker.value)) return undefined
  const payload = parseTurnJobPayload(input.payload)
  if (!payload || !input.terminalPool || input.terminalPool !== input.pool || !input.accountingSigner) {
    throw new ActiveReviewedFillQueueUnavailableError()
  }
  const { consumeActiveReviewedFillTerminal } = await import("./active-reviewed-fill-terminal-consumer.js")
  try {
    const completed = await consumeActiveReviewedFillTerminal({ pool: input.terminalPool, payload,
      jobId: input.jobId, now: input.now(), leaseMs: input.leaseMs,
      accountingSigner: input.accountingSigner })
    if (!completed) throw new ActiveReviewedFillQueueUnavailableError()
    return { status: "completed" }
  } catch {
    // Let Bull retry this reserved delivery; never complete it as a skipped generic job.
    throw new ActiveReviewedFillQueueUnavailableError()
  }
}

/** Routes reserved jobs before generic execution; ordinary jobs keep their existing processor. */
export async function processTurnQueueJob<T>(input: Parameters<typeof routeActiveReviewedFillQueueJob>[0],
  ordinary: () => Promise<T>): Promise<T | RoutedResult> {
  const routed = await routeActiveReviewedFillQueueJob(input)
  return routed ?? ordinary()
}

function ownerMarker(value: unknown): { kind: "value"; value: unknown } | { kind: "accessor" } | { kind: "absent" } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "absent" }
  const descriptor = Object.getOwnPropertyDescriptor(value, "ownerId")
  if (!descriptor) return { kind: "absent" }
  return "value" in descriptor ? { kind: "value", value: descriptor.value } : { kind: "accessor" }
}
