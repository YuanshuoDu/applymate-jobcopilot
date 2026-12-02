import { describe, expect, it } from "vitest"
import {
  createCompletedFillRouteObservation, hasCompletedFillRouteObservation, notifyCompletedFillRouteCandidate,
} from "./application-completed-fill-route-observation.js"

describe("completed Fill route observation", () => {
  it("waits only after activation and consumes one admitted candidate", async () => {
    const state = {}, controller = new AbortController()
    const observation = createCompletedFillRouteObservation(state)
    expect(observation.waitForCandidate(controller.signal, true)).toBeNull()
    expect(notifyCompletedFillRouteCandidate(state)).toBe(false)

    observation.activate()
    const candidate = observation.waitForCandidate(controller.signal, true)!
    expect(hasCompletedFillRouteObservation(state)).toBe(true)
    expect(notifyCompletedFillRouteCandidate(state)).toBe(true)
    await expect(candidate).resolves.toBe(true)
    expect(notifyCompletedFillRouteCandidate(state)).toBe(false)
    observation.close()
    expect(hasCompletedFillRouteObservation(state)).toBe(false)
  })

  it("releases a pending observation on cancellation or close", async () => {
    const state = {}, controller = new AbortController()
    const observation = createCompletedFillRouteObservation(state)
    observation.activate()
    const cancelled = observation.waitForCandidate(controller.signal, true)!
    controller.abort()
    await expect(cancelled).resolves.toBe(false)

    const closed = observation.waitForCandidate(new AbortController().signal, true)!
    observation.close()
    await expect(closed).resolves.toBe(false)
  })
})
