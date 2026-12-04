import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";
import { withCloakContext } from "../cloak/pool.js";
import { applicationTaskStillActive } from "../db/application-task-state.js";
import { detectCaptcha } from "../cloak/captcha.js";
import { evaluateUnattendedApplyControl } from "./unattended-apply-control.js";
import { createApplicationSubmissionRouteHandler } from "./application-submission-route-gate.js";
import type { ReviewedGreenhouseSubmitFormIntent } from "./reviewed-greenhouse-submit-request.js";
import { runApplyBrowserStrategy, runApplySubmitStrategy } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import { isAllowedAtsDestination, runApplyBrowserSession, runCompletedFillBrowserSession } from "./apply-browser-session.js";
import * as completedFill from "./application-completed-fill-browser.js";

vi.mock("../cloak/pool.js", () => ({ withCloakContext: vi.fn() }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn(() => ({})) }));
vi.mock("../db/application-task-state.js", () => ({ applicationTaskStillActive: vi.fn() }));
vi.mock("../cloak/captcha.js", () => ({ detectCaptcha: vi.fn() }));
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn() }));
vi.mock("./application-submission-route-gate.js", () => ({ createApplicationSubmissionRouteHandler: vi.fn(() => vi.fn()) }));
vi.mock("./apply-browser-strategy.js", () => ({
  runApplyBrowserStrategy: vi.fn(),
  runApplySubmitStrategy: vi.fn(),
}));
vi.mock("./apply-job-outcomes.js", () => ({ persistApplyJobOutcome: vi.fn() }));

describe("application destination guard", () => {
  it("keeps ATS host checks exact and HTTPS-only", () => {
    expect(isAllowedAtsDestination("https://boards.greenhouse.io/acme", "greenhouse", "https://apply.example")).toBe(true);
    expect(isAllowedAtsDestination("https://greenhouse.io.evil.test/apply", "greenhouse", "https://apply.example")).toBe(false);
    expect(isAllowedAtsDestination("http://jobs.lever.co/acme", "lever", "https://apply.example")).toBe(false);
  });

  it("keeps unknown ATS destinations on the approved origin", () => {
    expect(isAllowedAtsDestination("https://apply.example/form", null, "https://apply.example/job")).toBe(true);
    expect(isAllowedAtsDestination("https://other.example/form", null, "https://apply.example/job")).toBe(false);
  });
});

describe("reviewed Greenhouse route protection", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps live ownership before navigation and arms the exact reviewed form before click", async () => {
    const observed: string[] = [];
    const page = {
      goto: vi.fn(async () => { observed.push("goto"); }), url: () => "https://boards.greenhouse.io/acme/apply",
      context: () => browserContext, mainFrame: () => frame, evaluate: vi.fn(async () => false),
      close: vi.fn(), title: vi.fn(async () => "Application"),
    } as unknown as Page;
    const browserContext = { pages: () => [page], route: vi.fn(async () => undefined), unroute: vi.fn(async () => undefined), close: vi.fn() };
    const frame = {};
    vi.mocked(withCloakContext).mockImplementation(async (_userId, work) => work(page));
    vi.mocked(applicationTaskStillActive).mockImplementation(async () => { observed.push("active"); return true; });
    vi.mocked(detectCaptcha).mockResolvedValue(false);
    vi.mocked(evaluateUnattendedApplyControl).mockResolvedValue({ allowed: true } as never);

    const state = {
      activePageCloseRef: { current: null }, activeSubmissionContextClose: null, stopController: new AbortController(),
      turnStopped: false, submissionFenceUnavailable: false, submissionTaskInactive: false,
      armedSubmissionIntent: null, submissionCandidateSeen: false, submissionRequestStarted: false,
      queueCatchStarted: false, submissionRouteState: { work: null, cleanup: null },
      submissionAcknowledgementUncertain: false, submissionSuperseded: false, challengeBoundary: null,
      flow: "greenhouse",
      approvedTurnScope: { userId: "user", sessionId: "session", turnId: "turn", workerTaskId: "worker", executionId: "execution" },
      submissionFenceTimer: null, submissionClaimed: false,
    } as Record<string, unknown>;
    const context = {
      payload: { applicationTaskId: "app", operation: "submit", userId: "user", jobId: "job", applyUrl: "https://boards.greenhouse.io/acme/apply", dryRun: false, resumePath: "/resume.pdf", receiptId: "receipt", constraintHash: "a".repeat(64), sessionId: "session", fillTurnId: "turn" },
      taskContext: { applyUrl: "https://boards.greenhouse.io/acme/apply", persona: {}, jobTitle: "Engineer", jobCompany: "Acme", jobKeywords: "", coverLetterText: null, resumeTempPath: "/resume.pdf", confirmedAnswers: {} },
      state, startedAt: Date.now(), submissionIdentity: { applicationTaskId: "app", userId: "user", jobId: "job", sessionId: "session", fillTurnId: "turn", approvalId: "receipt", constraintHash: "a".repeat(64) },
      isQueuePaused: async () => false, lifecycle: { closeActivePage: vi.fn(async () => undefined) },
    };
    const intent: ReviewedGreenhouseSubmitFormIntent = { destination: { url: "https://boards.greenhouse.io/acme/submit", method: "POST" }, fieldName: "cover_letter", fieldValue: "approved private letter", attachment: { fieldName: "resume", filename: "resume.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.7") } };
    vi.mocked(createApplicationSubmissionRouteHandler).mockImplementation(() => { observed.push("arm"); return vi.fn(); });
    vi.mocked(runApplyBrowserStrategy).mockImplementation(async (_context, _page, _task, challenge, guard, reviewed) => {
      if (!await challenge() || !guard || !await guard(intent.destination)) return { status: "failed", turns: 0, durationMs: 1, log: [] };
      return reviewed && await reviewed.onBeforeSubmit(intent) ? { status: "manual", turns: 0, durationMs: 1, log: [] } : { status: "failed", turns: 0, durationMs: 1, log: [] };
    });
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) =>
      reviewed ? reviewed("approved private letter", async () => true) : { status: "failed", turns: 0, durationMs: 1, log: [] });

    await runApplyBrowserSession(context as never);
    const call = vi.mocked(createApplicationSubmissionRouteHandler).mock.lastCall;
    expect(observed.indexOf("active")).toBeLessThan(observed.indexOf("goto"));
    expect(call?.[5]).toEqual({ kind: "reviewed-required", formIntent: intent, approvedLetter: "approved private letter" });
    expect(state.armedSubmissionIntent).toEqual(intent.destination);
    expect(JSON.stringify(state.armedSubmissionIntent)).not.toContain("approved private letter");
    if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer as ReturnType<typeof setTimeout>);
  });
});

it("keeps the staged session on its private outcome path when route setup fails", async () => {
  vi.clearAllMocks();
  const browserContext = { pages: vi.fn(), route: vi.fn(async () => { throw new Error("private-sentinel"); }), unroute: vi.fn(), close: vi.fn() };
  const page = { goto: vi.fn(), url: () => "https://boards.greenhouse.io/acme/apply", context: () => browserContext,
    mainFrame: () => ({}), evaluate: vi.fn(async () => false), close: vi.fn(), title: vi.fn(async () => "Application") } as unknown as Page;
  browserContext.pages.mockReturnValue([page]);
  vi.mocked(withCloakContext).mockImplementation(async (_user, work) => work(page));
  vi.mocked(applicationTaskStillActive).mockResolvedValue(true); vi.mocked(detectCaptcha).mockResolvedValue(false);
  vi.mocked(evaluateUnattendedApplyControl).mockResolvedValue({ allowed: true } as never);
  const state = { activePageCloseRef: { current: null }, stopController: new AbortController(), turnStopped: false,
    submissionFenceUnavailable: false, queueCatchStarted: false, armedSubmissionIntent: null, submissionCandidateSeen: false,
    submissionRequestStarted: false, approvedTurnScope: {}, submissionRouteState: { cleanup: null }, flow: "greenhouse" };
  const context = { payload: { applicationTaskId: "task", operation: "submit", userId: "owner", jobId: "job", applyUrl: page.url() },
    taskContext: { applyUrl: page.url(), persona: {}, jobTitle: "Engineer", jobCompany: "Acme", jobKeywords: "", confirmedAnswers: {} },
    state, isQueuePaused: async () => false };
  const options = { scope: { userId: "owner" } } as unknown as completedFill.CompletedFillBrowserOptions;
  const validate = vi.spyOn(completedFill, "validateCompletedFillBrowserOptions").mockReturnValue(options);
  const current = vi.spyOn(completedFill, "isCurrentCompletedFillBrowser").mockReturnValue(true);
  const staged = vi.spyOn(completedFill, "runCompletedFillBrowserStrategy").mockImplementation(async (_context, _page, _options, _reviewed, arm) => {
    await arm({ url: "https://boards.greenhouse.io/acme/submit", method: "POST" }, {} as never, () => true);
    return completedFill.UNVERIFIED_COMPLETED_FILL_BROWSER;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await expect(runCompletedFillBrowserSession(context as never, options)).resolves.toEqual(completedFill.UNVERIFIED_COMPLETED_FILL_BROWSER);
    expect(validate).toHaveBeenCalledOnce(); expect(withCloakContext).toHaveBeenCalledOnce(); expect(applicationTaskStillActive).toHaveBeenCalledTimes(2);
    expect(staged).toHaveBeenCalledOnce(); expect(runApplySubmitStrategy).not.toHaveBeenCalled(); expect(persistApplyJobOutcome).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("private-sentinel");
  } finally { validate.mockRestore(); current.mockRestore(); staged.mockRestore(); warn.mockRestore(); }
});
