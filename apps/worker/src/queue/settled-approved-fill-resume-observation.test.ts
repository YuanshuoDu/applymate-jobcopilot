import { describe, expect, it, vi } from "vitest"
import { getSettledFillResumeObserver, observeSettledFillResume, registerSettledFillResumeObserver } from "./settled-approved-fill-resume-observation.js"

describe("settled Fill private observation", () => {
  it("ignores a missing or throwing observer and delivers only the fixed stage and disposition", () => {
    const observer = vi.fn()
    expect(() => observeSettledFillResume(undefined, "scope", "unavailable")).not.toThrow()
    expect(() => observeSettledFillResume(() => { throw new Error("private") }, "ack", "exception")).not.toThrow()
    observeSettledFillResume(observer, "approval_wait", "advanced")
    expect(observer).toHaveBeenCalledOnce()
    expect(observer).toHaveBeenCalledWith("approval_wait", "advanced")
  })

  it("binds one observer to the exact pool and prevents an old disposer removing a later registration", () => {
    const pool = {}, other = {}, observer = vi.fn()
    const dispose = registerSettledFillResumeObserver(pool, observer)
    expect(getSettledFillResumeObserver(pool)).toBe(observer)
    expect(getSettledFillResumeObserver(other)).toBeUndefined()
    expect(() => registerSettledFillResumeObserver(pool, vi.fn())).toThrow("settled_fill_resume_observer_already_registered")
    dispose()
    expect(getSettledFillResumeObserver(pool)).toBeUndefined()
    const disposeAgain = registerSettledFillResumeObserver(pool, observer)
    dispose()
    expect(getSettledFillResumeObserver(pool)).toBe(observer)
    disposeAgain()
    expect(getSettledFillResumeObserver(pool)).toBeUndefined()
  })
})
