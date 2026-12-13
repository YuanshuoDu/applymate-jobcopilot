import type { ApplicationSubmitProvider, ApplicationSubmitProviderResult } from "./application-submit-tool.js"
import type { HarnessResult } from "../../harness/agent-harness.js"
import type { SubmissionRequestIntent } from "../../flows/submission-intent.js"

export type BrowserSubmitRunner = (beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>) => Promise<HarnessResult>
export type BrowserReviewedSubmitRunner = (reviewedCoverLetter: string, beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>) => Promise<HarnessResult>
type ReviewedBrowserProviderInput = Readonly<{
  reviewedCoverLetter: string
  beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>
}>

const REVIEWED_BROWSER_MANUAL_STAGE_PREFIX = "REVIEWED_BROWSER_MANUAL_STAGE "
const REVIEWED_BROWSER_MANUAL_STAGES = new Map<string, string>([
  ["Reviewed cover letter could not be safely filled.", "reviewed_cover_letter_field"],
  ["Reviewed application resume could not be safely bound.", "reviewed_pdf_binding"],
  ["Reviewed application resume is unavailable.", "reviewed_pdf_unavailable"],
  ["No submit button found", "submit_control_missing"],
])

function emitReviewedBrowserManualStage(result: HarnessResult): void {
  if (process.env.CI !== "true" || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true") return
  const stage = result.error == null
    ? "unconfirmed_outcome"
    : REVIEWED_BROWSER_MANUAL_STAGES.get(result.error) ?? "other"
  try { process.stdout.write(`${REVIEWED_BROWSER_MANUAL_STAGE_PREFIX}${stage}\n`) } catch { /* Diagnostics cannot change submit behavior. */ }
}

export class BrowserApplicationSubmitError extends Error {
  readonly provider = "browser"
  readonly statusCode: number
  readonly code: "browser_412" | "browser_manual" | "browser_failed"

  constructor(result: HarnessResult) {
    super(result.error ?? "The browser did not confirm an application submission.")
    this.name = "BrowserApplicationSubmitError"
    this.statusCode = result.status === "submission_blocked" ? 412 : 409
    this.code = result.status === "submission_blocked"
      ? "browser_412"
      : result.status === "manual"
        ? "browser_manual"
        : "browser_failed"
  }
}

/** Adapts the existing ATS/browser execution to the typed external-write port. */
export function createBrowserApplicationSubmitProvider(input: {
  readonly run: BrowserSubmitRunner
  readonly confirmationId: string
  readonly postSubmitUrl: () => string
}): ApplicationSubmitProvider {
  return async ({ beforeSubmit }) => {
    const result = await input.run(beforeSubmit)
    if (result.status !== "submitted") throw new BrowserApplicationSubmitError(result)
    return { confirmationId: input.confirmationId, postSubmitUrl: input.postSubmitUrl() }
  }
}

/** Supplies private approved text only to the Greenhouse reviewed-field runner. */
export function createReviewedBrowserApplicationSubmitProvider(input: {
  readonly run: BrowserReviewedSubmitRunner
  readonly confirmationId: string
  readonly postSubmitUrl: () => string
}): (request: ReviewedBrowserProviderInput) => Promise<ApplicationSubmitProviderResult> {
  return async ({ reviewedCoverLetter, beforeSubmit }) => {
    const result = await input.run(reviewedCoverLetter, beforeSubmit)
    if (result.status === "manual") emitReviewedBrowserManualStage(result)
    if (result.status !== "submitted") throw new BrowserApplicationSubmitError(result)
    return { confirmationId: input.confirmationId, postSubmitUrl: input.postSubmitUrl() }
  }
}
