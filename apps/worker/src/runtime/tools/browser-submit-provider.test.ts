import { describe, expect, it, vi } from "vitest"

import { BrowserApplicationSubmitError, createBrowserApplicationSubmitProvider, createReviewedBrowserApplicationSubmitProvider } from "./browser-submit-provider.js"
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

describe("createReviewedBrowserApplicationSubmitProvider", () => {
  it("passes the exact private letter only to the reviewed runner and uses its durable confirmation", async () => {
    const approvedLetter = "Exact approved letter."
    const beforeSubmit = vi.fn().mockResolvedValue(true)
    const run = vi.fn(async (content: string, guard: (intent?: SubmissionRequestIntent) => Promise<boolean>) => {
      expect(content).toBe(approvedLetter)
      expect(await guard({ url: "https://boards.greenhouse.io/acme/apply", method: "POST" })).toBe(true)
      return { status: "submitted" as const, durationMs: 1 }
    })
    const provider = createReviewedBrowserApplicationSubmitProvider({
      run, confirmationId: "application:task-1", postSubmitUrl: () => "https://boards.greenhouse.io/acme/confirmation",
    })
    await expect(provider({ reviewedCoverLetter: approvedLetter, beforeSubmit })).resolves.toEqual({
      confirmationId: "application:task-1", postSubmitUrl: "https://boards.greenhouse.io/acme/confirmation",
    })
    expect(run).toHaveBeenCalledOnce()
    expect(beforeSubmit).toHaveBeenCalledOnce()
  })

  it.each(["manual", "submission_blocked", "failed"] as const)("never reports a provider success for %s", async status => {
    const provider = createReviewedBrowserApplicationSubmitProvider({
      run: vi.fn().mockResolvedValue({ status, error: "private runner detail", durationMs: 1 }),
      confirmationId: "application:task-1", postSubmitUrl: () => "",
    })
    await expect(provider({ reviewedCoverLetter: "approved", beforeSubmit: vi.fn() })).rejects.toBeInstanceOf(BrowserApplicationSubmitError)
  })

  it.each([
    ["Reviewed cover letter could not be safely filled.", "reviewed_cover_letter_field"],
    ["Reviewed application resume could not be safely bound.", "reviewed_pdf_binding"],
    ["Reviewed application resume is unavailable.", "reviewed_pdf_unavailable"],
    ["No submit button found", "submit_control_missing"],
    [undefined, "unconfirmed_outcome"],
    ["private runner detail", "other"],
  ] as const)("emits only the fixed reviewed manual category for %s", async (error, stage) => {
    const previousCi = process.env.CI
    const previousEgress = process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
    process.env.CI = "true"
    process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = "true"
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      const provider = createReviewedBrowserApplicationSubmitProvider({
        run: vi.fn().mockResolvedValue({ status: "manual", ...(error === undefined ? {} : { error }), durationMs: 1 }),
        confirmationId: "application:task-1", postSubmitUrl: () => "",
      })
      await expect(provider({ reviewedCoverLetter: "approved", beforeSubmit: vi.fn() })).rejects.toMatchObject({ code: "browser_manual" })
      expect(write).toHaveBeenCalledExactlyOnceWith(`REVIEWED_BROWSER_MANUAL_STAGE ${stage}\n`)
    } finally {
      write.mockRestore()
      if (previousCi === undefined) delete process.env.CI
      else process.env.CI = previousCi
      if (previousEgress === undefined) delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
      else process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = previousEgress
    }
  })

  it("keeps the stage private outside the existing isolated CI environment", async () => {
    const previousCi = process.env.CI
    const previousEgress = process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
    process.env.CI = "true"
    delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      const provider = createReviewedBrowserApplicationSubmitProvider({
        run: vi.fn().mockResolvedValue({ status: "manual", error: "No submit button found", durationMs: 1 }),
        confirmationId: "application:task-1", postSubmitUrl: () => "",
      })
      await expect(provider({ reviewedCoverLetter: "approved", beforeSubmit: vi.fn() })).rejects.toMatchObject({ code: "browser_manual" })
      expect(write).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
      if (previousCi === undefined) delete process.env.CI
      else process.env.CI = previousCi
      if (previousEgress === undefined) delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
      else process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = previousEgress
    }
  })

  it("does not add reviewed stage output to the ordinary browser provider", async () => {
    const previousCi = process.env.CI
    const previousEgress = process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
    process.env.CI = "true"
    process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = "true"
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      const provider = createBrowserApplicationSubmitProvider({
        run: vi.fn().mockResolvedValue({ status: "manual", error: "No submit button found", durationMs: 1 }),
        confirmationId: "application:task-1", postSubmitUrl: () => "",
      })
      await expect(provider({ target: {} as never, artifact: {} as never, context: {} as never, beforeSubmit: vi.fn() })).rejects.toMatchObject({ code: "browser_manual" })
      expect(write).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
      if (previousCi === undefined) delete process.env.CI
      else process.env.CI = previousCi
      if (previousEgress === undefined) delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED
      else process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = previousEgress
    }
  })
})
