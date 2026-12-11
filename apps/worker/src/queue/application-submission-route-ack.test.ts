import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isReviewedSubmissionStartAck, observeApplicationSubmissionRouteStage, waitForSubmissionAcknowledgement,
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
});
