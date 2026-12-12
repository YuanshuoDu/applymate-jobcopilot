import { describe, expect, it, vi } from "vitest"

import { isCanonicalWorkbenchScoutLocationCheck } from "./plan-ledger-workbench-location-check.js"

describe("Workbench Scout location check", () => {
  it("compares the persisted array to the canonical list without rewriting it", () => {
    const normalizeWorkbenchScoutLocations = vi.fn(() => ["cork", "dublin"])
    const options = { normalizeWorkbenchScoutLocations }
    const locations = ["cork", "dublin"]
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_location_in", locations }, options)).toBe(true)
    expect(normalizeWorkbenchScoutLocations).toHaveBeenCalledWith(locations)
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_location_in", locations: ["dublin", "cork"] }, options)).toBe(false)
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_location_in", locations: ["cork", "dublin", "dublin"] }, options)).toBe(false)
  })

  it("does not pass unknown fields or accessor-backed locations to the normalizer", () => {
    const normalizeWorkbenchScoutLocations = vi.fn()
    const options = { normalizeWorkbenchScoutLocations }
    const getter = vi.fn(() => ["dublin"])
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_location_in", get locations() { return getter() } }, options)).toBe(false)
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_location_in", locations: ["dublin"], extra: true }, options)).toBe(false)
    expect(isCanonicalWorkbenchScoutLocationCheck({ kind: "candidate_count_gte", minimum: 1 }, options)).toBe(false)
    expect(getter).not.toHaveBeenCalled()
    expect(normalizeWorkbenchScoutLocations).not.toHaveBeenCalled()
  })
})
