import type { ApplicationSubmitProvider } from "./application-submit-tool.js"
import type { HarnessResult } from "../../harness/agent-harness.js"
import type { SubmissionRequestIntent } from "../../flows/submission-intent.js"

export type BrowserSubmitRunner = (beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>) => Promise<HarnessResult>
export type ReviewedBrowserSubmitRunner = (input: Readonly<{
  reviewedCoverLetter: string
  approvedApplyUrl: string
  signal: AbortSignal
  beforeSubmit: Parameters<BrowserSubmitRunner>[0]
}>) => Promise<HarnessResult>
type ReviewedProviderInput = Readonly<{
  reviewedCoverLetter: string
  target: Readonly<{ applyUrl: string }>
  context: Readonly<{ signal: AbortSignal }>
  beforeSubmit: Parameters<BrowserSubmitRunner>[0]
}>
type BrowserConfirmation = Readonly<{ confirmationId: string; postSubmitUrl: () => string }>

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
export function createBrowserApplicationSubmitProvider(input: BrowserConfirmation & Readonly<{ run: BrowserSubmitRunner }>): ApplicationSubmitProvider {
  return async ({ beforeSubmit }) => {
    const result = await input.run(beforeSubmit)
    if (result.status !== "submitted") throw new BrowserApplicationSubmitError(result)
    return { confirmationId: input.confirmationId, postSubmitUrl: input.postSubmitUrl() }
  }
}

/** Separate private runner, with no route to the ordinary browser strategy. */
export function createReviewedBrowserSubmitProvider(input: Readonly<{ confirmationId: string; run: ReviewedBrowserSubmitRunner }>) {
  return async ({ reviewedCoverLetter, target, context, beforeSubmit }: ReviewedProviderInput) => {
    const unavailable = { status: "manual", durationMs: 0, error: "Reviewed submission could not be verified." } as const
    if (context.signal.aborted || typeof reviewedCoverLetter !== "string" || !reviewedCoverLetter.trim()) {
      throw new BrowserApplicationSubmitError(unavailable)
    }
    let result: HarnessResult
    try {
      result = await input.run({ reviewedCoverLetter, approvedApplyUrl: target.applyUrl, signal: context.signal, beforeSubmit })
    } catch {
      throw new BrowserApplicationSubmitError(unavailable)
    }
    if (result.status !== "submitted") throw new BrowserApplicationSubmitError({ ...unavailable, status: result.status })
    return { confirmationId: input.confirmationId }
  }
}
