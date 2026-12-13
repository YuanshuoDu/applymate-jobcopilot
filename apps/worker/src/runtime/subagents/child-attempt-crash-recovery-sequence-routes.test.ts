import { describe, expect, it } from "vitest"
import { advanceChildAttemptRecoveryRoute, childAttemptRecoveryRouteMayFollow, childAttemptRecoveryRoutesOpen,
  newChildAttemptRecoveryRoute, type ChildAttemptRecoveryRoute } from "./child-attempt-crash-recovery-sequence-routes.js"

const route: ChildAttemptRecoveryRoute = { attemptId: "route-1", provider: "minimax", model: "m3" }
const next: ChildAttemptRecoveryRoute = { attemptId: "route-2", provider: "anthropic", model: "sonnet" }
const advance = (state: ReturnType<typeof newChildAttemptRecoveryRoute>, kind: string, extra: Record<string, string> = {}) =>
  advanceChildAttemptRecoveryRoute({ kind, route, ...extra }, state)

describe("child crash recovery route transitions", () => {
  it("records a local preflight rejection without granting retry or fallback authority", () => {
    const state = newChildAttemptRecoveryRoute(route)
    expect(advance(state, "preflight_rejected")).toBe(true)
    expect(state.phase).toBe("preflight_unproven")
    expect(childAttemptRecoveryRoutesOpen(new Map([[route.attemptId, state]]))).toBe(false)
    expect(childAttemptRecoveryRouteMayFollow(new Map([[route.attemptId, state]]))).toBe(false)
  })

  it("allows retry only after Web authorization or start rejection is exactly released", () => {
    const beforeStart = newChildAttemptRecoveryRoute(route)
    expect(advance(beforeStart, "web_authorized")).toBe(true)
    expect(advance(beforeStart, "web_reservation_released")).toBe(true)
    expect(beforeStart.phase).toBe("released_before_start")

    const rejectedStart = newChildAttemptRecoveryRoute(route)
    expect(advance(rejectedStart, "web_authorized")).toBe(true)
    expect(advance(rejectedStart, "web_start_rejected")).toBe(true)
    expect(advance(rejectedStart, "web_reservation_released")).toBe(true)
    expect(rejectedStart.phase).toBe("start_rejected_released")
    expect(advance(rejectedStart, "provider_may_have_started")).toBe(false)
  })

  it("does not turn unknown Web ACKs or release ACKs into a retryable route", () => {
    const startUnknown = newChildAttemptRecoveryRoute(route)
    expect(advance(startUnknown, "web_authorized")).toBe(true)
    expect(advance(startUnknown, "web_start_unknown")).toBe(true)
    expect(advance(startUnknown, "web_reservation_released")).toBe(false)
    expect(childAttemptRecoveryRoutesOpen(new Map([[route.attemptId, startUnknown]]))).toBe(true)

    const releaseUnknown = newChildAttemptRecoveryRoute(route)
    expect(advance(releaseUnknown, "web_authorized")).toBe(true)
    expect(advance(releaseUnknown, "web_reservation_release_unknown")).toBe(true)
    expect(childAttemptRecoveryRoutesOpen(new Map([[route.attemptId, releaseUnknown]]))).toBe(true)
  })

  it("requires an accepted Web start before the possible-provider receipt and exact settlement", () => {
    const state = newChildAttemptRecoveryRoute(route)
    expect(advance(state, "web_authorized")).toBe(true)
    expect(advance(state, "provider_may_have_started")).toBe(false)
    expect(advance(state, "web_start_accepted")).toBe(true)
    expect(advance(state, "provider_may_have_started")).toBe(true)
    expect(advance(state, "usage_settled", { outcome: "error", settlementAck: "settled" })).toBe(true)
    expect(state).toMatchObject({ phase: "settled", outcome: "error", ack: "settled" })
    expect(childAttemptRecoveryRouteMayFollow(new Map([[route.attemptId, state]]))).toBe(true)
  })

  it("permits the next route only after a non-unknown error settlement", () => {
    const settledError = newChildAttemptRecoveryRoute(route)
    Object.assign(settledError, { phase: "settled", outcome: "error", ack: "observed" })
    const routes = new Map([[route.attemptId, settledError]])
    expect(childAttemptRecoveryRouteMayFollow(routes)).toBe(true)
    expect(routes.has(next.attemptId)).toBe(false)

    Object.assign(settledError, { ack: "unknown" })
    expect(childAttemptRecoveryRouteMayFollow(routes)).toBe(false)
    Object.assign(settledError, { outcome: "success", ack: "settled" })
    expect(childAttemptRecoveryRouteMayFollow(routes)).toBe(false)
  })
})
