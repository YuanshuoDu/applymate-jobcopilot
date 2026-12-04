import { beforeEach, describe, expect, it, vi } from "vitest";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { createPgApplicationSubmitTool } from "../runtime/tools/application-submit-tool.js";
import { createBrowserApplicationSubmitProvider, createReviewedBrowserApplicationSubmitProvider } from "../runtime/tools/browser-submit-provider.js";
import { runApplyBrowserStrategy, runApplySubmitStrategy } from "./apply-browser-strategy.js";

vi.mock("../flows/greenhouse-flow.js", () => ({ runGreenhouseFlow: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../runtime/tools/application-submit-tool.js", () => ({ createPgApplicationSubmitTool: vi.fn(() => ({ execute: vi.fn(async () => ({ status: "failed", errorCode: "submission_attempt_fenced" })) })) }));
vi.mock("../runtime/tools/browser-submit-provider.js", () => ({
  createBrowserApplicationSubmitProvider: vi.fn(() => vi.fn()),
  createReviewedBrowserApplicationSubmitProvider: vi.fn(() => vi.fn()),
}));

describe("apply browser strategy", () => {
  beforeEach(() => {
    vi.mocked(runGreenhouseFlow).mockReset();
    vi.mocked(createPgApplicationSubmitTool).mockClear();
    vi.mocked(createBrowserApplicationSubmitProvider).mockClear();
    vi.mocked(createReviewedBrowserApplicationSubmitProvider).mockClear();
  });

  it("keeps the known Greenhouse flow ahead of the AI fallback", async () => {
    const result = { status: "manual" as const, turns: 0, durationMs: 4, error: "review", log: [] };
    vi.mocked(runGreenhouseFlow).mockResolvedValue(result);
    const context = {
      payload: { operation: "fill", userId: "user", dryRun: false },
      taskContext: { applyUrl: "https://boards.greenhouse.io/acme" },
      state: { flow: "greenhouse", usedFlow: null, challengeBoundary: null },
    } as never;
    const task = {
      jobId: "job",
      applyUrl: "https://boards.greenhouse.io/acme",
      persona: {},
      jobTitle: "Engineer",
      jobCompany: "Acme",
      resumePath: "/resume.pdf",
    };

    await expect(runApplyBrowserStrategy(context, {} as never, task, async () => true)).resolves.toBe(result);
    expect(runGreenhouseFlow).toHaveBeenCalledOnce();
    expect(vi.mocked(runGreenhouseFlow).mock.calls[0]?.[1]).toBe(task);
  });

  it("only advertises the reviewed provider for a live Greenhouse submit strategy", async () => {
    const runReviewedBrowserFlow = vi.fn(async () => ({ status: "manual" as const, turns: 0, durationMs: 1, log: [] }));
    for (const [flow, dryRun, expected] of [["greenhouse", false, true], ["lever", false, false], ["greenhouse", true, false]] as const) {
      const context = submitContext(flow, dryRun);
      const runBrowserFlow = vi.fn(async () => ({ status: "manual" as const, turns: 0, durationMs: 1, log: [] }));
      await runApplySubmitStrategy(context, { url: () => "https://boards.greenhouse.io/acme" } as never, runBrowserFlow, runReviewedBrowserFlow);
      const options = vi.mocked(createPgApplicationSubmitTool).mock.lastCall?.[0] as { submitReviewed?: unknown } | undefined;
      expect(Boolean(options && Object.hasOwn(options, "submitReviewed"))).toBe(expected);
    }
    expect(runReviewedBrowserFlow).not.toHaveBeenCalled();
    expect(createReviewedBrowserApplicationSubmitProvider).toHaveBeenCalledOnce();
  });

  it("runs the reviewed Greenhouse callback only after the tool's current-attempt guard", async () => {
    const result = { status: "manual" as const, turns: 0, durationMs: 1, log: [] };
    vi.mocked(runGreenhouseFlow).mockResolvedValue(result);
    const context = {
      payload: { operation: "submit", userId: "user", dryRun: false },
      taskContext: { applyUrl: "https://boards.greenhouse.io/acme" },
      state: { flow: "greenhouse", usedFlow: null, challengeBoundary: null, stopController: new AbortController() },
    } as never;
    const typedGuard = vi.fn().mockResolvedValue(true);
    const armReviewed = vi.fn().mockResolvedValue(true);
    await expect(runApplyBrowserStrategy(context, {} as never, {
      jobId: "job", applyUrl: "https://boards.greenhouse.io/acme", persona: {}, jobTitle: "Engineer", jobCompany: "Acme", resumePath: "/resume.pdf",
    }, async () => true, typedGuard, { content: "private approved letter", onBeforeSubmit: armReviewed })).resolves.toBe(result);
    const reviewed = vi.mocked(runGreenhouseFlow).mock.calls[0]?.[2];
    expect(reviewed).toBeDefined();
    await expect(reviewed!.onBeforeSubmit!({
      destination: { url: "https://boards.greenhouse.io/acme/apply", method: "POST" },
      fieldName: "cover_letter", fieldValue: "private approved letter",
      attachment: { fieldName: "resume", filename: "resume.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.7") },
    })).resolves.toBe(true);
    expect(typedGuard).toHaveBeenCalledExactlyOnceWith({ url: "https://boards.greenhouse.io/acme/apply", method: "POST" });
    expect(armReviewed).toHaveBeenCalledOnce();
  });

  it("rejects a reviewed form request outside HTTPS Greenhouse before arming", async () => {
    vi.mocked(runGreenhouseFlow).mockResolvedValue({ status: "manual", turns: 0, durationMs: 1, log: [] });
    const context = {
      payload: { operation: "submit", userId: "user", dryRun: false }, taskContext: { applyUrl: "https://boards.greenhouse.io/acme" },
      state: { flow: "greenhouse", usedFlow: null, challengeBoundary: null, stopController: new AbortController() },
    } as never;
    const typedGuard = vi.fn().mockResolvedValue(true), armReviewed = vi.fn().mockResolvedValue(true);
    await runApplyBrowserStrategy(context, {} as never, {
      jobId: "job", applyUrl: "https://boards.greenhouse.io/acme", persona: {}, jobTitle: "Engineer", jobCompany: "Acme", resumePath: "/resume.pdf",
    }, async () => true, typedGuard, { content: "approved", onBeforeSubmit: armReviewed });
    const reviewed = vi.mocked(runGreenhouseFlow).mock.calls[0]?.[2];
    await expect(reviewed!.onBeforeSubmit!({
      destination: { url: "http://evil.example/submit", method: "POST" }, fieldName: "cover_letter", fieldValue: "approved",
    })).resolves.toBe(false);
    expect(typedGuard).not.toHaveBeenCalled();
    expect(armReviewed).not.toHaveBeenCalled();
  });
});

function submitContext(flow: string, dryRun: boolean) {
  const identity = { applicationTaskId: "app", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn", approvalId: "receipt", constraintHash: "a".repeat(64) };
  return {
    payload: { operation: "submit", applicationTaskId: "app", userId: "user", jobId: "job", receiptId: "receipt", constraintHash: "a".repeat(64), dryRun },
    submissionIdentity: identity, startedAt: Date.now(),
    state: { approvedTurnScope: { sessionId: "session", turnId: "turn" }, flow, stopController: new AbortController(), submissionRouteState: { work: null }, submissionAcknowledgementUncertain: false, queueCatchStarted: false, usedFlow: null },
  } as never;
}
