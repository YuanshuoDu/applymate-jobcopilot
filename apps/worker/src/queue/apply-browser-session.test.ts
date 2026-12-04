import { EventEmitter } from "node:events";
import type { Frame, Page, Request, Route } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow, type ReviewedGreenhouseSubmitForm } from "../flows/greenhouse-flow.js";
import { readReviewedGreenhouseResume } from "../flows/reviewed-greenhouse-resume.js";
import { acquireApplicationSubmissionStartFence } from "../runtime/interrupt/application-submission-probe.js";
import { runApplySubmitStrategy } from "./apply-browser-strategy.js";
import { SUBMISSION_START_OBSERVATION_TIMEOUT_MS } from "./apply-job-finalization.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import type { ReviewedSubmissionRelease } from "./application-submission-route-gate.js";
import type { ReviewedSubmissionReceipt } from "./apply-browser-strategy.js";
import {
  isAllowedAtsDestination, prepareReviewedRequestProtection, runApplyBrowserSession, type ProtectReviewedSubmitTransport,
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
vi.mock("../flows/reviewed-greenhouse-resume.js", () => ({ readReviewedGreenhouseResume: vi.fn() }));
vi.mock("./unattended-apply-control.js", () => ({ evaluateUnattendedApplyControl: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock("./apply-browser-strategy.js", async importOriginal => {
  const { isReviewedSubmissionReceipt } = await importOriginal<typeof import("./apply-browser-strategy.js")>();
  return { isReviewedSubmissionReceipt, runApplySubmitStrategy: vi.fn(), runApplyBrowserStrategy: vi.fn() };
});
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
  const resumeBytes = Buffer.from("%PDF-approved");
  const form = {
    intent: { url: "https://boards.greenhouse.io/acme/apply", method: "POST" } as const,
    stageResume: vi.fn<ReviewedGreenhouseSubmitForm["stageResume"]>(),
    resumeIsCurrent: vi.fn<NonNullable<ReviewedGreenhouseSubmitForm["resumeIsCurrent"]>>(),
    submit: vi.fn<ReviewedGreenhouseSubmitForm["submit"]>(),
  };
  const field = { fieldName: "job_application[cover_letter_text]", encoding: "multipart/form-data" } as const;
  const text = "Bonjour résumé team.\nThank you. 📝";
  const manual = { status: "manual", durationMs: 1 } as const;
  const fakeRelease = (attemptToken: string) => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue({ status: "started", attemptToken });

  function matchingRoute(frame: Frame) {
    const boundary = "ReviewedResumeBoundary";
    const requestBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="job_application[resume]"; filename="resume.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      resumeBytes,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${field.fieldName}"\r\n\r\n${text.replace(/\n/g, "\r\n")}\r\n--${boundary}--\r\n`),
    ]);
    const request = {
      frame: () => frame, method: () => "POST", url: () => form.intent.url, isNavigationRequest: () => true,
      redirectedFrom: () => null, headersArray: async () => [
        { name: "Content-Type", value: `multipart/form-data; boundary=${boundary}` }, { name: "Content-Length", value: String(requestBody.length) },
      ], postDataBuffer: () => requestBody,
    } as unknown as Request;
    const controls = { request: () => request, abort: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      continue: vi.fn(), fallback: vi.fn() };
    return { controls, request, route: controls as unknown as Route };
  }

  function fixture() {
    const identity = {
      userId: "owner", jobId: "job", sessionId: "session", fillTurnId: "fill",
      applicationTaskId: "task", approvalId: "approval", constraintHash: "a".repeat(64),
    };
    const context = {
      submissionIdentity: identity,
      payload: { ...identity, applyUrl, operation: "submit", resumePath: "unapproved-queued-resume.pdf" },
      taskContext: { applyUrl, resumeTempPath: "server-generated-approved-resume.pdf", persona: {}, jobTitle: "Engineer", jobCompany: "Example" },
      state: {
        flow: "greenhouse", approvedTurnScope: identity, armedSubmissionIntent: null,
        stopController: new AbortController(), submissionRouteState: { cleanup: null, work: null }, activePageCloseRef: { current: null },
        submissionCandidateSeen: false, submissionRequestStarted: false, submissionAcknowledgementUncertain: false,
        submissionFenceUnavailable: false, submissionExecutionStartAttempted: false, pendingSubmissionFence: null,
        queueCatchStarted: false, turnStopped: false, submissionFenceTimer: null,
      },
      lifecycle: { closeActivePage: vi.fn(), releaseSubmissionFence: vi.fn(async () => undefined), markSubmissionUncertain: vi.fn().mockResolvedValue("written"), closeActiveSubmissionContext: vi.fn().mockResolvedValue(undefined) },
      isQueuePaused: vi.fn().mockResolvedValue(false),
    } as unknown as ApplyJobRunContext;
    const frame = { page: () => page } as unknown as Frame;
    const browser = { route: vi.fn().mockResolvedValue(undefined), unroute: vi.fn(), close: vi.fn(), pages: () => [page] };
    const events = new EventEmitter();
    let closed = false;
    const page = {
      url: () => applyUrl, goto: vi.fn(), context: () => browser, evaluate: vi.fn().mockResolvedValue(false),
      mainFrame: () => frame, on: events.on.bind(events), off: events.off.bind(events), isClosed: () => closed,
      close: vi.fn(async () => { closed = true; events.emit("close"); }),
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
    vi.mocked(readReviewedGreenhouseResume).mockReset().mockResolvedValue({ filename: "resume.pdf", mimeType: "application/pdf", buffer: resumeBytes });
    vi.mocked(form.stageResume).mockReset().mockResolvedValue({ fieldName: "job_application[resume]", filename: "resume.pdf", mimeType: "application/pdf", size: resumeBytes.length });
    vi.mocked(form.resumeIsCurrent).mockReset().mockResolvedValue(true);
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

  it("keeps the approved path unavailable when the exact generated resume is missing", async () => {
    const { context } = fixture();
    const protect = vi.fn<ProtectReviewedSubmitTransport>();
    vi.mocked(readReviewedGreenhouseResume).mockResolvedValueOnce(null);
    await runApplyBrowserSession(context, protect);
    expect(readReviewedGreenhouseResume).toHaveBeenCalledExactlyOnceWith("server-generated-approved-resume.pdf");
    expect(protect).not.toHaveBeenCalled();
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

  it.each(["no native click", "Stop", "arm timeout"] as const)(
    "installs and binds the reviewed route but denies a late request after %s", async reason => {
      if (reason === "arm timeout") vi.useFakeTimers();
      const { context, page, browser, client, frame } = fixture();
      let attemptToken = "";
      const release = vi.fn<ReviewedSubmissionRelease>().mockImplementation(async () => ({ status: "started", attemptToken }));
      const observeReceipt = vi.fn(async () => ({ status: "uncertain" as const, attemptToken }));
      const protect = vi.fn<ProtectReviewedSubmitTransport>().mockImplementation(async (_page, _intent, token) => {
        attemptToken = token;
        return { release, observeReceipt };
      });
      const approve = vi.fn().mockResolvedValue(true);
      let finishNativeFlow!: () => void;
      const nativeFlowReached = new Promise<void>(resolve => { finishNativeFlow = resolve; });
      vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, task, reviewed) => {
        expect(task.persona.coverLetter).not.toBe(text);
        expect(task.resumePath).toBe("db:reviewed");
        if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
        expect(reviewed.content).toBe(text);
        expect(await reviewed.beforeWrite(form.intent)).toBe(true);
        expect(browser.route).toHaveBeenCalledOnce();
        expect(form.stageResume).toHaveBeenCalledOnce();
        expect(browser.route.mock.invocationCallOrder[0]).toBeLessThan(form.stageResume.mock.invocationCallOrder[0]!);
        expect(context.state.armedSubmissionIntent).toBeNull();
        expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
        expect(approve).toHaveBeenCalledExactlyOnceWith(form.intent);
        expect(context.state.armedSubmissionIntent).toBeNull();
        if (reason !== "no native click") {
          expect(reviewed.beforeNativeClick?.(form.intent)).toBe(true);
          expect(context.state.armedSubmissionIntent).toEqual(form.intent);
        }
        finishNativeFlow();
        return manual;
      });
      vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
        expect(protect).toHaveBeenCalledExactlyOnceWith(page, form.intent, expect.any(String));
        if (!reviewed) throw new Error("Missing reviewed provider");
        const outcome = await reviewed.run({
          approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: new AbortController().signal,
        }, reviewed.release);
        expect(outcome.receipt).toEqual({ status: "uncertain", attemptToken });
        return outcome.result;
      });
      try {
        const running = runApplyBrowserSession(context, protect);
        await nativeFlowReached;
        if (reason === "Stop") context.state.stopController.abort();
        if (reason === "arm timeout") {
          await vi.advanceTimersByTimeAsync(SUBMISSION_START_OBSERVATION_TIMEOUT_MS);
          expect(context.state.stopController.signal.aborted).toBe(true);
          expect(context.lifecycle!.closeActivePage).toHaveBeenCalledOnce();
        }
        await running;
        expect(context.state.armedSubmissionIntent).toBeNull();
        expect(context.state.submissionFenceTimer).toBeNull();
        const late = matchingRoute(frame);
        const handler = browser.route.mock.calls[0]?.[1] as (candidate: Route) => Promise<void>;
        await handler(late.route);
        expect(late.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
        expect(late.controls.continue).not.toHaveBeenCalled();
        expect(acquireApplicationSubmissionStartFence).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(observeReceipt).not.toHaveBeenCalled();
      } finally {
        if (reason === "arm timeout") vi.useRealTimers();
      }
      expect(client.query).toHaveBeenCalledWith("BEGIN READ ONLY");
      expect(readReviewedGreenhouseResume).toHaveBeenCalledExactlyOnceWith("server-generated-approved-resume.pdf");
      expect(client.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", "owner"]);
      expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
      expect(client.release).toHaveBeenCalledOnce();
    },
  );

  it("joins the late native route before returning its exact receipt and keeps protection until page closure", async () => {
    const { context, browser, frame, page } = fixture();
    const lifecycle = context.lifecycle!;
    const gateOrder: string[] = [];
    const releaseFence = vi.spyOn(lifecycle, "releaseSubmissionFence").mockImplementation(async (_commit: boolean) => {
      gateOrder.push("fence-committed");
      context.state.pendingSubmissionFence = null;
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
    let finishNativeFlow!: () => void;
    const nativeFlowReturned = new Promise<void>(resolve => { finishNativeFlow = resolve; });
    vi.mocked(runGreenhouseFlow).mockImplementation(async (_page, task, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing dedicated reviewed path");
      expect(task.persona.coverLetter).not.toBe(text);
      expect(await reviewed.beforeWrite(form.intent)).toBe(true);
      expect(await reviewed.beforeSubmit(form.intent, field)).toBe(true);
      expect(approve).toHaveBeenCalledOnce();
      expect(reviewed.beforeNativeClick?.(form.intent)).toBe(true);
      finishNativeFlow();
      return manual;
    });
    let verifiedReceipt: ReviewedSubmissionReceipt | undefined;
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      if (!reviewed) throw new Error("Missing reviewed provider");
      const outcome = await reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: new AbortController().signal,
      }, reviewed.release);
      verifiedReceipt = outcome.receipt;
      return outcome.result;
    });
    let completed = false;
    const running = runApplyBrowserSession(context, protect).then(() => { completed = true; });
    await nativeFlowReturned;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(false);
    expect(observeReceipt).not.toHaveBeenCalled();
    expect(context.state.submissionRouteState.work).toBeNull();

    let finishRoute!: () => void;
    const routeFinished = new Promise<void>(resolve => { finishRoute = resolve; });
    const matching = matchingRoute(frame);
    matching.controls.abort.mockImplementation(() => routeFinished);
    const handler = browser.route.mock.calls[0]?.[1] as (candidate: Route) => Promise<void>;
    const inflight = handler(matching.route);
    await vi.waitFor(() => expect(observeReceipt).toHaveBeenCalledOnce());
    expect(release).toHaveBeenCalledExactlyOnceWith(matching.request, expect.any(AbortSignal));
    expect(releaseFence).toHaveBeenCalledExactlyOnceWith(true);
    expect(gateOrder).toEqual(["fence-committed", "receipt-observer"]);
    resolveReceipt({ status: "received", attemptToken });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(false);
    finishRoute();
    await inflight;
    await running;
    expect(verifiedReceipt).toEqual({ status: "received", attemptToken });
    expect(observeReceipt).toHaveBeenCalledOnce();
    expect(matching.controls.continue).not.toHaveBeenCalled();

    const cleanup = context.state.submissionRouteState.cleanup;
    await cleanup?.();
    expect(browser.unroute).not.toHaveBeenCalled();
    const duplicate = matchingRoute(frame);
    await handler(duplicate.route);
    expect(duplicate.controls.abort).toHaveBeenCalledExactlyOnceWith("aborted");
    expect(release).toHaveBeenCalledOnce();
    await page.close();
    await cleanup?.();
    expect(browser.unroute).toHaveBeenCalledExactlyOnceWith(browser.route.mock.calls[0]?.[0], handler);
  });

  it("checks actual paused bytes only after a single private field binding", async () => {
    const release = fakeRelease("attempt-token");
    const afterFenceCommitted = vi.fn();
    const proof = prepareReviewedRequestProtection(text, release, "attempt-token", afterFenceCommitted);
    const boundary = "ReviewedRequestBoundary";
    const contentType = { name: "Content-Type", value: `${field.encoding}; boundary=${boundary}` };
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field.fieldName}"\r\n\r\n${text.replace(/\n/g, "\r\n")}\r\n--${boundary}--\r\n`);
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
