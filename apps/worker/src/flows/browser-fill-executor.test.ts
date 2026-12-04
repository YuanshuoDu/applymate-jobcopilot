import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { FillFormInputSchema, executeBrowserFill, parseFillFormInput } from "./browser-fill-executor.js";
import { validate } from "@jobcopilot/agent-protocol";

const input = {
  jobId: "job-1", applyUrl: "https://jobs.example.com/apply", persona: { fullName: "Ada Lovelace" },
  jobTitle: "Engineer", jobCompany: "Example", resumePath: "/resume.pdf",
};

describe("browser.fill_form", () => {
  it("has a typed false-only submit field and defaults to read-only", () => {
    expect(validate(FillFormInputSchema, input)).toBe(true);
    expect(validate(FillFormInputSchema, { ...input, submit: true })).toBe(false);
    expect(() => parseFillFormInput({ ...input, submit: true })).toThrow(/cannot enable submit|validation/i);
  });

  it("keeps the reviewed delivery capability out of tool input", () => {
    const forged = { ...input, atsType: "greenhouse", submit: false, reviewedCoverLetter: { content: "client body" } };
    expect(validate(FillFormInputSchema, forged)).toBe(false);
    expect(() => parseFillFormInput(forged)).toThrow(/validation/i);
  });

  it.each([{ atsType: "lever", submit: false }, { atsType: null, submit: false }, { atsType: "greenhouse" }] as const)(
    "rejects a reviewed context outside the explicit deterministic Greenhouse review path %#", async overrides => {
      const locator = vi.fn();
      const page = { locator } as unknown as Page;
      const onFilled = vi.fn();
      const result = await executeBrowserFill({ ...input, ...overrides }, {
        page, reviewedCoverLetter: { content: "Approved text", signal: new AbortController().signal, onFilled },
      });
      expect(result).toMatchObject({ status: "manual", reviewReady: false, waitReason: "stale_review" });
      expect(locator).not.toHaveBeenCalled();
      expect(onFilled).not.toHaveBeenCalled();
    },
  );

  it("routes trusted material through the real deterministic Greenhouse adapter with submit false", async () => {
    const approved = "Verified whole letter.\nNext line.";
    let current = "";
    const field = {
      count: vi.fn(async () => 1),
      evaluate: vi.fn(async () => "ready"),
      fill: vi.fn(async (value: string) => { current = value; }),
      inputValue: vi.fn(async () => current),
      click: vi.fn(),
    };
    const locator = vi.fn((selector: string) => selector.includes("textarea[name*='cover' i]")
      ? { filter: () => field }
      : { first: () => ({ count: async () => 0, isVisible: async () => false }) });
    const onFilled = vi.fn();
    const page = { locator, $$: vi.fn(async () => []), fill: vi.fn(), type: vi.fn() } as unknown as Page;
    const result = await executeBrowserFill({
      ...input, atsType: "greenhouse", resumePath: "db:resume", persona: { coverLetter: "Superseded input" }, submit: false,
    }, { page, reviewedCoverLetter: { content: approved, signal: new AbortController().signal, onFilled } });

    expect(result).toMatchObject({
      status: "manual", reviewReady: true,
      items: [{ type: "browser_action", field: "coverLetter", value: "[REDACTED]" }],
    });
    expect(field.fill).toHaveBeenCalledExactlyOnceWith(approved, { timeout: 1_000 });
    expect(onFilled.mock.calls[0]?.[0]).toMatchObject({ locator: field });
    expect(JSON.stringify(result)).not.toContain(approved);
    expect(page.fill).not.toHaveBeenCalled();
    expect(field.click).not.toHaveBeenCalled();
  });

  it("selects a deterministic ATS flow and never passes submit authorization", async () => {
    const page = {
      locator: vi.fn().mockReturnValue({ first: () => ({ count: vi.fn().mockResolvedValue(0), isVisible: vi.fn().mockResolvedValue(false) }) }),
    } as never;
    const result = await executeBrowserFill({ ...input, atsType: "lever" }, { page });
    expect(result.status).toBe("manual");
    expect(result.reviewReady).toBe(true);
  });
});
