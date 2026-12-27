import type { Request } from "playwright-core"
import type { ReviewedSubmitFenceDiagnostic } from "../db/reviewed-application-submit-request-fence.js"
import type { ReviewedGreenhouseSubmitField } from "../flows/greenhouse-flow.js"
import type { FlowType } from "../flows/index.js"
import { matchesReviewedGreenhouseSubmitRequest } from "./reviewed-greenhouse-submit-request.js"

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

export const REVIEWED_SUBMISSION_RUNNER_PHASES = [
  "reviewed_runner_started", "reviewed_runner_returned_route_work_present", "reviewed_runner_returned_route_work_absent",
  "reviewed_runner_threw_route_work_present", "reviewed_runner_threw_route_work_absent",
] as const
export const REVIEWED_SUBMISSION_ROUTE_PHASES = [...BASE_ROUTE_PHASES, ...FENCE_ROUTE_PHASES, ...REVIEWED_SUBMISSION_RUNNER_PHASES] as const
export type ReviewedSubmissionRoutePhase = typeof BASE_ROUTE_PHASES[number] | typeof FENCE_ROUTE_PHASES[number]
  | typeof REVIEWED_SUBMISSION_RUNNER_PHASES[number]
export function reviewedSubmissionFenceRoutePhase(diagnostic: ReviewedSubmitFenceDiagnostic): ReviewedSubmissionRoutePhase {
  return ("fence_" + diagnostic.phase + "_" + diagnostic.denial) as ReviewedSubmissionRoutePhase
}
export type ReviewedSubmissionRoutePhaseObserver = (phase: ReviewedSubmissionRoutePhase) => void
export type ReviewedSubmissionStartAck = Readonly<{ status: "started" | "not_started" | "uncertain"; attemptToken: string }>
export function isAllowedAtsDestination(rawUrl: string, flow: FlowType | null, approvedUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== "https:") return false
    const host = url.hostname.toLowerCase()
    if (flow === "greenhouse") return host === "boards.greenhouse.io" || host.endsWith(".greenhouse.io")
    if (flow === "lever") return host === "jobs.lever.co" || host === "jobs.eu.lever.co" || host === "app.lever.co"
    if (flow === "workday") return host.endsWith(".myworkdayjobs.com")
    if (flow === "smartrecruiters") return host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com"
    if (flow === "personio") return host.endsWith(".jobs.personio.com")
    if (flow !== null) return false
    return url.origin === new URL(approvedUrl).origin
  } catch {
    return false
  }
}

export type ReviewedSubmissionRelease = ((request: Request, signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>) & Readonly<{
  observeRoutePhase?: ReviewedSubmissionRoutePhaseObserver | undefined
}>

export function prepareReviewedRequestProtection(
  text: string,
  release: ReviewedSubmissionRelease,
  attemptToken: string,
  afterFenceCommitted: () => void,
): Readonly<{
  protection: Readonly<{
    kind: "reviewed-required"
    release: ReviewedSubmissionRelease
    attemptToken: string
    afterFenceCommitted: () => void
    verify: (request: Request) => Promise<boolean>
  }>
  bind(field: ReviewedGreenhouseSubmitField): boolean
}> {
  let bound: ReviewedGreenhouseSubmitField | null = null
  return {
    bind(field) { if (bound) return false; bound = { ...field }; return true },
    protection: {
      kind: "reviewed-required", release, attemptToken, afterFenceCommitted,
      verify: async request => {
        if (!bound) return false
        const headers = new Map<string, string>()
        for (const { name, value } of await request.headersArray()) {
          const key = name.toLowerCase()
          if (key !== "content-type" && key !== "content-encoding" && key !== "content-length") continue
          if (headers.has(key)) return false
          headers.set(key, value)
        }
        const contentType = headers.get("content-type")
        if (contentType?.split(";", 1)[0]?.trim().toLowerCase() !== bound.encoding) return false
        return matchesReviewedGreenhouseSubmitRequest({
          method: request.method(), contentType, contentEncoding: headers.get("content-encoding"),
          contentLength: headers.get("content-length"), body: request.postDataBuffer(),
        }, { fieldName: bound.fieldName, text })
      },
    },
  }
}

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

export function isReviewedSubmissionRunnerPhase(value: unknown): value is typeof REVIEWED_SUBMISSION_RUNNER_PHASES[number] {
  return typeof value === "string" && (REVIEWED_SUBMISSION_RUNNER_PHASES as readonly string[]).includes(value)
}

export async function observeReviewedSubmissionRunner<T>(
  run: () => Promise<T>, hasRouteWork: () => boolean, observer?: ReviewedSubmissionRoutePhaseObserver,
): Promise<T> {
  reportReviewedSubmissionRoutePhase(observer, "reviewed_runner_started")
  try {
    const result = await run()
    reportReviewedSubmissionRoutePhase(observer, runnerOutcomePhase("returned", readRouteWork(hasRouteWork)))
    return result
  } catch (error: unknown) {
    reportReviewedSubmissionRoutePhase(observer, runnerOutcomePhase("threw", readRouteWork(hasRouteWork)))
    throw error
  }
}

function runnerOutcomePhase(outcome: "returned" | "threw", routeWorkPresent: boolean): ReviewedSubmissionRoutePhase {
  if (outcome === "returned") return routeWorkPresent
    ? "reviewed_runner_returned_route_work_present" : "reviewed_runner_returned_route_work_absent"
  return routeWorkPresent ? "reviewed_runner_threw_route_work_present" : "reviewed_runner_threw_route_work_absent"
}

function readRouteWork(hasRouteWork: () => boolean): boolean {
  try { return hasRouteWork() } catch { return false }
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
