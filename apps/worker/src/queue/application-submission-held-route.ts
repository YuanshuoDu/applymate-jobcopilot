import type { Request } from "playwright-core"
import { getPool } from "../db/apply-results.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import {
  acknowledgeHeldApplicationSubmission,
  type CooperativeHeldSubmissionTransport,
} from "../runtime/interrupt/application-submission-held-acknowledgement.js"
import { createApplicationSubmissionStartGate } from "../runtime/interrupt/application-submission-start-gate.js"
import { renewCompletedFillJobLease } from "./application-completed-fill-admission.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { observeCompletedFillRouteBoundary, type CompletedFillRouteBoundary, type CompletedFillRouteBoundaryObserver } from "./application-submission-route-candidate.js"

const heldProtectionBrand: unique symbol = Symbol("heldSubmissionRouteProtection")
export type HeldSubmissionRouteProtection = Readonly<{
  kind: "reviewed-held"
  [heldProtectionBrand]: true
}>
type Transport = Omit<CooperativeHeldSubmissionTransport, "gate">
type BoundHeldTransport = Transport & Readonly<{ request: Request }>
type HeldRouteOutcome = "dispatch_acknowledged" | "stopped" | "unavailable" | "uncertain"
type HeldRouteOptions = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  attemptToken: string
  verify(request: Request): boolean | Promise<boolean>
  prepareHeld(request: Request, attemptToken: string): BoundHeldTransport | null | Promise<BoundHeldTransport | null>
  afterArmed?(signal: AbortSignal): void | Promise<void>
  observeBoundary?: CompletedFillRouteBoundaryObserver
}>
type Binding = { readonly options: HeldRouteOptions; claimed: boolean; outcome: HeldRouteOutcome | null }
const bindings = new WeakMap<HeldSubmissionRouteProtection, Binding>()

/** The fixture supplies an inert, exact request binding. The route owns the real staged gate. */
export function createHeldSubmissionRouteProtection(options: HeldRouteOptions): HeldSubmissionRouteProtection {
  const protection = Object.freeze({ kind: "reviewed-held", [heldProtectionBrand]: true } as const)
  bindings.set(protection, {
    options: Object.freeze({ ...options, scope: Object.freeze({ ...options.scope }) }),
    claimed: false,
    outcome: null,
  })
  return protection
}

/** Read after joining route work. A dispatch ACK leaves receipt observation to the caller. */
export function readHeldSubmissionRouteOutcome(protection: HeldSubmissionRouteProtection): HeldRouteOutcome | null {
  return bindings.get(protection)?.outcome ?? null
}

export function hasHeldSubmissionRouteBoundaryObserver(protection: HeldSubmissionRouteProtection): boolean {
  return typeof bindings.get(protection)?.options.observeBoundary === "function"
}

export function observeHeldSubmissionRouteBoundary(protection: HeldSubmissionRouteProtection, value: CompletedFillRouteBoundary): void {
  observeCompletedFillRouteBoundary(bindings.get(protection)?.options.observeBoundary, value)
}

export async function runHeldSubmissionRoute(
  context: ApplyJobRunContext, request: Request, isNavigationRequest: boolean,
  protection: HeldSubmissionRouteProtection, abortRoute: () => Promise<void>,
): Promise<void> {
  const { state } = context
  const stored = bindings.get(protection)
  const binding = stored && !stored.claimed ? stored : undefined
  if (binding) binding.claimed = true
  const flight: { transport: Transport | null } = { transport: null }
  let outcome: HeldRouteOutcome = "unavailable"
  try {
    if (binding && isNavigationRequest) outcome = await dispatch(binding.options)
  } catch {
    outcome = "uncertain"
  }

  try { await abortRoute() } catch { outcome = "uncertain" }
  if (outcome === "dispatch_acknowledged" && binding && !isCurrent(binding.options.scope)) outcome = "uncertain"
  if (outcome !== "dispatch_acknowledged" && flight.transport) {
    try {
      if (await flight.transport.close() !== "closed") outcome = "uncertain"
    } catch { outcome = "uncertain" }
  }

  if (binding) binding.outcome = outcome
  if (outcome === "dispatch_acknowledged") state.submissionRequestStarted = true
  else state.submissionFenceUnavailable = true
  if (outcome === "uncertain") state.submissionAcknowledgementUncertain = true

  function isCurrent(scope: HeldRouteOptions["scope"]): boolean {
    return !state.queueCatchStarted && !state.stopController.signal.aborted && !state.turnStopped
      && !state.submissionFenceUnavailable && matchesCurrentScope(context, scope)
  }

  async function dispatch({ scope, attemptToken, verify, prepareHeld, afterArmed }: HeldRouteOptions): Promise<HeldRouteOutcome> {
    if (!isCurrent(scope) || typeof attemptToken !== "string" || !attemptToken.length || attemptToken.length > 64
      || typeof verify !== "function" || typeof prepareHeld !== "function" || request.redirectedFrom() !== null
      || await verify(request) !== true || !isCurrent(scope)) return "unavailable"
    const transport = exactTransport(await prepareHeld(request, attemptToken), request, attemptToken)
    flight.transport = transport
    if (!transport || !isCurrent(scope)) return "unavailable"

    const signal = state.stopController.signal
    if (context.completedFillLedger && !await renewCompletedFillJobLease(context.job, scope)) return "unavailable"
    const pool = context.completedFillLedger ? context.completedFillPool : getPool(); if (!pool) return "unavailable"
    const gate = createApplicationSubmissionStartGate(pool, scope, context.completedFillLedger)
    state.submissionExecutionStartAttempted = true
    const arm = await gate.arm()
    if (arm === "stopped") return "stopped"
    if (arm === "inactive") return "unavailable"
    if (arm !== "armed" || !isCurrent(scope)) return "uncertain"

    await afterArmed?.(signal)
    if (!isCurrent(scope)) return "uncertain"
    const grant = await gate.grant()
    if (grant === "stopped") return "stopped"
    if (grant !== "granted" || !isCurrent(scope)) return "uncertain"
    if (context.completedFillLedger && !await renewCompletedFillJobLease(context.job, scope)) return "uncertain"

    const acknowledgement = await acknowledgeHeldApplicationSubmission({
      gate, attemptToken, transport: Object.freeze({ ...transport, gate }), signal,
    })
    return acknowledgement.state === "dispatch_acknowledged" ? "dispatch_acknowledged" : "uncertain"
  }
}

const identityKeys = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash"] as const

function matchesCurrentScope(context: ApplyJobRunContext, scope: HeldRouteOptions["scope"]): boolean {
  const { approvedTurnScope } = context.state
  const { submissionIdentity } = context
  return context.validSubmitPayload && context.payload.operation === "submit" && !!approvedTurnScope && !!submissionIdentity
    && scope.turnId === scope.fillTurnId && approvedTurnScope.turnId === scope.turnId
    && context.workerTaskId === scope.workerTaskId && approvedTurnScope.workerTaskId === scope.workerTaskId
    && context.executionId === scope.executionId && approvedTurnScope.executionId === scope.executionId
    && identityKeys.every(key => approvedTurnScope[key] === scope[key] && submissionIdentity[key] === scope[key])
}

function exactTransport(value: unknown, request: Request, attemptToken: string): Transport | null {
  if (!value || typeof value !== "object" || Reflect.ownKeys(value).length !== 4
    || Object.getOwnPropertyDescriptor(value, "request")?.value !== request
    || Object.getOwnPropertyDescriptor(value, "attemptToken")?.value !== attemptToken) return null
  const start: unknown = Object.getOwnPropertyDescriptor(value, "continue")?.value
  const close: unknown = Object.getOwnPropertyDescriptor(value, "close")?.value
  if (typeof start !== "function" || typeof close !== "function") return null
  return {
    attemptToken,
    continue: (start as Transport["continue"]).bind(value),
    close: (close as Transport["close"]).bind(value),
  }
}
