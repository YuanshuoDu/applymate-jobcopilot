import { describe, expect, it, vi } from "vitest"
import type { ObjectiveJobProjectionBarrier } from "./application-task-full-loop.objective-wave-support"
import {
  restartObjectiveWorkerAtProjectionBarrier,
  waitForObjectiveProjectionWaiters,
  type ObjectiveRestartWorker,
} from "./application-task-full-loop.objective-restart-support"

function barrier(events: string[], options: { failCleanup?: boolean; failWait?: boolean } = {}): ObjectiveJobProjectionBarrier {
  return {
    readWaiterCount: async () => { events.push("read-waiters"); return 0 },
    waitUntilBlocked: async () => {
      events.push("blocked")
      if (options.failWait) throw new Error("objective_wave_projection_barrier_wait_timeout")
    },
    waitUntilUnblocked: async () => { events.push("unblocked") },
    release: async () => { events.push("release") },
    cleanup: async () => {
      events.push("cleanup")
      if (options.failCleanup) throw new Error("trigger cleanup failed")
    },
  }
}

type FakeWorker = ObjectiveRestartWorker & Readonly<{ markExited(): void }>

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function worker(events: string[], name: string): FakeWorker {
  const state: { exitCode: number | null; signalCode: string | null } = { exitCode: null, signalCode: null }
  return {
    get exitCode() { return state.exitCode },
    get signalCode() { return state.signalCode },
    kill(signal) { events.push(`${name}:${signal}`); return true },
    markExited() { state.signalCode = "SIGKILL" },
  }
}

function input(events: string[], options: { failBlocked?: boolean; failWait?: boolean; failReady?: boolean;
  failCleanup?: boolean; failReceiver?: boolean; failPublish?: boolean } = {}) {
  const original = worker(events, "first")
  const successor = worker(events, "second")
  const projectionBarrier = barrier(events, { failCleanup: options.failCleanup, failWait: options.failWait })
  const waitForExit = vi.fn(async (child: FakeWorker) => {
    events.push(child === original ? "first-exit" : "second-exit")
    child.markExited()
    return true
  })
  const captureWaitTimeout = async ({ waiterCount, workerAlive }: { waiterCount: number; workerAlive: boolean }):
    Promise<Readonly<Record<string, string | number | boolean | null>>> => {
    events.push("diagnostic")
    return { available: true, waiterCount, workerAlive, attemptState: "submitted", privateDetail: "do not expose",
      resultAttemptMatch: false, exactResultReceipt: false, exactStartMarker: false,
      receiverAttempts: 1, receiverValid: 1, receiverMalformed: 0, receiverLineCount: 1,
      executionStartCount: 0, resultReceiptCount: 0 }
  }
  return {
    original,
    successor,
    waitForExit,
    args: {
      installBarrier: async () => { events.push("install"); return projectionBarrier },
      publishFinalApproval: async () => {
        events.push("approve")
        if (options.failPublish) throw new Error("private database detail")
      },
      waitForReceiver: async () => {
        events.push("receiver")
        if (options.failReceiver) throw new Error("objective_wave_receiver_wait_timeout")
      },
      worker: original,
      waitForExit,
      assertCommittedResult: async (phase: "blocked" | "crashed") => {
        events.push(`result-${phase}`)
        if (phase === "blocked" && options.failBlocked) throw new Error("receipt check failed")
      },
      ...(options.failWait || options.failReceiver ? { captureWaitTimeout } : {}),
      startExactlyOneWorker: () => { events.push("spawn"); return successor },
      waitUntilReady: async (_worker: FakeWorker, timeoutMs: number) => {
        events.push("ready")
        expect(timeoutMs).toBe(90_000)
        if (options.failReady) throw new Error("readiness failed")
      },
    },
  }
}

describe("Objective projection restart support", () => {
  it("installs before approval and restarts once only after the blocked result survives SIGKILL", async () => {
    const events: string[] = []
    const scenario = input(events)
    const result = await restartObjectiveWorkerAtProjectionBarrier(scenario.args)
    expect(result).toBe(scenario.successor)
    expect(events).toEqual([
      "install", "approve", "receiver", "blocked", "result-blocked", "first:SIGKILL", "first-exit",
      "unblocked", "result-crashed", "cleanup", "spawn", "ready",
    ])
    expect(scenario.waitForExit).toHaveBeenCalledOnce()
  })

  it("kills the blocked Worker and cleans the barrier without starting a successor when proof fails", async () => {
    const events: string[] = []
    const scenario = input(events, { failBlocked: true })
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects.toThrow("receipt check failed")
    expect(events).toEqual([
      "install", "approve", "receiver", "blocked", "result-blocked", "first:SIGKILL", "first-exit", "unblocked", "cleanup",
    ])
  })

  it("kills a partially started successor if readiness fails", async () => {
    const events: string[] = []
    const scenario = input(events, { failReady: true })
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects.toThrow("readiness failed")
    expect(events.slice(-3)).toEqual(["ready", "second:SIGKILL", "second-exit"])
  })

  it("preserves both the original proof failure and cleanup failure", async () => {
    const events: string[] = []
    const scenario = input(events, { failBlocked: true, failCleanup: true })
    let failure: unknown
    try { await restartObjectiveWorkerAtProjectionBarrier(scenario.args) } catch (error) { failure = error }
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).message).toBe(
      "objective_projection_restart_cleanup_failed:assert_precrash_result:other:cleanup_barrier:other",
    )
    expect((failure as AggregateError).errors).toEqual([
      new Error("receipt check failed"), new Error("trigger cleanup failed"),
    ])
    expect(events).not.toContain("spawn")
  })

  it("distinguishes publish and receiver cleanup failures without exposing arbitrary error text", async () => {
    const publishEvents: string[] = []
    const publish = input(publishEvents, { failPublish: true, failCleanup: true })
    let publishFailure: unknown
    try { await restartObjectiveWorkerAtProjectionBarrier(publish.args) } catch (error) { publishFailure = error }
    expect(publishFailure).toBeInstanceOf(AggregateError)
    expect((publishFailure as AggregateError).message).toBe(
      "objective_projection_restart_cleanup_failed:publish_final_approval:other:cleanup_barrier:other",
    )
    expect((publishFailure as AggregateError).message).not.toContain("private database detail")
    expect((publishFailure as AggregateError).errors).toEqual([
      new Error("private database detail"), new Error("trigger cleanup failed"),
    ])
    expect(publishEvents).not.toContain("receiver")

    const receiverEvents: string[] = []
    const receiver = input(receiverEvents, { failReceiver: true, failCleanup: true })
    let receiverFailure: unknown
    try { await restartObjectiveWorkerAtProjectionBarrier(receiver.args) } catch (error) { receiverFailure = error }
    expect(receiverFailure).toBeInstanceOf(AggregateError)
    expect((receiverFailure as AggregateError).message).toBe(
      'objective_projection_restart_cleanup_failed:wait_for_receiver:objective_wave_receiver_wait_timeout:cleanup_barrier:other:{"available":true,"waiterCount":0,"workerAlive":true,"resultAttemptMatch":false,"exactResultReceipt":false,"exactStartMarker":false,"receiverAttempts":1,"receiverValid":1,"receiverMalformed":0,"receiverLineCount":1,"executionStartCount":0,"resultReceiptCount":0}',
    )
    expect((receiverFailure as AggregateError).errors).toHaveLength(2)
    expect(((receiverFailure as AggregateError).errors[0] as Error).message)
      .toMatch(/^objective_wave_receiver_wait_timeout:/)
    expect((receiverFailure as AggregateError).message).not.toContain("privateDetail")
    expect(receiverEvents).not.toContain("blocked")
    expect(receiverEvents).not.toContain("spawn")
  })

  it("captures the bounded boundary before killing the Worker on a waiter timeout", async () => {
    const events: string[] = []
    const scenario = input(events, { failWait: true })
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects.toThrow(
      'objective_wave_projection_barrier_wait_timeout:{"available":true,"waiterCount":0,"workerAlive":true,"resultAttemptMatch":false,"exactResultReceipt":false,"exactStartMarker":false,"receiverAttempts":1,"receiverValid":1,"receiverMalformed":0,"receiverLineCount":1,"executionStartCount":0,"resultReceiptCount":0}',
    )
    expect(events).toEqual(["install", "approve", "receiver", "blocked", "read-waiters", "diagnostic", "first:SIGKILL", "first-exit", "unblocked", "cleanup"])
  })

  it("reports a distinct receiver timeout and cleans the barrier without starting a successor", async () => {
    const events: string[] = []
    const scenario = input(events, { failReceiver: true })
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects.toThrow(
      'objective_wave_receiver_wait_timeout:{"available":true,"waiterCount":0,"workerAlive":true,"resultAttemptMatch":false,"exactResultReceipt":false,"exactStartMarker":false,"receiverAttempts":1,"receiverValid":1,"receiverMalformed":0,"receiverLineCount":1,"executionStartCount":0,"resultReceiptCount":0}',
    )
    expect(events).toEqual([
      "install", "approve", "receiver", "read-waiters", "diagnostic", "first:SIGKILL", "first-exit", "unblocked", "cleanup",
    ])
    expect(events).not.toContain("blocked")
    expect(events).not.toContain("spawn")
  })

  it.each(["rejects", "resolves"] as const)("bounds a stalled waiter read and ignores its late %s", async lateOutcome => {
    vi.useFakeTimers()
    try {
      const events: string[] = []
      const scenario = input(events, { failWait: true })
      const pendingRead = deferred<number>()
      const capture = vi.fn(async () => {
        events.push("diagnostic")
        return { available: true }
      })
      scenario.args.captureWaitTimeout = capture
      scenario.args.installBarrier = async () => ({
        ...barrier(events, { failWait: true }),
        readWaiterCount: () => { events.push("read-waiters"); return pendingRead.promise },
      })
      const running = restartObjectiveWorkerAtProjectionBarrier(scenario.args)
      const failure = expect(running).rejects.toThrow(
        'objective_wave_projection_barrier_wait_timeout:{"available":false,"waiterCount":2,"workerAlive":true}',
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(events).toContain("read-waiters")
      await vi.advanceTimersByTimeAsync(300)
      await failure
      if (lateOutcome === "rejects") pendingRead.reject(new Error("late private diagnostic failure"))
      else pendingRead.resolve(0)
      await Promise.resolve()
      expect(capture).not.toHaveBeenCalled()
      expect(events).toContain("first:SIGKILL")
      expect(events).toContain("cleanup")
      expect(events).not.toContain("spawn")
    } finally { vi.useRealTimers() }
  })

  it("bounds a stalled capture and cleans without a successor", async () => {
    vi.useFakeTimers()
    try {
      const events: string[] = []
      const scenario = input(events, { failWait: true })
      const pendingCapture = deferred<Readonly<Record<string, string | number | boolean | null>>>()
      const capture = vi.fn(() => { events.push("diagnostic"); return pendingCapture.promise })
      scenario.args.captureWaitTimeout = capture
      const running = restartObjectiveWorkerAtProjectionBarrier(scenario.args)
      const failure = expect(running).rejects.toThrow(
        'objective_wave_projection_barrier_wait_timeout:{"available":false,"waiterCount":2,"workerAlive":true}',
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(capture).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(300)
      await failure
      expect(events).toContain("first:SIGKILL")
      expect(events).toContain("cleanup")
      expect(events).not.toContain("spawn")
      pendingCapture.reject(new Error("late private capture failure"))
      await Promise.resolve()
    } finally { vi.useRealTimers() }
  })

  it.each(["waiter read", "capture"] as const)("uses unavailable diagnostics when the %s rejects", async failedProbe => {
    const events: string[] = []
    const scenario = input(events, { failWait: true })
    const rejected = Promise.reject(new Error("private diagnostic failure"))
    const capture = vi.fn(() => { events.push("diagnostic"); return rejected })
    scenario.args.captureWaitTimeout = capture
    scenario.args.installBarrier = async () => ({
      ...barrier(events, { failWait: true }),
      readWaiterCount: failedProbe === "waiter read"
        ? () => { events.push("read-waiters"); return rejected }
        : () => { events.push("read-waiters"); return Promise.resolve(0) },
    })
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects.toThrow(
      'objective_wave_projection_barrier_wait_timeout:{"available":false,"waiterCount":2,"workerAlive":true}',
    )
    expect(events).toContain("first:SIGKILL")
    expect(events).toContain("cleanup")
    expect(events).not.toContain("spawn")
    expect(capture).toHaveBeenCalledTimes(failedProbe === "waiter read" ? 0 : 1)
  })

  it("preserves the original timeout error shape when no capture probe is configured", async () => {
    const events: string[] = []
    const scenario = input(events, { failWait: true })
    delete scenario.args.captureWaitTimeout
    await expect(restartObjectiveWorkerAtProjectionBarrier(scenario.args)).rejects
      .toThrow("objective_wave_projection_barrier_wait_timeout")
    expect(events).not.toContain("read-waiters")
    expect(events).toContain("first:SIGKILL")
    expect(events).toContain("cleanup")
    expect(events).not.toContain("spawn")
  })

  it("waits for the exact expected waiter count and rejects ambiguous counts", async () => {
    const reads = vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    const waiting = waitForObjectiveProjectionWaiters(reads, 1)
    await new Promise(resolve => setTimeout(resolve, 60))
    await waiting
    await expect(waitForObjectiveProjectionWaiters(async () => 2, 1)).rejects
      .toThrow("objective_wave_projection_barrier_waiter_count_invalid")
  })
})
