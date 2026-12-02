import type { Request } from "playwright-core"
import type { SubmissionRequestIntent } from "../flows/submission-intent.js"

export const COMPLETED_FILL_ROUTE_BOUNDARIES = [
  "route_install_registered", "route_install_unconfirmed", "route_arm_accepted", "route_arm_rejected",
  "route_entry_same_page_main_frame", "route_entry_other_page", "route_entry_other_frame", "route_entry_relation_unknown",
  "candidate_rejected_lifecycle", "candidate_rejected_started", "candidate_rejected_not_armed",
  "candidate_rejected_armed_intent", "candidate_rejected_duplicate", "candidate_admitted",
] as const
export type CompletedFillRouteBoundary = typeof COMPLETED_FILL_ROUTE_BOUNDARIES[number]
export type CompletedFillRouteBoundaryObserver = (value: CompletedFillRouteBoundary) => void | PromiseLike<unknown>

export function observeCompletedFillRouteBoundary(
  observer: CompletedFillRouteBoundaryObserver | undefined, value: CompletedFillRouteBoundary,
): void {
  if (typeof observer !== "function") return
  queueMicrotask(() => { try { void Promise.resolve(observer(value)).catch(() => undefined) } catch { /* Diagnostics cannot affect submission. */ } })
}

export function isCompletedFillNativeNavigation(request: Request, intent: SubmissionRequestIntent): boolean {
  try {
    return intent.method.toUpperCase() === "POST" && request.method().toUpperCase() === "POST"
      && request.url() === intent.url && request.isNavigationRequest() && request.redirectedFrom() === null
  } catch { return false }
}
