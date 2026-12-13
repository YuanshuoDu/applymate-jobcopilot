import type { ElementHandle, JSHandle, Locator, Page } from "playwright-core";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import { assertSubmissionAuthorized, clickSubmit, fillCustomQuestions, getPersonaValue, tryFill, uploadResume, type SubmitAttempt } from "./helpers.js";
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "./submission-intent.js";
import { findReviewedGreenhouseResumeInput, reviewedGreenhouseResumeIsCurrent, stageReviewedGreenhouseResume, type ReviewedGreenhouseResumeBinding, type ReviewedGreenhouseResumeFile } from "./reviewed-greenhouse-resume.js";
/** Field map: try each selector in order, fill from persona if found */
const PERSONAL_FIELDS = [
  { selectors: ["#first_name", '[name*="first_name"]', '[name*="first"][type="text"]'], key: "firstName" },
  { selectors: ["#last_name",  '[name*="last_name"]',  '[name*="last"][type="text"]'],   key: "lastName"  },
  { selectors: ["#email",      '[name*="email"]',       '[type="email"]'],                key: "email"     },
  { selectors: ["#phone",      '[name*="phone"]',       '[type="tel"]'],                  key: "phone"     },
  { selectors: ['[name*="location"]', '[id*="location"]', '[placeholder*="ity"]'],        key: "location"  },
  { selectors: ['[name*="linkedin"]', '[id*="linkedin"]', '[placeholder*="inkedIn"]'],    key: "linkedinUrl" },
];
const RESUME_SELECTORS = [
  "#resume",
  "input[name*='resume' i][type='file']",
  "input[type='file']",
];
const COVER_LETTER_SELECTORS = [
  "textarea[name*='cover' i]",
  "textarea[id*='cover' i]",
  "textarea[placeholder*='cover' i]",
];
const COVER_LETTER_SELECTOR = COVER_LETTER_SELECTORS.join(", ");
const COVER_LETTER_LIMIT = 2_000;
const REVIEWED_FIELD_TIMEOUT = 1_000;
const SUBMIT_SELECTORS = ['input[type="submit"]', 'button[type="submit"]', ".submit-button", "#submit-app"];
export type ReviewedGreenhouseField = Readonly<{ selector: string; locator: Locator }>;
export type ReviewedGreenhouseCoverLetter = Readonly<{
  content: string;
  signal: AbortSignal;
  onFilled: (field: ReviewedGreenhouseField) => void;
}>;
export type ReviewedGreenhouseSubmitField = Readonly<{
  fieldName: string;
  encoding: "application/x-www-form-urlencoded" | "multipart/form-data";
}>;
type ReviewedSubmitGuards = Readonly<{
  beforeWrite: (intent: SubmissionRequestIntent) => Promise<boolean>;
  beforeSubmit: (intent: SubmissionRequestIntent, field: ReviewedGreenhouseSubmitField) => Promise<boolean>;
  beforeNativeClick?: (intent: SubmissionRequestIntent) => boolean;
}>;
export type ReviewedGreenhouseSubmitForm = Readonly<{
  intent: SubmissionRequestIntent;
  stageResume(file: ReviewedGreenhouseResumeFile): Promise<ReviewedGreenhouseResumeBinding | null>;
  resumeIsCurrent(binding?: ReviewedGreenhouseResumeBinding): Promise<boolean>;
  submit(content: string, signal: AbortSignal, guards: ReviewedSubmitGuards): Promise<SubmitAttempt>;
}>;
type ApprovedReviewedGreenhouseSubmit = Readonly<{ form: ReviewedGreenhouseSubmitForm; content: string; signal: AbortSignal }> & ReviewedSubmitGuards;
export async function runGreenhouseFlow(
  page: Page,
  task: ApplyTask,
  reviewed?: ReviewedGreenhouseCoverLetter | ApprovedReviewedGreenhouseSubmit,
): Promise<HarnessResult> {
  const startedAt = Date.now();
  if (task.dryRun) {
    console.log("[greenhouse-flow] Dry-run: skipping all fills and submit");
    return { status: "dry-run", turns: 1, durationMs: Date.now() - startedAt, log: [] };
  }
  const log: Array<{ field?: string; selector?: string; action: string }> = [];
  const approved = reviewed && "form" in reviewed ? reviewed : undefined;
  if (approved && (task.allowSubmit !== true || approved.signal.aborted)) {
    return { status: "manual", error: "Reviewed submission is unavailable.", durationMs: Date.now() - startedAt, log };
  }
  if (reviewed && "onFilled" in reviewed) {
    const field = task.allowSubmit === true ? null : await fillReviewedCoverLetter(page, reviewed);
    if (!field) {
      return {
        status: "manual", error: "Reviewed cover letter could not be safely filled.", durationMs: Date.now() - startedAt,
        reviewReady: false, classification: "waiting_for_user", waitReason: "stale_review", log,
      };
    }
    reviewed.onFilled(field);
    log.push({ field: "coverLetter", selector: field.selector, action: "fill" });
  }

  // Fill personal info fields
  for (const field of PERSONAL_FIELDS) {
    const value = getPersonaValue(task.persona, field.key);
    if (!value) continue;

    for (const selector of field.selectors) {
      const sel = reviewed ? `:is(${selector}):not(:is(${COVER_LETTER_SELECTOR}))` : selector;
      try {
        const el = page.locator(sel).first();
        if (!(await el.count())) continue;
        const visible = await el.isVisible().catch(() => false);
        if (!visible) continue;
        await page.fill(sel, "");
        for (const ch of value) {
          await page.type(sel, ch, { delay: 40 + Math.random() * 60 });
        }
        log.push({ field: field.key, selector: sel, action: "fill" });
        break;
      } catch {
        continue;
      }
    }
  }
  if (task.resumePath && !task.resumePath.startsWith("db:")) {
    await uploadResume(page, RESUME_SELECTORS, task.resumePath, log);
  }

  if (!reviewed && task.persona.coverLetter) {
    await tryFill(page, COVER_LETTER_SELECTORS, task.persona.coverLetter.slice(0, COVER_LETTER_LIMIT), "coverLetter", log);
  }

  // Sensitive custom questions are only filled from answers explicitly
  // confirmed for this application task, never from the shared Persona.
  await fillCustomQuestions(page, approved ? { ...task.persona, coverLetter: "" } : task.persona, log, task.confirmedAnswers);

  if (task.allowSubmit !== true) {
    return { status: "manual", turns: 1, error: "Form filled and ready for user review.", durationMs: Date.now() - startedAt, log, reviewReady: true };
  }
  const submission = approved
    ? await approved.form.submit(approved.content, approved.signal, approved)
    : await clickSubmit(page, SUBMIT_SELECTORS, task.beforeSubmit);
  if (submission.outcome === "blocked") {
    log.push({ field: submission.reason, selector: "submit", action: "submission_blocked" });
    return { status: "submission_blocked", turns: 1, error: submission.message, durationMs: Date.now() - startedAt, log };
  }
  if (submission.outcome === "missing") {
    return { status: "manual", error: "No submit button found", durationMs: Date.now() - startedAt, log };
  }

  const finalUrl = page.url();
  let title = "";
  try {
    title = await page.title();
  } catch {
    // best-effort
  }
  const confirmed = /thank|success|confirmation|submitted|application.*received/i.test(
    `${finalUrl} ${title}`
  );

  return {
    status: confirmed ? "submitted" : "manual",
    turns: 1,
    durationMs: Date.now() - startedAt,
    log,
  };
}

type NativeElement = ElementHandle<HTMLElement | SVGElement>;
type NativeForm = JSHandle<HTMLFormElement | null>;

/** Read the supported native form without writing or reserving anything. */
export async function prepareReviewedGreenhouseSubmitForm(page: Page): Promise<ReviewedGreenhouseSubmitForm | null> {
  const field = page.locator(COVER_LETTER_SELECTOR).filter({ visible: true });
  const button = page.locator(SUBMIT_SELECTORS.join(", ")).filter({ visible: true });
  const actionOptions = { timeout: REVIEWED_FIELD_TIMEOUT };
  try {
    if (await field.count() !== 1 || await button.count() !== 1) return null;
    const textarea = await field.elementHandle(actionOptions);
    const submitter = await button.elementHandle(actionOptions);
    const form = await textarea.evaluateHandle(element => element.tagName === "TEXTAREA" ? (element as HTMLTextAreaElement).form : null);
    const initial = await readNativeReviewedField(submitter, textarea, form, "");
    const resumeInput = await findReviewedGreenhouseResumeInput(form);
    if (!initial || !resumeInput) return null;
    const url = new URL(initial.url);
    url.hash = "";
    if (url.protocol !== "https:" || url.username || url.password || initial.method.toUpperCase() !== "POST") return null;
    const intent = { url: url.href, method: "POST" };
    const { fieldName, encoding } = initial;
    const stillBound = async (value: string): Promise<boolean> => {
      if (await field.count() !== 1 || await button.count() !== 1) return false;
      const current = await readNativeReviewedField(submitter, textarea, form, value);
      return !!current && current.fieldName === fieldName && current.encoding === encoding
        && matchesSubmissionRequest(intent, { url: () => current.url, method: () => current.method });
    };
    let stagedResumeBinding: ReviewedGreenhouseResumeBinding | null = null;
    const stageResume = async (file: ReviewedGreenhouseResumeFile) => {
      stagedResumeBinding = await stageReviewedGreenhouseResume(resumeInput, form, file);
      return stagedResumeBinding;
    };
    const resumeIsCurrent = (binding = stagedResumeBinding) => binding
      ? reviewedGreenhouseResumeIsCurrent(resumeInput, form, binding) : Promise.resolve(false);
    let used = false;
    return { intent, stageResume, resumeIsCurrent, submit: async (content, signal, { beforeWrite, beforeSubmit, beforeNativeClick }) => {
      const blocked = { outcome: "blocked", reason: "guard_false", message: "Reviewed submission could not be verified." } as const;
      if (used) return blocked;
      used = true;
      const value = content.replace(/\r\n?/g, "\n");
      try {
        if (!content.trim() || content.length > COVER_LETTER_LIMIT || !await stillBound("") || signal.aborted) return blocked;
        const fits = await textarea.evaluate((element, length) => (element as HTMLTextAreaElement).maxLength === -1
          || length <= (element as HTMLTextAreaElement).maxLength, value.length);
        if (!fits || signal.aborted || await beforeWrite(intent) !== true || !await stillBound("") || signal.aborted) return blocked;
        await textarea.fill(content, actionOptions);
        if (!await stillBound(value) || signal.aborted) return blocked;
        const authorization = await assertSubmissionAuthorized(() => beforeSubmit(intent, { fieldName, encoding }), intent);
        if (!authorization.authorized || !await stillBound(value) || signal.aborted || !stagedResumeBinding || !await resumeIsCurrent(stagedResumeBinding) || signal.aborted) return blocked;
        if (beforeNativeClick && beforeNativeClick(intent) !== true) return blocked;
        await submitter.click(actionOptions);
        await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => undefined);
        return { outcome: "submitted" };
      } catch {
        return blocked;
      }
    } };
  } catch {
    return null;
  }
}

function readNativeReviewedField(submitter: NativeElement, textarea: NativeElement, owner: NativeForm, value: string) {
  return submitter.evaluate((element, { textarea, owner, value }): (ReviewedGreenhouseSubmitField & SubmissionRequestIntent) | null => {
    if (!(element instanceof HTMLButtonElement || element instanceof HTMLInputElement)
      || !(textarea instanceof HTMLTextAreaElement) || !owner || !element.isConnected || !textarea.isConnected
      || element.type !== "submit" || element.form !== owner || textarea.form !== owner
      || element.matches(":disabled") || textarea.readOnly || textarea.matches(":disabled") || textarea.value !== value
      || !textarea.name.trim() || /[\u0000-\u001f\u007f]/.test(textarea.name) || owner.elements.namedItem(textarea.name) !== textarea) return null;
    if ([element, textarea].some(control => !control.getClientRects().length || getComputedStyle(control).visibility !== "visible")) return null;
    const encoding = element.hasAttribute("formenctype") ? element.formEnctype : owner.enctype;
    if (encoding !== "application/x-www-form-urlencoded" && encoding !== "multipart/form-data") return null;
    if (encoding === "multipart/form-data" && /["\\]|%(?:0a|0d|22)/i.test(textarea.name)) return null;
    if ((owner.acceptCharset.trim() || element.ownerDocument.characterSet).toLowerCase() !== "utf-8") return null;
    const target = element.hasAttribute("formtarget") ? element.formTarget : owner.target;
    const effectiveTarget = target.trim() || element.ownerDocument.querySelector("base[target]")?.getAttribute("target")?.trim();
    if (effectiveTarget && effectiveTarget.toLowerCase() !== "_self") return null;
    const url = element.hasAttribute("formaction") ? element.formAction : owner.action;
    const method = element.hasAttribute("formmethod") ? element.formMethod : owner.method;
    return { fieldName: textarea.name, encoding, url, method };
  }, { textarea, owner, value });
}

async function fillReviewedCoverLetter(
  page: Page, reviewed: ReviewedGreenhouseCoverLetter,
): Promise<ReviewedGreenhouseField | null> {
  const { content, signal } = reviewed;
  if (!content.trim() || content.length > COVER_LETTER_LIMIT || signal.aborted) return null;
  try {
    const locator = page.locator(COVER_LETTER_SELECTOR).filter({ visible: true });
    if (await locator.count() !== 1) return null;
    const canFill = await locator.evaluate((element, length) => {
      if (element.tagName !== "TEXTAREA") return false;
      const textarea = element as HTMLTextAreaElement;
      return textarea.value === "" && !textarea.readOnly && !textarea.matches(":disabled")
        && (textarea.maxLength === -1 || length <= textarea.maxLength);
    }, content.length, { timeout: REVIEWED_FIELD_TIMEOUT });
    if (!canFill || signal.aborted) return null;
    await locator.fill(content, { timeout: REVIEWED_FIELD_TIMEOUT });
    if (await locator.inputValue({ timeout: REVIEWED_FIELD_TIMEOUT }) !== content || signal.aborted) return null;
    return { selector: COVER_LETTER_SELECTOR, locator };
  } catch {
    return null;
  }
}
