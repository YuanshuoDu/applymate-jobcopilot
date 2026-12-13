import { describe, it, expect, vi } from "vitest";
import { runGreenhouseFlow } from "./greenhouse-flow.js";
import { detectFlow } from "./index.js";
import type { Page } from "playwright-core";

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
