import type { Locator, Page } from "playwright-core";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import { clickSubmit, fillCustomQuestions, getPersonaValue, tryFill, uploadResume } from "./helpers.js";
import { readSubmissionRequestIntent, type SubmissionRequestIntent } from "./submission-intent.js";
import { readFile } from "node:fs/promises";
import type { ReviewedGreenhouseSubmitFormIntent } from "../queue/reviewed-greenhouse-submit-request.js";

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
const REVIEWED_FIELD_TIMEOUT = 1_000;
const MAX_REVIEWED_RESUME_BYTES = 5 * 1024 * 1024;
const SUBMIT_SELECTORS = ['input[type="submit"]', 'button[type="submit"]', ".submit-button", "#submit-app"];

export type ReviewedGreenhouseField = Readonly<{ selector: string; locator: Locator }>;
export type ReviewedGreenhouseAttachment = NonNullable<ReviewedGreenhouseSubmitFormIntent["attachment"]>;
export type ReviewedGreenhouseCoverLetter = Readonly<{
  content: string;
  signal: AbortSignal;
  onFilled: (field: ReviewedGreenhouseField) => void;
  onBeforeSubmit?: (intent: ReviewedGreenhouseSubmitFormIntent) => Promise<boolean>;
}>;

export async function runGreenhouseFlow(
  page: Page,
  task: ApplyTask,
  reviewed?: ReviewedGreenhouseCoverLetter,
): Promise<HarnessResult> {
  const startedAt = Date.now();
  if (task.dryRun) {
    console.log("[greenhouse-flow] Dry-run: skipping all fills and submit");
    return { status: "dry-run", turns: 1, durationMs: Date.now() - startedAt, log: [] };
  }

  const log: Array<{ field?: string; selector?: string; action: string }> = [];
  let filled = 0;
  let reviewedField: ReviewedGreenhouseField | null = null;
  let reviewedUpload: ReviewedGreenhouseResume | null = null;

  if (reviewed) {
    const field = await fillReviewedCoverLetter(page, reviewed);
    if (!field) return {
      status: "manual", error: "Reviewed cover letter could not be safely filled.", durationMs: Date.now() - startedAt,
      reviewReady: false, classification: "waiting_for_user", waitReason: "stale_review", log,
    };
    reviewedField = field;
    reviewed.onFilled(field);
    log.push({ field: "coverLetter", selector: field.selector, action: "fill" });
  }

  // Fill personal info fields
  for (const field of PERSONAL_FIELDS) {
    const value = getPersonaValue(task.persona, field.key);
    if (!value) continue;

    for (const sel of field.selectors) {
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
        filled++;
        break;
      } catch {
        continue;
      }
    }
  }

  if (task.resumePath && !task.resumePath.startsWith("db:")) {
    if (reviewed && task.allowSubmit === true) {
      reviewedUpload = await uploadReviewedResume(page, task.resumePath);
      if (!reviewedUpload) return {
        status: "manual", error: "Reviewed application resume could not be safely bound.", durationMs: Date.now() - startedAt,
        reviewReady: false, classification: "waiting_for_user", waitReason: "stale_review", log,
      };
      log.push({ field: "resume", selector: RESUME_SELECTORS.join(", "), action: "upload" });
      filled++;
    } else if (await uploadResume(page, RESUME_SELECTORS, task.resumePath, log)) filled++;
  } else if (reviewed && task.allowSubmit === true) {
    return {
      status: "manual", error: "Reviewed application resume is unavailable.", durationMs: Date.now() - startedAt,
      reviewReady: false, classification: "waiting_for_user", waitReason: "stale_review", log,
    };
  }

  if (!reviewed && task.persona.coverLetter) {
    if (await tryFill(page, COVER_LETTER_SELECTORS, task.persona.coverLetter.slice(0, 2000), "coverLetter", log)) filled++;
  }

  // Sensitive custom questions are only filled from answers explicitly
  // confirmed for this application task, never from the shared Persona.
  await fillCustomQuestions(page, reviewed ? { ...task.persona, coverLetter: "" } : task.persona, log, task.confirmedAnswers);

  // Submit
  if (task.allowSubmit !== true) {
    return { status: "manual", turns: 1, error: "Form filled and ready for user review.", durationMs: Date.now() - startedAt, log, reviewReady: true };
  }
  const submitSelectors = [
    'input[type="submit"]',
    'button[type="submit"]',
    ".submit-button",
    "#submit-app",
  ];
  const beforeSubmit = reviewed
    ? async (intent?: SubmissionRequestIntent): Promise<boolean> => {
        if (!intent || !reviewedField || !reviewedUpload || !reviewed.onBeforeSubmit) return false;
        const field = await readReviewedFieldBinding(reviewedField, reviewed.content);
        if (!field || field.fieldName.toLowerCase() === reviewedUpload.attachment.fieldName.toLowerCase()
          || !await reviewedFieldsShareSubmitForm(page, reviewedField, reviewedUpload.field, intent)) return false;
        return reviewed.onBeforeSubmit({ destination: intent, ...field, attachment: reviewedUpload.attachment });
      }
    : task.beforeSubmit;
  const submission = await clickSubmit(page, SUBMIT_SELECTORS, beforeSubmit);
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

async function fillReviewedCoverLetter(
  page: Page, reviewed: ReviewedGreenhouseCoverLetter,
): Promise<ReviewedGreenhouseField | null> {
  const { content, signal } = reviewed;
  if (!content.trim() || content.length > 2_000 || signal.aborted) return null;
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
  } catch { return null }
}

async function readReviewedFieldBinding(
  field: ReviewedGreenhouseField, approvedLetter: string,
): Promise<{ fieldName: string; fieldValue: string } | null> {
  try {
    if (await field.locator.count() !== 1 || !await field.locator.isVisible()) return null;
    const binding = await field.locator.evaluate(element => {
      if (element.tagName !== "TEXTAREA") return null;
      const textarea = element as HTMLTextAreaElement;
      return { fieldName: textarea.getAttribute("name"), fieldValue: textarea.value, disabled: textarea.disabled, readOnly: textarea.readOnly };
    }, undefined, { timeout: REVIEWED_FIELD_TIMEOUT });
    if (!binding || typeof binding.fieldName !== "string" || !binding.fieldName.trim()
      || binding.fieldName.trim() !== binding.fieldName || binding.fieldName.length > 256
      || binding.fieldValue !== approvedLetter || binding.disabled || binding.readOnly) return null;
    return { fieldName: binding.fieldName, fieldValue: binding.fieldValue };
  } catch { return null }
}

type ReviewedGreenhouseResume = Readonly<{ attachment: ReviewedGreenhouseAttachment; field: Locator }>;
async function uploadReviewedResume(page: Page, filePath: string): Promise<ReviewedGreenhouseResume | null> {
  try {
    const bytes = await readFile(filePath);
    const filename = "resume.pdf";
    if (bytes.length < 5 || bytes.length > MAX_REVIEWED_RESUME_BYTES || bytes.toString("ascii", 0, 5) !== "%PDF-"
      || filename.length > 128 || !/^[a-z0-9][a-z0-9._ -]*\.pdf$/i.test(filename)) return null;
    const fields = page.locator(RESUME_SELECTORS.join(", ")).filter({ visible: true });
    if (await fields.count() !== 1) return null;
    const before = await fields.evaluate(element => {
      if (element.tagName !== "INPUT") return null;
      const input = element as HTMLInputElement;
      return { type: input.type, name: input.name, disabled: input.disabled, multiple: input.multiple, count: input.files?.length ?? 0 };
    });
    if (!before || before.type !== "file" || !before.name.trim() || before.name.length > 256 || before.name === "_charset_"
      || before.disabled || before.multiple || before.count !== 0) return null;
    await fields.setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
    const after = await fields.evaluate(element => {
      if (element.tagName !== "INPUT") return null;
      const input = element as HTMLInputElement, file = input.files?.length === 1 ? input.files[0] : null;
      return file ? { type: input.type, name: input.name, filename: file.name, mimeType: file.type, size: file.size } : null;
    });
    if (!after || after.type !== "file" || after.name !== before.name || after.filename !== filename
      || after.mimeType !== "application/pdf" || after.size !== bytes.byteLength) return null;
    return { attachment: { fieldName: after.name, filename, mimeType: "application/pdf", bytes }, field: fields };
  } catch { return null }
}

async function reviewedFieldsShareSubmitForm(page: Page, cover: ReviewedGreenhouseField, resume: Locator, intent: SubmissionRequestIntent): Promise<boolean> {
  for (const selector of SUBMIT_SELECTORS) {
    const button = page.locator(selector).first();
    if (!await button.count() || !await button.isVisible().catch(() => false)) continue;
    const target = await readSubmissionRequestIntent(page, button);
    if (!target) continue;
    if (target.url !== intent.url || target.method !== intent.method) return false;
    const submitter = await button.elementHandle();
    if (!submitter) return false;
    try {
      const coverMatches = await cover.locator.evaluate((element, button) => Boolean((element as HTMLTextAreaElement).form && (element as HTMLTextAreaElement).form === (button as HTMLButtonElement).form), submitter);
      const resumeMatches = await resume.evaluate((element, button) => Boolean((element as HTMLInputElement).form && (element as HTMLInputElement).form === (button as HTMLButtonElement).form), submitter);
      return coverMatches && resumeMatches;
    } finally { await submitter.dispose(); }
  }
  return false;
}
