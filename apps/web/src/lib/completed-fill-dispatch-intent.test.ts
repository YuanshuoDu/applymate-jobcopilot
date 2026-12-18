import { afterEach, describe, expect, it, vi } from "vitest"
import {
  COMPLETED_FILL_DISPATCH_TOPIC, isSubmitDispatchTopic, LEGACY_SUBMIT_DISPATCH_TOPIC, selectSubmitDispatchTopic,
} from "./completed-fill-dispatch-intent"

afterEach(() => vi.unstubAllEnvs())

describe("completed Fill submit intent selection", () => {
  it("keeps the existing topic when the server opt-in is absent", () => {
    vi.stubEnv("APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH", "")
    expect(selectSubmitDispatchTopic("reviewed")).toBe(LEGACY_SUBMIT_DISPATCH_TOPIC)
  })

  it("selects the private topic only for a reviewed proof and exact server opt-in", () => {
    vi.stubEnv("APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH", "true")
    expect(selectSubmitDispatchTopic("reviewed")).toBe(COMPLETED_FILL_DISPATCH_TOPIC)
    expect(selectSubmitDispatchTopic("legacy")).toBe(LEGACY_SUBMIT_DISPATCH_TOPIC)
    expect(selectSubmitDispatchTopic("unavailable")).toBe(LEGACY_SUBMIT_DISPATCH_TOPIC)
  })

  it.each(["TRUE", "1", "yes", " true "])("rejects non-exact server opt-in %s", value => {
    vi.stubEnv("APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH", value)
    expect(selectSubmitDispatchTopic("reviewed")).toBe(LEGACY_SUBMIT_DISPATCH_TOPIC)
  })

  it("recognizes only the two closed persisted topics", () => {
    expect(isSubmitDispatchTopic(LEGACY_SUBMIT_DISPATCH_TOPIC)).toBe(true)
    expect(isSubmitDispatchTopic(COMPLETED_FILL_DISPATCH_TOPIC)).toBe(true)
    expect(isSubmitDispatchTopic("application.completed-fill.dispatch.v2")).toBe(false)
    expect(isSubmitDispatchTopic(null)).toBe(false)
  })
})
