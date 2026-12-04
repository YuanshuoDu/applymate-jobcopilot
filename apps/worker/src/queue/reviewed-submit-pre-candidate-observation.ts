import type { SubmissionRequestIntent } from "../flows/submission-intent.js"

export type ReviewedSubmitPreCandidateReason = "frame_unavailable" | "source_page" | "source_frame" | "action_mismatch" | "armed_mismatch"
export type ReviewedSubmitPreCandidateStage = "post_frame_unavailable" | "wrong_source_page" | "wrong_source_frame" | "action_mismatch" | "method_mismatch"

export function classifyReviewedSubmitPreCandidate(input: {
  intent: SubmissionRequestIntent
  armedIntent?: SubmissionRequestIntent
  reason: ReviewedSubmitPreCandidateReason
  requestMethod: string
  requestUrl: string
}): ReviewedSubmitPreCandidateStage | null {
  if (input.requestMethod.toUpperCase() !== "POST") return null
  try {
    const expectedIntent = input.reason === "armed_mismatch" ? input.armedIntent : input.intent
    if (!expectedIntent) return null
    const expected = new URL(expectedIntent.url)
    const actual = new URL(input.requestUrl)
    expected.hash = ""
    actual.hash = ""
    const sameAction = expected.href === actual.href
    if (input.reason === "frame_unavailable") return sameAction ? "post_frame_unavailable" : null
    if (input.reason === "source_page") return sameAction ? "wrong_source_page" : null
    if (input.reason === "source_frame") return sameAction ? "wrong_source_frame" : null
    if (input.reason === "action_mismatch") return !sameAction && expected.origin === actual.origin ? "action_mismatch" : null
    if (input.reason === "armed_mismatch") {
      if (!sameAction) return expected.origin === actual.origin ? "action_mismatch" : null
      return input.armedIntent?.method.toUpperCase() !== input.requestMethod.toUpperCase() ? "method_mismatch" : null
    }
    return null
  } catch {
    return null
  }
}

export function createReviewedSubmitPreCandidateObserver(intent: SubmissionRequestIntent | null): (
  reason: ReviewedSubmitPreCandidateReason, request: { method(): string; url(): string }, armedIntent?: SubmissionRequestIntent,
) => void {
  let emitted = false
  return (reason, request, armedIntent) => {
    if (!intent || emitted || process.env.CI !== "true" || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true") return
    try {
      const stage = classifyReviewedSubmitPreCandidate({ intent, armedIntent, reason, requestMethod: request.method(), requestUrl: request.url() })
      if (!stage) return
      emitted = true
      process.stdout.write(`REVIEWED_SUBMIT_PRE_CANDIDATE_STAGE ${stage}\n`)
    } catch { /* Diagnostics do not change route behavior. */ }
  }
}
