import { describe, expect, it, vi } from "vitest"
import type { Locator } from "playwright-core"
import { emitReviewedGreenhouseFormValidity, inspectReviewedGreenhouseFormValidity, observeReviewedGreenhouseFormValidity } from "./greenhouse-reviewed-form-validity.js"

describe("reviewed Greenhouse form validity observation", () => {
  it("reads only native validity state from the selected form without invoking validation", async () => {
    const form = { elements: [
      { willValidate: true, validity: { valid: true } },
      { willValidate: false, validity: { valid: false } },
    ] }
    const field = { evaluate: vi.fn(async (read: (element: unknown) => unknown) => read({ form })) } as unknown as Locator
    await expect(inspectReviewedGreenhouseFormValidity(field)).resolves.toBe("valid")
    expect(field.evaluate).toHaveBeenCalledOnce()
  })

  it("reports an invalid required control and withholds unreadable form state", async () => {
    const invalid = { evaluate: vi.fn(async (read: (element: unknown) => unknown) => read({ form: { elements: [
      { willValidate: true, validity: { valid: false } },
    ] } })) } as unknown as Locator
    const unavailable = { evaluate: vi.fn(async () => { throw new Error("private DOM failure") }) } as unknown as Locator
    await expect(inspectReviewedGreenhouseFormValidity(invalid)).resolves.toBe("invalid")
    await expect(inspectReviewedGreenhouseFormValidity(unavailable)).resolves.toBe("unavailable")
  })

  it("emits no marker unless the protected isolated lane is enabled", () => {
    vi.stubEnv("CI", "false")
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    emitReviewedGreenhouseFormValidity("invalid")
    expect(write).not.toHaveBeenCalled()
    write.mockRestore()
    vi.unstubAllEnvs()
  })

  it("does not inspect the form outside the protected isolated lane", async () => {
    vi.stubEnv("CI", "false")
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
    const field = { evaluate: vi.fn() } as unknown as Locator
    expect(observeReviewedGreenhouseFormValidity(field)).toBeNull()
    expect(field.evaluate).not.toHaveBeenCalled()
  })
})
