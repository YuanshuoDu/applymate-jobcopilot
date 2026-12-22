import type { Request } from "playwright-core"
import type { ReviewedSubmitFenceDiagnostic } from "../db/reviewed-application-submit-request-fence.js"

const BASE_ROUTE_PHASES = [
  "candidate_request", "foreign_page", "foreign_frame", "already_started", "unmatched_request",
  "armed_intent_mismatch", "duplicate_candidate", "candidate_selected", "verification_accepted",
  "verification_rejected", "interrupted_before_fence", "fence_requested", "fence_uncertain",
  "fence_stopped", "fence_inactive", "fence_ready", "interrupted_after_fence", "release_invoked",
  "fence_error", "release_error", "queue_catch_started",
] as const

const FENCE_ROUTE_PHASES = [
  "fence_marker_current", "fence_marker_scope_invalid", "fence_marker_selection_invalid", "fence_marker_selection_changed",
  "fence_marker_reviewed_evidence_without_selection", "fence_marker_source_mismatch", "fence_marker_task_inactive",
  "fence_marker_attempt_rows_missing", "fence_marker_attempt_rows_multiple", "fence_marker_attempt_id_missing",
  "fence_marker_attempt_identity_mismatch", "fence_marker_attempt_constraint_mismatch", "fence_marker_attempt_state_not_reserved",
  "fence_marker_approval_invalid", "fence_marker_approval_window_invalid",
  "fence_marker_start_marker_mismatch", "fence_marker_material_invalid", "fence_marker_stopped", "fence_marker_stopped_unproven",
  "fence_marker_superseded", "fence_marker_marker_write_inactive", "fence_boundary_current", "fence_boundary_scope_invalid",
  "fence_boundary_selection_invalid", "fence_boundary_selection_changed", "fence_boundary_reviewed_evidence_without_selection",
  "fence_boundary_source_mismatch", "fence_boundary_task_inactive", "fence_boundary_attempt_rows_missing",
  "fence_boundary_attempt_rows_multiple", "fence_boundary_attempt_id_missing", "fence_boundary_attempt_identity_mismatch",
  "fence_boundary_attempt_constraint_mismatch", "fence_boundary_attempt_state_not_reserved",
  "fence_boundary_approval_invalid", "fence_boundary_approval_window_invalid", "fence_boundary_start_marker_mismatch",
  "fence_boundary_material_invalid", "fence_boundary_stopped", "fence_boundary_stopped_unproven", "fence_boundary_superseded",
  "fence_boundary_marker_write_inactive",
] as const

export const REVIEWED_SUBMISSION_ROUTE_PHASES = [...BASE_ROUTE_PHASES, ...FENCE_ROUTE_PHASES] as const
export type ReviewedSubmissionRoutePhase = typeof BASE_ROUTE_PHASES[number] | typeof FENCE_ROUTE_PHASES[number]
export function reviewedSubmissionFenceRoutePhase(diagnostic: ReviewedSubmitFenceDiagnostic): ReviewedSubmissionRoutePhase {
  return ("fence_" + diagnostic.phase + "_" + diagnostic.denial) as ReviewedSubmissionRoutePhase
}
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
