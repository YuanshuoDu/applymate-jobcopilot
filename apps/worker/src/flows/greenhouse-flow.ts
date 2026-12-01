import type { Locator, Page } from "playwright-core";
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js";
import { clickSubmit, fillCustomQuestions, getPersonaValue, tryFill, uploadResume } from "./helpers.js";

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

export type ReviewedGreenhouseField = Readonly<{ selector: string; locator: Locator }>;

export type ReviewedGreenhouseCoverLetter = Readonly<{
  content: string;
  signal: AbortSignal;
  onFilled: (field: ReviewedGreenhouseField) => void;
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
  if (reviewed) {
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
        filled++;
        break;
      } catch {
        continue;
      }
    }
  }

  if (task.resumePath && !task.resumePath.startsWith("db:")) {
    if (await uploadResume(page, RESUME_SELECTORS, task.resumePath, log)) filled++;
  }

  if (!reviewed && task.persona.coverLetter) {
    if (await tryFill(page, COVER_LETTER_SELECTORS, task.persona.coverLetter.slice(0, COVER_LETTER_LIMIT), "coverLetter", log)) filled++;
  }

  // Sensitive custom questions are only filled from answers explicitly
  // confirmed for this application task, never from the shared Persona.
  await fillCustomQuestions(page, task.persona, log, task.confirmedAnswers);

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
  const submission = await clickSubmit(page, submitSelectors, task.beforeSubmit);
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
