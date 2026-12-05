import type { ApplicationSubmissionStartScope } from "../db/application-task-state.js"
import { getPersonaValue } from "../flows/helpers.js"
import { readCommittedCompletedFillLedgerIdentity } from "./application-completed-fill-claim.js"
import { settleCompletedFillStop } from "../db/application-completed-fill-stop-outcome.js"
import { settleCompletedFillSubmission } from "../db/application-completed-fill-submit-outcome.js"
import type { CompletedFillSubmitReservationBinding } from "../db/reviewed-application-submit-material.js"
import {
  consumeCompletedFillBrowserResult,
  type CompletedFillBrowserOptions,
} from "./application-completed-fill-browser.js"
import { createCompletedFillAdmission, type CompletedFillAdmission, type CompletedFillClaimHandoff } from "./application-completed-fill-admission.js"
import { runCompletedFillBrowserSession } from "./apply-browser-session.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"
import { prepareCompletedFillRun, type CompletedFillPreparation } from "./application-completed-fill-runner.js"
import type { SubmissionRequestIntent } from "../flows/submission-intent.js"
import type { Page } from "playwright-core"

export type CompletedFillFixtureResumeContext = Readonly<{ resumeTempPath: string; firstName: string }>
export type CompletedFillFixtureTransportFactory = (page: Page, intent: SubmissionRequestIntent, token: string,
  resumeContext: CompletedFillFixtureResumeContext) => ReturnType<CompletedFillBrowserOptions["prepareTransport"]>
type InertTransportFactory = CompletedFillFixtureTransportFactory
type ReadyPreparation = Extract<CompletedFillPreparation, { state: "ready" }>
type FailedPreparation = Extract<CompletedFillPreparation, { state: "post_claim_unavailable" }>
type BrowserHint = "stopped" | "uncertain" | "acknowledged_and_received"

/**
 * Creates a one-target admission for a fixture-owned isolated queue only.
 * Never install this admission on the shared submit queue: its processor rejects every other job.
 */
export function createFixtureOwnedCompletedFillExecution(input: Readonly<{
  fixtureOwnedTarget: SubmitOutboxIntent
  prepareInertTransport: InertTransportFactory
  afterArmed?: CompletedFillBrowserOptions["afterArmed"]
}>): CompletedFillAdmission {
  const parsed = readExecutionInput(input)
  if (!parsed) throw new Error("completed_fill_execution_unavailable")
  return createCompletedFillAdmission({ target: parsed.target, onReady: createReadyHandler(parsed) })
}

/** Supplies the exact ready handler to the separately guarded Worker constructor. */
export function createFixtureOwnedCompletedFillReadyHandler(input: Readonly<{
  fixtureOwnedTarget: SubmitOutboxIntent
  prepareInertTransport: InertTransportFactory
  afterArmed?: CompletedFillBrowserOptions["afterArmed"]
}>): (scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
  handoff: CompletedFillClaimHandoff) => Promise<void> {
  const parsed = readExecutionInput(input)
  if (!parsed) throw new Error("completed_fill_execution_unavailable")
  return createReadyHandler(parsed)
}

type ParsedExecutionInput = NonNullable<ReturnType<typeof readExecutionInput>>
function createReadyHandler(parsed: ParsedExecutionInput) {
  return async (scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
    handoff: CompletedFillClaimHandoff) => executeOwnedAttempt(scope, binding, handoff, parsed.target,
      parsed.prepareInertTransport, parsed.afterArmed)
}

async function executeOwnedAttempt(
  scope: Readonly<ApplicationSubmissionStartScope>,
  binding: CompletedFillSubmitReservationBinding,
  handoff: CompletedFillClaimHandoff,
  target: SubmitOutboxIntent,
  prepareInertTransport: InertTransportFactory,
  afterArmed: CompletedFillBrowserOptions["afterArmed"],
): Promise<void> {
  const ledger = readCommittedCompletedFillLedgerIdentity(binding, scope)
  if (!ledger) throw new Error("completed_fill_execution_unavailable")
  const preparation = await prepareCompletedFillRun(handoff)
  if (preparation.state === "pre_claim_unavailable") throw new Error("completed_fill_execution_unavailable")
  if (!sameAuthority(preparation, scope, binding)) {
    await disposeSafely(preparation.dispose)
    throw new Error("completed_fill_execution_unavailable")
  }

  if (preparation.state === "post_claim_unavailable") {
    await settlePreparationFailure(scope, binding, preparation, ledger)
    return
  }

  await executeReadyBrowser(scope, binding, preparation, target, prepareInertTransport, afterArmed, ledger)
}

async function settlePreparationFailure(
  scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding, preparation: FailedPreparation,
  ledger: NonNullable<ReturnType<typeof readCommittedCompletedFillLedgerIdentity>>,
): Promise<void> {
  const cleaned = await disposeSafely(preparation.dispose)
  const outcome = await settleCompletedFillSubmission(preparation.pool, scope, binding, { kind: "preparation", result: preparation }, ledger)
  if (outcome !== "uncertain" || !cleaned) throw new Error("completed_fill_execution_unavailable")
}

async function executeReadyBrowser(
  scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
  preparation: ReadyPreparation, target: SubmitOutboxIntent, prepareInertTransport: InertTransportFactory,
  afterArmed: CompletedFillBrowserOptions["afterArmed"],
  ledger: NonNullable<ReturnType<typeof readCommittedCompletedFillLedgerIdentity>>,
): Promise<void> {
  const pool = preparation.pool
  const resumeContext = readFixtureResumeContext(preparation, target.submitPayload.applyUrl)
  if (!resumeContext) {
    await disposeSafely(preparation.dispose)
    throw new Error("completed_fill_execution_unavailable")
  }
  let browserResult: unknown
  let cleaned = false
  try {
    browserResult = await runCompletedFillBrowserSession(preparation.context, {
      scope, completedFillBinding: binding,
      prepareTransport: (page, intent, token) => prepareInertTransport(page, intent, token, resumeContext),
      ...(afterArmed ? { afterArmed } : {}),
    })
  } finally {
    // The browser session joins route work before resolving; only then may its owned files be removed.
    cleaned = await disposeSafely(preparation.dispose)
  }

  const hint = browserResultHint(browserResult)
  if (hint === "stopped") {
    const confirmed = consumeCompletedFillBrowserResult(browserResult, binding, scope)
    if (confirmed?.state !== "stopped") throw new Error("completed_fill_execution_unavailable")
    if (await settleCompletedFillStop(pool, scope, binding, ledger) !== "stopped") {
      throw new Error("completed_fill_execution_unavailable")
    }
    if (!cleaned) throw new Error("completed_fill_execution_unavailable")
    return
  }
  if (hint !== "uncertain" && hint !== "acknowledged_and_received") throw new Error("completed_fill_execution_unavailable")
  if (hint === "acknowledged_and_received" && !cleaned) {
    throw new Error("completed_fill_execution_unavailable")
  }
  const outcome = await settleCompletedFillSubmission(pool, scope, binding, { kind: "browser", result: browserResult }, ledger)
  if (outcome !== (hint === "uncertain" ? "uncertain" : "submitted")) throw new Error("completed_fill_execution_unavailable")
  if (!cleaned) throw new Error("completed_fill_execution_unavailable")
}

function readFixtureResumeContext(preparation: ReadyPreparation, applyUrl: string): CompletedFillFixtureResumeContext | null {
  const task = preparation.context.taskContext
  const resumeTempPath = task?.resumeTempPath
  const firstName = task ? getPersonaValue(task.persona, "firstName") : ""
  if (!task || task.applyUrl !== applyUrl || typeof resumeTempPath !== "string" || !resumeTempPath.trim() || resumeTempPath.length > 4_096
    || resumeTempPath !== resumeTempPath.trim() || typeof firstName !== "string" || !firstName.trim()
    || firstName.length > 256 || firstName !== firstName.trim() || /[\u0000-\u001f\u007f]/.test(firstName)) return null
  return Object.freeze({ resumeTempPath, firstName })
}

function sameAuthority(
  preparation: ReadyPreparation | FailedPreparation,
  scope: Readonly<ApplicationSubmissionStartScope>, binding: CompletedFillSubmitReservationBinding,
): boolean {
  return preparation.scope === scope && preparation.binding === binding && Object.isFrozen(scope) && Object.isFrozen(binding)
}

async function disposeSafely(dispose: () => Promise<boolean>): Promise<boolean> {
  try { return await dispose() === true } catch { return false }
}

function browserResultHint(value: unknown): BrowserHint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, "state")
    const state = descriptor && "value" in descriptor ? descriptor.value : null
    return state === "stopped" || state === "uncertain" || state === "acknowledged_and_received" ? state : null
  } catch { return null }
}

function readExecutionInput(value: unknown): Readonly<{
  target: SubmitOutboxIntent
  prepareInertTransport: InertTransportFactory
  afterArmed?: CompletedFillBrowserOptions["afterArmed"]
}> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.length < 2 || keys.length > 3
      || !keys.includes("fixtureOwnedTarget") || !keys.includes("prepareInertTransport")
      || keys.some(key => key !== "fixtureOwnedTarget" && key !== "prepareInertTransport" && key !== "afterArmed")) return null
    const target = Object.getOwnPropertyDescriptor(value, "fixtureOwnedTarget")
    const transport = Object.getOwnPropertyDescriptor(value, "prepareInertTransport")
    const afterArmed = Object.getOwnPropertyDescriptor(value, "afterArmed")
    if (!target || !("value" in target) || !target.value || typeof target.value !== "object"
      || !transport || !("value" in transport) || typeof transport.value !== "function"
      || (afterArmed && !("value" in afterArmed))
      || (afterArmed && afterArmed.value !== undefined && typeof afterArmed.value !== "function")) return null
    return Object.freeze({ target: target.value as SubmitOutboxIntent, prepareInertTransport: transport.value as InertTransportFactory,
      ...(afterArmed?.value ? { afterArmed: afterArmed.value as CompletedFillBrowserOptions["afterArmed"] } : {}) })
  } catch { return null }
}
