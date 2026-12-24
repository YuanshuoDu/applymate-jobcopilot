import { describe, expect, it, vi } from "vitest"
import {
  isReviewedSubmissionRunnerPhase,
  isReviewedSubmissionRoutePhase,
  isReviewedSubmissionStartAck,
  observeReviewedSubmissionRunner,
  reportReviewedSubmissionRoutePhase,
  reviewedSubmissionFenceRoutePhase,
  waitForSubmissionAcknowledgement,
} from "./application-submission-route-protocol.js"

describe("reviewed submission route protocol", () => {
  it("accepts only the fixed route phase vocabulary", () => {
    expect(isReviewedSubmissionRoutePhase("candidate_request")).toBe(true)
    expect(isReviewedSubmissionRoutePhase("release_invoked")).toBe(true)
    expect(isReviewedSubmissionRunnerPhase("reviewed_runner_started")).toBe(true)
    expect(isReviewedSubmissionRoutePhase("reviewed_runner_returned_route_work_present")).toBe(true)
    expect(isReviewedSubmissionRunnerPhase("reviewed_runner_returned_route_work_absent private")).toBe(false)
    expect(isReviewedSubmissionRoutePhase(reviewedSubmissionFenceRoutePhase({ phase: "marker", denial: "material_invalid" }))).toBe(true)
    expect(reviewedSubmissionFenceRoutePhase({ phase: "marker", denial: "attempt_state_not_reserved" }))
      .toBe("fence_marker_attempt_state_not_reserved")
    expect(reviewedSubmissionFenceRoutePhase({ phase: "boundary", denial: "attempt_rows_multiple" }))
      .toBe("fence_boundary_attempt_rows_multiple")
    expect(reviewedSubmissionFenceRoutePhase({ phase: "boundary", denial: "source_mismatch" })).toBe("fence_boundary_source_mismatch")
    expect(isReviewedSubmissionRoutePhase("private request body")).toBe(false)
    expect(isReviewedSubmissionRoutePhase(null)).toBe(false)
  })

  it("keeps observer errors outside route decisions", () => {
    const observer = vi.fn(() => { throw new Error("private observer failure") })
    expect(() => reportReviewedSubmissionRoutePhase(observer, "verification_rejected")).not.toThrow()
    expect(observer).toHaveBeenCalledExactlyOnceWith("verification_rejected")
  })

  it("reports only runner outcome and route-work presence without changing a returned result", async () => {
    const observer = vi.fn()
    const result = await observeReviewedSubmissionRunner(async () => "result", () => true, observer)
    expect(result).toBe("result")
    expect(observer.mock.calls).toEqual([
      ["reviewed_runner_started"], ["reviewed_runner_returned_route_work_present"],
    ])
  })

  it("keeps thrown runner errors and observer failures outside route decisions", async () => {
    const error = new Error("private runner error")
    const observer = vi.fn(() => { throw new Error("private observer error") })
    await expect(observeReviewedSubmissionRunner(() => Promise.reject(error), () => false, observer)).rejects.toBe(error)
    expect(observer.mock.calls).toEqual([
      ["reviewed_runner_started"], ["reviewed_runner_threw_route_work_absent"],
    ])
  })

  it("accepts only the exact start acknowledgement for its attempt", () => {
    const ack = { status: "started", attemptToken: "attempt-token" }
    expect(isReviewedSubmissionStartAck(ack, "attempt-token")).toBe(true)
    expect(isReviewedSubmissionStartAck({ ...ack, extra: true }, "attempt-token")).toBe(false)
    expect(isReviewedSubmissionStartAck(ack, "other-token")).toBe(false)
    expect(isReviewedSubmissionStartAck({ status: "started", attemptToken: "" }, "")).toBe(false)
  })

  it("does not start an acknowledgement when Stop is already signaled", async () => {
    const stop = new AbortController()
    stop.abort(new Error("stopped"))
    const start = vi.fn(async () => "started")
    await expect(waitForSubmissionAcknowledgement(start, stop.signal)).rejects.toThrow("stopped")
    expect(start).not.toHaveBeenCalled()
  })
})
