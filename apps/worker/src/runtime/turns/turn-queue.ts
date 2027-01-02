import { Queue, Worker, type Job } from "bullmq"

import { redisConnection } from "../../redis.js"
import { workerPollingOptions } from "../../queue/worker-polling-options.js"
import {
  expireTurnLease,
  parseTurnJobPayload,
  releaseTurnLease,
  TurnLeaseError,
  TURN_LEASE_WINDOW_MS,
  renewTurnLease,
  type LeasePool,
  type LeaseReleaseStatus,
  type TurnJobPayload,
  type TurnLease,
} from "./lease.js"
import { TurnHeartbeat } from "./heartbeat.js"
import { recordTurnDlq, TURN_MAX_ATTEMPTS } from "./dlq.js"
import {
  persistTurnDispatch,
  turnJobId,
  type TurnDispatchQueue,
} from "./recovery-scanner.js"
import { linkAbortSignals } from "../interrupt/bridge.js"
import { RootAbortController, type RootAbortControllerRegistry } from "../interrupt/registry.js"
import { interruptPollInterval, safePersistedInterrupt, startInterruptProbe, TURN_INTERRUPT_POLL_INTERVAL_MS } from "./turn-interrupt-probe.js"
import { attachTurnDispatchStateProbe } from "./recovery-scanner-common.js"
import { assertCanonicalAutomationMode } from "./turn-queue-state-refresh.js"
import { claimCanonicalTurnQueueLease, markTurnDispatchClaimed, runClaimedApprovedFillTerminalQueueJob, type ApprovedFillTerminalAdmission } from "./turn-queue-admission.js"
import type { TerminalLocatorOptIn } from "./turn-engine-terminal-history.js"
import { executeAndSettleClaimedTurn } from "./turn-queue-terminal-settlement.js"

export { TURN_INTERRUPT_POLL_INTERVAL_MS } from "./turn-interrupt-probe.js"
export { markTurnDispatchClaimed } from "./turn-queue-admission.js"

export const TURN_QUEUE_NAME = "agent-turns"
export type TurnExecutionResult = {
  status: LeaseReleaseStatus
  summary?: string
  /** Durable dependency waits must carry their receipt to the lease handoff. */
  waitId?: string
  /** Server-owned Root budget waits use their own resolver and handoff protocol. */
  waitKind?: "root_budget"
}
export type TurnExecutor = (input: { lease: TurnLease; signal: AbortSignal }) => Promise<TurnExecutionResult>
export type TurnWaitHandoff = (input: { lease: TurnLease; waitId: string; now: Date }) => Promise<unknown>
export type ActiveTurnExecution = {
  lease: TurnLease
  abort: () => Promise<void>
}
export class TurnExecutionRegistry {
  private readonly active = new Map<string, ActiveTurnExecution>()

  add(execution: ActiveTurnExecution): void { this.active.set(execution.lease.turnId, execution) }
  remove(turnId: string): void { this.active.delete(turnId) }
  values(): ActiveTurnExecution[] { return [...this.active.values()] }
  get size(): number { return this.active.size }
}
export interface TurnQueueLike extends TurnDispatchQueue {
  close(): Promise<void>
}
export interface RunTurnJobOptions {
  pool: LeasePool
  execute: TurnExecutor
  /** Enforce the canonical runner fence for jobs read from agent-turns. */
  requireCanonicalAutomationMode?: boolean
  /** Process-local opt-in for the guarded approved Fill continuation. */
  approvedFillTerminalAdmission?: ApprovedFillTerminalAdmission
  active?: TurnExecutionRegistry
  /** Optional process-local root shared with TurnCancelService. */
  interrupts?: RootAbortControllerRegistry
  leaseMs?: number
  heartbeatMs?: number
  now?: () => Date
  /** Atomically suspends or requeues a dependency wait before ordinary release. */
  waitHandoff?: TurnWaitHandoff
  /** Handoff for the server-owned Root budget wait protocol. */
  rootBudgetWaitHandoff?: TurnWaitHandoff
  /** Server-owned probe for a durable Stop that fenced the active lease. */
  isInterrupted?: (lease: TurnLease) => Promise<boolean>
  /** Bounded cross-process Stop probe interval; omitted means no probe. */
  interruptPollMs?: number
  terminalLocatorOptions?: Extract<TerminalLocatorOptIn, { readonly maintainEligibleDirectory: true }> // Private capability returned only by the canonical runtime.
}

/** The BullMQ processor. Database ownership is established before execute(). */
export async function runTurnJob(
  job: Pick<Job<TurnJobPayload>, "data" | "attemptsMade" | "id">,
  options: RunTurnJobOptions,
): Promise<TurnExecutionResult | { status: "skipped" | "dead_lettered" | "requeued"; reasonCode: string }> {
  const payload = parseTurnJobPayload(job.data)
  if (!payload) {
    const error = new Error("Turn queue payload does not match { turnId, sessionId, ownerId }")
    error.name = "TurnQueuePayloadError"
    await recordTurnDlq(options.pool, job.data, job.attemptsMade + 1, "schema_invalid_payload", error)
    return { status: "dead_lettered", reasonCode: "schema_invalid_payload" }
  }
  if (options.requireCanonicalAutomationMode) await assertCanonicalAutomationMode(options.pool, payload)
  const pollIntervalMs = interruptPollInterval(options.interruptPollMs)

  const lease = await claimCanonicalTurnQueueLease({ pool: options.pool, payload, jobId: job.id,
    now: options.now ?? (() => new Date()), leaseMs: options.leaseMs ?? TURN_LEASE_WINDOW_MS,
    approvedFillTerminalAdmission: options.approvedFillTerminalAdmission })
  if (!lease) return { status: "skipped", reasonCode: "lease_not_available" }

  const approvedCompletion = runClaimedApprovedFillTerminalQueueJob(lease, options, pollIntervalMs)
  if (approvedCompletion) return approvedCompletion
  try {
    await markTurnDispatchClaimed(options.pool, payload)
  } catch (error: unknown) {
    // Dispatch bookkeeping is part of the claim boundary. If it fails, put
    // the fenced Turn back in the queue before letting BullMQ retry the job.
    await releaseTurnLease(options.pool, lease, "queued", options.now?.() ?? new Date()).catch(() => undefined)
    throw error
  }
  const heartbeat = new TurnHeartbeat(lease, {
    pool: options.pool,
    intervalMs: options.heartbeatMs,
    now: options.now,
    renew: (current, now) => renewTurnLease(options.pool, current, now, options.leaseMs ?? TURN_LEASE_WINDOW_MS),
    expire: (current, now) => expireTurnLease(options.pool, current, now),
  })
  const active = options.active ?? new TurnExecutionRegistry()
  const target = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId }
  const root = options.interrupts?.getOrCreate(target) ?? (options.isInterrupted ? new RootAbortController(target) : undefined)
  const linked = root ? linkAbortSignals([heartbeat.signal, root.signal]) : { signal: heartbeat.signal, dispose: () => undefined }
  const stopInterruptProbe = root ? startInterruptProbe(options, lease, root, pollIntervalMs) : () => undefined
  active.add({ lease, abort: async () => { await heartbeat.abort("Turn interrupted by Worker shutdown") } })
  heartbeat.start()
  try {
    let waitKind: TurnExecutionResult["waitKind"]
    const settlementOptions: RunTurnJobOptions = {
      ...options,
      execute: async input => {
        const result = await options.execute(input)
        waitKind = result.waitKind
        return result
      },
      get waitHandoff() {
        if (waitKind === "root_budget") return options.rootBudgetWaitHandoff ?? (async () => { throw new Error("root_budget_wait_handoff_unavailable") })
        return options.waitHandoff
      },
    }
    return await executeAndSettleClaimedTurn(settlementOptions, job.attemptsMade, heartbeat, root, linked.signal)
  } finally {
    stopInterruptProbe()
    linked.dispose()
    if (root) options.interrupts?.release(root.target)
    heartbeat.stop()
    active.remove(lease.turnId)
  }
}

export async function enqueueTurn(
  pool: LeasePool,
  queue: TurnDispatchQueue,
  payload: TurnJobPayload,
): Promise<void> {
  if (!parseTurnJobPayload(payload)) throw new TypeError("Invalid Turn queue payload")
  await persistTurnDispatch(pool, payload)
  await queue.add("turn", payload, { jobId: turnJobId(payload.turnId), attempts: TURN_MAX_ATTEMPTS })
}
type TurnQueueOptions = Omit<RunTurnJobOptions, "active" | "now" | "requireCanonicalAutomationMode"> & {
  queue?: TurnQueueLike
}
export function createTurnQueue(options: TurnQueueOptions): { queue: TurnQueueLike; worker: Worker<TurnJobPayload>; active: TurnExecutionRegistry; close: () => Promise<void> } {
  const queue = attachTurnDispatchStateProbe(options.queue ?? new Queue<TurnJobPayload>(TURN_QUEUE_NAME, { connection: redisConnection, skipVersionCheck: true }))
  const active = new TurnExecutionRegistry()
  const worker = new Worker<TurnJobPayload>(
    TURN_QUEUE_NAME,
    (job) => runTurnJob(job, {
      pool: options.pool,
      execute: options.execute,
      requireCanonicalAutomationMode: true,
      approvedFillTerminalAdmission: options.approvedFillTerminalAdmission,
      waitHandoff: options.waitHandoff,
      rootBudgetWaitHandoff: options.rootBudgetWaitHandoff,
      active,
      interrupts: options.interrupts,
      leaseMs: options.leaseMs,
      heartbeatMs: options.heartbeatMs,
      interruptPollMs: options.interruptPollMs,
      isInterrupted: options.isInterrupted ?? (lease => safePersistedInterrupt(options.pool, lease)),
      terminalLocatorOptions: options.terminalLocatorOptions,
    }),
    // Queue-wide stalled recovery needs two passes; the Turn fallback targets about 60 seconds.
    { connection: redisConnection, concurrency: 1, skipVersionCheck: true, ...workerPollingOptions(process.env, 30_000) },
  )
  return {
    queue, worker, active,
    async close() { await worker.close(); await queue.close() },
  }
}
