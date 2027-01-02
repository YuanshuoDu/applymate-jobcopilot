import type { Frame, Page, Request, Route } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { acquireApplicationSubmissionStartFence } from "../runtime/interrupt/application-submission-probe.js";
import { runApplySubmitStrategy, type ReviewedBrowserSubmission } from "./apply-browser-strategy.js";
import { persistApplyJobOutcome } from "./apply-job-outcomes.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import type { ReviewedSubmissionRelease } from "./application-submission-route-gate.js";
import type { ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import { isAllowedAtsDestination, prepareReviewedRequestProtection } from "./application-submission-route-protocol.js";
import {
  runApplyBrowserSession, type ProtectReviewedSubmitTransport,
} from "./apply-browser-session.js";

vi.mock("../cloak/pool.js", () => ({ withCloakContext: vi.fn() }));
vi.mock("../cloak/captcha.js", () => ({ detectCaptcha: vi.fn().mockResolvedValue(false) }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn() }));
vi.mock("../db/application-task-state.js", () => ({ applicationTaskStillActive: vi.fn().mockResolvedValue(true) }));
vi.mock("../db/reviewed-application-submit-material.js", () => ({ readReviewedApplicationSubmitSelection: vi.fn() }));
vi.mock("../runtime/interrupt/application-submission-probe.js", () => ({
  acquireApplicationSubmissionStartFence: vi.fn(), isApplicationSubmissionStopped: vi.fn().mockResolvedValue(false),
}));
vi.mock("../flows/greenhouse-flow.js", () => ({ prepareReviewedGreenhouseSubmitForm: vi.fn(), runGreenhouseFlow: vi.fn() }));
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock("./apply-browser-strategy.js", () => ({ runApplySubmitStrategy: vi.fn(), runApplyBrowserStrategy: vi.fn() }));
vi.mock("./apply-job-outcomes.js", () => ({ persistApplyJobOutcome: vi.fn().mockResolvedValue(undefined) }));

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

describe("reviewed private transport handoff", () => {
  const applyUrl = "https://boards.greenhouse.io/acme/jobs/123";
  const form = {
    intent: { url: "https://boards.greenhouse.io/acme/apply", method: "POST" }, submit: vi.fn(),
  };
  const field = { fieldName: "job_application[cover_letter_text]", encoding: "application/x-www-form-urlencoded" } as const;
  const text = "Bonjour résumé team.\nThank you. 📝";
  const manual = { status: "manual", durationMs: 1 } as const;
  const fakeRelease = (attemptToken: string) => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", attemptToken });

  function fixture() {
    const identity = {
      userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
      applicationTaskId: "task", approvalId: "approval", constraintHash: "a".repeat(64),
    };
    const context = {
      submissionIdentity: identity,
      payload: { ...identity, applyUrl, operation: "submit" },
      taskContext: { applyUrl, persona: {}, jobTitle: "Engineer", jobCompany: "Example" },
      state: {
        flow: "greenhouse", approvedTurnScope: identity, armedSubmissionIntent: null,
        stopController: new AbortController(), submissionRouteState: { cleanup: null, work: null }, activePageCloseRef: { current: null },
        submissionCandidateSeen: false, submissionRequestStarted: false, submissionAcknowledgementUncertain: false,
        submissionFenceUnavailable: false, submissionExecutionStartAttempted: false, pendingSubmissionFence: null,
        queueCatchStarted: false, turnStopped: false,
      },
      lifecycle: { closeActivePage: vi.fn(), releaseSubmissionFence: vi.fn(async () => undefined), markSubmissionUncertain: vi.fn().mockResolvedValue("written"), closeActiveSubmissionContext: vi.fn().mockResolvedValue(undefined) },
      isQueuePaused: vi.fn().mockResolvedValue(false),
    } as unknown as ApplyJobRunContext;
    const frame = { page: () => page } as unknown as Frame;
    const browser = { route: vi.fn().mockResolvedValue(undefined), unroute: vi.fn(), close: vi.fn(), pages: () => [page] };
    const page = {
      url: () => applyUrl, goto: vi.fn(), context: () => browser, close: vi.fn(), evaluate: vi.fn().mockResolvedValue(false),
      mainFrame: () => frame,
    } as unknown as Page;
    const client = { query: vi.fn(), release: vi.fn() };
    vi.mocked(getPool).mockReturnValue({ connect: async () => client } as never);
    vi.mocked(withCloakContext).mockImplementation(async (_owner, work) => work(page));
    return { context, page, browser, client, frame };
  }

  beforeEach(() => {
    vi.mocked(acquireApplicationSubmissionStartFence).mockReset().mockResolvedValue({ state: "ready", release: vi.fn() } as never);
    vi.mocked(readReviewedApplicationSubmitSelection).mockReset().mockResolvedValue({ kind: "selected", sourceTurnId: "source" });
    vi.mocked(prepareReviewedGreenhouseSubmitForm).mockReset().mockResolvedValue(form);
    vi.mocked(runApplySubmitStrategy).mockReset().mockResolvedValue(manual);
    vi.mocked(runGreenhouseFlow).mockReset();
  });

  it("fails closed for reviewed source when the existing production entry has no protected transport", async () => {
    const { context } = fixture();
    await runApplyBrowserSession(context);
    expect(prepareReviewedGreenhouseSubmitForm).not.toHaveBeenCalled();
    expect(readReviewedApplicationSubmitSelection).toHaveBeenCalledOnce();
    expect(runApplySubmitStrategy).toHaveBeenCalledWith(context, expect.anything(), expect.any(Function), undefined, true);
  });

  it.each(["legacy", "invalid selector", "unknown form", "different action origin", "transport unavailable", "boolean claim", "readback only"] as const)(
    "keeps the private adapter unavailable for %s", async label => {
      const { context } = fixture();
      const claimed = {
        "transport unavailable": null, "boolean claim": true, "readback only": { verify: () => true },
      };
      const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, attemptToken) => {
        const result = label in claimed ? claimed[label as keyof typeof claimed] : {
          release: fakeRelease(attemptToken), observeReceipt: async (): Promise<ReviewedSubmissionReceipt> => ({ status: "uncertain", attemptToken }),
        };
        return result as Awaited<ReturnType<ProtectReviewedSubmitTransport>>;
      });
      if (label === "legacy") vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValueOnce({ kind: "absent" });
      if (label === "invalid selector") vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValueOnce({ kind: "invalid" });
      if (label === "unknown form") vi.mocked(prepareReviewedGreenhouseSubmitForm).mockResolvedValueOnce(null);
      if (label === "different action origin") vi.mocked(prepareReviewedGreenhouseSubmitForm).mockResolvedValueOnce({
        ...form, intent: { url: "https://outside.example/accept", method: "POST" },
      });
      await runApplyBrowserSession(context, protect);
      expect(protect).toHaveBeenCalledTimes(label in claimed ? 1 : 0);
      expect(runApplySubmitStrategy).toHaveBeenCalledWith(context, expect.anything(), expect.any(Function), undefined, label !== "legacy");
      expect(runGreenhouseFlow).not.toHaveBeenCalled();
    },
  );

  it("installs a pending reviewed request gate before writing and only arms after the tool guard and field binding", async () => {
    const { context, page, browser, client } = fixture();
    let attemptToken = "";
    const release = vi.fn<ReviewedSubmissionRelease>().mockImplementation(async () => ({ status: "started", attemptToken }));
    const observeReceipt = vi.fn(async () => ({ status: "uncertain" as const, attemptToken }));
    const observeRoutePhase = vi.fn();
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
      attemptToken = token;
      return { release, observeReceipt, observeRoutePhase };
    });
    const approve = vi.fn().mockResolvedValue(true);
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, task, reviewed) => {
      expect(task.persona.coverLetter).not.toBe(text);
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
      expect(reviewed.content).toBe(text);
      expect(await reviewed.beforeWrite(form.intent)).toBe(true);
      expect(browser.route).toHaveBeenCalledOnce();
      expect(context.state.armedSubmissionIntent).toBeNull();
      expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
      expect(approve).toHaveBeenCalledExactlyOnceWith(form.intent);
      expect(context.state.armedSubmissionIntent).toEqual(form.intent);
      expect(release).not.toHaveBeenCalled();
      context.state.stopController.abort(new Error("No route started in this test."));
      return manual;
    });
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      expect(protect).toHaveBeenCalledExactlyOnceWith(page, form.intent, expect.any(String));
      if (!reviewed) throw new Error("Missing reviewed provider");
      expect(reviewed.release.observeRoutePhase).toBe(observeRoutePhase);
      return (await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: context.state.stopController.signal,
      }, reviewed.release)).result;
    });
    try { await runApplyBrowserSession(context, protect); } finally {
      if (context.state.submissionFenceTimer) clearTimeout(context.state.submissionFenceTimer);
    }
    expect(client.query).toHaveBeenCalledWith("BEGIN READ ONLY");
    expect(client.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", "owner"]);
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("does not wait for route work when the reviewed runner returns before the attempt is armed", async () => {
    vi.mocked(persistApplyJobOutcome).mockClear();
    const { context, browser } = fixture();
    let attemptToken = "";
    const release = fakeRelease("unarmed-attempt");
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
      attemptToken = token;
      return { release, observeReceipt: async () => ({ status: "uncertain", attemptToken }) };
    });
    vi.mocked(runGreenhouseFlow).mockResolvedValue(manual);
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      return (await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: vi.fn(), signal: context.state.stopController.signal,
      }, reviewed.release)).result;
    });

    await runApplyBrowserSession(context, protect);

    expect(browser.route).not.toHaveBeenCalled();
    expect(context.state.submissionFenceTimer).toBeUndefined();
    expect(persistApplyJobOutcome).toHaveBeenCalledOnce();
  });

  it("preserves a pre-arm reviewed runner error without waiting for route work", async () => {
    vi.mocked(persistApplyJobOutcome).mockClear();
    const { context, browser } = fixture();
    const failure = new Error("reviewed flow stopped before submission arm");
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => ({
      release: fakeRelease(token), observeReceipt: async () => ({ status: "uncertain", attemptToken: token }),
    }));
    vi.mocked(runGreenhouseFlow).mockRejectedValue(failure);
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      return (await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: vi.fn(), signal: context.state.stopController.signal,
      }, reviewed.release)).result;
    });

    await expect(runApplyBrowserSession(context, protect)).rejects.toBe(failure);

    expect(browser.route).not.toHaveBeenCalled();
    expect(context.state.submissionFenceTimer).toBeUndefined();
    expect(persistApplyJobOutcome).not.toHaveBeenCalled();
  });

  it("starts one linked receipt read only after the committed fence and waits for its delayed result", async () => {
    const { context, page, browser, frame } = fixture();
    const lifecycle = context.lifecycle!;
    const gateOrder: string[] = [];
    const releaseFence = vi.spyOn(lifecycle, "releaseSubmissionFence").mockImplementation(async (_commit: boolean) => {
      gateOrder.push("fence-released");
      context.state.pendingSubmissionFence = null;
      if (context.state.submissionFenceTimer) clearTimeout(context.state.submissionFenceTimer);
    });
    let attemptToken = "";
    let resolveReceipt!: (receipt: ReviewedSubmissionReceipt) => void;
    const delayedReceipt = new Promise<ReviewedSubmissionReceipt>(resolve => { resolveReceipt = resolve; });
    const release = vi.fn<ReviewedSubmissionRelease>().mockImplementation(async () => ({ status: "started", attemptToken }));
    const observeReceipt = vi.fn((_signal: AbortSignal) => {
      gateOrder.push("receipt-observer");
      return delayedReceipt;
    });
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
      attemptToken = token;
      return { release, observeReceipt };
    });
    const approve = vi.fn().mockResolvedValue(true);
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, task, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
      expect(task.persona.coverLetter).not.toBe(text);
      expect(await reviewed.beforeWrite(form.intent)).toBe(true);
      expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
      expect(approve).toHaveBeenCalledOnce();
      const requestBody = Buffer.from(new URLSearchParams({ [field.fieldName]: text.replace(/\n/g, "\r\n") }).toString());
      const request = {
        frame: () => frame, method: () => "POST", url: () => form.intent.url, isNavigationRequest: () => true,
        redirectedFrom: () => null, headersArray: async () => [
          { name: "Content-Type", value: field.encoding }, { name: "Content-Length", value: String(requestBody.length) },
        ], postDataBuffer: () => requestBody,
      } as unknown as Request;
      const route = { request: () => request, abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn(), fallback: vi.fn() } as unknown as Route;
      const routeHandler = browser.route.mock.calls[0]?.[1] as (candidate: Route) => Promise<void>;
      await routeHandler(route);
      expect((route as unknown as { continue: ReturnType<typeof vi.fn> }).continue).not.toHaveBeenCalled();
      expect(releaseFence).toHaveBeenCalledWith(true);
      return manual;
    });
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      return (await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: new AbortController().signal,
      }, reviewed.release)).result;
    });
    let completed = false;
    const running = runApplyBrowserSession(context, protect).then(() => { completed = true; });
    await vi.waitFor(() => expect(observeReceipt).toHaveBeenCalledOnce());
    expect(release).toHaveBeenCalledOnce();
    expect(gateOrder).toEqual(["fence-released", "receipt-observer"]);
    expect(completed).toBe(false);
    resolveReceipt({ status: "received", attemptToken });
    await running;
    expect(completed).toBe(true);
    expect(observeReceipt).toHaveBeenCalledOnce();
  });

  it("waits for a late exact route callback and its receipt before persisting the reviewed outcome", async () => {
    vi.mocked(persistApplyJobOutcome).mockClear();
    const { context, page, browser, frame } = fixture();
    const lifecycle = context.lifecycle!;
    const releaseFence = vi.spyOn(lifecycle, "releaseSubmissionFence").mockImplementation(async (_commit: boolean) => {
      context.state.pendingSubmissionFence = null;
      if (context.state.submissionFenceTimer) clearTimeout(context.state.submissionFenceTimer);
    });
    let attemptToken = "";
    let resolveStart!: (ack: { status: "started"; attemptToken: string }) => void;
    const startAck = new Promise<{ status: "started"; attemptToken: string }>(resolve => { resolveStart = resolve; });
    let resolveReceipt!: (receipt: ReviewedSubmissionReceipt) => void;
    const delayedReceipt = new Promise<ReviewedSubmissionReceipt>(resolve => { resolveReceipt = resolve; });
    const release = vi.fn<ReviewedSubmissionRelease>(() => startAck);
    const observeReceipt = vi.fn((_signal: AbortSignal) => delayedReceipt);
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
      attemptToken = token;
      return { release, observeReceipt };
    });
    const approve = vi.fn().mockResolvedValue(true);
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, task, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
      expect(task.persona.coverLetter).not.toBe(text);
      expect(await reviewed.beforeWrite(form.intent)).toBe(true);
      expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
      expect(approve).toHaveBeenCalledOnce();
      return manual;
    });
    let reviewedRun: ReturnType<ReviewedBrowserSubmission["run"]> | undefined;
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      reviewedRun = reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: context.state.stopController.signal,
      }, reviewed.release);
      return (await reviewedRun).result;
    });

    let sessionFinished = false;
    const running = runApplyBrowserSession(context, protect).then(() => { sessionFinished = true; });
    await vi.waitFor(() => expect(reviewedRun).toBeDefined());
    let reviewedRunSettled = false;
    void reviewedRun!.then(() => { reviewedRunSettled = true; }, () => { reviewedRunSettled = true; });
    await Promise.resolve();
    expect(reviewedRunSettled).toBe(false);
    expect(persistApplyJobOutcome).not.toHaveBeenCalled();

    const requestBody = Buffer.from(new URLSearchParams({ [field.fieldName]: text.replace(/\n/g, "\r\n") }).toString());
    const request = {
      frame: () => frame, method: () => "POST", url: () => form.intent.url, isNavigationRequest: () => true,
      redirectedFrom: () => null, headersArray: async () => [
        { name: "Content-Type", value: field.encoding }, { name: "Content-Length", value: String(requestBody.length) },
      ], postDataBuffer: () => requestBody,
    } as unknown as Request;
    const route = { request: () => request, abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn(), fallback: vi.fn() } as unknown as Route;
    const routeHandler = browser.route.mock.calls[0]?.[1] as (candidate: Route) => Promise<void>;
    if (!routeHandler) throw new Error("Exact reviewed route handler was not installed");
    let routeFinished = false;
    const routing = routeHandler(route).then(() => { routeFinished = true; });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(routeFinished).toBe(false);
    expect(persistApplyJobOutcome).not.toHaveBeenCalled();

    resolveStart({ status: "started", attemptToken });
    await vi.waitFor(() => expect(observeReceipt).toHaveBeenCalledOnce());
    await routing;
    expect(releaseFence).toHaveBeenCalledWith(true);
    expect(routeFinished).toBe(true);
    expect(sessionFinished).toBe(false);
    expect(persistApplyJobOutcome).not.toHaveBeenCalled();

    resolveReceipt({ status: "received", attemptToken });
    await running;
    expect(sessionFinished).toBe(true);
    expect(persistApplyJobOutcome).toHaveBeenCalledOnce();
  });

  it("keeps a no-route cancellation fail closed and rejects a later route callback", async () => {
    vi.mocked(persistApplyJobOutcome).mockClear();
    const { context, page, browser, frame } = fixture();
    let attemptToken = "";
    const release = vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", get attemptToken() { return attemptToken; } });
    const observeReceipt = vi.fn(async () => ({ status: "received" as const, attemptToken }));
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
      attemptToken = token;
      return { release, observeReceipt };
    });
    const approve = vi.fn().mockResolvedValue(true);
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, _task, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
      expect(await reviewed.beforeWrite(form.intent)).toBe(true);
      expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
      return manual;
    });
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      return (await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: context.state.stopController.signal,
      }, reviewed.release)).result;
    });

    const running = runApplyBrowserSession(context, protect);
    await vi.waitFor(() => expect(context.state.armedSubmissionIntent).toEqual(form.intent));
    context.state.stopController.abort(new Error("cancel before route start"));
    await running;
    expect(persistApplyJobOutcome).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(observeReceipt).not.toHaveBeenCalled();

    const requestBody = Buffer.from(new URLSearchParams({ [field.fieldName]: text.replace(/\n/g, "\r\n") }).toString());
    const request = {
      frame: () => frame, method: () => "POST", url: () => form.intent.url, isNavigationRequest: () => true,
      redirectedFrom: () => null, headersArray: async () => [
        { name: "Content-Type", value: field.encoding }, { name: "Content-Length", value: String(requestBody.length) },
      ], postDataBuffer: () => requestBody,
    } as unknown as Request;
    const route = { request: () => request, abort: vi.fn().mockResolvedValue(undefined), continue: vi.fn(), fallback: vi.fn() } as unknown as Route;
    const routeHandler = browser.route.mock.calls[0]?.[1] as (candidate: Route) => Promise<void>;
    if (!routeHandler) throw new Error("Exact reviewed route handler was not installed");
    await routeHandler(route);

    expect(acquireApplicationSubmissionStartFence).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(observeReceipt).not.toHaveBeenCalled();
    expect((route as unknown as { abort: ReturnType<typeof vi.fn> }).abort).toHaveBeenCalledOnce();
    expect((route as unknown as { continue: ReturnType<typeof vi.fn> }).continue).not.toHaveBeenCalled();
    expect(persistApplyJobOutcome).toHaveBeenCalledOnce();
  });

  it("checks actual paused bytes only after a single private field binding", async () => {
    const release = fakeRelease("attempt-token");
    const afterFenceCommitted = vi.fn();
    const proof = prepareReviewedRequestProtection(text, release, "attempt-token", afterFenceCommitted);
    const contentType = { name: "Content-Type", value: field.encoding };
    const body = Buffer.from(new URLSearchParams({ [field.fieldName]: text.replace(/\n/g, "\r\n") }).toString());
    const postDataBuffer = vi.fn().mockReturnValue(body);
    const headersArray = vi.fn().mockResolvedValue([contentType, { name: "Content-Length", value: String(body.length) }]);
    const request = { method: () => "POST", headersArray, postDataBuffer } as unknown as Request;
    if (proof.protection.kind !== "reviewed-required" || !proof.protection.verify) throw new Error("Missing body verification");
    expect(proof.protection.release).toBe(release);
    expect(proof.protection.attemptToken).toBe("attempt-token");
    const verify = proof.protection.verify;
    expect(await verify(request)).toBe(false);
    expect(postDataBuffer).not.toHaveBeenCalled();
    expect(proof.bind(field)).toBe(true);
    expect(proof.bind({ ...field, fieldName: "replacement" })).toBe(false);
    expect(await verify(request)).toBe(true);
    postDataBuffer.mockReturnValueOnce(Buffer.from("other=content"));
    expect(await verify(request)).toBe(false);
    headersArray.mockResolvedValueOnce([contentType, { ...contentType, name: "content-type" }]);
    expect(await verify(request)).toBe(false);
    headersArray.mockResolvedValueOnce([{ ...contentType, value: "multipart/form-data; boundary=example" }]);
    expect(await verify(request)).toBe(false);
  });
});
