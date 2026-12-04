import { afterEach, describe, expect, it, vi } from "vitest";
import { emitReviewedSubmitRouteStage } from "./reviewed-submit-route-observation.js";

describe("emitReviewedSubmitRouteStage", () => {
  const originalCi = process.env.CI;
  const originalEgress = process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED;
  afterEach(() => {
    if (originalCi === undefined) delete process.env.CI; else process.env.CI = originalCi;
    if (originalEgress === undefined) delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED;
    else process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = originalEgress;
    vi.restoreAllMocks();
  });

  it.each([
    [{ requestStarted: false, fenceUnavailable: false, candidateSeen: false, armed: false }, "not_armed"],
    [{ requestStarted: false, fenceUnavailable: false, candidateSeen: false, armed: true }, "armed_no_candidate"],
    [{ requestStarted: false, fenceUnavailable: false, candidateSeen: true, armed: true }, "candidate_without_marker"],
    [{ requestStarted: false, fenceUnavailable: true, candidateSeen: true, armed: true }, "fence_unavailable"],
    [{ requestStarted: true, fenceUnavailable: true, candidateSeen: true, armed: true }, "request_started"],
  ] as const)("emits only the fixed %s category", (flags, stage) => {
    process.env.CI = "true";
    process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = "true";
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    emitReviewedSubmitRouteStage(flags.requestStarted, flags.fenceUnavailable, flags.candidateSeen, flags.armed);
    expect(write).toHaveBeenCalledExactlyOnceWith(`REVIEWED_SUBMIT_ROUTE_STAGE ${stage}\n`);
  });

  it.each([
    ["false", "true"], ["true", undefined], ["1", "true"],
  ] as const)("does not emit unless both isolation flags equal true", (ci, egress) => {
    if (ci === undefined) delete process.env.CI; else process.env.CI = ci;
    if (egress === undefined) delete process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED;
    else process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = egress;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    emitReviewedSubmitRouteStage(false, false, false, false);
    expect(write).not.toHaveBeenCalled();
  });

  it("does not change route behavior if stdout rejects diagnostics", () => {
    process.env.CI = "true";
    process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED = "true";
    vi.spyOn(process.stdout, "write").mockImplementation(() => { throw new Error("private output failure"); });
    expect(() => emitReviewedSubmitRouteStage(false, false, false, false)).not.toThrow();
  });
});
