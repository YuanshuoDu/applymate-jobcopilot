import type { Frame, Page, Request, Route } from "playwright-core"
import type { ApplicationSubmitFenceDiagnostic, ApplicationSubmitFenceDiagnosticObserver, ApplicationSubmitFenceRejection } from "../db/reviewed-application-submit-request-fence.js"
import { matchesSubmissionRequest } from "../flows/submission-intent.js"
import type { SubmissionRequestIntent } from "../flows/submission-intent.js"

export const COMPLETED_FILL_ROUTE_BOUNDARIES = [
  "route_install_registered", "route_install_unconfirmed", "route_arm_accepted", "route_arm_rejected",
  "route_entry_same_page_main_frame", "route_entry_other_page", "route_entry_other_frame", "route_entry_relation_unknown",
  "candidate_rejected_lifecycle", "candidate_rejected_started", "candidate_rejected_not_armed",
  "candidate_rejected_armed_intent", "candidate_rejected_duplicate", "candidate_admitted",
] as const
export type CompletedFillRouteBoundary = typeof COMPLETED_FILL_ROUTE_BOUNDARIES[number]
export type CompletedFillRouteBoundaryObserver = (value: CompletedFillRouteBoundary) => void | PromiseLike<unknown>
type RouteCandidateObserver = (value: CompletedFillRouteBoundary) => unknown
export const ACTIVE_REVIEWED_ROUTE_PHASES = ["route_entry", "candidate_admitted", "candidate_rejected", "verification_rejected",
  "verification_accepted", "fence_stopped", "fence_inactive", "fence_uncertain", "fence_ready", "release_invoked",
  "fence_marker_lineage_superseded", "fence_marker_scope_mismatch", "fence_marker_selection_mismatch",
  "fence_marker_task_state_mismatch", "fence_marker_attempt_mismatch", "fence_marker_approval_mismatch",
  "fence_marker_attempt_missing", "fence_marker_attempt_ambiguous", "fence_marker_attempt_identity_mismatch",
  "fence_marker_attempt_constraint_mismatch", "fence_marker_attempt_state_mismatch", "fence_marker_attempt_artifact_mismatch",
  "fence_marker_start_marker_mismatch", "fence_marker_material_proof_mismatch", "fence_marker_cas_miss",
  "fence_boundary_lineage_superseded", "fence_boundary_scope_mismatch", "fence_boundary_selection_mismatch",
  "fence_boundary_task_state_mismatch", "fence_boundary_attempt_mismatch", "fence_boundary_approval_mismatch",
  "fence_boundary_attempt_missing", "fence_boundary_attempt_ambiguous", "fence_boundary_attempt_identity_mismatch",
  "fence_boundary_attempt_constraint_mismatch", "fence_boundary_attempt_state_mismatch", "fence_boundary_attempt_artifact_mismatch",
  "fence_boundary_start_marker_mismatch", "fence_boundary_material_proof_mismatch"] as const
export type ActiveReviewedRoutePhase = typeof ACTIVE_REVIEWED_ROUTE_PHASES[number]
export type ActiveReviewedRoutePhaseObserver = (value: ActiveReviewedRoutePhase) => void | PromiseLike<unknown>
type ActiveReviewedProtection = Readonly<{ kind: string; observePhase?: ActiveReviewedRoutePhaseObserver }>
const observedReviewedPhases = new WeakMap<ActiveReviewedRoutePhaseObserver, Set<ActiveReviewedRoutePhase>>()
const observedReviewedRouteRequests = new WeakMap<ActiveReviewedRoutePhaseObserver, Request>()
const observedReviewedCandidateRequests = new WeakMap<ActiveReviewedRoutePhaseObserver, Request>()

export function observeActiveReviewedRoutePhase(observer: ActiveReviewedRoutePhaseObserver | undefined, phase: ActiveReviewedRoutePhase): void {
  if (typeof observer !== "function") return
  const phases = observedReviewedPhases.get(observer) ?? new Set<ActiveReviewedRoutePhase>()
  if (phases.has(phase)) return
  phases.add(phase)
  observedReviewedPhases.set(observer, phases)
  try { void Promise.resolve(observer(phase)).catch(() => undefined) } catch { /* Fixture observation cannot affect the request gate. */ }
}

export function observeActiveReviewedRouteEntry(
  protection: ActiveReviewedProtection, request: Request, intent: SubmissionRequestIntent, page: Page, frame: Frame,
): boolean {
  const observer = protection.kind === "reviewed-required" ? protection.observePhase : undefined
  if (typeof observer !== "function" || observedReviewedRouteRequests.has(observer)) return false
  try {
    if (!matchesSubmissionRequest(intent, request) || request.frame() !== frame || frame.page() !== page) return false
    observedReviewedRouteRequests.set(observer, request)
    observeActiveReviewedRoutePhase(observer, "route_entry")
    return true
  } catch { return false }
}

export function abortActiveReviewedRouteBeforeInspection(
  protection: ActiveReviewedProtection, route: Route, intent: SubmissionRequestIntent, page: Page, frame: Frame,
  abort: () => Promise<void>,
): Promise<void> {
  const observer = protection.kind === "reviewed-required" ? protection.observePhase : undefined
  if (typeof observer === "function") {
    try {
      const request = route.request()
      if (observeActiveReviewedRouteEntry(protection, request, intent, page, frame)) observeActiveReviewedCandidate(protection, "candidate_rejected", request)
    } catch { /* Fixture observation cannot affect the request gate. */ }
  }
  return abort()
}

export function observeActiveReviewedCandidate(
  protection: ActiveReviewedProtection, boundary: CompletedFillRouteBoundary | "candidate_rejected", request: Request,
): void {
  const observer = protection.kind === "reviewed-required" ? protection.observePhase : undefined
  if (typeof observer !== "function" || observedReviewedRouteRequests.get(observer) !== request
    || observedReviewedCandidateRequests.get(observer) === request) return
  if (boundary === "candidate_admitted") observeActiveReviewedRoutePhase(observer, boundary)
  else if (boundary === "candidate_rejected" || boundary.startsWith("candidate_rejected")) observeActiveReviewedRoutePhase(observer, "candidate_rejected")
  else return
  observedReviewedCandidateRequests.set(observer, request)
}

export function createSubmissionRouteCandidateObserver(
  protection: ActiveReviewedProtection, request: Request, observeHeld?: RouteCandidateObserver,
): RouteCandidateObserver {
  return value => {
    observeHeld?.(value)
    observeActiveReviewedCandidate(protection, value, request)
  }
}

export function observeActiveReviewedFence(
  observer: ActiveReviewedRoutePhaseObserver | undefined, state: "ready" | "stopped" | "inactive" | "uncertain",
): void {
  const phase = state === "ready" ? "fence_ready" : state === "stopped" ? "fence_stopped"
    : state === "inactive" ? "fence_inactive" : "fence_uncertain"
  observeActiveReviewedRoutePhase(observer, phase)
}

export function createActiveReviewedFenceObserver(
  observer: ActiveReviewedRoutePhaseObserver | undefined,
): ApplicationSubmitFenceDiagnosticObserver | undefined {
  if (typeof observer !== "function") return undefined
  return diagnostic => observeActiveReviewedRoutePhase(observer, activeFenceDiagnosticPhase(diagnostic))
}

function activeFenceDiagnosticPhase(diagnostic: ApplicationSubmitFenceDiagnostic): ActiveReviewedRoutePhase {
  const marker: Record<ApplicationSubmitFenceRejection, ActiveReviewedRoutePhase> = {
    lineage_superseded: "fence_marker_lineage_superseded", scope_mismatch: "fence_marker_scope_mismatch",
    selection_mismatch: "fence_marker_selection_mismatch", task_state_mismatch: "fence_marker_task_state_mismatch",
    attempt_mismatch: "fence_marker_attempt_mismatch", approval_mismatch: "fence_marker_approval_mismatch",
    attempt_missing: "fence_marker_attempt_missing", attempt_ambiguous: "fence_marker_attempt_ambiguous",
    attempt_identity_mismatch: "fence_marker_attempt_identity_mismatch", attempt_constraint_mismatch: "fence_marker_attempt_constraint_mismatch",
    attempt_state_mismatch: "fence_marker_attempt_state_mismatch", attempt_artifact_mismatch: "fence_marker_attempt_artifact_mismatch",
    start_marker_mismatch: "fence_marker_start_marker_mismatch", material_proof_mismatch: "fence_marker_material_proof_mismatch",
    marker_cas_miss: "fence_marker_cas_miss",
  }
  const boundary: Record<Exclude<ApplicationSubmitFenceRejection, "marker_cas_miss">, ActiveReviewedRoutePhase> = {
    lineage_superseded: "fence_boundary_lineage_superseded", scope_mismatch: "fence_boundary_scope_mismatch",
    selection_mismatch: "fence_boundary_selection_mismatch", task_state_mismatch: "fence_boundary_task_state_mismatch",
    attempt_mismatch: "fence_boundary_attempt_mismatch", approval_mismatch: "fence_boundary_approval_mismatch",
    attempt_missing: "fence_boundary_attempt_missing", attempt_ambiguous: "fence_boundary_attempt_ambiguous",
    attempt_identity_mismatch: "fence_boundary_attempt_identity_mismatch", attempt_constraint_mismatch: "fence_boundary_attempt_constraint_mismatch",
    attempt_state_mismatch: "fence_boundary_attempt_state_mismatch", attempt_artifact_mismatch: "fence_boundary_attempt_artifact_mismatch",
    start_marker_mismatch: "fence_boundary_start_marker_mismatch", material_proof_mismatch: "fence_boundary_material_proof_mismatch",
  }
  return diagnostic.phase === "marker" ? marker[diagnostic.rejection] : boundary[diagnostic.rejection]
}

export function invokeActiveReviewedRelease<T>(
  protection: Readonly<{ observePhase?: ActiveReviewedRoutePhaseObserver; release: (request: Request, signal: AbortSignal) => Promise<T> }>,
  request: Request, signal: AbortSignal,
): Promise<T> {
  observeActiveReviewedRoutePhase(protection.observePhase, "release_invoked")
  return protection.release(request, signal)
}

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

export async function abortObservedCompletedFillRoute(
  route: Route, observe: RouteCandidateObserver, boundary: CompletedFillRouteBoundary,
): Promise<void> {
  try { observe(boundary) } catch { /* Diagnostics cannot affect route handling. */ }
  await route.abort("aborted").catch(() => undefined)
}

export async function handleStartedCompletedFillRoute(
  route: Route, observe: RouteCandidateObserver, targetsIntent: boolean, safeRead: boolean,
): Promise<void> {
  try { observe("candidate_rejected_started") } catch { /* Diagnostics cannot affect route handling. */ }
  if (targetsIntent || !safeRead) await route.abort("aborted").catch(() => undefined)
  else await route.fallback().catch(() => undefined)
}

export async function finishUnmatchedSubmissionRoute(route: Route, abort: boolean): Promise<void> {
  if (abort) await route.abort("aborted").catch(() => undefined)
  else await route.fallback().catch(() => undefined)
}
