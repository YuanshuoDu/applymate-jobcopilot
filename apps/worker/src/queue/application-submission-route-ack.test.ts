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

  it("reports only fixed categories for known Chromium network failures", () => {
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST", "true");
    const cases = [
      ["net::ERR_FAILED", "request_failed_generic"],
      ["net::ERR_CONNECTION_CLOSED", "request_failed_connection_closed"],
      ["net::ERR_CONNECTION_ABORTED", "request_failed_connection_aborted"],
      ["net::ERR_CONNECTION_FAILED", "request_failed_connection_failed"],
      ["net::ERR_CONNECTION_TIMED_OUT", "request_failed_connection_timed_out"],
      ["net::ERR_TIMED_OUT", "request_failed_timed_out"],
      ["net::ERR_NETWORK_CHANGED", "request_failed_network_changed"],
      ["net::ERR_INTERNET_DISCONNECTED", "request_failed_internet_disconnected"],
      ["net::ERR_ADDRESS_UNREACHABLE", "request_failed_address_unreachable"],
      ["net::ERR_SOCKET_NOT_CONNECTED", "request_failed_socket"],
      ["net::ERR_EMPTY_RESPONSE", "request_failed_empty_response"],
      ["net::ERR_NETWORK_ACCESS_DENIED", "request_failed_blocked"],
      ["net::ERR_UNLISTED_TEST", "request_failed_network"],
    ] as const;
    for (const [errorText, expected] of cases) {
      const page = new EventEmitter();
      const target = { failure: () => ({ errorText }) } as unknown as Request;
      const observe = vi.fn();
      observeSubmissionRequestFailure(page as unknown as Page, target, observe);
      page.emit("requestfailed", target);
      expect(observe).toHaveBeenCalledExactlyOnceWith(expected);
      expect(JSON.stringify(observe.mock.calls)).not.toContain(errorText.slice("net::ERR_".length));
    }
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
