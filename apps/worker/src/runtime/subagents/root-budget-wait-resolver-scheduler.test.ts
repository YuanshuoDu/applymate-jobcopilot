import { describe, expect, it, vi } from "vitest"

import type { RootBudgetWaitDiscovery } from "./root-budget-wait-discovery-capability.js"
import type { RootBudgetWaitDiscoveryPage, RootBudgetWaitDiscoveredCandidate } from "./root-budget-wait-discovery-candidate.js"
import { RootBudgetWaitError, type RootBudgetWaitPool } from "./root-budget-wait-db.js"
import { reconcileRootBudgetWaits, startRootBudgetWaitResolver } from "./root-budget-wait-resolver-scheduler.js"

const token = "123e4567-e89b-42d3-a456-426614174000"
const candidate = (waitId: string, userId: string, overrides: Partial<RootBudgetWaitDiscoveredCandidate> = {}): RootBudgetWaitDiscoveredCandidate => ({
  delivery: "fresh", protocolVersion: 1, waitId, discoverySequence: "1", userId, sessionId: "session-" + userId, turnId: "turn-" + waitId,
  rootTaskId: "root-" + waitId, stepId: "step-" + waitId, ...overrides,
})
const page = (candidates: readonly RootBudgetWaitDiscoveredCandidate[]): RootBudgetWaitDiscoveryPage =>
  ({ status: candidates.length ? "claimed" : "empty", capacityLimited: false, leaseToken: token, candidates })

function fakeDiscovery(options: { valid?: boolean; page?: RootBudgetWaitDiscoveryPage | null; renew?: boolean; ack?: boolean;
  complete?: boolean; defer?: boolean } = {}) {
  return {
    verify: vi.fn(async () => options.valid !== false),
    claimPage: vi.fn(async () => options.page === undefined ? page([candidate("wait-a", "user-a")]) : options.page),
    renewPage: vi.fn(async () => options.renew !== false),
    completeCandidate: vi.fn(async () => options.complete !== false),
    deferCandidate: vi.fn(async () => options.defer !== false),
    acknowledgePage: vi.fn(async () => options.ack !== false),
  } satisfies RootBudgetWaitDiscovery
}
const pool = { async connect() { throw new Error("resolver not injected") } } as RootBudgetWaitPool

describe("Root budget Wait restricted resolver scheduler", () => {
  it("keeps disabled scans inert and refuses to fall back to ordinary global table reads", async () => {
    const discovery = fakeDiscovery()
    await expect(reconcileRootBudgetWaits(pool, { enabled: false, discovery })).resolves.toMatchObject({ status: "disabled" })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true })).resolves.toMatchObject({ status: "unavailable" })
    expect(discovery.verify).not.toHaveBeenCalled()
    expect(discovery.claimPage).not.toHaveBeenCalled()
  })

  it("resolves only the exact database-issued identity and acknowledges the fair page", async () => {
    const first = candidate("wait-a", "user-a"), second = candidate("wait-b", "user-b")
    const discovery = fakeDiscovery({ page: page([first, second]) })
    const resolve = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: waitId === "wait-a" ? "ready" as const : "waiting" as const,
      outcome: null, dispatched: waitId === "wait-a" }))
    const result = await reconcileRootBudgetWaits(pool, { enabled: true, batchSize: 2, discovery, resolve: resolve as never })
    expect(result).toMatchObject({ status: "scanned", scanned: 2, resolved: 1, dispatched: 1, failed: 0 })
    expect(resolve.mock.calls.map(call => call[0])).toEqual([
      { pool, userId: "user-a", sessionId: "session-user-a", waitId: "wait-a", now: expect.any(Date), expectedCandidate: first },
      { pool, userId: "user-b", sessionId: "session-user-b", waitId: "wait-b", now: expect.any(Date), expectedCandidate: second },
    ])
    expect(discovery.verify).toHaveBeenCalledOnce()
    expect(discovery.claimPage).toHaveBeenCalledWith(2)
    expect(discovery.renewPage).toHaveBeenCalledTimes(2)
    expect(discovery.completeCandidate).toHaveBeenCalledTimes(2)
    expect(discovery.acknowledgePage).toHaveBeenCalledWith(token)
  })

  it("continues after one resolver error without leaking its details and acknowledges once", async () => {
    const discovery = fakeDiscovery({ page: page([candidate("wait-secret", "user-a"), candidate("wait-b", "user-b")]) })
    const resolve = vi.fn(async ({ waitId }: { waitId: string }) => {
      if (waitId === "wait-secret") throw new Error("private row content and owner id")
      return { waitId, status: "ready" as const, outcome: null, dispatched: false }
    })
    const result = await reconcileRootBudgetWaits(pool, { enabled: true, discovery, resolve: resolve as never })
    expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_candidate_failed", scanned: 2, resolved: 1, failed: 1 })
    expect(JSON.stringify(result)).not.toContain("private row content")
    expect(discovery.deferCandidate).toHaveBeenCalledWith(token, expect.objectContaining({ waitId: "wait-secret" }), "resolver_uncertain")
    expect(discovery.acknowledgePage).toHaveBeenCalledOnce()
  })

  it("keeps an unknown protocol durable without calling the v1 resolver or treating it as complete", async () => {
    const unsupported = candidate("wait-v2", "user-v2", { protocolVersion: 2, delivery: "retry" })
    const discovery = fakeDiscovery({ page: page([unsupported, candidate("wait-v1", "user-v1")]) })
    const resolve = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: "ready" as const, outcome: null, dispatched: false }))
    const result = await reconcileRootBudgetWaits(pool, { enabled: true, discovery, resolve: resolve as never })
    expect(result).toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_unsupported_protocol", scanned: 2, failed: 1, resolved: 1 })
    expect(resolve).toHaveBeenCalledOnce()
    expect(resolve.mock.calls[0]?.[0].waitId).toBe("wait-v1")
    expect(discovery.deferCandidate).toHaveBeenCalledWith(token, unsupported, "unsupported_protocol")
    expect(discovery.completeCandidate).toHaveBeenCalledWith(token, expect.objectContaining({ waitId: "wait-v1" }))
    expect(discovery.completeCandidate).not.toHaveBeenCalledWith(token, unsupported)
    expect(discovery.acknowledgePage).toHaveBeenCalledOnce()
  })

  it("does not acknowledge when a failure cannot be durably handed to retries", async () => {
    const discovery = fakeDiscovery({ defer: false })
    const resolve = vi.fn(async () => { throw new Error("transient database detail") })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery, resolve: resolve as never }))
      .resolves.toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_retry_handoff_unavailable", failed: 1 })
    expect(discovery.acknowledgePage).not.toHaveBeenCalled()
  })

  it("reports capacity exhaustion after safely acknowledging only the admitted page", async () => {
    const discovery = fakeDiscovery({ page: { ...page([]), capacityLimited: true } })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery }))
      .resolves.toMatchObject({ status: "scanned", errorCode: "root_budget_wait_scan_retry_capacity_exhausted", scanned: 0 })
    expect(discovery.acknowledgePage).toHaveBeenCalledOnce()
  })

  it("treats only the exact missing/stale identity as terminal and never retries it", async () => {
    const discovery = fakeDiscovery()
    const resolve = vi.fn(async () => { throw new RootBudgetWaitError("wait_invalid") })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery, resolve: resolve as never }))
      .resolves.toMatchObject({ status: "scanned", failed: 1 })
    expect(discovery.completeCandidate).toHaveBeenCalledOnce()
    expect(discovery.deferCandidate).not.toHaveBeenCalled()
    expect(discovery.acknowledgePage).toHaveBeenCalledOnce()
  })

  it("fails closed on unavailable verification, claim, renewal, or acknowledgement", async () => {
    const unverifiable = fakeDiscovery({ valid: false })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: unverifiable })).resolves.toMatchObject({ status: "unavailable" })
    expect(unverifiable.claimPage).not.toHaveBeenCalled()

    const noPage = fakeDiscovery({ page: null })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: noPage })).resolves.toMatchObject({ status: "unavailable" })

    const busy = fakeDiscovery({ page: { status: "busy", capacityLimited: false, leaseToken: null, candidates: [] } })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: busy })).resolves.toMatchObject({ status: "busy" })

    const expired = fakeDiscovery({ renew: false })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: expired })).resolves.toMatchObject({ status: "busy", scanned: 0 })
    expect(expired.acknowledgePage).not.toHaveBeenCalled()

    const lostAck = fakeDiscovery({ ack: false })
    const resolves = vi.fn(async ({ waitId }: { waitId: string }) => ({ waitId, status: "ready" as const, outcome: null, dispatched: false }))
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: lostAck, resolve: resolves as never }))
      .resolves.toMatchObject({ status: "unavailable", failed: 1 })

    const lostCompletion = fakeDiscovery({ complete: false })
    await expect(reconcileRootBudgetWaits(pool, { enabled: true, discovery: lostCompletion, resolve: resolves as never }))
      .resolves.toMatchObject({ status: "unavailable", errorCode: "root_budget_wait_scan_retry_handoff_unavailable" })
    expect(lostCompletion.acknowledgePage).not.toHaveBeenCalled()
  })

  it("validates limits and closes the scheduler before later scans", async () => {
    expect(() => startRootBudgetWaitResolver(pool, { batchSize: 101 })).toThrow(RangeError)
    const discovery = fakeDiscovery()
    const scanner = startRootBudgetWaitResolver(pool, { enabled: false, discovery, intervalMs: 60_000 })
    await expect(scanner.runNow()).resolves.toMatchObject({ status: "disabled" })
    await scanner.close()
    await expect(scanner.runNow()).resolves.toMatchObject({ status: "disabled" })
    expect(discovery.verify).not.toHaveBeenCalled()
  })
})
