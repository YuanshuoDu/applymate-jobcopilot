import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page, Request } from "playwright-core";
import {
  isReviewedSubmissionStartAck, observeApplicationSubmissionRouteStage, observeSubmissionRequestFailure, waitForSubmissionAcknowledgement,
} from "./application-submission-route-ack.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("application submission route acknowledgement", () => {
  it("keeps the fixed stage observer disabled outside the guarded full-loop fixture", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "false");
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    observeApplicationSubmissionRouteStage("start_fence_ready");
    expect(write).not.toHaveBeenCalled();
  });

  it("emits only bounded fixed stages under the explicit test observer", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "true");
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    for (let index = 0; index < 12; index += 1) observeApplicationSubmissionRouteStage("continuation_started");
    expect(write).toHaveBeenCalledTimes(8);
    expect(write.mock.calls.every(([line]) => line === "APPLICATION_SUBMISSION_ROUTE_STAGE continuation_started\n")).toBe(true);
  });

  it("preserves continuation ACK and stop rejection semantics", async () => {
    const stop = new AbortController();
    await expect(waitForSubmissionAcknowledgement(async () => "sent", stop.signal)).resolves.toBe("sent");
    const stopped = new AbortController();
    stopped.abort(new Error("stop"));
    await expect(waitForSubmissionAcknowledgement(async () => "sent", stopped.signal)).rejects.toThrow("stop");
  });

  it("accepts only the exact closed reviewed start ACK", () => {
    const token = "attempt-token";
    expect(isReviewedSubmissionStartAck({ status: "started", attemptToken: token }, token)).toBe(true);
    expect(isReviewedSubmissionStartAck({ status: "started", attemptToken: token, extra: true }, token)).toBe(false);
    expect(isReviewedSubmissionStartAck({ status: "started", attemptToken: "other" }, token)).toBe(false);
  });

  it("observes only the exact request failure and reduces it to a fixed category", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "true");
    const page = new EventEmitter();
    const target = { failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }) } as unknown as Request;
    const other = { failure: () => ({ errorText: "secret detail" }) } as unknown as Request;
    const observe = vi.fn();
    observeSubmissionRequestFailure(page as unknown as Page, target, observe);
    page.emit("requestfailed", other);
    expect(observe).not.toHaveBeenCalled();
    page.emit("requestfailed", target);
    expect(observe).toHaveBeenCalledExactlyOnceWith("request_failed_connection_refused");
    expect(page.listenerCount("requestfailed")).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
  });

  it("distinguishes Chromium's generic failure from other unlisted network errors", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "true");
    const page = new EventEmitter();
    const target = { failure: () => ({ errorText: "net::ERR_FAILED" }) } as unknown as Request;
    const observe = vi.fn();
    observeSubmissionRequestFailure(page as unknown as Page, target, observe);
    page.emit("requestfailed", target);
    expect(observe).toHaveBeenCalledExactlyOnceWith("request_failed_generic");
    expect(JSON.stringify(observe.mock.calls)).not.toContain("ERR_FAILED");

    const unknownPage = new EventEmitter();
    const unknown = { failure: () => ({ errorText: "net::ERR_UNLISTED_TEST" }) } as unknown as Request;
    const observeUnknown = vi.fn();
    observeSubmissionRequestFailure(unknownPage as unknown as Page, unknown, observeUnknown);
    unknownPage.emit("requestfailed", unknown);
    expect(observeUnknown).toHaveBeenCalledExactlyOnceWith("request_failed_network");
    expect(JSON.stringify(observeUnknown.mock.calls)).not.toContain("UNLISTED_TEST");
  });

  it("does not register request diagnostics when the guarded observer is disabled", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "false");
    const page = new EventEmitter();
    const target = { failure: () => ({ errorText: "net::ERR_ABORTED" }) } as unknown as Request;
    observeSubmissionRequestFailure(page as unknown as Page, target, vi.fn());
    expect(page.listenerCount("requestfailed")).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
  });
});
