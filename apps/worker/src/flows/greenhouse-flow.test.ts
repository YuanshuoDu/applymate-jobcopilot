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
});

const reviewedText = "Verified cover letter.\nUse the full wording.";
const reviewedSelector = "textarea[name*='cover' i], textarea[id*='cover' i], textarea[placeholder*='cover' i]";
const reviewedTask = {
  jobId: "job-review",
  applyUrl: "https://boards.greenhouse.io/test-org/jobs/123",
  persona: { coverLetter: "Superseded legacy material" },
  jobTitle: "Engineer",
  jobCompany: "Example",
  resumePath: "db:resume",
};

function reviewedPage(input: {
  count?: number; current?: string; maxLength?: number; readOnly?: boolean; disabled?: boolean;
  replacedValue?: string; unsupported?: boolean; writeFailed?: boolean;
} = {}) {
  const page = mockPage();
  let value = input.current ?? "";
  const field = {
    count: vi.fn(async () => input.count ?? 1),
    evaluate: vi.fn(async (check: (element: Element, length: number) => boolean, length: number) => check({
      tagName: input.unsupported ? "INPUT" : "TEXTAREA",
      value,
      readOnly: input.readOnly ?? false,
      maxLength: input.maxLength ?? -1,
      matches: (selector: string) => selector === ":disabled" && !!input.disabled,
    } as unknown as Element, length)),
    inputValue: vi.fn(async () => value),
    fill: vi.fn(async (next: string) => {
      if (input.writeFailed) throw new Error("Write failed");
      value = input.replacedValue ?? next;
    }),
    click: vi.fn(),
  };
  const filter = vi.fn(() => field);
  const oldLocator = vi.mocked(page.locator).getMockImplementation()!;
  vi.mocked(page.locator).mockImplementation((selector, options) => selector === reviewedSelector
    ? { filter } as unknown as ReturnType<Page["locator"]>
    : oldLocator(selector, options));
  vi.mocked(page.$$).mockResolvedValue([]);
  return { page, field, filter };
}

describe("reviewed Greenhouse cover-letter write", () => {
  it("writes the exact material once in the unique visible empty textarea and returns that locator", async () => {
    const { page, field, filter } = reviewedPage();
    const onFilled = vi.fn();
    const beforeSubmit = vi.fn();
    const result = await runGreenhouseFlow(page, { ...reviewedTask, allowSubmit: false, beforeSubmit }, {
      content: reviewedText, signal: new AbortController().signal, onFilled,
    });

    expect(filter).toHaveBeenCalledExactlyOnceWith({ visible: true });
    expect(field.fill).toHaveBeenCalledExactlyOnceWith(reviewedText, { timeout: 1_000 });
    expect(field.inputValue).toHaveBeenCalledOnce();
    expect(onFilled).toHaveBeenCalledExactlyOnceWith({ selector: reviewedSelector, locator: field });
    expect(result).toMatchObject({
      status: "manual", reviewReady: true, log: [{ field: "coverLetter", selector: reviewedSelector, action: "fill" }],
    });
    expect(JSON.stringify(result)).not.toContain("Verified cover letter");
    expect(JSON.stringify(result)).not.toContain("Superseded legacy material");
    expect(page.fill).not.toHaveBeenCalled();
    expect(page.type).not.toHaveBeenCalled();
    expect(field.click).not.toHaveBeenCalled();
    expect(beforeSubmit).not.toHaveBeenCalled();
  });

  it.each([
    { count: 0 }, { count: 2 }, { current: "Already typed" }, { current: " " },
    { maxLength: 3 }, { readOnly: true }, { disabled: true }, { unsupported: true },
  ])("pauses without a write or generic fill for an unsupported control %#", async input => {
    const { page, field } = reviewedPage(input);
    const onFilled = vi.fn();
    const result = await runGreenhouseFlow(page, { ...reviewedTask, persona: { ...reviewedTask.persona, firstName: "Ada" } }, {
      content: reviewedText, signal: new AbortController().signal, onFilled,
    });
    expect(result).toMatchObject({ status: "manual", reviewReady: false, waitReason: "stale_review", log: [] });
    expect(field.fill).not.toHaveBeenCalled();
    expect(page.fill).not.toHaveBeenCalled();
    expect(page.$$).not.toHaveBeenCalled();
    expect(onFilled).not.toHaveBeenCalled();
  });

  it.each(["", "a".repeat(2_001)])("pauses without truncation on an unavailable or long reviewed draft %#", async content => {
    const { page, field } = reviewedPage();
    const result = await runGreenhouseFlow(page, reviewedTask, {
      content, signal: new AbortController().signal, onFilled: vi.fn(),
    });
    expect(result.reviewReady).toBe(false);
    expect(page.locator).not.toHaveBeenCalled();
    expect(field.fill).not.toHaveBeenCalled();
  });

  it.each([{ replacedValue: "Modified by form" }, { writeFailed: true }])(
    "stops without retrying when the only write cannot be proved %#", async input => {
      const { page, field } = reviewedPage(input);
      const onFilled = vi.fn();
      const result = await runGreenhouseFlow(page, reviewedTask, {
        content: reviewedText, signal: new AbortController().signal, onFilled,
      });
      expect(result).toMatchObject({ reviewReady: false, waitReason: "stale_review" });
      expect(field.fill).toHaveBeenCalledOnce();
      expect(onFilled).not.toHaveBeenCalled();
      expect(page.$$).not.toHaveBeenCalled();
    },
  );

  it("keeps the reviewed textarea outside the personal field fallback selectors", async () => {
    const { page } = reviewedPage();
    const result = await runGreenhouseFlow(page, {
      ...reviewedTask, persona: { firstName: "Ada", location: "Dublin" },
    }, { content: reviewedText, signal: new AbortController().signal, onFilled: vi.fn() });
    expect(result.reviewReady).toBe(true);
    for (const [selector] of vi.mocked(page.fill).mock.calls) {
      expect(selector).toContain(`:not(:is(${reviewedSelector}))`);
    }
    expect(page.fill).toHaveBeenCalled();
  });

  it("honors Stop before writing and keeps the reviewed context out of the submit path", async () => {
    const { page, field } = reviewedPage();
    const controller = new AbortController();
    const onFilled = vi.fn();
    field.evaluate.mockImplementationOnce(async () => { controller.abort(); return true; });
    const delivery = { content: reviewedText, signal: controller.signal, onFilled };
    const stopped = await runGreenhouseFlow(page, reviewedTask, delivery);
    expect(stopped.reviewReady).toBe(false);
    const beforeSubmit = vi.fn();
    const denied = await runGreenhouseFlow(page, { ...reviewedTask, allowSubmit: true, beforeSubmit }, {
      ...delivery, signal: new AbortController().signal,
    });
    expect(denied.reviewReady).toBe(false);
    expect(field.fill).not.toHaveBeenCalled();
    expect(beforeSubmit).not.toHaveBeenCalled();
    expect(onFilled).not.toHaveBeenCalled();
  });
});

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
