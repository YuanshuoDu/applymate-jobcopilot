import { resolveRootBudgetWait } from "./root-budget-wait-resolver.js"
import { RootBudgetWaitError, type RootBudgetWaitPool } from "./root-budget-wait-db.js"
import type { RootBudgetWaitDiscovery, RootBudgetWaitDiscoveryFailure } from "./root-budget-wait-discovery-capability.js"
const DEFAULT_BATCH = 25
const MAX_BATCH = 100
const DEFAULT_INTERVAL_MS = 5_000
const MAX_INTERVAL_MS = 60_000
export type RootBudgetWaitScanReport = Readonly<{
  status: "disabled" | "unavailable" | "busy" | "scanned"
  errorCode: "root_budget_wait_scan_unavailable" | "root_budget_wait_scan_busy" | "root_budget_wait_scan_candidate_failed"
    | "root_budget_wait_scan_retry_handoff_unavailable" | "root_budget_wait_scan_retry_capacity_exhausted"
    | "root_budget_wait_scan_unsupported_protocol" | null
  scanned: number
  resolved: number
  dispatched: number
  failed: number
}>
export type RootBudgetWaitScanOptions = Readonly<{
  enabled?: boolean
  batchSize?: number
  now?: Date
  discovery?: RootBudgetWaitDiscovery
  resolve?: typeof resolveRootBudgetWait
}>
export type RootBudgetWaitSchedulerOptions = RootBudgetWaitScanOptions & Readonly<{
  intervalMs?: number
  onReport?: (value: RootBudgetWaitScanReport) => void
}>
export type RootBudgetWaitScheduler = Readonly<{ runNow: () => Promise<RootBudgetWaitScanReport>; close: () => Promise<void> }>

const report = (status: RootBudgetWaitScanReport["status"], scanned = 0, resolved = 0, dispatched = 0, failed = 0,
  errorCode?: RootBudgetWaitScanReport["errorCode"]): RootBudgetWaitScanReport =>
  ({ status, errorCode: errorCode ?? (status === "unavailable" ? "root_budget_wait_scan_unavailable"
    : status === "busy" ? "root_budget_wait_scan_busy" : failed > 0 ? "root_budget_wait_scan_candidate_failed" : null),
  scanned, resolved, dispatched, failed })

function optionsValid(options: RootBudgetWaitScanOptions): { batchSize: number; now: Date } {
  const batchSize = options.batchSize ?? DEFAULT_BATCH, now = options.now ?? new Date()
  if (!Number.isSafeInteger(batchSize) || batchSize < 2 || batchSize > MAX_BATCH || !(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError("Root budget wait scan options are invalid")
  }
  return { batchSize, now }
}

async function reconcile(pool: RootBudgetWaitPool, options: RootBudgetWaitScanOptions): Promise<RootBudgetWaitScanReport> {
  if (options.enabled !== true) return report("disabled")
  const discovery = options.discovery
  if (!discovery) return report("unavailable")
  const { batchSize, now } = optionsValid(options)
  let scanned = 0, resolved = 0, dispatched = 0, failed = 0, unsupportedProtocol = false
  try {
    if (!await discovery.verify()) return report("unavailable")
    const page = await discovery.claimPage(batchSize)
    if (!page) return report("unavailable")
    if (page.status === "busy") return report("busy")
    const token = page.leaseToken
    if (!token) return report("unavailable")
    const resolve = options.resolve ?? resolveRootBudgetWait
    for (const candidate of page.candidates) {
      if (!await discovery.renewPage(token)) return report("busy", scanned, resolved, dispatched, failed)
      scanned += 1
      if (candidate.protocolVersion !== 1) {
        failed += 1
        unsupportedProtocol = true
        if (!await discovery.deferCandidate(token, candidate, "unsupported_protocol")) {
          return report("unavailable", scanned, resolved, dispatched, failed, "root_budget_wait_scan_retry_handoff_unavailable")
        }
        continue
      }
      let result: Awaited<ReturnType<typeof resolve>>
      try {
        result = await resolve({ pool, userId: candidate.userId, sessionId: candidate.sessionId, waitId: candidate.waitId,
          now, expectedCandidate: candidate })
      } catch (error: unknown) {
        failed += 1
        if (error instanceof RootBudgetWaitError && error.code === "wait_invalid") {
          if (!await discovery.completeCandidate(token, candidate)) {
            return report("unavailable", scanned, resolved, dispatched, failed, "root_budget_wait_scan_retry_handoff_unavailable")
          }
        } else {
          const category: RootBudgetWaitDiscoveryFailure = error instanceof RootBudgetWaitError ? "resolver_error" : "resolver_uncertain"
          if (!await discovery.deferCandidate(token, candidate, category)) {
            return report("unavailable", scanned, resolved, dispatched, failed, "root_budget_wait_scan_retry_handoff_unavailable")
          }
        }
        continue
      }
      if (result.status !== "waiting") resolved += 1
      if (result.dispatched) dispatched += 1
      if (!await discovery.completeCandidate(token, candidate)) {
        return report("unavailable", scanned, resolved, dispatched, failed + 1, "root_budget_wait_scan_retry_handoff_unavailable")
      }
    }
    if (!await discovery.acknowledgePage(token)) return report("unavailable", scanned, resolved, dispatched, failed + 1)
    if (unsupportedProtocol) return report("scanned", scanned, resolved, dispatched, failed, "root_budget_wait_scan_unsupported_protocol")
    if (page.capacityLimited) return report("scanned", scanned, resolved, dispatched, failed,
      "root_budget_wait_scan_retry_capacity_exhausted")
    return report("scanned", scanned, resolved, dispatched, failed)
  } catch { return report("unavailable", scanned, resolved, dispatched, failed) }
}

/** Reconciles only database-issued candidate pages, then revalidates each exact scope in the tenant pool. */
export async function reconcileRootBudgetWaits(pool: RootBudgetWaitPool, options: RootBudgetWaitScanOptions = {}): Promise<RootBudgetWaitScanReport> {
  return reconcile(pool, options)
}

export function startRootBudgetWaitResolver(pool: RootBudgetWaitPool, options: RootBudgetWaitSchedulerOptions = {}): RootBudgetWaitScheduler {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_INTERVAL_MS) throw new RangeError("Root budget wait scan interval is invalid")
  optionsValid(options)
  let closed = false, inFlight: Promise<RootBudgetWaitScanReport> | null = null
  const runNow = (): Promise<RootBudgetWaitScanReport> => {
    if (closed) return Promise.resolve(report("disabled"))
    if (inFlight) return inFlight
    const current = reconcileRootBudgetWaits(pool, options).then(value => {
      try { options.onReport?.(value) } catch { /* Reporting cannot stop a later durable reconciliation. */ }
      return value
    }).finally(() => { if (inFlight === current) inFlight = null })
    inFlight = current
    return current
  }
  const timer = options.enabled === true && options.discovery ? setInterval(() => { void runNow() }, intervalMs) : null
  timer?.unref?.()
  if (options.enabled === true) void runNow()
  return { runNow, async close() { closed = true; if (timer) clearInterval(timer); await inFlight } }
}
