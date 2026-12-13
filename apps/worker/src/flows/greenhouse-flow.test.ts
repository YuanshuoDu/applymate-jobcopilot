import { afterEach, describe, it, expect, vi } from "vitest";
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow } from "./greenhouse-flow.js";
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

describe("approved reviewed Greenhouse native form", () => {
  const action = "https://boards.greenhouse.io/booking/apply";
  const exact = "Dear résumé team,\r\nGreetings from Dublin.\nThank you. 📝";
  const selector = 'input[type="submit"], button[type="submit"], .submit-button, #submit-app';
  const fieldName = "job_application[cover_letter_text]";
  const guards = (beforeSubmit = vi.fn().mockResolvedValue(true)) => ({ beforeWrite: vi.fn().mockResolvedValue(true), beforeSubmit });

  function nativePage() {
    class Textarea {
      tagName = "TEXTAREA";
      name = fieldName;
      value = "";
      maxLength = 2000;
      readOnly = false;
      disabled = false;
      isConnected = true;
      form: object | null = null;
      matches = () => this.disabled;
      getClientRects = () => [{}];
    }
    class Button {
      type = "submit";
      form: object | null = null;
      isConnected = true;
      matches = () => false;
      getClientRects = () => [{}];
      hasAttribute = () => false;
      ownerDocument = { querySelector: () => null, characterSet: "UTF-8" };
    }
    class FileInput {
      type = "file";
      name = "job_application[resume]";
      files: Array<{ name: string; type: string; size: number }> = [];
      disabled = false;
      matches = (selector: string) => selector === ":disabled" && this.disabled;
      isConnected = true;
      form: object | null = null;
      getClientRects = () => [{}];
      setInputFiles = vi.fn(async (file: { name: string; mimeType: string; buffer: Buffer }) => {
        this.files = [{ name: file.name, type: file.mimeType, size: file.buffer.byteLength }];
      });
    }
    class FormElements extends Array<Textarea | FileInput> {
      namedItem = vi.fn<(name: string) => unknown>();
    }
    let resumeInput: FileInput;
    let resumeInputHandle: { asElement: () => FileInput | null; setInputFiles: (file: { name: string; mimeType: string; buffer: Buffer }) => Promise<void> };
    class Form {
      action = action; method = "post"; enctype = "multipart/form-data"; target = ""; acceptCharset = "";
      elements = new FormElements();
      evaluate = vi.fn(async (fn: (owner: Form, args: { element: unknown; expectedFile: unknown }) => unknown, args: { element: unknown; expectedFile: unknown }) =>
        fn(this, { ...args, element: resumeInput }));
      evaluateHandle = vi.fn(async (fn: (owner: Form) => unknown) => ({ asElement: () => fn(this) ? resumeInputHandle.asElement() : null }));
    }
    vi.stubGlobal("HTMLTextAreaElement", Textarea);
    vi.stubGlobal("HTMLButtonElement", Button);
    vi.stubGlobal("HTMLInputElement", FileInput);
    vi.stubGlobal("HTMLFormElement", Form);
    vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible" }));

    const textarea = new Textarea();
    resumeInput = new FileInput();
    resumeInputHandle = {
      asElement: () => resumeInput,
      setInputFiles: resumeInput.setInputFiles,
    };
    const form = new Form();
    form.elements.push(textarea, resumeInput);
    form.elements.namedItem.mockImplementation(name => name === fieldName ? textarea : name === resumeInput.name ? resumeInput : null);
    resumeInput.form = form;
    const button = new Button();
    textarea.form = button.form = form;
    const field = {
      evaluate: vi.fn(async (fn: (value: Textarea, size: number) => boolean, size: number) => fn(textarea, size)),
      evaluateHandle: vi.fn(async (fn: (value: Textarea) => unknown) => fn(textarea)),
      fill: vi.fn(async (text: string) => { textarea.value = text.replace(/\r\n?/g, "\n"); }),
    };
    const submitter = {
      evaluate: vi.fn(async (fn: (button: Button, args: unknown) => unknown, args: { owner: unknown; value: string }) =>
        fn(button, { ...args, textarea })),
      click: vi.fn().mockResolvedValue(undefined),
    };
    const fieldCount = vi.fn().mockResolvedValue(1);
    const submitterCount = vi.fn().mockResolvedValue(1);
    const page = mockPage();
    const original = vi.mocked(page.locator).getMockImplementation()!;
    vi.mocked(page.locator).mockImplementation((css, options) => {
      if (css === reviewedSelector || css === selector) return {
        filter: () => css === reviewedSelector
          ? { count: fieldCount, elementHandle: async () => field }
          : { count: submitterCount, elementHandle: async () => submitter },
      } as unknown as ReturnType<Page["locator"]>;
      return original(css, options);
    });
    vi.mocked(page.$$).mockResolvedValue([]);
    return { page, form, textarea, resumeInput, resumeInputHandle, button, field, submitter, fieldCount, submitterCount };
  }

  afterEach(() => vi.unstubAllGlobals());

  it("observes a native POST without writing, then writes once and arms the exact form field before clicking once", async () => {
    const fixture = nativePage();
    const form = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    expect(form?.intent).toEqual({ url: action, method: "POST" });
    expect(fixture.field.fill).not.toHaveBeenCalled();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
    const beforeSubmit = vi.fn(async () => {
      expect(fixture.textarea.value).toBe(exact.replace(/\r\n?/g, "\n"));
      expect(fixture.submitter.click).not.toHaveBeenCalled();
      return true;
    });
    const beforeNativeClick = vi.fn(() => {
      expect(beforeSubmit).toHaveBeenCalledOnce();
      expect(fixture.submitter.click).not.toHaveBeenCalled();
      return true;
    });
    const protection = { ...guards(beforeSubmit), beforeNativeClick };
    protection.beforeWrite.mockImplementation(async () => !!await form!.stageResume({
      filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved"),
    }));
    const ordinaryGuard = vi.fn();
    const result = await runGreenhouseFlow(fixture.page, { ...reviewedTask, allowSubmit: true, beforeSubmit: ordinaryGuard }, {
      form: form!, content: exact, signal: new AbortController().signal, ...protection,
    });

    expect(result.status).toBe("submitted");
    expect(JSON.stringify(result)).not.toContain("Dear résumé team");
    expect(fixture.field.fill).toHaveBeenCalledExactlyOnceWith(exact, { timeout: 1_000 });
    expect(protection.beforeWrite).toHaveBeenCalledExactlyOnceWith({ url: action, method: "POST" });
    expect(protection.beforeWrite.mock.invocationCallOrder[0]).toBeLessThan(fixture.field.fill.mock.invocationCallOrder[0]!);
    expect(beforeSubmit).toHaveBeenCalledExactlyOnceWith({ url: action, method: "POST" }, { fieldName, encoding: "multipart/form-data" });
    expect(beforeNativeClick).toHaveBeenCalledExactlyOnceWith({ url: action, method: "POST" });
    expect(beforeNativeClick.mock.invocationCallOrder[0]).toBeLessThan(fixture.submitter.click.mock.invocationCallOrder[0]!);
    expect(fixture.submitter.click).toHaveBeenCalledOnce();
    expect(ordinaryGuard).not.toHaveBeenCalled();
    expect(fixture.page.fill).not.toHaveBeenCalled();
    fixture.textarea.value = "";
    await expect(form!.submit(exact, new AbortController().signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(fixture.field.fill).toHaveBeenCalledOnce();
    expect(fixture.submitter.click).toHaveBeenCalledOnce();
  });

  it("pins one enabled native resume input and rechecks its staged selection", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    const file = { filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved") } as const;
    const binding = await prepared!.stageResume(file);
    expect(fixture.resumeInputHandle.setInputFiles).toHaveBeenCalledExactlyOnceWith({ name: file.filename, mimeType: file.mimeType, buffer: file.buffer });
    expect(binding).toEqual({ fieldName: fixture.resumeInput.name, filename: file.filename, mimeType: file.mimeType, size: file.buffer.length });
    expect(await prepared!.resumeIsCurrent(binding!)).toBe(true);
    fixture.resumeInput.files[0]!.name = "replacement.pdf";
    expect(await prepared!.resumeIsCurrent(binding!)).toBe(false);
  });

  it("writes nothing before the reviewed request gate is installed", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    const protection = guards();
    protection.beforeWrite.mockResolvedValue(false);
    await expect(prepared!.submit(exact, new AbortController().signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(fixture.field.fill).not.toHaveBeenCalled();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it.each([
    ["multiple fields", (f: ReturnType<typeof nativePage>) => f.fieldCount.mockResolvedValue(2)],
    ["multiple submitters", (f: ReturnType<typeof nativePage>) => f.submitterCount.mockResolvedValue(2)],
    ["nonempty field", (f: ReturnType<typeof nativePage>) => { f.textarea.value = exact; }],
    ["wrong form owner", (f: ReturnType<typeof nativePage>) => { f.button.form = {}; }],
    ["duplicate field name", (f: ReturnType<typeof nativePage>) => f.form.elements.namedItem.mockReturnValue({ length: 2 })],
    ["GET action", (f: ReturnType<typeof nativePage>) => { f.form.method = "get"; }],
    ["unknown encoding", (f: ReturnType<typeof nativePage>) => { f.form.enctype = "text/plain"; }],
    ["unsupported charset", (f: ReturnType<typeof nativePage>) => { f.form.acceptCharset = "windows-1252"; }],
    ["popup target", (f: ReturnType<typeof nativePage>) => { f.form.target = "_blank"; }],
    ["duplicate resume controls", (f: ReturnType<typeof nativePage>) => f.form.elements.push(Object.assign(Object.create(Object.getPrototypeOf(f.resumeInput)), f.resumeInput) as typeof f.resumeInput)],
    ["disabled resume control", (f: ReturnType<typeof nativePage>) => { f.resumeInput.disabled = true; }],
    ["preselected resume control", (f: ReturnType<typeof nativePage>) => { f.resumeInput.files = [{ name: "prior.pdf", type: "application/pdf", size: 12 }]; }],
  ] as const)("advertises no native form support for %s", async (_label, change) => {
    const fixture = nativePage();
    change(fixture);
    expect(await prepareReviewedGreenhouseSubmitForm(fixture.page)).toBeNull();
    expect(fixture.field.fill).not.toHaveBeenCalled();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it.each([
    ["form action", (f: ReturnType<typeof nativePage>) => { f.form.action += "/changed"; }],
    ["field name", (f: ReturnType<typeof nativePage>) => { f.textarea.name = "another_cover"; }],
    ["actual field value", (f: ReturnType<typeof nativePage>) => { f.textarea.value = "different"; }],
    ["form element", (f: ReturnType<typeof nativePage>) => { f.textarea.form = f.button.form = { ...f.form }; }],
    ["staged resume selection", (f: ReturnType<typeof nativePage>) => { f.resumeInput.files[0]!.name = "replacement.pdf"; }],
  ] as const)("keeps the click blocked when the %s changes during arming", async (_label, change) => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    expect(prepared).not.toBeNull();
    const beforeSubmit = vi.fn(async () => { change(fixture); return true; });
    const beforeNativeClick = vi.fn(() => true);
    const protection = { ...guards(beforeSubmit), beforeNativeClick };
    protection.beforeWrite.mockImplementation(async () => !!await prepared!.stageResume({
      filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved"),
    }));
    await expect(prepared!.submit(exact, new AbortController().signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(fixture.field.fill).toHaveBeenCalledExactlyOnceWith(exact, { timeout: 1_000 });
    expect(beforeSubmit).toHaveBeenCalledOnce();
    expect(beforeNativeClick).not.toHaveBeenCalled();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it("blocks the native click if its exact route cannot be armed", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    const beforeNativeClick = vi.fn(() => false);
    const protection = { ...guards(), beforeNativeClick };
    protection.beforeWrite.mockImplementation(async () => !!await prepared!.stageResume({
      filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved"),
    }));
    await expect(prepared!.submit(exact, new AbortController().signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(beforeNativeClick).toHaveBeenCalledOnce();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it("makes one write and no authorization request when observed value changed", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    fixture.field.fill.mockImplementationOnce(async () => { fixture.textarea.value = "not approved"; });
    const authorize = vi.fn();
    const protection = guards(authorize);
    protection.beforeWrite.mockImplementation(async () => !!await prepared!.stageResume({
      filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved"),
    }));
    await expect(prepared!.submit(exact, new AbortController().signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(fixture.field.fill).toHaveBeenCalledOnce();
    expect(authorize).not.toHaveBeenCalled();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it("does not click when user Stop intervenes after arming", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    const controller = new AbortController();
    const authorize = vi.fn(async () => { controller.abort(); return true; });
    const protection = guards(authorize);
    protection.beforeWrite.mockImplementation(async () => !!await prepared!.stageResume({
      filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved"),
    }));
    await expect(prepared!.submit(exact, controller.signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(fixture.field.fill).toHaveBeenCalledOnce();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
  });

  it("does not click when Stop arrives during the final resume DOM check", async () => {
    const fixture = nativePage();
    const prepared = await prepareReviewedGreenhouseSubmitForm(fixture.page);
    const controller = new AbortController();
    const evaluate = fixture.form.evaluate.getMockImplementation()!;
    let checks = 0;
    fixture.form.evaluate.mockImplementation(async (fn, args) => {
      const current = await evaluate(fn, args);
      if (++checks === 3) controller.abort();
      return current;
    });
    const protection = guards();
    protection.beforeWrite.mockImplementation(async () => !!await prepared!.stageResume({ filename: "resume.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-approved") }));

    await expect(prepared!.submit(exact, controller.signal, protection)).resolves.toMatchObject({ outcome: "blocked" });
    expect(checks).toBe(3);
    expect(protection.beforeSubmit).toHaveBeenCalledOnce();
    expect(fixture.submitter.click).not.toHaveBeenCalled();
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
