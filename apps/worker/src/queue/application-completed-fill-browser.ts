import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Page, Request, Route } from "playwright-core"
import { getPool } from "../db/apply-results.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { COMPLETED_FILL_DISPATCH_TOPIC, completedFillDispatchTopic } from "../db/completed-fill-dispatch-intent.js"
import type { CompletedFillLedgerIdentity } from "../db/application-completed-fill-execution-ledger.js"
import { readCompletedFillSubmitReservationScope, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import type { SubmissionRequestIntent } from "../flows/submission-intent.js"
import type { HarnessResult } from "../harness/agent-harness.js"
import { linkAbortSignals } from "../runtime/interrupt/bridge.js"
import { createPgApplicationSubmitTool, type ApplicationSubmitOutput, type ApplicationSubmitToolDependencies } from "../runtime/tools/application-submit-tool.js"
import { APPLY_TIMEOUT_MS } from "./apply-job-finalization.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { consumeCommittedCompletedFillTarget, readCommittedCompletedFillLedgerIdentity } from "./application-completed-fill-claim.js"
import { matchesSubmitJobPayload, type SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { createHeldSubmissionRouteProtection, readHeldSubmissionRouteOutcome, type HeldSubmissionRouteProtection } from "./application-submission-held-route.js"
import type { ReviewedGreenhouseSubmitFormIntent } from "./reviewed-greenhouse-submit-request.js"

type HeldHandle = Readonly<{ request: Request; attemptToken: string;
  continue(signal: AbortSignal): Promise<Readonly<{ status: "started"; attemptToken: string }>>; close(): Promise<"closed" | "uncertain"> }>
type HeldAdapter = Readonly<{
  prepareHeld(request: Request, token: string, route?: Route): Promise<HeldHandle | null> | HeldHandle | null
  observeReceipt(signal: AbortSignal): Promise<unknown>
}>
export type CompletedFillBrowserOptions = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  completedFillBinding: CompletedFillSubmitReservationBinding
  prepareTransport(page: Page, intent: SubmissionRequestIntent, token: string): Promise<HeldAdapter | null>
  afterArmed?(signal: AbortSignal): void | Promise<void>
}>
export type CompletedFillBrowserResult = Readonly<{ state: "stopped" | "acknowledged_and_received" }>
  | Readonly<{ state: "uncertain"; dispatchAcknowledged: boolean; receiptVerified: boolean }>
export const UNVERIFIED_COMPLETED_FILL_BROWSER = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false } as const)
type FormGuard = (form: ReviewedGreenhouseSubmitFormIntent, letter: string) => Promise<boolean>
type ReviewedRunner = (letter: string, beforeSubmit: (intent?: SubmissionRequestIntent) => Promise<boolean>, arm: FormGuard) => Promise<HarnessResult>
type ArmRoute = (intent: SubmissionRequestIntent, protection: HeldSubmissionRouteProtection, current: () => boolean) => Promise<boolean>
const engaged = new WeakSet<CompletedFillSubmitReservationBinding>()
const validated = new WeakSet<CompletedFillBrowserOptions>()
const targets = new WeakMap<CompletedFillBrowserOptions, SubmitOutboxIntent>()
const executionLedgers = new WeakMap<CompletedFillBrowserOptions, CompletedFillLedgerIdentity>()
const results = new WeakMap<CompletedFillBrowserResult, Readonly<{ binding: CompletedFillSubmitReservationBinding; scope: Readonly<ApplicationSubmissionStartScope> }>>()

/** A completed strategy result belongs to one committed admission and can be consumed only once. */
export function consumeCompletedFillBrowserResult(
  value: unknown, binding: CompletedFillSubmitReservationBinding, scope: Readonly<ApplicationSubmissionStartScope>,
): CompletedFillBrowserResult | null {
  if (!value || typeof value !== "object") return null
  const result = value as CompletedFillBrowserResult, proof = results.get(result)
  try {
    if (!proof || proof.binding !== binding || readCompletedFillSubmitReservationScope(binding, scope) !== proof.scope
      || scope.turnId !== proof.scope.turnId || scope.workerTaskId !== proof.scope.workerTaskId
      || scope.executionId !== proof.scope.executionId) return null
    results.delete(result)
    return result
  } catch { return null }
}

function completedResult(options: CompletedFillBrowserOptions, result: CompletedFillBrowserResult): CompletedFillBrowserResult {
  const frozen = Object.freeze(result)
  results.set(frozen, { binding: options.completedFillBinding, scope: options.scope })
  return frozen
}

/** Private capability validation happens before obtaining a browser page. */
export function validateCompletedFillBrowserOptions(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): CompletedFillBrowserOptions | null {
  try {
    const { completedFillBinding } = options
    const { state } = context
    if (engaged.has(completedFillBinding) || state.armedSubmissionIntent || state.submissionCandidateSeen
      || state.submissionRequestStarted || state.submissionRouteState.work || state.submissionRouteState.cleanup) return null
    const bound = readCompletedFillSubmitReservationScope(completedFillBinding, context.submissionIdentity!)
    if (!bound || readCompletedFillSubmitReservationScope(completedFillBinding, options.scope) !== bound
      || options.scope.turnId !== bound.turnId || options.scope.workerTaskId !== bound.workerTaskId
      || options.scope.executionId !== bound.executionId) return null
    engaged.add(completedFillBinding)
    const target = consumeCommittedCompletedFillTarget(completedFillBinding)
    if (!target) return null
    const ledger = readCommittedCompletedFillLedgerIdentity(completedFillBinding, bound)
    if (completedFillDispatchTopic(target) === COMPLETED_FILL_DISPATCH_TOPIC && !ledger) return null
    const result = Object.freeze({ ...options, scope: bound })
    targets.set(result, target)
    if (ledger) executionLedgers.set(result, ledger)
    if (!isCurrentCompletedFillBrowser(context, result)) { targets.delete(result); executionLedgers.delete(result); return null }
    validated.add(result)
    return result
  } catch { return null }
}

export function isCurrentCompletedFillBrowser(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): boolean {
  try {
    const { scope, completedFillBinding, prepareTransport } = options
    const target = targets.get(options)
    const { state, payload, submissionIdentity } = context
    const active = state.approvedTurnScope
    if (!target || !scope || !active || !submissionIdentity || !state.submissionClaimed || !context.validSubmitPayload || state.flow !== "greenhouse"
      || payload.operation !== "submit" || payload.dryRun || !context.taskContext?.resumeTempPath || context.taskContext.applyUrl !== payload.applyUrl
      || state.stopController.signal.aborted || state.turnStopped || state.queueCatchStarted || state.submissionFenceUnavailable
      || typeof prepareTransport !== "function") return false
    const bound = readCompletedFillSubmitReservationScope(completedFillBinding, submissionIdentity)
    if (!bound || ![scope, active].every(value => readCompletedFillSubmitReservationScope(completedFillBinding, value) === bound
      && value.turnId === bound.turnId && value.executionId === bound.executionId && value.workerTaskId === bound.workerTaskId)
      || context.workerTaskId !== bound.workerTaskId || context.job.id !== bound.workerTaskId || context.executionId !== bound.executionId
      || !matchesApplyTaskSubmitPayload(payload, { ...bound, receiptId: bound.approvalId })
      || !matchesSubmitJobPayload(context.job.data, target) || !matchesSubmitJobPayload(payload, target)
      || context.taskContext.applyUrl !== target.submitPayload.applyUrl) return false
    return true
  } catch { return false }
}

/** Runs only the reviewed provider; no generic outcome writer or fallback is reachable. */
export async function runCompletedFillBrowserStrategy(
  context: ApplyJobRunContext, page: Page, options: CompletedFillBrowserOptions, runReviewed: ReviewedRunner, armRoute: ArmRoute,
): Promise<CompletedFillBrowserResult> {
  const { state, payload, submissionIdentity } = context
  if (!submissionIdentity || !validated.has(options) || !isCurrentCompletedFillBrowser(context, options)) return UNVERIFIED_COMPLETED_FILL_BROWSER
  validated.delete(options)
  let sealed = false, protection: HeldSubmissionRouteProtection | undefined, routeInstall: Promise<boolean> | undefined
  let adapter: HeldAdapter | undefined, token = "", close: (() => Promise<"closed" | "uncertain">) | undefined
  let dispatchAcknowledged = false, receiptVerified = false, transportClosed = false, retired = false
  const ledger = executionLedgers.get(options)
  const current = () => isCurrentCompletedFillBrowser(context, options)
  const live = () => !sealed && current()
  const arm: FormGuard = (form, letter) => {
    if (!live() || routeInstall) return Promise.resolve(false)
    routeInstall = (async () => {
      token = randomUUID()
      const prepared = await options.prepareTransport(page, form.destination, token)
      if (!live() || !prepared || typeof prepared.prepareHeld !== "function" || typeof prepared.observeReceipt !== "function") return false
      adapter = prepared
      protection = createHeldSubmissionRouteProtection({ scope: options.scope, attemptToken: token, formIntent: form, ...(ledger ? { ledger } : {}),
        approvedLetter: letter, async afterArmed(signal) {
          if (!current()) throw new Error("completed_fill_binding_unavailable")
          await options.afterArmed?.(signal)
          if (!current()) throw new Error("completed_fill_binding_unavailable")
        },
        async prepareHeld(request, attemptToken, route) {
          const handle = await prepared.prepareHeld(request, attemptToken, route)
          if (!handle || Reflect.ownKeys(handle).length !== 4
            || Object.getOwnPropertyDescriptor(handle, "request")?.value !== request
            || Object.getOwnPropertyDescriptor(handle, "attemptToken")?.value !== attemptToken) return null
          const proceed = Object.getOwnPropertyDescriptor(handle, "continue")?.value
          const finish = Object.getOwnPropertyDescriptor(handle, "close")?.value
          if (typeof proceed !== "function" || typeof finish !== "function") return null
          let closing: Promise<"closed" | "uncertain"> | undefined
          close = () => closing ??= Promise.resolve().then(() => finish.call(handle))
          if (!current()) { try { await close() } catch { /* Uncertain. */ } return null }
          return { request, attemptToken, continue: signal => {
            if (!current()) throw new Error("completed_fill_binding_unavailable")
            return proceed.call(handle, signal)
          }, close }
        },
      })
      return live() && await armRoute(form.destination, protection, live) && live()
    })()
    return routeInstall
  }
  const reviewed: NonNullable<ApplicationSubmitToolDependencies["submitReviewed"]> = async input => {
    const stop = () => state.stopController.abort()
    input.context.signal.addEventListener("abort", stop, { once: true })
    if (input.context.signal.aborted) stop()
    try {
      const { reviewedCoverLetter: letter, beforeSubmit } = input
      try { await runReviewed(letter, beforeSubmit, arm) } catch { /* Inspect only the staged evidence below. */ }
      await settleRoute()
      const outcome = protection && readHeldSubmissionRouteOutcome(protection)
      dispatchAcknowledged = outcome === "dispatch_acknowledged" && state.submissionRequestStarted && !state.submissionAcknowledgementUncertain
      if (dispatchAcknowledged && retired && adapter && close && !state.stopController.signal.aborted && !state.queueCatchStarted) {
        const signal = linkAbortSignals([state.stopController.signal, AbortSignal.timeout(8_000)])
        try { receiptVerified = await observeReceipt(adapter, token, signal.signal, close) } catch { /* Unverified. */ }
        finally { signal.dispose() }
      }
      if (close) { try { transportClosed = await close() === "closed" } catch { /* Uncertain. */ } }
      if (!dispatchAcknowledged || !receiptVerified || !transportClosed || !retired || !isCurrentCompletedFillBrowser(context, options)) {
        throw new Error("completed_fill_submission_unconfirmed")
      }
      return { confirmationId: "application:" + payload.applicationTaskId, postSubmitUrl: page.url() }
    } finally { input.context.signal.removeEventListener("abort", stop) }
  }
  let toolResult: ApplicationSubmitOutput | undefined
  try {
    const tool = createPgApplicationSubmitTool({ pool: context.completedFillPool ?? getPool(), identity: submissionIdentity, completedFillBinding: options.completedFillBinding,
      submit: async () => { throw new Error("completed_fill_ordinary_provider_forbidden") }, submitReviewed: reviewed })
    const linked = linkAbortSignals([AbortSignal.timeout(APPLY_TIMEOUT_MS), state.stopController.signal])
    try { toolResult = await tool.execute({ scope: { userId: payload.userId }, sessionId: options.scope.sessionId, turnId: options.scope.turnId,
      stepId: "application.submit", toolCallId: "application-submit:" + payload.applicationTaskId, taskId: payload.applicationTaskId,
      signal: linked.signal, capabilities: ["submission", "write", "external_write", "coordination"], reportProgress: async () => undefined },
    { applicationTargetId: payload.jobId, receiptId: payload.receiptId!, constraintHash: payload.constraintHash! }) as ApplicationSubmitOutput }
    finally { linked.dispose() }
  } catch { /* The private result remains uncertain. */ }
  finally { await settleRoute() }
  if (retired && protection && readHeldSubmissionRouteOutcome(protection) === "stopped" && !dispatchAcknowledged && !receiptVerified) return completedResult(options, { state: "stopped" })
  return completedResult(options, retired && toolResult?.status === "submitted" && dispatchAcknowledged && receiptVerified && transportClosed && isCurrentCompletedFillBrowser(context, options)
    ? { state: "acknowledged_and_received" } : { state: "uncertain", dispatchAcknowledged, receiptVerified })

  async function settleRoute(): Promise<void> {
    if (retired) return
    sealed = true
    await routeInstall?.catch(() => false)
    // The existing arm timer owns the deadline; a native click can return before its route callback starts.
    while (state.armedSubmissionIntent && !state.submissionCandidateSeen && state.submissionFenceTimer
      && !state.stopController.signal.aborted && !state.queueCatchStarted) await new Promise(resolve => setTimeout(resolve, 25))
    await state.submissionRouteState.work?.catch(() => undefined)
    if (!state.submissionCandidateSeen) { state.armedSubmissionIntent = null; state.submissionFenceUnavailable = true }
    if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer)
    state.submissionFenceTimer = null
    try { await page.close(); state.submissionPageCloseConfirmed = true } catch { /* Keep route installed unless closure is confirmed. */ }
    if (!state.submissionPageCloseConfirmed && !state.submissionContextCloseConfirmed) return
    await state.submissionRouteState.work?.catch(() => undefined)
    try { await state.submissionRouteState.cleanup?.(); state.submissionRouteState.cleanup = null; retired = true } catch { /* Unknown cleanup. */ }
  }
}

/** Close on interruption and join the read-only observation before returning. */
async function observeReceipt(adapter: HeldAdapter, token: string, signal: AbortSignal, close: () => Promise<"closed" | "uncertain">): Promise<boolean> {
  let onAbort: (() => void) | undefined
  const interrupted = new Promise<undefined>(resolve => {
    onAbort = () => resolve(undefined)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const observation = Promise.resolve().then(() => adapter.observeReceipt(signal)).catch(() => undefined)
    const value = await Promise.race([observation, interrupted])
    if (signal.aborted) { await close().catch(() => "uncertain"); await observation; return false }
    return !signal.aborted && exactReceipt(value, token)
  } finally { if (onAbort) signal.removeEventListener("abort", onAbort) }
}

function exactReceipt(value: unknown, token: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  try {
    const proto = Object.getPrototypeOf(value)
    return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === 2
      && Object.getOwnPropertyDescriptor(value, "status")?.value === "received"
      && Object.getOwnPropertyDescriptor(value, "attemptToken")?.value === token
  } catch { return false }
}
