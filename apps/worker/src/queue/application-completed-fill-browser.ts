import { randomUUID } from "node:crypto"
import { matchesApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Page, Request } from "playwright-core"
import { getPool } from "../db/apply-results.js"
import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { readCompletedFillSubmitReservationScope, readReviewedApplicationSubmitSelection, type CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import { prepareReviewedGreenhouseSubmitForm, runGreenhouseFlow } from "../flows/greenhouse-flow.js"
import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js"
import { createCompletedFillRouteObservation, observeCompletedFillNativeSubmit } from "./application-completed-fill-route-observation.js"
import type { ApplyTask, HarnessResult } from "../harness/agent-harness.js"
import { linkAbortSignals } from "../runtime/interrupt/bridge.js"
import { createPgApplicationSubmitTool, type ApplicationSubmitOutput } from "../runtime/tools/application-submit-tool.js"
import type { ReviewedBrowserSubmitRunner } from "../runtime/tools/browser-submit-provider.js"
import { createHeldSubmissionRouteProtection, readHeldSubmissionRouteOutcome } from "./application-submission-held-route.js"
import { waitForSubmissionAcknowledgement, type ReviewedSubmissionStartAck, type SubmissionRequestProtection } from "./application-submission-route-gate.js"
import type { CompletedFillMilestoneObserver } from "./application-completed-fill-runner.js"
import type { ApplicationSubmitIdentity } from "./application-submit-fence.js"
import { APPLY_TIMEOUT_MS } from "./apply-job-finalization.js"
import type { ApplyJobRunContext } from "./apply-job-runner.js"
import { prepareReviewedRequestVerification } from "./application-completed-fill-request-verification.js"
import { observeCompletedFillRouteBoundary, type CompletedFillRouteBoundaryObserver } from "./application-submission-route-candidate.js"

export { prepareReviewedRequestVerification }

export type ReviewedSubmissionReceipt = Readonly<{ status: "received" | "unavailable" | "uncertain"; attemptToken: string }>
type HeldHandle = Readonly<{
  attemptToken: string
  continue(signal: AbortSignal): Promise<ReviewedSubmissionStartAck>
  close(): Promise<"closed" | "uncertain">
}>
type HeldAdapter = Readonly<{
  prepareHeld(request: Request, attemptToken: string): HeldHandle | null | Promise<HeldHandle | null>
  observeReceipt(signal: AbortSignal): Promise<ReviewedSubmissionReceipt>
  placeApprovedResume?(signal: AbortSignal): Promise<boolean>
}>
export type CompletedFillBrowserOptions = Readonly<{
  scope: Readonly<ApplicationSubmissionStartScope>
  completedFillBinding: CompletedFillSubmitReservationBinding
  prepareTransport(page: Page, intent: SubmissionRequestIntent, attemptToken: string): Promise<HeldAdapter | null>
  afterArmed?(signal: AbortSignal): void | Promise<void>
  observeMilestone?: CompletedFillMilestoneObserver
  observeRouteBoundary?: CompletedFillRouteBoundaryObserver
}>
export type CompletedFillBrowserResult = Readonly<{ state: "stopped" | "acknowledged_and_received" }>
  | Readonly<{ state: "uncertain"; dispatchAcknowledged: boolean; receiptVerified: boolean }>
export const UNVERIFIED_COMPLETED_FILL_BROWSER = Object.freeze({ state: "uncertain", dispatchAcknowledged: false, receiptVerified: false } as const)
type BrowserGuards = Readonly<{
  canSubmit(): Promise<boolean>
  installRoute(intent: SubmissionRequestIntent, protection: SubmissionRequestProtection): Promise<boolean>
  arm(intent: SubmissionRequestIntent): boolean
}>
export type PreparedCompletedFillBrowser = Readonly<{
  run: ReviewedBrowserSubmitRunner
  settle(submitted: boolean): Promise<CompletedFillBrowserResult>
}>
const engagedBindings = new WeakSet<CompletedFillSubmitReservationBinding>()

export function validateCompletedFillBrowserOptions(context: ApplyJobRunContext, options: CompletedFillBrowserOptions): CompletedFillBrowserOptions | null {
  const { state, payload, submissionIdentity } = context
  const { scope, completedFillBinding, prepareTransport } = options
  const active = state.approvedTurnScope
  if (!scope || !active || !submissionIdentity || !state.submissionClaimed || !context.validSubmitPayload || state.flow !== "greenhouse"
    || payload.operation !== "submit" || payload.dryRun || !context.taskContext?.resumeTempPath || context.taskContext.applyUrl !== payload.applyUrl
    || state.stopController.signal.aborted || state.turnStopped || state.queueCatchStarted || state.submissionFenceUnavailable
    || typeof prepareTransport !== "function" || engagedBindings.has(completedFillBinding)) return null
  const bound = readCompletedFillSubmitReservationScope(completedFillBinding, submissionIdentity)
  if (!bound || ![scope, active].every(current => readCompletedFillSubmitReservationScope(completedFillBinding, current) === bound
    && current.turnId === bound.turnId && current.executionId === bound.executionId && current.workerTaskId === bound.workerTaskId)
    || context.workerTaskId !== bound.workerTaskId || context.job.id !== bound.workerTaskId || context.executionId !== bound.executionId
    || !matchesApplyTaskSubmitPayload(payload, { ...bound, receiptId: bound.approvalId })) return null
  engagedBindings.add(completedFillBinding)
  return Object.freeze({ ...options, scope: bound })
}

export async function readReviewedSubmissionRequirement(context: ApplyJobRunContext, completedFillOnly = false): Promise<"absent" | "selected" | "required"> {
  const identity = context.submissionIdentity, pool = completedFillOnly ? context.completedFillPool : getPool();
  if (!identity || !pool || (completedFillOnly && !context.completedFillLedger)) return "required";
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY"); await client.query("SELECT set_config($1, $2, true)", ["app.user_id", identity.userId]);
      const selection = await readReviewedApplicationSubmitSelection(client, identity);
      return selection.kind === "absent" ? "absent" : selection.kind === "selected" ? "selected" : "required";
    } finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
  } catch { return "required"; }
}
export async function readProtectedReviewedForm(page: Page) {
  const form = await prepareReviewedGreenhouseSubmitForm(page)
  return form && new URL(form.intent.url).origin === new URL(page.url()).origin
    && !await page.evaluate(() => Boolean(navigator.serviceWorker?.controller)) ? form : null
}
export function isReviewedSubmissionReceipt(value: unknown, attemptToken: string): value is ReviewedSubmissionReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).length === 2 && Object.hasOwn(record, "status") && Object.hasOwn(record, "attemptToken")
    && typeof record.status === "string" && ["received", "unavailable", "uncertain"].includes(record.status)
    && attemptToken.length > 0 && attemptToken.length <= 64 && typeof record.attemptToken === "string" && record.attemptToken.length <= 64 && record.attemptToken === attemptToken
}
export async function executeBrowserSubmitTool(
  context: ApplyJobRunContext, scope: Readonly<ApplicationSubmissionStartScope>, identity: ApplicationSubmitIdentity,
  ports: Omit<Parameters<typeof createPgApplicationSubmitTool>[0], "pool" | "identity">,
  completedFillOnly = false,
): Promise<ApplicationSubmitOutput> {
  const { userId, jobId, applicationTaskId, receiptId, constraintHash } = context.payload
  const pool = completedFillOnly ? context.completedFillLedger && context.completedFillPool : getPool()
  if (!pool || (completedFillOnly && ports.completedFillBinding === undefined)) throw new Error("completed_fill_private_pool_unavailable")
  const tool = createPgApplicationSubmitTool({ pool, identity, ...ports })
  const linkedSignal = linkAbortSignals([AbortSignal.timeout(APPLY_TIMEOUT_MS), context.state.stopController.signal])
  try {
    return await tool.execute({
      scope: { userId }, sessionId: scope.sessionId, turnId: scope.turnId, stepId: "application.submit",
      toolCallId: "application-submit:" + applicationTaskId, taskId: applicationTaskId, signal: linkedSignal.signal,
      capabilities: ["submission", "write", "external_write", "coordination"], reportProgress: async () => undefined,
    }, { applicationTargetId: jobId, receiptId: receiptId!, constraintHash: constraintHash! }) as ApplicationSubmitOutput
  } finally { linkedSignal.dispose() }
}
const unavailable: HarnessResult = { status: "manual", durationMs: 0, error: "Reviewed submission is unavailable.", log: [] }

export async function prepareCompletedFillReviewedBrowser(
  context: ApplyJobRunContext, page: Page, task: ApplyTask, options: CompletedFillBrowserOptions, guards: BrowserGuards,
): Promise<PreparedCompletedFillBrowser | null> {
  const form = await readProtectedReviewedForm(page)
  if (!form || !await guards.canSubmit()) return null
  const attemptToken = randomUUID()
  const transport = await options.prepareTransport(page, form.intent, attemptToken)
  if (typeof transport?.prepareHeld !== "function" || typeof transport.observeReceipt !== "function"
    || (transport.placeApprovedResume !== undefined && typeof transport.placeApprovedResume !== "function")) return null
  const placeApprovedResume = transport.placeApprovedResume?.bind(transport)
  const { state } = context
  const prepareHeld = transport.prepareHeld.bind(transport), observeReceipt = transport.observeReceipt.bind(transport)
  const routeObservation = createCompletedFillRouteObservation(state)
  let sealed = false, stopped = false, dispatchAcknowledged = false, receiptVerified = false, transportClosed = false, nativeSubmitReturned = false
  let providerWork: Promise<HarnessResult> | undefined, installation: Promise<boolean> | undefined
  // Keep the installed gate only for an already armed request within its existing fence.
  const seal = (preserveArmedRoute = false) => {
    sealed = true
    if (preserveArmedRoute) return
    routeObservation.close()
    state.armedSubmissionIntent = null
    if (state.submissionFenceTimer) clearTimeout(state.submissionFenceTimer)
    state.submissionFenceTimer = null
  }
  return {
    run(input) {
      if (sealed || providerWork || input.signal.aborted) return Promise.resolve(unavailable)
      const cancelRoute = () => state.stopController.abort()
      input.signal.addEventListener("abort", cancelRoute, { once: true })
      providerWork = Promise.resolve().then(() => runForm(input))
        .finally(() => input.signal.removeEventListener("abort", cancelRoute))
      return providerWork
    },
    async settle(submitted) {
      seal()
      await providerWork?.catch(() => undefined)
      const retired = await retireProtectedPage(context, page)
      if (retired && stopped) return { state: "stopped" }
      if (retired && submitted && dispatchAcknowledged && receiptVerified && transportClosed && !state.queueCatchStarted && !state.stopController.signal.aborted) {
        return { state: "acknowledged_and_received" }
      }
      return { state: "uncertain", dispatchAcknowledged, receiptVerified }
    },
  }

  async function runForm(input: Parameters<ReviewedBrowserSubmitRunner>[0]): Promise<HarnessResult> {
    const signal = AbortSignal.any([input.signal, state.stopController.signal])
    const canKeepWorking = () => !sealed && !signal.aborted
    if (!canKeepWorking() || input.approvedApplyUrl !== task.applyUrl || !await guards.canSubmit() || !canKeepWorking()) return unavailable
    const verification = prepareReviewedRequestVerification(input.reviewedCoverLetter)
    const flight: { close?: HeldHandle["close"] } = {}
    const protection = createHeldSubmissionRouteProtection({
      scope: options.scope, attemptToken, verify: verification.verify, afterArmed: options.afterArmed,
      observeBoundary: options.observeRouteBoundary,
      async prepareHeld(request, token) {
        const handle = await prepareHeld(request, token)
        if (!handle || handle.attemptToken !== token || typeof handle.continue !== "function" || typeof handle.close !== "function") return null
        const close = handle.close.bind(handle)
        flight.close = close
        return { request, attemptToken: token, continue: handle.continue.bind(handle), close }
      },
    })
    const stillOriginal = (intent: SubmissionRequestIntent) => matchesSubmissionRequest(form!.intent, {
      url: () => intent.url, method: () => intent.method,
    })
    try {
      await runGreenhouseFlow(page, placeApprovedResume ? { ...task, resumePath: "" } : task, {
        form: observeCompletedFillNativeSubmit(form!, () => { nativeSubmitReturned = true }), content: input.reviewedCoverLetter, signal,
        beforeWrite: async intent => {
          if (!canKeepWorking() || !stillOriginal(intent) || !await guards.canSubmit() || !canKeepWorking() || installation) return false
          installation = Promise.resolve().then(async () => {
            const installed = canKeepWorking() && await guards.installRoute(intent, protection)
            observeCompletedFillRouteBoundary(options.observeRouteBoundary, installed ? "route_install_registered" : "route_install_unconfirmed")
            if (!installed || !canKeepWorking()) return false
            return !placeApprovedResume || await placeApprovedResume(signal) === true
          })
          return await installation && canKeepWorking()
        },
        beforeSubmit: async (intent, field) => {
          const rejected = () => observeCompletedFillRouteBoundary(options.observeRouteBoundary, "route_arm_rejected")
          if (!canKeepWorking() || !stillOriginal(intent)) { rejected(); return false }
          if (!await input.beforeSubmit(intent)) { rejected(); return false }
          if (!canKeepWorking() || !await guards.canSubmit() || !canKeepWorking() || !verification.bind(field)) { rejected(); return false }
          const armed = guards.arm(intent)
          if (armed) routeObservation.activate()
          observeCompletedFillRouteBoundary(options.observeRouteBoundary, armed ? "route_arm_accepted" : "route_arm_rejected")
          return armed
        },
      })
    } catch { /* The staged route can settle when the native click rejects. */ }
    finally {
      await routeObservation.finishFlow(signal, form!.intent, state, seal, nativeSubmitReturned)
      await installation?.catch(() => false)
      await state.submissionRouteState.work?.catch(() => undefined)
    }

    const outcome = readHeldSubmissionRouteOutcome(protection)
    stopped = outcome === "stopped"
    dispatchAcknowledged = outcome === "dispatch_acknowledged" && state.submissionRequestStarted
    if (!dispatchAcknowledged || !flight.close) return unavailable
    try {
      if (!signal.aborted && !state.queueCatchStarted && !state.submissionAcknowledgementUncertain && !state.submissionFenceUnavailable) {
        const receipt = await waitForSubmissionAcknowledgement(observeReceipt, signal)
        receiptVerified = isReviewedSubmissionReceipt(receipt, attemptToken) && receipt.status === "received"
      }
    } catch { /* The receiver remains unverified. */ }
    transportClosed = await flight.close().catch(() => "uncertain") === "closed"
    return transportClosed && receiptVerified && !signal.aborted && !state.queueCatchStarted
      ? { status: "submitted", durationMs: 0, log: [] } : unavailable
  }
}

async function retireProtectedPage(context: ApplyJobRunContext, page: Page): Promise<boolean> {
  const { state } = context
  const closureProved = () => state.submissionPageCloseConfirmed || state.submissionContextCloseConfirmed
  if (!closureProved()) {
    try {
      await page.close()
      state.submissionPageCloseConfirmed = true
    } catch { /* A concurrent, confirmed context close can still prove closure. */ }
  }
  // Keep interception active until the page can no longer issue a pending POST.
  if (!closureProved()) return false
  try {
    await state.submissionRouteState.cleanup?.()
    state.submissionRouteState.cleanup = null
    return true
  } catch {
    // Closure is known. Keep the cleanup hook available to the isolated owner.
    return false
  }
}
