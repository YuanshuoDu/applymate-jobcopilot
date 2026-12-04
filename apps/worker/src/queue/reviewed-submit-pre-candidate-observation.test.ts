import { describe, expect, it, vi } from "vitest"
import { classifyReviewedSubmitPreCandidate, createReviewedSubmitPreCandidateObserver } from "./reviewed-submit-pre-candidate-observation.js"

const intent = { url: "https://apply.example.invalid/submit#form", method: "POST" }

describe("reviewed submit pre-candidate observation", () => {
  it.each([
    ["frame_unavailable", intent.url, "post_frame_unavailable"],
    ["source_page", "https://apply.example.invalid/submit", "wrong_source_page"],
    ["source_frame", "https://apply.example.invalid/submit", "wrong_source_frame"],
    ["action_mismatch", "https://apply.example.invalid/other", "action_mismatch"],
  ] as const)("classifies a plausible POST rejected at %s", (reason, requestUrl, expected) => {
    expect(classifyReviewedSubmitPreCandidate({ intent, reason, requestMethod: "post", requestUrl })).toBe(expected)
  })

  it("does not report ordinary reads, navigation methods, other origins or unproven methods", () => {
    expect(classifyReviewedSubmitPreCandidate({ intent, reason: "source_frame", requestMethod: "GET", requestUrl: intent.url })).toBeNull()
    expect(classifyReviewedSubmitPreCandidate({ intent, reason: "action_mismatch", requestMethod: "POST", requestUrl: "https://other.invalid/post" })).toBeNull()
    expect(classifyReviewedSubmitPreCandidate({ intent, armedIntent: { url: intent.url, method: "GET" }, reason: "armed_mismatch", requestMethod: "POST", requestUrl: intent.url })).toBe("method_mismatch")
    expect(classifyReviewedSubmitPreCandidate({ intent, armedIntent: { url: "https://apply.example.invalid/other", method: "POST" }, reason: "armed_mismatch", requestMethod: "POST", requestUrl: intent.url })).toBe("action_mismatch")
    expect(classifyReviewedSubmitPreCandidate({ intent, reason: "frame_unavailable", requestMethod: "POST", requestUrl: "not a URL" })).toBeNull()
  })

  it("emits at most one fixed marker for the exact isolated attempt", () => {
    vi.stubEnv("CI", "true")
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    const observe = createReviewedSubmitPreCandidateObserver(intent)
    const request = { method: () => "POST", url: () => "https://apply.example.invalid/submit" }
    observe("source_frame", request)
    observe("source_page", request)
    expect(write).toHaveBeenCalledExactlyOnceWith("REVIEWED_SUBMIT_PRE_CANDIDATE_STAGE wrong_source_frame\n")
    write.mockRestore()
    vi.unstubAllEnvs()
  })
})
