import type { Page, Request } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withCloakContext } from "../cloak/pool.js";
import { getPool } from "../db/apply-results.js";
import { readReviewedApplicationSubmitSelection } from "../db/reviewed-application-submit-material.js";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow } from "../flows/greenhouse-flow.js";
import { runApplySubmitStrategy } from "./apply-browser-strategy.js";
import type { ApplyJobRunContext } from "./apply-job-runner.js";
import type { ReviewedSubmissionRelease } from "./application-submission-route-gate.js";
import {
  isAllowedAtsDestination, prepareReviewedRequestProtection, runApplyBrowserSession, type ProtectReviewedSubmitTransport,
} from "./apply-browser-session.js";

vi.mock("../cloak/pool.js", () => ({ withCloakContext: vi.fn() }));
vi.mock("../cloak/captcha.js", () => ({ detectCaptcha: vi.fn().mockResolvedValue(false) }));
vi.mock("../db/apply-results.js", () => ({ getPool: vi.fn() }));
vi.mock("../db/application-task-state.js", () => ({ applicationTaskStillActive: vi.fn().mockResolvedValue(true) }));
vi.mock("../db/reviewed-application-submit-material.js", () => ({ readReviewedApplicationSubmitSelection: vi.fn() }));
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
  const fakeRelease = () => vi.fn<ReviewedSubmissionRelease>().mockResolvedValue("started");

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
        stopController: new AbortController(), submissionRouteState: {}, activePageCloseRef: { current: null },
      },
      lifecycle: { closeActivePage: vi.fn() }, isQueuePaused: vi.fn().mockResolvedValue(false),
    } as unknown as ApplyJobRunContext;
    const browser = { route: vi.fn().mockResolvedValue(undefined), unroute: vi.fn(), close: vi.fn(), pages: () => [page] };
    const page = {
      url: () => applyUrl, goto: vi.fn(), context: () => browser, close: vi.fn(), evaluate: vi.fn().mockResolvedValue(false),
      mainFrame: () => ({}),
    } as unknown as Page;
    const client = { query: vi.fn(), release: vi.fn() };
    vi.mocked(getPool).mockReturnValue({ connect: async () => client } as never);
    vi.mocked(withCloakContext).mockImplementation(async (_owner, work) => work(page));
    return { context, page, browser, client };
  }

  beforeEach(() => {
    vi.mocked(readReviewedApplicationSubmitSelection).mockReset().mockResolvedValue({ kind: "selected", sourceTurnId: "source" });
    vi.mocked(prepareReviewedGreenhouseSubmitForm).mockReset().mockResolvedValue(form);
    vi.mocked(runApplySubmitStrategy).mockReset().mockResolvedValue(manual);
    vi.mocked(runGreenhouseFlow).mockReset();
  });

  it("offers no private provider through the existing production entry without protected transport", async () => {
    const { context } = fixture();
    await runApplyBrowserSession(context);
    expect(prepareReviewedGreenhouseSubmitForm).not.toHaveBeenCalled();
    expect(readReviewedApplicationSubmitSelection).not.toHaveBeenCalled();
    expect(runApplySubmitStrategy).toHaveBeenCalledWith(context, expect.anything(), expect.any(Function), undefined);
  });

  it.each(["legacy", "unknown form", "different action origin", "transport unavailable", "boolean claim", "readback only"] as const)(
    "keeps the private adapter unavailable for %s", async label => {
      const { context } = fixture();
      const release = fakeRelease();
      const claimed = {
        "transport unavailable": null, "boolean claim": true, "readback only": { verify: () => true },
      };
      const result = label in claimed ? claimed[label as keyof typeof claimed] : { release };
      const protect = vi.fn<ProtectReviewedSubmitTransport>().mockResolvedValue(result as Awaited<ReturnType<ProtectReviewedSubmitTransport>>);
      if (label === "legacy") vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValueOnce({ kind: "absent" });
      if (label === "unknown form") vi.mocked(prepareReviewedGreenhouseSubmitForm).mockResolvedValueOnce(null);
      if (label === "different action origin") vi.mocked(prepareReviewedGreenhouseSubmitForm).mockResolvedValueOnce({
        ...form, intent: { url: "https://outside.example/accept", method: "POST" },
      });
      await runApplyBrowserSession(context, protect);
      expect(protect).toHaveBeenCalledTimes(label in claimed ? 1 : 0);
      expect(runApplySubmitStrategy).toHaveBeenCalledWith(context, expect.anything(), expect.any(Function), undefined);
      expect(runGreenhouseFlow).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    },
  );

  it("installs a pending reviewed request gate before writing and only arms after the tool guard and field binding", async () => {
    const { context, page, browser, client } = fixture();
    const release = fakeRelease();
    const protect = vi.fn<ProtectReviewedSubmitTransport>().mockResolvedValue({ release });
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
      return manual;
    });
    vi.mocked(runApplySubmitStrategy).mockImplementation(async (_context, _page, _ordinary, reviewed) => {
      expect(protect).toHaveBeenCalledExactlyOnceWith(page, form.intent);
      if (!reviewed) throw new Error("Missing reviewed provider");
      return reviewed.run({
        approvedApplyUrl: applyUrl, reviewedCoverLetter: text, beforeSubmit: approve, signal: new AbortController().signal,
      }, reviewed.release);
    });
    try { await runApplyBrowserSession(context, protect); } finally {
      if (context.state.submissionFenceTimer) clearTimeout(context.state.submissionFenceTimer);
    }
    expect(client.query).toHaveBeenCalledWith("BEGIN READ ONLY");
    expect(client.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", "owner"]);
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("checks actual paused bytes only after a single private field binding", async () => {
    const release = fakeRelease();
    const proof = prepareReviewedRequestProtection(text, release);
    const contentType = { name: "Content-Type", value: field.encoding };
    const body = Buffer.from(new URLSearchParams({ [field.fieldName]: text.replace(/\n/g, "\r\n") }).toString());
    const postDataBuffer = vi.fn().mockReturnValue(body);
    const headersArray = vi.fn().mockResolvedValue([contentType, { name: "Content-Length", value: String(body.length) }]);
    const request = { method: () => "POST", headersArray, postDataBuffer } as unknown as Request;
    if (proof.protection.kind !== "reviewed-required" || !proof.protection.verify) throw new Error("Missing body verification");
    expect(proof.protection.release).toBe(release);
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
