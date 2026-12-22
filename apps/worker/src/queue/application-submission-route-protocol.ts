import type { Request } from "playwright-core"

export const REVIEWED_SUBMISSION_ROUTE_PHASES = [
  "candidate_request", "foreign_page", "foreign_frame", "already_started", "unmatched_request",
  "armed_intent_mismatch", "duplicate_candidate", "candidate_selected", "verification_accepted",
  "verification_rejected", "interrupted_before_fence", "fence_requested", "fence_uncertain",
  "fence_stopped", "fence_inactive", "fence_ready", "interrupted_after_fence", "release_invoked",
  "fence_error", "release_error", "queue_catch_started",
] as const

export type ReviewedSubmissionRoutePhase = typeof REVIEWED_SUBMISSION_ROUTE_PHASES[number]
export type ReviewedSubmissionRoutePhaseObserver = (phase: ReviewedSubmissionRoutePhase) => void
export type ReviewedSubmissionStartAck = Readonly<{ status: "started" | "not_started" | "uncertain"; attemptToken: string }>
export type ReviewedSubmissionRelease = ((request: Request, signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>) & Readonly<{
  observeRoutePhase?: ReviewedSubmissionRoutePhaseObserver | undefined
}>

const ROUTE_CONTINUATION_ACK_TIMEOUT_MS = 8_000

export function isReviewedSubmissionRoutePhase(value: unknown): value is ReviewedSubmissionRoutePhase {
  return typeof value === "string" && (REVIEWED_SUBMISSION_ROUTE_PHASES as readonly string[]).includes(value)
}

export function reportReviewedSubmissionRoutePhase(
  observer: ReviewedSubmissionRoutePhaseObserver | undefined,
  phase: ReviewedSubmissionRoutePhase,
): void {
  if (!observer || !isReviewedSubmissionRoutePhase(phase)) return
  try { observer(phase) } catch { /* Diagnostics cannot change the route decision. */ }
}

export function isReviewedSubmissionStartAck(value: unknown, attemptToken: string): value is ReviewedSubmissionStartAck {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).length === 2 && Object.hasOwn(record, "status") && Object.hasOwn(record, "attemptToken")
    && typeof record.status === "string" && ["started", "not_started", "uncertain"].includes(record.status)
    && attemptToken.length > 0 && attemptToken.length <= 64 && typeof record.attemptToken === "string"
    && record.attemptToken.length <= 64 && record.attemptToken === attemptToken
}

export async function waitForSubmissionAcknowledgement<T>(start: (signal: AbortSignal) => Promise<T>, stop: AbortSignal): Promise<T> {
  const deadline = new AbortController()
  const signal = AbortSignal.any([stop, deadline.signal])
  const timeout = setTimeout(() => deadline.abort(new Error("Submission route acknowledgement timed out.")), ROUTE_CONTINUATION_ACK_TIMEOUT_MS)
  timeout.unref?.()
  let onAbort: (() => void) | null = null
  try {
    signal.throwIfAborted()
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Submission continuation was interrupted."))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    const acknowledged = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return start(signal)
    })])
    signal.throwIfAborted()
    return acknowledged
  } finally {
    clearTimeout(timeout)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}
