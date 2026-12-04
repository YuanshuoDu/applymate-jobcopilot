import type { SubmissionRequestIntent } from "../flows/submission-intent.js"

export type ReviewedSubmitPreCandidateReason = "frame_unavailable" | "source_page" | "source_frame" | "action_mismatch" | "method_mismatch"
export type ReviewedSubmitPreCandidateStage = "post_frame_unavailable" | "wrong_source_page" | "wrong_source_frame" | "action_mismatch" | "method_mismatch"

export function classifyReviewedSubmitPreCandidate(input: {
  intent: SubmissionRequestIntent
  reason: ReviewedSubmitPreCandidateReason
  requestMethod: string
  requestUrl: string
}): ReviewedSubmitPreCandidateStage | null {
  if (input.requestMethod.toUpperCase() !== "POST") return null
  try {
    const expected = new URL(input.intent.url)
    const actual = new URL(input.requestUrl)
    expected.hash = ""
    actual.hash = ""
    const sameAction = expected.href === actual.href
    if (input.reason === "frame_unavailable") return sameAction ? "post_frame_unavailable" : null
    if (input.reason === "source_page") return sameAction ? "wrong_source_page" : null
    if (input.reason === "source_frame") return sameAction ? "wrong_source_frame" : null
    if (input.reason === "action_mismatch") return !sameAction && expected.origin === actual.origin ? "action_mismatch" : null
    return sameAction && input.intent.method.toUpperCase() !== "POST" ? "method_mismatch" : null
  } catch {
    return null
  }
}

export function createReviewedSubmitPreCandidateObserver(intent: SubmissionRequestIntent | null): (
  reason: ReviewedSubmitPreCandidateReason, request: { method(): string; url(): string },
) => void {
  let emitted = false
  return (reason, request) => {
    if (!intent || emitted || process.env.CI !== "true" || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true") return
    try {
      const stage = classifyReviewedSubmitPreCandidate({ intent, reason, requestMethod: request.method(), requestUrl: request.url() })
      if (!stage) return
      emitted = true
      process.stdout.write(`REVIEWED_SUBMIT_PRE_CANDIDATE_STAGE ${stage}\n`)
    } catch { /* Diagnostics do not change route behavior. */ }
  }
}
