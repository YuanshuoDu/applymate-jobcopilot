import { describe, expect, it } from "vitest"
import { OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION } from "@jobcopilot/shared"
import {
  ObjectiveStartCommandError,
  normalizeAllowedLocationDraft,
  parseObjectiveSponsorshipTargetCountryDraft,
  validateObjectiveContextDraft,
} from "./agent-objective-start-validation"

describe("objective start validation", () => {
  it("trims objective text while preserving exact context and enforces the existing byte and character limits", () => {
    const context = "\n  Reference text remains unchanged.  \n"
    expect(validateObjectiveContextDraft({ objective: "  Find roles  ", context })).toEqual({ objective: "Find roles", context })
    expect(() => validateObjectiveContextDraft({ objective: "界".repeat(667), context: "" }))
      .toThrow("Objective must contain 1 to 2,000 UTF-8 bytes")
    expect(() => validateObjectiveContextDraft({ objective: "Objective", context: "x".repeat(20_001) }))
      .toThrow("Background context must be 20,000 characters or fewer")
  })

  it("normalizes the optional location list and retains byte and entry validation", () => {
    expect(normalizeAllowedLocationDraft("\n")).toBeUndefined()
    expect(normalizeAllowedLocationDraft("Dublin, Ireland\nBerlin\n Dublin ")).toEqual([
      "berlin", "dublin", "dublin, ireland",
    ])
    expect(() => normalizeAllowedLocationDraft("x".repeat(2_001)))
      .toThrow("Allowed locations must be 2,000 UTF-8 bytes or fewer")
    expect(() => normalizeAllowedLocationDraft(Array.from({ length: 9 }, (_, i) => `City ${i}`).join("\n")))
      .toThrow("Enter 1 to 8 allowed locations, each 128 UTF-8 bytes or fewer")
    expect(() => normalizeAllowedLocationDraft("界".repeat(43))).toThrow(ObjectiveStartCommandError)
  })

  it("parses only supported explicit country values into the existing versioned contract", () => {
    expect(parseObjectiveSponsorshipTargetCountryDraft("IE")).toEqual({
      schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION,
      countryCode: "IE",
    })
    expect(parseObjectiveSponsorshipTargetCountryDraft("XK")).toBeUndefined()
  })
})
