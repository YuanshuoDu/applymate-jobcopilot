import { advanceChildAttemptRecoveryRoute, childAttemptRecoveryRouteMayFollow, childAttemptRecoveryRoutesOpen,
  newChildAttemptRecoveryRoute, sameChildAttemptRecoveryRoute,
  type ChildAttemptRecoveryRoute, type ChildAttemptRecoveryRouteState } from "./child-attempt-crash-recovery-sequence-routes.js"

const VERSION = "agent-harness.v2.child-attempt-recovery-sequence.v1" as const
const IDENTITY_KEYS = ["userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt", "leaseOwnerId", "stepId", "stepAttempt", "turnLeaseVersion"] as const
const KINDS = ["checkpoint_pre_provider", "checkpoint_provider_may_have_started", "checkpoint_terminal", "provider_capability_absent",
  "model_started", "model_completed", "model_failed", "model_effect", "budget_reserved", "budget_reserve_rejected",
  "budget_reservation_unknown", "budget_consumed", "budget_released", "budget_settlement_unknown", "preflight_rejected", "web_authorized",
  "web_authorization_rejected", "web_authorization_unknown", "web_reservation_released", "web_reservation_release_unknown",
  "web_start_accepted", "web_start_rejected", "web_start_unknown", "provider_may_have_started", "provider_receipt_unknown",
  "usage_settled", "finish_attempted", "finish_ack_confirmed", "finish_ack_unknown", "finish_committed"] as const
type Kind = typeof KINDS[number]
type Row = Record<string, unknown>
type Route = ChildAttemptRecoveryRoute
type Entry = Readonly<{ kind: Kind; sequence: number; route?: Route; outcome?: string; settlementAck?: string; settlement?: string }>
const ROUTE_KINDS = new Set<Kind>(["preflight_rejected", "web_authorized", "web_authorization_rejected", "web_authorization_unknown",
  "web_reservation_released", "web_reservation_release_unknown", "web_start_accepted", "web_start_rejected", "web_start_unknown",
  "provider_may_have_started", "provider_receipt_unknown", "usage_settled"])

export type ChildAttemptSequenceExpectation = Readonly<{
  identity: object; checkpointState: string; webStartAck: string; providerInvocation: string
  model: Readonly<{ started: number; completed: number; failed: number; effects: number; state: string }>
  usage: Readonly<{ started: number; settled: number; state: string; ack: string }>
  budget: Readonly<{ reservations: number; releases: number; settlements: number; state: string }>
  finishAck: string; finishReadbackCount: number
}>
export type ChildAttemptSequenceDecision = Readonly<{
  valid: boolean; retryCandidate: boolean; providerMayHaveStarted: boolean; accountingHoldRequired: boolean
}>

function record(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try { const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    return (prototype !== Object.prototype && prototype !== null || keys.some(key => typeof key !== "string"
      || !Object.getOwnPropertyDescriptor(value, key)?.enumerable || !("value" in Object.getOwnPropertyDescriptor(value, key)!))) ? null : value as Row
  } catch { return null }
}
function exact(value: Row, keys: readonly string[]): boolean {
  const keysActual = Reflect.ownKeys(value)
  return keysActual.length === keys.length && keysActual.every(key => typeof key === "string" && keys.includes(key))
    && keys.every(key => Object.hasOwn(value, key))
}
function allowedString(value: unknown, choices: readonly string[]): value is string {
  return typeof value === "string" && choices.includes(value)
}
function sameIdentity(value: unknown, expected: object): boolean {
  const actual = record(value), target = record(expected)
  if (!actual || !target || !exact(actual, IDENTITY_KEYS) || !exact(target, IDENTITY_KEYS)) return false
  if (actual.taskId === actual.rootTaskId || target.taskId === target.rootTaskId) return false
  return ["userId", "sessionId", "turnId", "rootTaskId", "taskId", "leaseOwnerId", "stepId"].every(key => typeof actual[key] === "string" && actual[key] === target[key])
    && ["taskAttempt", "stepAttempt", "turnLeaseVersion"].every(key => Number.isSafeInteger(actual[key]) && Number(actual[key]) >= (key === "turnLeaseVersion" ? 0 : 1) && actual[key] === target[key])
}
function parseRoute(value: unknown, expectedAttempt?: string): Route | null {
  const route = record(value)
  if (!route || !exact(route, ["attemptId", "provider", "model"]) || typeof route.attemptId !== "string" || !/^route-[1-3]$/.test(route.attemptId)
    || expectedAttempt !== undefined && route.attemptId !== expectedAttempt || ![route.provider, route.model].every(part => typeof part === "string" && part.trim() === part && part.length > 0 && part.length <= 128)) return null
  return route as unknown as Route
}
function parseEntry(value: unknown, identity: object, sequence: number): Entry | null {
  const row = record(value)
  if (!row || row.schemaVersion !== VERSION || !sameIdentity(row.identity, identity) || row.sequence !== sequence || typeof row.kind !== "string" || !KINDS.includes(row.kind as Kind)) return null
  const kind = row.kind as Kind
  const keys = ["schemaVersion", "identity", "sequence", "kind", ...(ROUTE_KINDS.has(kind) ? ["route"] : []),
    ...(kind === "usage_settled" ? ["outcome", "settlementAck"] : []),
    ...(kind === "budget_settlement_unknown" ? ["settlement"] : [])]
  if (!exact(row, keys)) return null
  const route = ROUTE_KINDS.has(kind) ? parseRoute(row.route) : undefined
  if (ROUTE_KINDS.has(kind) && !route) return null
  if (kind === "usage_settled") {
    if (!allowedString(row.outcome, ["success", "error"])
      || !allowedString(row.settlementAck, ["settled", "observed", "unknown"])) return null
    return { kind, sequence, ...(route ? { route } : {}), outcome: row.outcome, settlementAck: row.settlementAck }
  }
  if (kind === "budget_settlement_unknown") {
    if (!allowedString(row.settlement, ["consumed", "released"])) return null
    return { kind, sequence, settlement: row.settlement }
  }
  return { kind, sequence, ...(route ? { route } : {}) }
}
function count(entries: readonly Entry[], kind: Kind): number { return entries.filter(entry => entry.kind === kind).length }
function invalid(): ChildAttemptSequenceDecision { return { valid: false, retryCandidate: false, providerMayHaveStarted: true, accountingHoldRequired: true } }

/** Validates the whole cross-record order; it cannot authenticate the private reader supplying this witness. */
export function classifyChildAttemptCrashRecoverySequence(value: unknown, expected: ChildAttemptSequenceExpectation): ChildAttemptSequenceDecision {
  try {
    const proof = record(value)
    if (!proof || !exact(proof, ["schemaVersion", "identity", "throughSequence", "entries"]) || proof.schemaVersion !== VERSION
      || !sameIdentity(proof.identity, expected.identity) || !Number.isSafeInteger(proof.throughSequence) || Number(proof.throughSequence) < 1
      || Number(proof.throughSequence) > 10_000 || !Array.isArray(proof.entries) || proof.entries.length !== proof.throughSequence) return invalid()
    const entries = proof.entries.map((entry, index) => parseEntry(entry, expected.identity, index + 1))
    if (entries.some(entry => entry === null)) return invalid()
    const rows = entries as Entry[]
    const kinds = (kind: Kind) => count(rows, kind)
    const checkpoints = rows.filter(entry => entry.kind.startsWith("checkpoint_"))
    const checkpointKinds = checkpoints.map(entry => entry.kind)
    if (checkpointKinds[0] !== "checkpoint_pre_provider" || checkpoints[0]?.sequence !== 1
      || checkpointKinds.filter(kind => kind === "checkpoint_provider_may_have_started").length > 1
      || checkpointKinds.filter(kind => kind === "checkpoint_terminal").length > 1) return invalid()
    if (expected.checkpointState === "pre_provider" && checkpointKinds.length !== 1
      || expected.checkpointState === "provider_may_have_started" && (checkpointKinds.length !== 2 || checkpointKinds[1] !== "checkpoint_provider_may_have_started")
      || expected.checkpointState === "terminal" && (checkpointKinds.at(-1) !== "checkpoint_terminal"
        || checkpoints.at(-1)?.sequence !== rows.length
        || checkpointKinds.length !== (checkpointKinds[1] === "checkpoint_provider_may_have_started" ? 3 : 2))) return invalid()

    const modelCounts = [kinds("model_started"), kinds("model_completed"), kinds("model_failed"), kinds("model_effect")]
    if (modelCounts.some((actual, index) => actual !== [expected.model.started, expected.model.completed, expected.model.failed, expected.model.effects][index])) return invalid()
    const receipts = kinds("provider_may_have_started")
    const settlements = rows.filter(entry => entry.kind === "usage_settled")
    if (receipts !== expected.usage.started || settlements.length !== expected.usage.settled) return invalid()
    if (kinds("budget_reserved") !== expected.budget.reservations || kinds("budget_released") !== expected.budget.releases
      || kinds("budget_consumed") !== expected.budget.settlements) return invalid()
    if (!validSummary(rows, expected)) return invalid()
    const finish = rows.filter(entry => ["finish_attempted", "finish_ack_confirmed", "finish_ack_unknown", "finish_committed"].includes(entry.kind))
    if (!validFinish(rows, finish, expected)) return invalid()
    const routes = new Map<string, ChildAttemptRecoveryRouteState>()
    let nextOrdinal = 1, anyUnknownWeb = false, anyPotentialProvider = false, anyUnknownUsage = false, noCapability = false
    let terminalModel = false, budgetReserved = false, budgetSettled = false, retryCandidate = false
    for (const entry of rows) {
      if (entry.kind === "model_started") {
        if (terminalModel || noCapability || kinds("model_started") !== 1) return invalid()
      } else if (entry.kind === "model_completed" || entry.kind === "model_failed") {
        if (terminalModel || kinds("model_started") !== 1) return invalid()
        terminalModel = true
        if (entry.kind === "model_completed" && !anyPotentialProvider) return invalid()
        if (entry.kind === "model_completed" && [...routes.values()].some(route => route.phase !== "settled")) return invalid()
      } else if (entry.kind === "model_effect") {
        if (!rows.slice(0, entry.sequence - 1).some(previous => previous.kind === "model_completed")) return invalid()
      } else if (entry.kind === "budget_reserved") {
        if (budgetReserved || terminalModel || !rows.slice(0, entry.sequence - 1).some(previous => previous.kind === "model_started")) return invalid()
        budgetReserved = true
      } else if (entry.kind === "budget_reserve_rejected" || entry.kind === "budget_reservation_unknown"
        || entry.kind === "provider_capability_absent") {
        if (routes.size > 0 || anyPotentialProvider || budgetReserved || terminalModel) return invalid()
        if (entry.kind === "provider_capability_absent") {
          if (kinds("model_started") > 0 || noCapability) return invalid()
          noCapability = true
          retryCandidate = true
        }
      } else if (entry.kind === "budget_released" || entry.kind === "budget_consumed" || entry.kind === "budget_settlement_unknown") {
        if (!budgetReserved || budgetSettled || terminalModel || childAttemptRecoveryRoutesOpen(routes)) return invalid()
        if (entry.kind === "budget_consumed" && !anyPotentialProvider || entry.kind === "budget_released" && anyPotentialProvider) return invalid()
        budgetSettled = entry.kind !== "budget_settlement_unknown"
      } else if (ROUTE_KINDS.has(entry.kind)) {
        const route = entry.route!, prior = routes.get(route.attemptId)
        if (!prior) {
          if (route.attemptId !== `route-${nextOrdinal}` || terminalModel || !budgetReserved || budgetSettled ||
            !childAttemptRecoveryRouteMayFollow(routes)) return invalid()
          nextOrdinal += 1
          routes.set(route.attemptId, newChildAttemptRecoveryRoute(route))
        } else if (!sameChildAttemptRecoveryRoute(route, prior.route)) return invalid()
        const state = routes.get(route.attemptId)!
        if (!advanceChildAttemptRecoveryRoute({ ...entry, route }, state)) return invalid()
        if (entry.kind === "provider_may_have_started" || entry.kind === "provider_receipt_unknown"
          || entry.kind === "web_start_accepted" || entry.kind === "web_start_unknown") anyPotentialProvider = true
        if (entry.kind === "web_start_unknown" || entry.kind === "web_authorization_unknown"
          || entry.kind === "web_reservation_release_unknown" || entry.kind === "provider_receipt_unknown") anyUnknownWeb = true
        if (entry.kind === "usage_settled" && entry.settlementAck === "unknown") anyUnknownUsage = true
      } else if (entry.kind === "checkpoint_provider_may_have_started") {
        if (!anyPotentialProvider) return invalid()
      } else if (entry.kind === "checkpoint_terminal") {
        if (!terminalModel && kinds("finish_committed") === 0) return invalid()
      }
    }
    if (expected.providerInvocation === "may_have_started" ? receipts < 1
      : expected.providerInvocation !== "not_authorized" || receipts !== 0) return invalid()
    const startKinds = [kinds("web_start_accepted"), kinds("web_start_rejected"), kinds("web_start_unknown")]
    const webAck = expected.webStartAck
    if (webAck === "not_requested" ? startKinds.reduce((a, b) => a + b, 0) !== 0
      : webAck === "accepted" ? startKinds[0] < 1 || startKinds[1] + startKinds[2] !== 0
        : webAck === "rejected" ? startKinds[1] < 1 || startKinds[0] + startKinds[2] !== 0
      : webAck === "unknown" ? startKinds[2] < 1 || startKinds[0] + startKinds[1] !== 0
            : webAck !== "mixed" || new Set(startKinds.map((value, index) => value > 0 ? index : -1).filter(value => value >= 0)).size < 2) return invalid()
    if (expected.finishAck === "none" && (finish.length !== 0 || expected.finishReadbackCount !== 0)
      || expected.checkpointState === "terminal" && (kinds("finish_committed") !== 1 || expected.finishReadbackCount !== 1)) return invalid()
    const unresolvedRoute = childAttemptRecoveryRoutesOpen(routes), treeUnresolved = expected.budget.state === "held" || expected.budget.state === "unknown"
      || expected.budget.state === "conflict" || expected.budget.state === "mixed"
    const accountingHoldRequired = anyUnknownWeb || anyUnknownUsage || unresolvedRoute || treeUnresolved
      || rows.some(entry => entry.kind === "web_start_accepted" && !routes.get(entry.route!.attemptId)?.phase.includes("receipt")
        && !routes.get(entry.route!.attemptId)?.phase.includes("settled"))
      || ["incomplete", "unknown", "conflict", "mixed"].includes(expected.usage.state)
      || expected.usage.ack === "observed" || expected.usage.ack === "unknown" || expected.usage.ack === "mixed"
      || expected.budget.state !== "settled" && expected.budget.state !== "prestart_released" && expected.budget.state !== "none"
      || anyPotentialProvider && (expected.usage.state !== "complete" || expected.budget.state !== "settled")
    const releasedRoutesAreSafe = [...routes.values()].every(route => ["authorization_rejected",
      "released_before_start", "start_rejected_released"].includes(route.phase))
    retryCandidate ||= routes.size > 0 && releasedRoutesAreSafe
    const noCapabilityPreflight = noCapability && expected.model.state === "none" && modelCounts.every(value => value === 0)
    const retryCandidateValid = expected.checkpointState === "pre_provider" && retryCandidate && !anyPotentialProvider
      && !anyUnknownWeb && !anyUnknownUsage && !unresolvedRoute && !finish.length && kinds("model_completed") === 0
      && expected.usage.state === "none" && expected.usage.ack === "none"
      && expected.usage.started === 0 && expected.usage.settled === 0 && kinds("usage_settled") === 0
      && (expected.budget.state === "prestart_released" || expected.budget.state === "none")
      && (noCapabilityPreflight && routes.size === 0 && !budgetReserved
        || routes.size > 0 && releasedRoutesAreSafe)
    const providerPossibilityUnresolved = ["unknown", "conflict", "mixed"].includes(expected.usage.state)
    return { valid: true, retryCandidate: retryCandidateValid,
      providerMayHaveStarted: anyPotentialProvider || providerPossibilityUnresolved, accountingHoldRequired }
  } catch { return invalid() }
}

function validSummary(rows: readonly Entry[], expected: ChildAttemptSequenceExpectation): boolean {
  const kinds = (kind: Kind) => count(rows, kind)
  const modelState = expected.model.state
  if (!["none", "incomplete", "closed"].includes(modelState)) return false
  if (modelState === "none" && kinds("model_started") + kinds("model_completed") + kinds("model_failed") + kinds("model_effect") !== 0
    || modelState === "incomplete" && (kinds("model_started") !== 1 || kinds("model_completed") + kinds("model_failed") !== 0)
    || modelState === "closed" && (kinds("model_started") !== 1 || kinds("model_completed") + kinds("model_failed") !== 1)) return false
  const usageState = expected.usage.state
  const usageAck = expected.usage.ack
  const usageSettlements = rows.filter(entry => entry.kind === "usage_settled")
  if (!["none", "incomplete", "complete", "unknown", "conflict", "mixed"].includes(usageState)
    || !["none", "settled", "observed", "unknown", "mixed"].includes(usageAck)) return false
  if (usageState === "none" && expected.usage.started + expected.usage.settled !== 0
    || usageState === "none" && usageAck !== "none"
    || usageState === "complete" && (expected.usage.started < 1 || expected.usage.started !== expected.usage.settled
      || (usageAck !== "settled" && usageAck !== "observed"))
    || usageState === "incomplete" && expected.usage.started <= expected.usage.settled) return false
  if (usageAck === "none" && (expected.usage.settled !== 0 || usageSettlements.length !== 0)
    || usageAck === "settled" && (expected.usage.settled < 1 || usageSettlements.some(entry => entry.settlementAck !== "settled"))
    || usageAck === "observed" && (expected.usage.settled < 1 || usageSettlements.some(entry => entry.settlementAck !== "observed"))
    || usageAck === "unknown" && !usageSettlements.some(entry => entry.settlementAck === "unknown")) return false
  const budgetState = expected.budget.state
  const hasReserveReject = kinds("budget_reserve_rejected") > 0
  const hasReserveUnknown = kinds("budget_reservation_unknown") > 0
  const hasSettlementUnknown = kinds("budget_settlement_unknown") > 0
  if (kinds("budget_reserve_rejected") > 1 || kinds("budget_reservation_unknown") > 1 || hasReserveReject && (expected.budget.reservations > 0 || hasReserveUnknown)
    || hasReserveUnknown && (expected.budget.reservations > 0 || expected.budget.releases > 0 || expected.budget.settlements > 0 || hasSettlementUnknown)
    || hasSettlementUnknown && (expected.budget.reservations !== 1 || expected.budget.releases > 0 || expected.budget.settlements > 0)
    || budgetState === "unknown" !== (hasReserveUnknown || hasSettlementUnknown)
    || budgetState === "none" && expected.budget.reservations + expected.budget.releases + expected.budget.settlements !== 0
    || budgetState === "prestart_released" && (expected.budget.reservations !== 1 || expected.budget.releases !== 1 || expected.budget.settlements !== 0)
    || budgetState === "settled" && (expected.budget.reservations !== 1 || expected.budget.releases !== 0 || expected.budget.settlements !== 1 || hasSettlementUnknown)
    || budgetState === "held" && (expected.budget.reservations !== 1 || expected.budget.releases !== 0 || expected.budget.settlements !== 0)
    || budgetState === "prestart_released" && (hasReserveReject || hasReserveUnknown || hasSettlementUnknown)) return false
  return true
}
function validFinish(rows: readonly Entry[], finish: readonly Entry[], expected: ChildAttemptSequenceExpectation): boolean {
  if (expected.finishAck === "none") return finish.length === 0
  if (finish[0]?.kind !== "finish_attempted" || finish[1]?.kind !== `finish_ack_${expected.finishAck}`) return false
  if (finish.some((entry, index) => index > 1 && entry.kind !== "finish_committed") || finish.length < 2) return false
  const committed = finish.filter(entry => entry.kind === "finish_committed").length
  const startIndex = rows.findIndex(entry => entry.kind === "finish_attempted")
  const modelEndIndex = rows.findIndex(entry => entry.kind === "model_completed" || entry.kind === "model_failed")
  return committed === expected.finishReadbackCount && committed <= 1
    && (expected.finishAck === "confirmed" ? committed === 1 : expected.finishAck === "unknown")
    && modelEndIndex >= 0 && startIndex > modelEndIndex
    && rows[startIndex + 1]?.kind === `finish_ack_${expected.finishAck}`
    && (committed === 0 || rows[startIndex + 2]?.kind === "finish_committed")
}
