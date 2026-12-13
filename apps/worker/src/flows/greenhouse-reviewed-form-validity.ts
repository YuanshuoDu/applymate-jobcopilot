import type { Locator } from "playwright-core"

export type ReviewedGreenhouseFormValidity = "valid" | "invalid" | "unavailable"
const DIAGNOSTIC_TIMEOUT_MS = 250

export function observeReviewedGreenhouseFormValidity(field: Locator): Promise<void> | null {
  if (!diagnosticLaneEnabled()) return null
  return inspectReviewedGreenhouseFormValidity(field).then(emitReviewedGreenhouseFormValidity)
}

export async function inspectReviewedGreenhouseFormValidity(field: Locator): Promise<ReviewedGreenhouseFormValidity> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const evaluation = field.evaluate((element): ReviewedGreenhouseFormValidity => {
      const form = (element as HTMLTextAreaElement).form
      if (!form) return "unavailable"
      const controls = Array.from(form.elements) as unknown as Array<{
        willValidate?: boolean
        validity?: { valid: boolean }
      }>
      return controls.some(control => control.willValidate === true && control.validity?.valid !== true)
        ? "invalid" : "valid"
    }, undefined, { timeout: DIAGNOSTIC_TIMEOUT_MS })
    return await Promise.race([
      evaluation,
      new Promise<ReviewedGreenhouseFormValidity>(resolve => {
        timer = setTimeout(() => resolve("unavailable"), DIAGNOSTIC_TIMEOUT_MS)
      }),
    ])
  } catch {
    return "unavailable"
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function emitReviewedGreenhouseFormValidity(stage: ReviewedGreenhouseFormValidity): void {
  if (!diagnosticLaneEnabled()) return
  try { process.stdout.write(`REVIEWED_GREENHOUSE_FORM_VALIDITY ${stage}\n`) } catch { /* Diagnostics do not change submit behavior. */ }
}

function diagnosticLaneEnabled(): boolean {
  return process.env.CI === "true" && process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED === "true"
}
