export type ChildAttemptRecoveryRoute = Readonly<{ attemptId: string; provider: string; model: string }>
export type ChildAttemptRecoveryRouteState = { route: ChildAttemptRecoveryRoute; phase: string; outcome?: string; ack?: string }
export type ChildAttemptRecoveryRouteEvidence = Readonly<{
  kind: string; route: ChildAttemptRecoveryRoute; outcome?: string; settlementAck?: string
}>

export function newChildAttemptRecoveryRoute(route: ChildAttemptRecoveryRoute): ChildAttemptRecoveryRouteState {
  return { route, phase: "new" }
}
export function sameChildAttemptRecoveryRoute(left: ChildAttemptRecoveryRoute, right: ChildAttemptRecoveryRoute): boolean {
  return left.attemptId === right.attemptId && left.provider === right.provider && left.model === right.model
}
export function childAttemptRecoveryRouteMayFollow(routes: Map<string, ChildAttemptRecoveryRouteState>): boolean {
  if (!routes.size) return true
  const prior = routes.get(`route-${routes.size}`)
  return !!prior && prior.phase === "settled"
    && prior.outcome === "error" && prior.ack !== "unknown"
}
export function childAttemptRecoveryRoutesOpen(routes: Map<string, ChildAttemptRecoveryRouteState>): boolean {
  return [...routes.values()].some(route => !["preflight_unproven", "authorization_rejected", "authorization_unknown",
    "released_before_start", "start_rejected_released", "settled"].includes(route.phase))
}

/** Enforces one route's source-proven transition without treating a missing record as a negative. */
export function advanceChildAttemptRecoveryRoute(entry: ChildAttemptRecoveryRouteEvidence,
  state: ChildAttemptRecoveryRouteState): boolean {
  const next = entry.kind
  if (next === "preflight_rejected") {
    if (state.phase !== "new") return false
    state.phase = "preflight_unproven"; return true
  }
  if (next === "web_authorization_rejected" || next === "web_authorization_unknown") {
    if (state.phase !== "new") return false
    state.phase = next === "web_authorization_rejected" ? "authorization_rejected" : "authorization_unknown"; return true
  }
  if (next === "web_authorized") { if (state.phase !== "new") return false; state.phase = "authorized"; return true }
  if (next === "web_reservation_released" || next === "web_reservation_release_unknown") {
    if (!["authorized", "start_rejected", "authorization_unknown"].includes(state.phase)) return false
    state.phase = next === "web_reservation_released"
      ? state.phase === "start_rejected" ? "start_rejected_released" : "released_before_start" : "release_unknown"
    return true
  }
  if (next === "web_start_accepted" || next === "web_start_rejected" || next === "web_start_unknown") {
    if (state.phase !== "authorized") return false
    state.phase = next === "web_start_accepted" ? "start_accepted" : next === "web_start_rejected" ? "start_rejected" : "start_unknown"; return true
  }
  if (next === "provider_may_have_started" || next === "provider_receipt_unknown") {
    if (state.phase !== "start_accepted") return false
    state.phase = next === "provider_may_have_started" ? "receipt" : "receipt_unknown"; return true
  }
  if (next === "usage_settled") {
    if (state.phase !== "receipt") return false
    state.phase = "settled"; state.outcome = entry.outcome; state.ack = entry.settlementAck; return true
  }
  return false
}
