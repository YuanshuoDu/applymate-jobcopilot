import { EventEmitter } from "node:events";
import type { Page, Request } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import type { ApplyTask } from "../harness/agent-harness.js";
import { createActiveReviewedBrowserSubmission, createActiveReviewedRouteCleanup } from "./application-active-reviewed-route-completion.js";
import type { ReviewedSubmissionRelease, SubmissionRequestProtection } from "./application-submission-route-gate.js";
import type { ApplyJobRunState } from "./apply-job-runner.js";

vi.mock("../flows/greenhouse-flow.js", () => ({ runGreenhouseFlow: vi.fn() }));

describe("active reviewed route completion", () => {
  it("closes admission on provider abort and joins previously admitted work without releasing the request", async () => {
    const intent = { url: "https://boards.greenhouse.io/acme/apply", method: "POST" };
    const manual = { status: "manual", durationMs: 1 } as const;
    const resume = { filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved") } as const;
    const binding = { fieldName: "job_application[resume]", filename: "resume.pdf", mimeType: "application/pdf", size: resume.buffer.length } as const;
    const form = {
      intent, stageResume: vi.fn().mockResolvedValue(binding), resumeIsCurrent: vi.fn().mockResolvedValue(true), submit: vi.fn(),
    };
    const task = { applyUrl: intent.url } as ApplyTask;
    const state = {
      stopController: new AbortController(), armedSubmissionIntent: null, submissionFenceTimer: null,
      submissionRouteState: { work: null, cleanup: null },
    } as unknown as ApplyJobRunState;
    const invoke = new AbortController();
    const release = vi.fn<ReviewedSubmissionRelease>();
    const observeReceipt = vi.fn();
    let protection: SubmissionRequestProtection | undefined;
    const submission = createActiveReviewedBrowserSubmission({ form, resume, attemptToken: "attempt", release, observeReceipt }, {
      page: {} as Page, task, state,
      canSubmit: vi.fn().mockResolvedValue(true),
      installRoute: async (_intent, candidate) => { protection = candidate; return true; },
      arm: armedIntent => { state.armedSubmissionIntent = armedIntent; return true; },
    });
    let clickReturned!: () => void;
    const nativeDone = new Promise<void>(resolve => { clickReturned = resolve; });
    vi.mocked(runGreenhouseFlow).mockImplementationOnce(async (_page, nativeTask, reviewed) => {
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing reviewed form");
      expect(await reviewed.beforeWrite(intent)).toBe(true);
      expect(nativeTask.resumePath).toBe("db:reviewed");
      expect(await reviewed.beforeSubmit(intent, { fieldName: "letter", encoding: "multipart/form-data" })).toBe(true);
      expect(reviewed.beforeNativeClick?.(intent)).toBe(true);
      clickReturned();
      return manual;
    });
    const onComplete = vi.fn();
    const result = submission.run({
      reviewedCoverLetter: "Synthetic approved letter", approvedApplyUrl: task.applyUrl, signal: invoke.signal,
      beforeSubmit: vi.fn().mockResolvedValue(true),
    }, release).then(outcome => { onComplete(); return outcome; });
    await nativeDone;
    if (protection?.kind !== "reviewed-required" || !protection.afterCandidateRegistered) {
      throw new Error("Missing exact route registration callback");
    }
    let finishRoute!: () => void;
    state.submissionRouteState.work = new Promise<void>(resolve => { finishRoute = resolve; });
    protection.afterCandidateRegistered();
    invoke.abort();
    expect(state.armedSubmissionIntent).toBeNull();
    await expect(protection.release({} as Request, state.stopController.signal)).resolves.toEqual({
      status: "not_started", attemptToken: "attempt",
    });
    expect(release).not.toHaveBeenCalled();
    expect(observeReceipt).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    finishRoute();
    await expect(result).resolves.toEqual({ result: manual, receipt: { status: "uncertain", attemptToken: "attempt" } });
  });

  it("stages the exact approved attachment after route install and binds its bytes before the click arm", async () => {
    const intent = { url: "https://boards.greenhouse.io/acme/apply", method: "POST" };
    const manual = { status: "manual", durationMs: 1 } as const;
    const letter = "Approved cover letter";
    const resume = { filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved") } as const;
    const binding = { fieldName: "job_application[resume]", filename: resume.filename, mimeType: resume.mimeType, size: resume.buffer.length } as const;
    const order: string[] = [];
    const form = {
      intent,
      stageResume: vi.fn(async () => { order.push("staged"); return binding; }),
      resumeIsCurrent: vi.fn(async current => { order.push("resume-current"); return current === binding; }),
      submit: vi.fn(),
    };
    const state = {
      stopController: new AbortController(), armedSubmissionIntent: null, submissionFenceTimer: null,
      submissionRouteState: { work: null, cleanup: null },
    } as unknown as ApplyJobRunState;
    const release = vi.fn<ReviewedSubmissionRelease>();
    let protection: SubmissionRequestProtection | undefined;
    const submission = createActiveReviewedBrowserSubmission({
      form, resume, attemptToken: "attempt", release, observeReceipt: vi.fn(),
    }, {
      page: {} as Page, task: { applyUrl: intent.url } as ApplyTask, state,
      canSubmit: vi.fn().mockResolvedValue(true),
      installRoute: async (_intent, candidate) => { order.push("route-installed"); protection = candidate; return true; },
      arm: armedIntent => { order.push("click-armed"); state.armedSubmissionIntent = armedIntent; return true; },
    });
    const approve = vi.fn(async () => { order.push("approved"); return true; });
    vi.mocked(runGreenhouseFlow).mockImplementationOnce(async (_page, nativeTask, reviewed) => {
      order.push("model-started");
      if (!reviewed || !("form" in reviewed)) throw new Error("Missing reviewed form");
      expect(nativeTask.resumePath).toBe("db:reviewed");
      expect(await reviewed.beforeWrite(intent)).toBe(true);
      expect(await reviewed.beforeSubmit(intent, { fieldName: "letter", encoding: "multipart/form-data" })).toBe(true);
      expect(reviewed.beforeNativeClick?.(intent)).toBe(true);
      const routeProtection = protection;
      if (routeProtection?.kind !== "reviewed-required" || !routeProtection.afterCandidateRegistered) {
        throw new Error("Missing exact route registration callback");
      }
      order.push("candidate-registered");
      routeProtection.afterCandidateRegistered();
      expect(order.indexOf("route-installed")).toBeLessThan(order.indexOf("staged"));
      expect(order.indexOf("staged")).toBeLessThan(order.indexOf("approved"));
      expect(order.indexOf("approved")).toBeLessThan(order.indexOf("click-armed"));
      return manual;
    });
    const outcome = await submission.run({
      reviewedCoverLetter: letter, approvedApplyUrl: intent.url, signal: new AbortController().signal, beforeSubmit: approve,
    }, release);
    expect(outcome).toEqual({ result: manual, receipt: { status: "uncertain", attemptToken: "attempt" } });
    expect(approve).toHaveBeenCalledExactlyOnceWith(intent);
    expect(form.stageResume).toHaveBeenCalledExactlyOnceWith(resume);
    expect(protection?.kind).toBe("reviewed-required");
    const verifiedProtection = protection;
    if (verifiedProtection?.kind !== "reviewed-required" || !verifiedProtection.verify) {
      throw new Error("Missing reviewed request protection");
    }

    const boundary = "ReviewedResumeBoundary";
    const makeRequest = (bytes: Buffer) => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${binding.fieldName}"; filename="${binding.filename}"\r\nContent-Type: ${binding.mimeType}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="letter"\r\n\r\n${letter}\r\n--${boundary}--\r\n`),
    ]);
    const captured = (body: Buffer) => ({
      method: () => "POST", headersArray: async () => [
        { name: "Content-Type", value: `multipart/form-data; boundary=${boundary}` },
        { name: "Content-Length", value: String(body.length) },
      ], postDataBuffer: () => body,
    }) as unknown as Request;
    expect(await verifiedProtection.verify(captured(makeRequest(resume.buffer)))).toBe(true);
    expect(await verifiedProtection.verify(captured(makeRequest(Buffer.from("%PDF-altered"))))).toBe(false);
  });
});

describe("active reviewed route cleanup", () => {
  function cleanupFixture() {
    const events = new EventEmitter();
    const unroute = vi.fn(async () => undefined);
    const contextClosed = vi.fn(() => false);
    const page = {
      on: events.on.bind(events), off: events.off.bind(events), isClosed: () => false,
    } as unknown as Page;
    const route = createActiveReviewedRouteCleanup(page, contextClosed, unroute);
    return { events, unroute, contextClosed, route };
  }

  it("waits for registration to settle even when the original page has already closed", async () => {
    const { events, unroute, route } = cleanupFixture();
    await route.cleanup();
    events.emit("close");
    expect(unroute).not.toHaveBeenCalled();
    route.installationSettled();
    await route.cleanup();
    expect(unroute).toHaveBeenCalledOnce();
    expect(events.listenerCount("close")).toBe(0);
  });

  it("allows joined cleanup once the original context confirms closure", async () => {
    const { unroute, contextClosed, route } = cleanupFixture();
    route.installationSettled();
    await route.cleanup();
    expect(unroute).not.toHaveBeenCalled();
    contextClosed.mockReturnValue(true);
    await Promise.all([route.cleanup(), route.cleanup()]);
    expect(unroute).toHaveBeenCalledOnce();
  });
});
