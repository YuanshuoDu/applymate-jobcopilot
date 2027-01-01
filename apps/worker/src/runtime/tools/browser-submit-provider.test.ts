import { describe, expect, it, vi } from "vitest"

import { BrowserApplicationSubmitError, createBrowserApplicationSubmitProvider, createReviewedBrowserSubmitProvider } from "./browser-submit-provider.js"
import type { SubmissionRequestIntent } from "../../flows/submission-intent.js"

describe("createBrowserApplicationSubmitProvider", () => {
  it("returns a durable browser confirmation only after a submitted result", async () => {
    const guard = vi.fn().mockResolvedValue(true)
    const intent: SubmissionRequestIntent = { url: "https://jobs.example/api/applications", method: "POST" }
    const run = vi.fn(async (beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>) => {
      expect(await beforeSubmit(intent)).toBe(true)
      return { status: "submitted" as const, durationMs: 1 }
    })
    const provider = createBrowserApplicationSubmitProvider({ run, confirmationId: "application:task-1", postSubmitUrl: () => "https://jobs.example/confirmation" })
    await expect(provider({ target: {} as never, artifact: {} as never, context: {} as never, beforeSubmit: guard })).resolves.toEqual({ confirmationId: "application:task-1", postSubmitUrl: "https://jobs.example/confirmation" })
    expect(run).toHaveBeenCalledOnce()
    expect(guard).toHaveBeenCalledOnce()
    expect(guard).toHaveBeenCalledWith(intent)
  })

  it.each(["manual", "submission_blocked", "failed"] as const)("fails closed for %s", async status => {
    const result = { status, error: "not confirmed", durationMs: 1 } as const
    const provider = createBrowserApplicationSubmitProvider({ run: vi.fn().mockResolvedValue(result), confirmationId: "application:task-1", postSubmitUrl: () => "" })
    await expect(provider({ target: {} as never, artifact: {} as never, context: {} as never, beforeSubmit: vi.fn() })).rejects.toMatchObject({
      provider: "browser",
      statusCode: status === "submission_blocked" ? 412 : 409,
      code: status === "submission_blocked" ? "browser_412" : status === "manual" ? "browser_manual" : "browser_failed",
    })
  })
})

describe("private reviewed browser submit provider", () => {
  const approvedApplyUrl = "https://boards.greenhouse.io/example/jobs/123"
  const reviewedCoverLetter = "Approved private text.\nRésumé."
  const createInput = (signal = new AbortController().signal) => ({
    reviewedCoverLetter, target: { applyUrl: approvedApplyUrl }, context: { signal }, beforeSubmit: vi.fn(),
  })

  it("passes the verified text, actual target, signal, and existing guard only to the dedicated runner", async () => {
    const request = createInput()
    const run = vi.fn().mockResolvedValue({ status: "submitted", durationMs: 1 })
    const provider = createReviewedBrowserSubmitProvider({ run, confirmationId: "application:task-1" })
    const result = await provider(request)
    expect(run).toHaveBeenCalledExactlyOnceWith({
      reviewedCoverLetter, approvedApplyUrl, signal: request.context.signal, beforeSubmit: request.beforeSubmit,
    })
    expect(result).toEqual({ confirmationId: "application:task-1" })
  })

  it("rejects absent material and Stop without calling either browser runner", async () => {
    const run = vi.fn()
    const provider = createReviewedBrowserSubmitProvider({ run, confirmationId: "application:task-1" })
    await expect(provider({ ...createInput(), reviewedCoverLetter: "" })).rejects.toMatchObject({ code: "browser_manual" })
    await expect(provider(createInput(AbortSignal.abort()))).rejects.toMatchObject({ code: "browser_manual" })
    expect(run).not.toHaveBeenCalled()
  })

  it("keeps private text out of browser failures while preserving the existing blocked code", async () => {
    const run = vi.fn().mockResolvedValueOnce({ status: "submission_blocked", error: reviewedCoverLetter, durationMs: 1 })
      .mockRejectedValueOnce(new Error(reviewedCoverLetter))
    const provider = createReviewedBrowserSubmitProvider({ run, confirmationId: "application:task-1" })
    await expect(provider(createInput())).rejects.toMatchObject({ code: "browser_412", message: "Reviewed submission could not be verified." })
    await expect(provider(createInput())).rejects.toMatchObject({ code: "browser_manual", message: "Reviewed submission could not be verified." })
  })
})
