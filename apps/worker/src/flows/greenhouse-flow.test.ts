import { afterEach, describe, it, expect, vi } from "vitest";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { runGreenhouseFlow } from "./greenhouse-flow.js";
import { detectFlow } from "./index.js";
import type { Page } from "playwright-core";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

function mockPage(url: string = "https://boards.greenhouse.io/booking/jobs/123/applications/new"): Page {
  return {
    url: () => url,
    title: () => Promise.resolve("Application Submitted — Booking.com"),
    locator: vi.fn().mockReturnValue({
      first: () => ({
        count: () => Promise.resolve(1),
        isVisible: () => Promise.resolve(true),
        evaluate: vi.fn(async () => ({ url: "https://boards.greenhouse.io/booking/apply", method: "POST" })),
        click: vi.fn().mockResolvedValue(undefined),
      }),
      count: () => Promise.resolve(1),
      isVisible: () => Promise.resolve(true),
      evaluate: vi.fn(async () => ({ url: "https://boards.greenhouse.io/booking/apply", method: "POST" })),
      click: vi.fn().mockResolvedValue(undefined),
    }),
    fill: vi.fn().mockResolvedValue(undefined),
    type: vi.fn().mockResolvedValue(undefined),
    $$: vi.fn().mockResolvedValue([{
      isVisible: () => Promise.resolve(true),
      inputValue: () => Promise.resolve(""),
      getAttribute: (attr: string) => Promise.resolve(attr === "name" ? "work_experience" : ""),
    }]),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
}

function mockPageNoSubmit(url = "https://boards.greenhouse.io/booking/jobs/789/applications/new"): Page {
  const p = mockPage(url);
  vi.mocked(p.locator).mockReturnValue({
    first: () => ({
      count: () => Promise.resolve(0),
      isVisible: () => Promise.resolve(false),
      click: vi.fn(),
    }),
    count: () => Promise.resolve(0),
    isVisible: () => Promise.resolve(false),
    click: vi.fn(),
  } as unknown as ReturnType<Page["locator"]>);
  return p;
}

describe("runGreenhouseFlow", () => {
  it("happy path: fields filled, submit clicked, URL matches → submitted", async () => {
    const page = mockPage();
    const result = await runGreenhouseFlow(page, {
      jobId: "job-1",
      applyUrl: "https://boards.greenhouse.io/booking/jobs/123/applications/new",
      persona: {
        firstName: "Jean",
        lastName: "Dupont",
        email: "jean@example.com",
        phone: "+33 6 12 34 56 78",
        location: "Paris",
        linkedinUrl: "https://linkedin.com/in/jean",
        work_experience: "5 years of engineering",
      },
      jobTitle: "Senior Engineer",
      jobCompany: "Booking.com",
      resumePath: "/resume.pdf",
      allowSubmit: true,
      beforeSubmit: vi.fn().mockResolvedValue(true),
    });

    expect(result.status).toBe("submitted");
    expect(result.turns).toBe(1);
  });

  it("missing persona field: skipped gracefully, no error", async () => {
    const page = mockPage();
    const result = await runGreenhouseFlow(page, {
      jobId: "job-2",
      applyUrl: "https://boards.greenhouse.io/booking/jobs/456",
      persona: { firstName: "Jean" },
      jobTitle: "Engineer",
      jobCompany: "Corp",
      resumePath: "/r.pdf",
      allowSubmit: true,
      beforeSubmit: vi.fn().mockResolvedValue(true),
    });

    expect(["submitted", "manual"]).toContain(result.status);
  });

  it("no submit button found → returns manual", async () => {
    const page = mockPageNoSubmit();
    const result = await runGreenhouseFlow(page, {
      jobId: "job-3",
      applyUrl: "https://boards.greenhouse.io/booking/jobs/789",
      persona: { firstName: "Jane", email: "jane@test.com" },
      jobTitle: "Dev",
      jobCompany: "Inc",
      resumePath: "/r.pdf",
      allowSubmit: true,
    });

    expect(result.status).toBe("manual");
    expect(result.error).toContain("No submit button");
  });

  it("rechecks submission authorization immediately before clicking submit", async () => {
    const page = mockPage();
    const beforeSubmit = vi.fn().mockResolvedValue(false);

    const result = await runGreenhouseFlow(page, {
      jobId: "job-4",
      applyUrl: "https://boards.greenhouse.io/booking/jobs/789",
      persona: { firstName: "Jane", email: "jane@test.com" },
      jobTitle: "Dev",
      jobCompany: "Inc",
      resumePath: "/r.pdf",
      allowSubmit: true,
      beforeSubmit,
    });

    expect(beforeSubmit).toHaveBeenCalledOnce();
    expect(result.status).toBe("submission_blocked");
    expect(result.error).toContain("denied");
  });

  it("fills only the exact reviewed content into one supported empty textarea", async () => {
    const approved = "Verified source text.\nSecond line.";
    const previous = "Stale database draft.";
    const fixture = reviewedPage();
    const onFilled = vi.fn();
    const result = await runGreenhouseFlow(fixture.page, {
      jobId: "job-reviewed", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
      persona: { coverLetter: previous }, jobTitle: "Engineer", jobCompany: "Acme", resumePath: "db:resume",
    }, { content: approved, signal: new AbortController().signal, onFilled });

    expect(result).toMatchObject({ status: "manual", reviewReady: true, log: [{ field: "coverLetter", action: "fill" }] });
    expect(fixture.field.fill).toHaveBeenCalledExactlyOnceWith(approved, { timeout: 1_000 });
    await expect(fixture.field.inputValue()).resolves.toBe(approved);
    expect(onFilled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ locator: fixture.field }));
    expect(JSON.stringify(result)).not.toContain(approved);
    expect(fixture.page.fill).not.toHaveBeenCalled();
  });

  it("arms only the exact reviewed text and approved PDF before clicking Greenhouse submit", async () => {
    const bytes = Buffer.from("%PDF-1.7\nsynthetic approved resume");
    const resumePath = join(tmpdir(), `applymate-reviewed-${randomUUID()}.pdf`);
    await writeFile(resumePath, bytes);
    try {
      const fixture = reviewedSubmitPage(bytes.byteLength);
      const approved = "Approved Unicode letter: Élodie.\nSecond line.";
      const onBeforeSubmit = vi.fn().mockResolvedValue(true);
      const ordinaryGuard = vi.fn().mockResolvedValue(true);
      const result = await runGreenhouseFlow(fixture.page, {
        jobId: "job-reviewed", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
        persona: { coverLetter: "stale legacy text" }, jobTitle: "Engineer", jobCompany: "Acme",
        resumePath, allowSubmit: true, beforeSubmit: ordinaryGuard,
      }, { content: approved, signal: new AbortController().signal, onFilled: vi.fn(), onBeforeSubmit });

      expect(result).toMatchObject({ status: "submitted" });
      expect(onBeforeSubmit).toHaveBeenCalledExactlyOnceWith({
        destination: { url: "https://boards.greenhouse.io/acme/apply", method: "POST" },
        fieldName: "cover_letter", fieldValue: approved,
        attachment: { fieldName: "resume", filename: "resume.pdf", mimeType: "application/pdf", bytes },
      });
      expect(fixture.coverField.fill).toHaveBeenCalledExactlyOnceWith(approved, { timeout: 1_000 });
      expect(fixture.resumeField.setInputFiles).toHaveBeenCalledOnce();
      const upload = fixture.resumeField.setInputFiles.mock.calls[0]?.[0] as { name: string; mimeType: string; buffer: Buffer };
      expect(upload.name).toBe("resume.pdf");
      expect(upload.mimeType).toBe("application/pdf");
      expect(upload.buffer.equals(bytes)).toBe(true);
      expect(onBeforeSubmit.mock.calls[0]?.[0].attachment?.bytes === upload.buffer).toBe(true);
      expect(fixture.submitButton.click).toHaveBeenCalledOnce();
      expect(ordinaryGuard).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(approved);
    } finally { await rm(resumePath, { force: true }); }
  });

  it("does not wait for the bounded validity diagnostic before the reviewed submit callback", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true");
    const bytes = Buffer.from("%PDF-1.7\nsynthetic approved resume");
    const resumePath = join(tmpdir(), `applymate-reviewed-${randomUUID()}.pdf`);
    await writeFile(resumePath, bytes);
    let startProbe!: () => void;
    let finishProbe!: (value: unknown) => void;
    const probeStarted = new Promise<void>(resolve => { startProbe = resolve; });
    const probeResult = new Promise<unknown>(resolve => { finishProbe = resolve; });
    try {
      const fixture = reviewedSubmitPage(bytes.byteLength, { validity: { pending: probeResult, onStarted: startProbe } });
      const onBeforeSubmit = vi.fn().mockResolvedValue(true);
      const flow = runGreenhouseFlow(fixture.page, {
        jobId: "job-reviewed", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
        persona: {}, jobTitle: "Engineer", jobCompany: "Acme", resumePath, allowSubmit: true,
      }, { content: "Approved letter.", signal: new AbortController().signal, onFilled: vi.fn(), onBeforeSubmit });

      await probeStarted;
      const callbackRanBeforeDiagnosticSettled = onBeforeSubmit.mock.calls.length === 1;
      finishProbe("valid");
      const result = await flow;

      expect(callbackRanBeforeDiagnosticSettled).toBe(true);
      expect(result.status).toBe("submitted");
      expect(onBeforeSubmit).toHaveBeenCalledOnce();
      expect(fixture.submitButton.click).toHaveBeenCalledOnce();
    } finally { finishProbe("unavailable"); await rm(resumePath, { force: true }); }
  });

  it("does not click when the reviewed Greenhouse form cannot bind the exact PDF field", async () => {
    const bytes = Buffer.from("%PDF-1.7\nsynthetic approved resume");
    const resumePath = join(tmpdir(), `applymate-reviewed-${randomUUID()}.pdf`);
    await writeFile(resumePath, bytes);
    try {
      const fixture = reviewedSubmitPage(bytes.byteLength, { resumeFieldCount: 2 });
      const onBeforeSubmit = vi.fn().mockResolvedValue(true);
      const result = await runGreenhouseFlow(fixture.page, {
        jobId: "job-reviewed", applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
        persona: {}, jobTitle: "Engineer", jobCompany: "Acme", resumePath, allowSubmit: true,
      }, { content: "Approved letter.", signal: new AbortController().signal, onFilled: vi.fn(), onBeforeSubmit });
      expect(result.status).toBe("manual");
      expect(onBeforeSubmit).not.toHaveBeenCalled();
      expect(fixture.submitButton.click).not.toHaveBeenCalled();
    } finally { await rm(resumePath, { force: true }); }
  });

  it.each([
    { current: "Existing value" },
    { count: 2 },
    { tagName: "DIV" },
    { maxLength: 8 },
  ])("fails closed when the reviewed cover-letter field is unavailable %#", async override => {
    const fixture = reviewedPage(override);
    const onFilled = vi.fn();
    const result = await runGreenhouseFlow(fixture.page, {
      jobId: "job-reviewed", applyUrl: "https://boards.greenhouse.io/acme/jobs/1", persona: { coverLetter: "stale" },
      jobTitle: "Engineer", jobCompany: "Acme", resumePath: "db:resume",
    }, { content: "Verified source text.", signal: new AbortController().signal, onFilled });

    expect(result).toMatchObject({ reviewReady: false, waitReason: "stale_review" });
    expect(fixture.field.fill).not.toHaveBeenCalled();
    expect(onFilled).not.toHaveBeenCalled();
  });
});

function reviewedPage(options: { current?: string; count?: number; tagName?: string; maxLength?: number } = {}) {
  const element = {
    tagName: options.tagName ?? "TEXTAREA", value: options.current ?? "", readOnly: false,
    maxLength: options.maxLength ?? 2_000, matches: vi.fn(() => false),
  } as unknown as HTMLTextAreaElement;
  const field = {
    filter: vi.fn(() => field),
    count: vi.fn(async () => options.count ?? 1),
    evaluate: vi.fn(async (run: (target: HTMLTextAreaElement, length: number) => boolean, length: number) => run(element, length)),
    fill: vi.fn(async (value: string) => { element.value = value; }),
    inputValue: vi.fn(async () => element.value),
  };
  const page = {
    locator: vi.fn(() => field),
    $$: vi.fn(async () => []),
    fill: vi.fn(), type: vi.fn(),
  } as unknown as Page;
  return { page, field };
}

function reviewedSubmitPage(resumeSize: number, options: {
  resumeFieldCount?: number; validity?: { pending: Promise<unknown>; onStarted(): void }
} = {}) {
  const form = { action: "https://boards.greenhouse.io/acme/apply", method: "post", target: "", elements: [] };
  const coverElement = {
    tagName: "TEXTAREA", value: "", name: "cover_letter", disabled: false, readOnly: false,
    maxLength: 2_000, matches: vi.fn(() => false), form, getAttribute: (name: string) => name === "name" ? "cover_letter" : null,
  } as unknown as HTMLTextAreaElement;
  const coverField = {
    filter: vi.fn(() => coverField), count: vi.fn(async () => 1), isVisible: vi.fn(async () => true),
    evaluate: vi.fn(async (
      run: (target: HTMLTextAreaElement, argument: unknown) => unknown,
      argument?: unknown,
      evaluationOptions?: { timeout?: number },
    ) => {
      if (options.validity && evaluationOptions?.timeout === 250) {
        options.validity.onStarted();
        return options.validity.pending;
      }
      return run(coverElement, argument);
    }),
    fill: vi.fn(async (value: string) => { coverElement.value = value; }), inputValue: vi.fn(async () => coverElement.value),
  };
  const resumeElement = { tagName: "INPUT", type: "file", name: "resume", disabled: false, multiple: false, form, files: [] as Array<{ name: string; type: string; size: number }> } as unknown as HTMLInputElement;
  const resumeField = {
    filter: vi.fn(() => resumeField), count: vi.fn(async () => options.resumeFieldCount ?? 1),
    evaluate: vi.fn(async (run: (target: HTMLInputElement, submitter: unknown) => unknown, submitter?: unknown) => run(resumeElement, submitter)),
    setInputFiles: vi.fn(async (file: { name: string; mimeType: string; buffer: Buffer }) => {
      resumeElement.files = [{ name: file.name, type: file.mimeType, size: file.buffer.byteLength }] as unknown as FileList;
    }),
  };
  const submitElement = {
    tagName: "BUTTON", type: "submit", form, hasAttribute: () => false,
    ownerDocument: { querySelector: () => null }, dispose: async () => undefined,
  };
  const submitButton = {
    first: () => submitButton, count: vi.fn(async () => 1), isVisible: vi.fn(async () => true),
    evaluate: vi.fn(async (run: (target: typeof submitElement) => unknown) => run(submitElement)),
    elementHandle: vi.fn(async () => submitElement),
    click: vi.fn(async () => undefined),
  };
  const empty = { first: () => empty, count: vi.fn(async () => 0), isVisible: vi.fn(async () => false), click: vi.fn() };
  const page = {
    url: () => "https://boards.greenhouse.io/acme/jobs/1", title: async () => "Application Submitted",
    locator: vi.fn((selector: string) => selector === COVER_LETTER_TEST_SELECTOR ? coverField
      : selector === RESUME_TEST_SELECTOR ? resumeField
        : selector === 'button[type="submit"]' ? submitButton : empty),
    fill: vi.fn(), type: vi.fn(), $$: vi.fn(async () => []),
    waitForLoadState: vi.fn(async () => undefined),
  } as unknown as Page;
  return { page, coverField, resumeField, submitButton };
}

const COVER_LETTER_TEST_SELECTOR = "textarea[name*='cover' i], textarea[id*='cover' i], textarea[placeholder*='cover' i]";
const RESUME_TEST_SELECTOR = "#resume, input[name*='resume' i][type='file'], input[type='file']";

describe("detectFlow", () => {
  it("greenhouse URL detected", () => {
    expect(detectFlow("https://boards.greenhouse.io/booking/jobs/123")).toBe("greenhouse");
    expect(detectFlow("https://job-boards.greenhouse.io/embed/job_app?for=n26")).toBe("greenhouse");
    expect(detectFlow("https://grnh.se/abc123")).toBe("greenhouse");
  });

  it("workday URL detected", () => {
    expect(detectFlow("https://sap.wd3.myworkdayjobs.com/SAP")).toBe("workday");
  });

  it("direct Lever job URLs are detected while unknown URLs return null", () => {
    expect(detectFlow("https://jobs.lever.co/spotify/abc123")).toBe("lever");
    expect(detectFlow("https://example.com")).toBe(null);
  });

  it("mixed-case URLs still match", () => {
    expect(detectFlow("https://BOARDS.GREENHOUSE.IO/Booking/jobs/1")).toBe("greenhouse");
  });
});
