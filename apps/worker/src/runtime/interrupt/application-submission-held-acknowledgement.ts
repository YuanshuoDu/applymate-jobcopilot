import type { ReviewedSubmissionStartAck } from "../../queue/application-submission-route-gate.js"
import {
  holdExactApplicationSubmissionGrant,
  type ApplicationSubmissionStartGate,
} from "./application-submission-start-gate.js"

// The existing route continuation acknowledgement window is eight seconds.
const ACKNOWLEDGEMENT_TIMEOUT_MS = 8_000
const usedGates = new WeakSet<ApplicationSubmissionStartGate>()

/**
 * A trusted isolated adapter binds both callbacks to the same validated, paused request.
 * Continuation settlement, including rejection, proves that this call can never initiate
 * a request later. The adapter reports an ambiguous or duplicate start signal as uncertain.
 * Close may report "closed" only after confirming the same guarantee for that invocation.
 * A transport that cannot guarantee either proof on abort must decline to supply this handle.
 */
export type CooperativeHeldSubmissionTransport = Readonly<{
  gate: ApplicationSubmissionStartGate
  attemptToken: string
  continue: (signal: AbortSignal) => Promise<ReviewedSubmissionStartAck>
  close: () => Promise<"closed" | "uncertain">
}>

export type HeldSubmissionAcknowledgement =
  | Readonly<{ state: "dispatch_acknowledged" }>
  | Readonly<{ state: "unavailable"; reason: "transport_unavailable" | "hold_inactive" | "cancelled_before_continuation" }>
  | Readonly<{ state: "uncertain"; reason: Interruption | "hold_uncertain" | "acknowledgement_unverified" | "release_uncertain" }>

type HeldBoundary = Extract<Awaited<ReturnType<typeof holdExactApplicationSubmissionGrant>>, { state: "ready" }>
type Interruption = "continuation_aborted" | "acknowledgement_timeout"
type Continuation = CooperativeHeldSubmissionTransport["continue"]
type CloseTransport = CooperativeHeldSubmissionTransport["close"]
type Settlement = Readonly<{ acknowledgement: unknown }>

/** A matching ACK and a confirmed hold commit establish dispatch acknowledgement only. */
export async function acknowledgeHeldApplicationSubmission(input: Readonly<{
  gate: ApplicationSubmissionStartGate
  attemptToken: string
  transport: CooperativeHeldSubmissionTransport | null | undefined
  signal: AbortSignal
}>): Promise<HeldSubmissionAcknowledgement> {
  const { gate, attemptToken, transport, signal } = input
  if (!gate || typeof gate !== "object" || usedGates.has(gate)) return { state: "unavailable", reason: "hold_inactive" }
  usedGates.add(gate)
  if (signal.aborted) return { state: "unavailable", reason: "cancelled_before_continuation" }
  const unavailable = { state: "unavailable", reason: "transport_unavailable" } as const
  if (!transport || typeof attemptToken !== "string" || attemptToken.length === 0 || attemptToken.length > 64) return unavailable
  let start: Continuation, close: CloseTransport
  try {
    const { gate: boundGate, attemptToken: boundToken, continue: continuation, close: terminate } = transport
    if (boundGate !== gate || boundToken !== attemptToken || typeof continuation !== "function" || typeof terminate !== "function") return unavailable
    start = continuation.bind(transport)
    close = terminate.bind(transport)
  } catch {
    return unavailable
  }

  const held = await holdExactApplicationSubmissionGrant(gate).catch(() => ({ state: "uncertain" } as const))
  if (held.state === "inactive") return { state: "unavailable", reason: "hold_inactive" }
  if (held.state !== "ready") return { state: "uncertain", reason: "hold_uncertain" }
  if (signal.aborted) return finishBoundary(held, { state: "unavailable", reason: "cancelled_before_continuation" })
  return continueWhileHeld(held, start, close, attemptToken, signal)
}

async function continueWhileHeld(
  held: HeldBoundary, start: Continuation, close: CloseTransport, attemptToken: string, signal: AbortSignal,
): Promise<HeldSubmissionAcknowledgement> {
  const controller = new AbortController()
  let interruption: Interruption | undefined
  let notifyInterrupted!: () => void
  const interrupted = new Promise<undefined>(resolve => { notifyInterrupted = () => resolve(undefined) })
  const interrupt = (reason: Interruption) => {
    if (interruption !== undefined) return
    interruption = reason
    controller.abort()
    notifyInterrupted()
  }
  const onAbort = () => interrupt("continuation_aborted")
  const deadlineAt = performance.now() + ACKNOWLEDGEMENT_TIMEOUT_MS
  const timeout = setTimeout(() => interrupt("acknowledgement_timeout"), ACKNOWLEDGEMENT_TIMEOUT_MS)
  timeout.unref?.()
  signal.addEventListener("abort", onAbort, { once: true })

  let settlement: Promise<Settlement> | undefined
  let observed: Settlement | undefined
  try {
    try {
      const inFlight = start(controller.signal)
      if (inFlight instanceof Promise) {
        settlement = inFlight.then(acknowledgement => ({ acknowledgement }), () => ({ acknowledgement: undefined }))
      }
    } catch { /* Without an operation promise, only a confirmed close can prove settlement. */ }
    observed = settlement && await Promise.race([settlement, interrupted])
    const accepted = isExactStartedAcknowledgement(observed?.acknowledgement, attemptToken)
    if (signal.aborted) onAbort()
    else if (performance.now() >= deadlineAt) interrupt("acknowledgement_timeout")
    if (accepted && interruption === undefined) {
      clearTimeout(timeout)
      const finished = await finishBoundary(held, { state: "dispatch_acknowledged" })
      return finished.state === "dispatch_acknowledged" && signal.aborted
        ? { state: "uncertain", reason: "continuation_aborted" } : finished
    }
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener("abort", onAbort)
  }

  controller.abort()
  if (!observed) await joinTransport(settlement, close)
  return finishBoundary(held, { state: "uncertain", reason: interruption ?? "acknowledgement_unverified" })
}

async function joinTransport(settlement: Promise<Settlement> | undefined, close: CloseTransport): Promise<void> {
  const confirmedClose = Promise.resolve().then(() => {
    const closing = close()
    return closing instanceof Promise ? closing.then(result => result === "closed") : false
  }).catch(() => false)
  if (settlement) {
    if (!await Promise.race([settlement.then(() => true), confirmedClose])) await settlement
  } else if (!await confirmedClose) {
    // The adapter violated its contract. Keep the fence held without inventing a settlement or a retry.
    await new Promise<never>(() => {})
  }
}

async function finishBoundary(held: HeldBoundary, outcome: HeldSubmissionAcknowledgement): Promise<HeldSubmissionAcknowledgement> {
  const commit = outcome.state === "dispatch_acknowledged"
  try {
    if (await held.release(commit) === (commit ? "committed" : "rolled_back")) return outcome
  } catch { /* A database close error cannot establish dispatch acknowledgement. */ }
  return { state: "uncertain", reason: "release_uncertain" }
}

function isExactStartedAcknowledgement(value: unknown, attemptToken: string): boolean {
  if (value === null || typeof value !== "object") return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 2
      && Object.getOwnPropertyDescriptor(value, "status")?.value === "started"
      && Object.getOwnPropertyDescriptor(value, "attemptToken")?.value === attemptToken
  } catch {
    return false
  }
}
