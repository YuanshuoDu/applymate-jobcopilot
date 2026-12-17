import { describe, expect, it, vi } from "vitest"
import type { Request, Route } from "playwright-core"
import type { ApplicationSubmitFenceDiagnostic } from "../db/reviewed-application-submit-request-fence.js"
import {
  abortObservedCompletedFillRoute, createActiveReviewedFenceObserver, handleStartedCompletedFillRoute,
  isCompletedFillNativeNavigation, observeCompletedFillRouteBoundary,
} from "./application-submission-route-candidate.js"

const intent = { url: "https://boards.greenhouse.io/example/apply", method: "POST" }
function request(overrides: Partial<Record<"method" | "url" | "navigation" | "redirected", unknown>> = {}) {
  return {
    method: () => overrides.method ?? "POST", url: () => overrides.url ?? intent.url,
    isNavigationRequest: () => overrides.navigation ?? true, redirectedFrom: () => overrides.redirected ? {} : null,
  } as unknown as Request
}

describe("completed Fill route observation", () => {
  it("recognizes only the exact first native navigation for this intent", () => {
    expect(isCompletedFillNativeNavigation(request(), intent)).toBe(true)
    for (const candidate of [request({ method: "GET" }), request({ url: intent.url + "?other=1" }),
      request({ navigation: false }), request({ redirected: true })]) {
      expect(isCompletedFillNativeNavigation(candidate, intent)).toBe(false)
    }
  })

  it("keeps the fixed label callback optional and non-blocking on errors", async () => {
    const callback = vi.fn().mockRejectedValue(new Error("private callback detail"))
    expect(() => observeCompletedFillRouteBoundary(undefined, "candidate_admitted")).not.toThrow()
    expect(() => observeCompletedFillRouteBoundary(callback, "candidate_admitted")).not.toThrow()
    await vi.waitFor(() => expect(callback).toHaveBeenCalledExactlyOnceWith("candidate_admitted"))
  })

  it("keeps route abort and started-route disposition independent of observer errors", async () => {
    const abort = vi.fn().mockRejectedValue(new Error("synthetic route failure"))
    const fallback = vi.fn().mockResolvedValue(undefined)
    const route = { abort, fallback } as unknown as Route
    await abortObservedCompletedFillRoute(route, () => { throw new Error("observer failure") }, "candidate_rejected_duplicate")
    expect(abort).toHaveBeenCalledExactlyOnceWith("aborted")
    const observe = vi.fn()
    await handleStartedCompletedFillRoute(route, observe, false, true)
    expect(observe).toHaveBeenCalledExactlyOnceWith("candidate_rejected_started")
    expect(fallback).toHaveBeenCalledOnce()
    await handleStartedCompletedFillRoute(route, observe, true, true)
    expect(abort).toHaveBeenCalledTimes(2)
  })

  it("forwards fixed marker and boundary rejection classes without waiting on the fixture", async () => {
    const diagnostics: ApplicationSubmitFenceDiagnostic[] = [
      { phase: "marker", rejection: "lineage_superseded" },
      { phase: "marker", rejection: "scope_mismatch" },
      { phase: "marker", rejection: "selection_mismatch" },
      { phase: "marker", rejection: "task_state_mismatch" },
      { phase: "marker", rejection: "attempt_mismatch" },
      { phase: "marker", rejection: "attempt_missing" },
      { phase: "marker", rejection: "attempt_ambiguous" },
      { phase: "marker", rejection: "attempt_identity_mismatch" },
      { phase: "marker", rejection: "attempt_constraint_mismatch" },
      { phase: "marker", rejection: "attempt_state_mismatch" },
      { phase: "marker", rejection: "attempt_artifact_mismatch" },
      { phase: "marker", rejection: "approval_mismatch" },
      { phase: "marker", rejection: "start_marker_mismatch" },
      { phase: "marker", rejection: "material_proof_mismatch" },
      { phase: "marker", rejection: "marker_cas_miss" },
      { phase: "boundary", rejection: "lineage_superseded" },
      { phase: "boundary", rejection: "scope_mismatch" },
      { phase: "boundary", rejection: "selection_mismatch" },
      { phase: "boundary", rejection: "task_state_mismatch" },
      { phase: "boundary", rejection: "attempt_mismatch" },
      { phase: "boundary", rejection: "attempt_missing" },
      { phase: "boundary", rejection: "attempt_ambiguous" },
      { phase: "boundary", rejection: "attempt_identity_mismatch" },
      { phase: "boundary", rejection: "attempt_constraint_mismatch" },
      { phase: "boundary", rejection: "attempt_state_mismatch" },
      { phase: "boundary", rejection: "attempt_artifact_mismatch" },
      { phase: "boundary", rejection: "approval_mismatch" },
      { phase: "boundary", rejection: "start_marker_mismatch" },
      { phase: "boundary", rejection: "material_proof_mismatch" },
    ]
    const phases: string[] = []
    const observe = createActiveReviewedFenceObserver(phase => {
      phases.push(phase)
      return Promise.reject(new Error("private observation failure"))
    })
    for (const diagnostic of diagnostics) observe?.(diagnostic)
    const expected = diagnostics.map(({ phase, rejection }) => phase === "marker" && rejection === "marker_cas_miss"
      ? "fence_marker_cas_miss" : `fence_${phase}_${rejection}`)
    await vi.waitFor(() => expect(phases).toEqual(expected))
  })
})
