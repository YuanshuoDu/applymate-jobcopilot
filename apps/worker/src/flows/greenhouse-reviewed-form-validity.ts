import type { Locator } from "playwright-core"

export type ReviewedGreenhouseFormValidity = "valid" | "invalid" | "unavailable"

export function observeReviewedGreenhouseFormValidity(field: Locator): Promise<void> | null {
  if (!diagnosticLaneEnabled()) return null
  return inspectReviewedGreenhouseFormValidity(field).then(emitReviewedGreenhouseFormValidity)
}

export async function inspectReviewedGreenhouseFormValidity(field: Locator): Promise<ReviewedGreenhouseFormValidity> {
  try {
    return await field.evaluate((element): ReviewedGreenhouseFormValidity => {
      const form = (element as HTMLTextAreaElement).form
      if (!form) return "unavailable"
      const controls = Array.from(form.elements) as unknown as Array<{
        willValidate?: boolean
        validity?: { valid: boolean }
      }>
      return controls.some(control => control.willValidate === true && control.validity?.valid !== true)
        ? "invalid" : "valid"
    })
  } catch {
    return "unavailable"
  }
}

export function emitReviewedGreenhouseFormValidity(stage: ReviewedGreenhouseFormValidity): void {
  if (!diagnosticLaneEnabled()) return
  try { process.stdout.write(`REVIEWED_GREENHOUSE_FORM_VALIDITY ${stage}\n`) } catch { /* Diagnostics do not change submit behavior. */ }
}

function diagnosticLaneEnabled(): boolean {
  return process.env.CI === "true" && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true"
}
