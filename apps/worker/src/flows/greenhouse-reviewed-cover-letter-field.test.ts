import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fillReviewedCoverLetter } from "./greenhouse-reviewed-cover-letter-field.js";

const selector = "textarea[name*='cover' i]";
const content = "Synthetic approved letter.";
type Options = {
  count?: number; tagName?: string; value?: string; readOnly?: boolean; disabled?: boolean; maxLength?: number;
  failure?: "locator" | "count" | "evaluate" | "fill" | "readback"; mismatch?: boolean;
  abortAt?: "evaluate" | "fill" | "readback";
};
function fixture(options: Options = {}) {
  const controller = new AbortController();
  const element = { tagName: options.tagName ?? "TEXTAREA", value: options.value ?? "", readOnly: options.readOnly ?? false,
    maxLength: options.maxLength ?? -1, matches: () => options.disabled ?? false };
  const field = {
    filter: vi.fn(() => field),
    count: vi.fn(async () => { if (options.failure === "count") throw new Error("private"); return options.count ?? 1; }),
    evaluate: vi.fn(async (fn: (value: typeof element, length: number) => unknown, length: number) => {
      if (options.failure === "evaluate") throw new Error("private");
      const state = fn(element, length);
      if (options.abortAt === "evaluate") controller.abort();
      return state;
    }),
    fill: vi.fn(async (value: string) => {
      if (options.abortAt === "fill") controller.abort();
      if (options.failure === "fill") throw new Error("private");
      element.value = value;
    }),
    inputValue: vi.fn(async () => {
      if (options.failure === "readback") throw new Error("private");
      if (options.abortAt === "readback") controller.abort();
      return options.mismatch ? "changed" : element.value;
    }),
  };
  const page = { locator: vi.fn(() => { if (options.failure === "locator") throw new Error("private"); return field; }) } as unknown as Page;
  return { page, field, controller, run: (text = content) => fillReviewedCoverLetter(page,
    { content: text, signal: controller.signal, onFilled: () => undefined }, selector) };
}

function spyOnStdout() { return vi.spyOn(process.stdout, "write").mockImplementation(() => true); }

describe("reviewed cover-letter field diagnostics", () => {
  let write: ReturnType<typeof spyOnStdout>;
  beforeEach(() => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true");
    write = spyOnStdout();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each([
    ["field_missing", { count: 0 }], ["field_ambiguous", { count: 2 }], ["wrong_element", { tagName: "DIV" }],
    ["field_nonempty", { value: "private preexisting" }], ["field_readonly", { readOnly: true }],
    ["field_disabled", { disabled: true }], ["maxlength", { maxLength: 4 }], ["maxlength", { maxLength: Number.NaN }],
    ["locator_error", { failure: "locator" }], ["locator_error", { failure: "count" }],
    ["evaluate_error", { failure: "evaluate" }], ["fill_error", { failure: "fill" }],
    ["readback_error", { failure: "readback" }], ["readback_mismatch", { mismatch: true }],
    ["aborted", { abortAt: "evaluate" }], ["aborted", { abortAt: "readback" }],
    ["aborted", { abortAt: "fill", failure: "fill" }],
  ] satisfies Array<[string, Options]>)("emits exactly one closed %s result", async (stage, options) => {
    const f = fixture(options);
    expect(await f.run()).toBeNull();
    expect(write).toHaveBeenCalledExactlyOnceWith(`REVIEWED_COVER_FIELD_STAGE ${stage}\n`);
  });

  it.each(["", " ", "x".repeat(2_001)])("rejects invalid input without accessing the page", async text => {
    const f = fixture();
    expect(await f.run(text)).toBeNull();
    expect(f.page.locator).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith("REVIEWED_COVER_FIELD_STAGE invalid_input\n");
  });

  it("rejects an already aborted request before accessing the page", async () => {
    const f = fixture(); f.controller.abort();
    expect(await f.run()).toBeNull();
    expect(f.page.locator).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith("REVIEWED_COVER_FIELD_STAGE aborted\n");
  });

  it.each([["CI", "false"], ["APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "false"]])("keeps diagnostics off without %s", async (key, value) => {
    vi.stubEnv(key, value);
    expect(await fixture({ count: 0 }).run()).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("fills and reads back the exact approved content without logging", async () => {
    const f = fixture();
    expect(await f.run()).toEqual({ selector, locator: f.field });
    expect(f.field.fill).toHaveBeenCalledExactlyOnceWith(content, { timeout: 1_000 });
    expect(f.field.inputValue).toHaveBeenCalledExactlyOnceWith({ timeout: 1_000 });
    expect(write).not.toHaveBeenCalled();
  });

  it("does not change failure behavior if diagnostic output throws", async () => {
    write.mockImplementation(() => { throw new Error("private"); });
    expect(await fixture({ count: 0 }).run()).toBeNull();
  });

  it("maps an unexpected evaluation result to a closed category", async () => {
    const f = fixture();
    f.field.evaluate.mockResolvedValueOnce("private");
    expect(await f.run()).toBeNull();
    expect(write).toHaveBeenCalledExactlyOnceWith("REVIEWED_COVER_FIELD_STAGE evaluate_error\n");
  });
});
