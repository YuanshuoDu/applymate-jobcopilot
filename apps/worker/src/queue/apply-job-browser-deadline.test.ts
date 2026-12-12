import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitApplyBrowserExecution } from "./apply-job-browser-deadline.js";

describe("awaitApplyBrowserExecution", () => {
  afterEach(() => vi.useRealTimers());

  it("clears the deadline after browser execution succeeds", async () => {
    vi.useFakeTimers();

    await expect(awaitApplyBrowserExecution(Promise.resolve(), 300_000)).resolves.toBeUndefined();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline and preserves a browser rejection", async () => {
    vi.useFakeTimers();
    const failure = new Error("browser failed");

    await expect(awaitApplyBrowserExecution(Promise.reject(failure), 300_000)).rejects.toBe(failure);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects at the configured deadline with the existing timeout error", async () => {
    vi.useFakeTimers();
    const deadline = 300_000;
    const execution = awaitApplyBrowserExecution(new Promise<void>(() => undefined), deadline);
    const timedOut = expect(execution).rejects.toThrow("Apply timeout: exceeded 5 minutes");

    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);

    await timedOut;
    expect(vi.getTimerCount()).toBe(0);
  });
});
