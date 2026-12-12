import { describe, expect, it } from "vitest"
import { resolveRootTaskSponsorshipTargetCountry } from "./root-task-sponsorship-country.js"

const target = () => ({ schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1", countryCode: "IE" })
const intent = () => ({ kind: "objective_task_graph_execution", version: 1 })
const envelope = (country: unknown = target()) => ({ goal: "Find roles", intent: intent(), sponsorshipTargetCountry: country })

describe("root Objective sponsorship country", () => {
  it("resolves only an exact versioned country on the matching Objective Turn", () => {
    const sponsorshipTargetCountry = target(), validIntent = intent()
    expect(resolveRootTaskSponsorshipTargetCountry({ goal: "Find roles", intent: validIntent, sponsorshipTargetCountry }))
      .toEqual({ status: "valid", sponsorshipTargetCountry })
    expect(resolveRootTaskSponsorshipTargetCountry({ input: { goal: "Find roles", intent: validIntent, sponsorshipTargetCountry } }))
      .toEqual({ status: "valid", sponsorshipTargetCountry })
    expect(resolveRootTaskSponsorshipTargetCountry({ goal: "Find roles" })).toEqual({ status: "absent" })
    for (const turnInput of [
      { goal: "Find roles", sponsorshipTargetCountry },
      { goal: "Find roles", intent: validIntent, sponsorshipTargetCountry: { ...sponsorshipTargetCountry, countryCode: "XK" } },
      { goal: "Find roles", intent: validIntent, sponsorshipTargetCountry: { ...sponsorshipTargetCountry, extra: true } },
      { goal: "Find roles", intent: validIntent, sponsorshipTargetCountry: { ...sponsorshipTargetCountry, schemaVersion: "unknown" } },
      { goal: "Find roles", intent: validIntent, sponsorshipTargetCountry, input: { intent: validIntent, sponsorshipTargetCountry: { ...sponsorshipTargetCountry, countryCode: "US" } } },
    ]) expect(resolveRootTaskSponsorshipTargetCountry(turnInput)).toEqual({ status: "invalid" })
  })

  it("rejects accessor and hidden envelope fields without reading accessors", () => {
    let getterInvoked = false
    const countryAccessor = { goal: "Find roles", intent: intent() }
    Object.defineProperty(countryAccessor, "sponsorshipTargetCountry", { enumerable: true, get: () => {
      getterInvoked = true
      return target()
    } })
    const intentAccessor = { goal: "Find roles", sponsorshipTargetCountry: target() }
    Object.defineProperty(intentAccessor, "intent", { enumerable: true, get: () => {
      getterInvoked = true
      return intent()
    } })
    const hiddenCountry = { goal: "Find roles", intent: intent() }
    Object.defineProperty(hiddenCountry, "sponsorshipTargetCountry", { value: target(), enumerable: false })
    const hiddenIntent = { goal: "Find roles", sponsorshipTargetCountry: target() }
    Object.defineProperty(hiddenIntent, "intent", { value: intent(), enumerable: false })
    expect(resolveRootTaskSponsorshipTargetCountry(countryAccessor)).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry(intentAccessor)).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry(hiddenCountry)).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry(hiddenIntent)).toEqual({ status: "invalid" })
    expect(getterInvoked).toBe(false)
  })

  it("rejects nested accessor fields and unsafe country records without reading getters", () => {
    let getterInvoked = false
    const nestedCountry = { goal: "Find roles", intent: intent() }
    Object.defineProperty(nestedCountry, "sponsorshipTargetCountry", { enumerable: true, get: () => {
      getterInvoked = true
      return target()
    } })
    const hiddenNestedCountry = { goal: "Find roles", intent: intent() }
    Object.defineProperty(hiddenNestedCountry, "sponsorshipTargetCountry", { value: target(), enumerable: false })
    const nestedInput = { goal: "Find roles" }
    Object.defineProperty(nestedInput, "input", { enumerable: true, get: () => {
      getterInvoked = true
      return nestedCountry
    } })
    const accessorCountry = { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1" }
    Object.defineProperty(accessorCountry, "countryCode", { enumerable: true, get: () => {
      getterInvoked = true
      return "IE"
    } })
    const hiddenCountry = { schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1" }
    Object.defineProperty(hiddenCountry, "countryCode", { value: "IE", enumerable: false })
    expect(resolveRootTaskSponsorshipTargetCountry(nestedInput)).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry({ input: hiddenNestedCountry })).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry(envelope(accessorCountry))).toEqual({ status: "invalid" })
    expect(resolveRootTaskSponsorshipTargetCountry(envelope(hiddenCountry))).toEqual({ status: "invalid" })
    expect(getterInvoked).toBe(false)
  })
})
