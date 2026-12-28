import { describe, expect, it } from "vitest"
import { isObjectiveTailorWaveBudgetSnapshot, objectiveTailorWaveBudgetDisposition,
  OBJECTIVE_TAILOR_WAVE_BUDGET_PROFILE } from "./objective-tailor-wave-profile.js"

const profile = { limits: { maxSteps: 96 }, objectiveTailorProfile: OBJECTIVE_TAILOR_WAVE_BUDGET_PROFILE }

describe("Objective Tailor wave budget profile", () => {
  it("recognizes only the exact server-owned profile snapshot", () => {
    expect(objectiveTailorWaveBudgetDisposition(profile)).toBe("wave")
    expect(isObjectiveTailorWaveBudgetSnapshot(profile)).toBe(true)
    expect(objectiveTailorWaveBudgetDisposition({ ...profile, limits: { maxSteps: 96, maxOutputTokens: 128 } })).toBe("wave")
    expect(objectiveTailorWaveBudgetDisposition({})).toBe("legacy")
    expect(objectiveTailorWaveBudgetDisposition({ limits: { maxSteps: 32 } })).toBe("legacy")
    expect(objectiveTailorWaveBudgetDisposition(undefined)).toBe("legacy")
    expect(objectiveTailorWaveBudgetDisposition(null)).toBe("legacy")
  })

  it("blocks malformed, unsupported, and accessor-backed profile claims from falling back to legacy", () => {
    for (const value of [
      { ...profile, limits: { maxSteps: 32 } },
      { ...profile, limits: { maxSteps: 96, maxOutputTokens: "128" } },
      { ...profile, limits: { maxSteps: 96, maxOutputTokens: -1 } },
      { ...profile, limits: { maxSteps: 96, maxOutputTokens: 2_147_483_648 } },
      { ...profile, limits: { maxSteps: 96, maxOutputTokens: 128, unknownLimit: 1 } },
      { ...profile, limits: { maxSteps: 96, get maxOutputTokens() { return 128 } } },
      { ...profile, objectiveTailorProfile: "agent-harness.v2.objective-tailor-execution-budget.v2" },
      { ...profile, unexpected: true },
      { limits: { maxSteps: 96 }, get objectiveTailorProfile() { return OBJECTIVE_TAILOR_WAVE_BUDGET_PROFILE } },
    ]) {
      expect(objectiveTailorWaveBudgetDisposition(value)).toBe("invalid")
      expect(isObjectiveTailorWaveBudgetSnapshot(value)).toBe(false)
    }
  })
})
