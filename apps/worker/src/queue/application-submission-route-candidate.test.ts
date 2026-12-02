import { describe, expect, it, vi } from "vitest"
import type { Request } from "playwright-core"
import { isCompletedFillNativeNavigation, observeCompletedFillRouteBoundary } from "./application-submission-route-candidate.js"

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
})
