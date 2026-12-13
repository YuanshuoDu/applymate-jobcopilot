import type { Page } from "playwright-core";
import type { ReviewedGreenhouseCoverLetter, ReviewedGreenhouseField } from "./greenhouse-flow.js";

type Stage = "invalid_input" | "aborted" | "field_missing" | "field_ambiguous" | "wrong_element" | "field_nonempty"
  | "field_readonly" | "field_disabled" | "maxlength" | "locator_error" | "evaluate_error" | "fill_error"
  | "readback_error" | "readback_mismatch";
const TIMEOUT = 1_000;
function failed(stage: Stage): null {
  if (process.env.CI === "true" && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true") {
    try { process.stdout.write(`REVIEWED_COVER_FIELD_STAGE ${stage}\n`); } catch { /* Diagnostics do not change the result. */ }
  }
  return null;
}

/** Fill exactly one empty reviewed control, retaining the original fail-closed boundary. */
export async function fillReviewedCoverLetter(page: Page, reviewed: ReviewedGreenhouseCoverLetter,
  selector: string): Promise<ReviewedGreenhouseField | null> {
  const { content, signal } = reviewed;
  if (!content.trim() || content.length > 2_000) return failed("invalid_input");
  if (signal.aborted) return failed("aborted");
  let stage: Stage = "locator_error";
  try {
    const locator = page.locator(selector).filter({ visible: true });
    const count = await locator.count();
    if (count !== 1) return failed(count === 0 ? "field_missing" : "field_ambiguous");
    stage = "evaluate_error";
    const state = await locator.evaluate((element, length) => {
      if (element.tagName !== "TEXTAREA") return "wrong_element" as const;
      const textarea = element as HTMLTextAreaElement;
      if (textarea.value !== "") return "field_nonempty" as const;
      if (textarea.readOnly) return "field_readonly" as const;
      if (textarea.matches(":disabled")) return "field_disabled" as const;
      if (!(textarea.maxLength === -1 || length <= textarea.maxLength)) return "maxlength" as const;
      return "ready" as const;
    }, content.length, { timeout: TIMEOUT });
    if (state !== "ready") {
      switch (state) {
        case "wrong_element": case "field_nonempty": case "field_readonly": case "field_disabled": case "maxlength": return failed(state);
        default: return failed("evaluate_error");
      }
    }
    if (signal.aborted) return failed("aborted");
    stage = "fill_error";
    await locator.fill(content, { timeout: TIMEOUT });
    stage = "readback_error";
    if (await locator.inputValue({ timeout: TIMEOUT }) !== content) return failed("readback_mismatch");
    if (signal.aborted) return failed("aborted");
    return { selector, locator };
  } catch { return failed(signal.aborted ? "aborted" : stage); }
}
