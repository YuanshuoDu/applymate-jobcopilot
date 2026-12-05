import type { Request, Route } from "playwright-core"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import { getPool } from "../db/apply-results.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import type { CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"
import {
  acknowledgeHeldApplicationSubmission,
  type CooperativeHeldSubmissionTransport,
} from "../runtime/interrupt/application-submission-held-acknowledgement.js"
import { createApplicationSubmissionStartGate } from "../runtime/interrupt/application-submission-start-gate.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { renewCompletedFillJobLease } from "./application-completed-fill-admission.js"
import { matchesReviewedGreenhouseSubmitRequest, type ReviewedGreenhouseSubmitFormIntent } from "./reviewed-greenhouse-submit-request.js"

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
  ledger?: CompletedFillLedgerIdentity
  formIntent: ReviewedGreenhouseSubmitFormIntent | null
  approvedLetter: string | null
  prepareHeld(request: Request, attemptToken: string, route?: Route): BoundHeldTransport | null | Promise<BoundHeldTransport | null>
  afterArmed?(signal: AbortSignal): void | Promise<void>
}>
type Binding = { readonly options: HeldRouteOptions; claimed: boolean; outcome: HeldRouteOutcome | null }
const bindings = new WeakMap<HeldSubmissionRouteProtection, Binding>()

/** The fixture supplies an inert, exact request binding. The route owns the real staged gate. */
export function createHeldSubmissionRouteProtection(options: HeldRouteOptions): HeldSubmissionRouteProtection {
  const protection = Object.freeze({ kind: "reviewed-held", [heldProtectionBrand]: true } as const)
  bindings.set(protection, {
    options: Object.freeze({ ...options, scope: Object.freeze({ ...options.scope }),
      ...(options.ledger ? { ledger: Object.freeze({ ...options.ledger, scope: Object.freeze({ ...options.ledger.scope }) }) } : {}),
      formIntent: snapshotFormIntent(options.formIntent) }),
    claimed: false,
    outcome: null,
  })
  return protection
}

function snapshotFormIntent(input: ReviewedGreenhouseSubmitFormIntent | null): ReviewedGreenhouseSubmitFormIntent | null {
  if (!input) return null
  try {
    if (input.attachment !== undefined && (!(input.attachment?.bytes instanceof Uint8Array)
      || input.attachment.bytes.byteLength > 5 * 1024 * 1024)) return null
    return { ...input, destination: { ...input.destination }, ...(input.attachment === undefined ? {} : {
      attachment: { ...input.attachment, bytes: Uint8Array.from(input.attachment.bytes) },
    }) }
  } catch { return null }
}

/** Read after joining route work. A dispatch ACK leaves receipt observation to the caller. */
export function readHeldSubmissionRouteOutcome(protection: HeldSubmissionRouteProtection): HeldRouteOutcome | null {
  return bindings.get(protection)?.outcome ?? null
}

export async function runHeldSubmissionRoute(
  context: ApplyJobRunContext, request: Request, isNavigationRequest: boolean,
  protection: HeldSubmissionRouteProtection, abortRoute: () => Promise<void>, nativeRoute?: Route,
): Promise<void> {
  const { state } = context
  const stored = bindings.get(protection)
  const binding = stored && !stored.claimed ? stored : undefined
  if (binding) binding.claimed = true
  const flight: { transport: Transport | null } = { transport: null }
  const signal = state.stopController.signal
  let abortWork: Promise<boolean> | undefined
  const abortOnce = () => abortWork ??= Promise.resolve().then(abortRoute).then(() => true, () => false)
  const onAbort = () => { void abortOnce() }
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) onAbort()
  let outcome: HeldRouteOutcome = "unavailable"
  try {
    if (binding && isNavigationRequest) outcome = await dispatch(binding.options)
  } catch {
    outcome = "uncertain"
  }

  if (!await abortOnce()) outcome = "uncertain"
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
  signal.removeEventListener("abort", onAbort)

  function isCurrent(scope: HeldRouteOptions["scope"]): boolean {
    return !state.queueCatchStarted && !state.stopController.signal.aborted && !state.turnStopped
      && !state.submissionFenceUnavailable && matchesCurrentScope(context, scope)
  }

  async function dispatch({ scope, attemptToken, ledger, formIntent, approvedLetter, prepareHeld, afterArmed }: HeldRouteOptions): Promise<HeldRouteOutcome> {
    if (!isCurrent(scope) || typeof attemptToken !== "string" || !attemptToken.length || attemptToken.length > 64
      || typeof prepareHeld !== "function" || request.redirectedFrom() !== null) return "unavailable"
    let verified = false
    try {
      verified = matchesReviewedGreenhouseSubmitRequest(
        { url: request.url(), method: request.method(), headers: await request.headersArray(), body: request.postDataBuffer() },
        formIntent, approvedLetter,
      )
    } catch { verified = false }
    if (!verified || !isCurrent(scope)) return "unavailable"
    if (nativeRoute && nativeRoute.request() !== request) return "unavailable"
    const transport = exactTransport(await prepareHeld(request, attemptToken, nativeRoute), request, attemptToken)
    flight.transport = transport
    if (!transport || !isCurrent(scope)) return "unavailable"

    if (!await renewCompletedFillJobLease(context.job, scope) || !isCurrent(scope)) return "unavailable"
    const gate = createApplicationSubmissionStartGate(context.completedFillPool ?? getPool(), scope, ledger)
    state.submissionExecutionStartAttempted = true
    const arm = await gate.arm()
    if (arm === "stopped") return "stopped"
    if (arm === "inactive") return "unavailable"
    if (arm !== "armed" || !isCurrent(scope) || !await renewCompletedFillJobLease(context.job, scope) || !isCurrent(scope)) return "uncertain"

    await afterArmed?.(signal)
    if (!isCurrent(scope) || !await renewCompletedFillJobLease(context.job, scope) || !isCurrent(scope)) return "uncertain"
    const grant = await gate.grant()
    if (grant === "stopped") return "stopped"
    if (grant !== "granted" || !isCurrent(scope) || !await renewCompletedFillJobLease(context.job, scope) || !isCurrent(scope)) return "uncertain"

    const acknowledgement = await acknowledgeHeldApplicationSubmission({
      gate, attemptToken, transport: Object.freeze({ ...transport, gate, continue: async (startSignal: AbortSignal) => {
        if (!await renewCompletedFillJobLease(context.job, scope) || !isCurrent(scope) || startSignal.aborted) throw new Error("completed_fill_lease_unavailable")
        return transport.continue(startSignal)
      } }), signal,
    })
    return acknowledgement.state === "dispatch_acknowledged" ? "dispatch_acknowledged" : "uncertain"
  }
}

const identityKeys = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash"] as const

function matchesCurrentScope(context: ApplyJobRunContext, scope: HeldRouteOptions["scope"]): boolean {
  const { approvedTurnScope } = context.state
  const { submissionIdentity } = context
  return context.validSubmitPayload && matchesApplyTaskSubmitPayload(context.payload, { ...scope, receiptId: scope.approvalId })
    && !!approvedTurnScope && !!submissionIdentity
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
  const finish = (close as Transport["close"]).bind(value)
  let closing: Promise<"closed" | "uncertain"> | undefined
  return {
    attemptToken,
    continue: (start as Transport["continue"]).bind(value),
    close: () => closing ??= Promise.resolve().then(finish),
  }
}

const ROUTE_CONTINUATION_ACK_TIMEOUT_MS = 8_000;
export async function waitForRouteContinuationAcknowledgement(continuation: Promise<void>, signal: AbortSignal): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    await Promise.race([continuation, new Promise<void>((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Submission continuation was interrupted."));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => reject(new Error("Submission route acknowledgement timed out.")), ROUTE_CONTINUATION_ACK_TIMEOUT_MS);
      timeout.unref?.();
    })]);
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Submission continuation was interrupted.");
  } finally {
    if (timeout) clearTimeout(timeout);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
